//! One run of a program, the counterpart of the reference's `runtime.program(...)`: nothing runs until it is driven,
//! and it is driven to its end, or to a suspend, on the calling thread or as a future.

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use crate::exec;
use crate::offload;
use crate::run;
use crate::runtime::ProgramOptions;
use crate::snapshot::{self, Refusal, Snapshot};
use crate::time::Instant;
use crate::vm::Vm;
use crate::{Code, Interrupted, Outcome, Runtime};

struct HostEffectState {
    running: Box<Running>,
    fut: crate::BoxFuture<'static, crate::HostResult>,
    op: Arc<str>,
    call_key: String,
}

enum State {
    Running(Box<Running>),
    /// Computing on the program's worker thread.
    Away,
    /// Waiting on an asynchronous `HostEffect` continuation handler future (boxed to keep `State` and `poll_run` small).
    HostEffect(Box<HostEffectState>),
    /// It ended before running: the program did not compile.
    Failed(Box<Outcome>),
    Done,
}

/// Action to perform when resuming a [`HostContinuation`](crate::HostContinuation).
pub(crate) enum HostContAction {
    Resume(crate::HostValue),
    Throw(crate::HostError),
    Abort(crate::HostValue),
}

pub(crate) struct Running {
    pub vm: Vm,
    pub code: Arc<str>,
    started: bool,
    timer_armed: bool,
    /// True when resumed by `HostContinuation::abort`: an empty stack after `ABORT_BARRIER` finishes with `undefined`.
    abort_root: bool,
    /// Active time earlier runs of the same execution used, before a resume.
    pub active_before: Duration,
    /// Back-edges until the next round trip, in the round-trip test mode.
    round_trip_every: u32,
    /// Round trips still to skip after one that saved a large state.
    skip: u32,
}

/// How a run ended: with its outcome, or suspended with its saved state.
#[derive(Clone, Debug)]
pub enum RunOutcome {
    Done(Outcome),
    Suspended(Suspended),
}

/// A suspended run: its state, which [`Runtime::resume`] continues, here or in another process built from the same
/// version.
#[derive(Clone, Debug)]
pub struct Suspended {
    pub state: Snapshot,
}

/// A call that keeps a run from suspending.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunningCall {
    /// The call's key, `<runId>:<callId>`.
    pub key: String,
    /// How the program names the function: `fetch`, `fs.readFile`, `api.issues.list`.
    pub path: String,
}

/// Why a suspend was refused: a host call that can't be detached is running, or the state can't be saved. The run
/// goes on untouched.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SuspendError {
    pub message: String,
    pub running: Vec<RunningCall>,
}

impl fmt::Display for SuspendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SuspendError {}

impl SuspendError {
    fn running(running: Vec<RunningCall>) -> Self {
        let paths: Vec<&str> = running.iter().map(|c| c.path.as_str()).collect();
        let verb = if paths.len() == 1 { "is" } else { "are" };
        Self {
            message: format!(
                "The run can't be suspended while {} {verb} running.",
                paths.join(", ")
            ),
            running,
        }
    }

    fn other(message: String) -> Self {
        Self {
            message,
            running: Vec::new(),
        }
    }
}

/// What a run shares with its suspenders: the pending request, the synchronous call in progress, and the answer.
#[derive(Default)]
pub struct Shared {
    pub(crate) requested: AtomicBool,
    /// Whether anyone can suspend the run, so synchronous calls only record themselves when it matters.
    watched: AtomicBool,
    inner: Mutex<Inner>,
    answered: Condvar,
}

#[derive(Default)]
struct Inner {
    /// `Some(max_bytes)` while a suspend waits for the run.
    request: Option<Option<usize>>,
    reply: Option<Result<RunOutcome, SuspendError>>,
    sync_call: Option<RunningCall>,
    waker: Option<Waker>,
    finished: Option<RunOutcome>,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_waker(&self, waker: &Waker) {
        if self.watched.load(Ordering::Relaxed) {
            self.lock().waker = Some(waker.clone());
        }
    }

    /// The pending request, if any: its byte limit.
    fn take_request(&self) -> Option<Option<usize>> {
        let mut inner = self.lock();
        let r = inner.request.take();
        if r.is_some() {
            self.requested.store(false, Ordering::Relaxed);
        }
        r
    }

    fn answer(&self, reply: Result<RunOutcome, SuspendError>) {
        self.lock().reply = Some(reply);
        self.answered.notify_all();
    }

    fn finish(&self, outcome: &RunOutcome) {
        let mut inner = self.lock();
        inner.finished = Some(outcome.clone());
        if inner.request.take().is_some() {
            inner.reply = Some(Ok(outcome.clone()));
        }
        self.requested.store(false, Ordering::Relaxed);
        drop(inner);
        self.answered.notify_all();
    }
}

impl crate::host::SuspendWatch for Shared {
    fn requested(&self) -> bool {
        self.requested.load(Ordering::Relaxed)
    }

    fn watched(&self) -> bool {
        self.watched.load(Ordering::Relaxed)
    }

    fn enter_sync(&self, key: String, path: String) {
        self.lock().sync_call = Some(RunningCall { key, path });
    }

    fn leave_sync(&self) {
        if self.watched.load(Ordering::Relaxed) {
            self.lock().sync_call = None;
        }
    }
}

/// Suspends a run from another thread, the counterpart of the reference's `program.suspend()`.
#[derive(Clone)]
pub struct Suspender(Arc<Shared>);

impl Suspender {
    /// Saves the run's state and stops it at its next step boundary; the run then returns the same
    /// [`RunOutcome::Suspended`]. It waits for the run to start and to reach that boundary. It fails with a
    /// [`SuspendError`], leaving the run running, while a host call that can't be suspended is in progress (a
    /// synchronous one, an async one that isn't idempotent, a durable one still in `start`, or one holding host
    /// functions), or when the state can't be saved or takes more than `max_bytes`. A run that already ended gives
    /// its outcome.
    pub fn suspend(&self, max_bytes: Option<usize>) -> Result<RunOutcome, SuspendError> {
        let shared = &self.0;
        let mut inner = shared.lock();
        if let Some(done) = &inner.finished {
            return Ok(done.clone());
        }
        if let Some(call) = &inner.sync_call {
            return Err(SuspendError::running(vec![call.clone()]));
        }
        inner.request = Some(max_bytes);
        inner.reply = None;
        shared.requested.store(true, Ordering::Relaxed);
        if let Some(w) = inner.waker.take() {
            w.wake();
        }
        loop {
            if let Some(reply) = inner.reply.take() {
                return reply;
            }
            if let Some(done) = &inner.finished {
                return Ok(done.clone());
            }
            if let Some(call) = &inner.sync_call {
                let call = call.clone();
                inner.request = None;
                shared.requested.store(false, Ordering::Relaxed);
                return Err(SuspendError::running(vec![call]));
            }
            inner = shared
                .answered
                .wait_timeout(inner, Duration::from_millis(5))
                .map(|(g, _)| g)
                .unwrap_or_else(|e| e.into_inner().0);
        }
    }
}

/// A program ready to run once. Dropping it interrupts the run and cancels every host call in flight.
pub struct Program<'a> {
    rt: &'a Runtime,
    state: State,
    shared: Arc<Shared>,
    /// Driven as a future, so a long stretch of compute moves to a worker thread instead of holding the executor's.
    offload: bool,
    worker: Option<offload::Worker>,
    /// The stretch of compute in progress continues on the worker.
    move_away: bool,
}

impl<'a> Program<'a> {
    /// Compiles the program and sets up its globals; nothing runs yet.
    pub(crate) fn new(rt: &'a Runtime, code: Code<'_>, options: &ProgramOptions) -> Self {
        let started = run::start(rt, code, options);
        let state = match started {
            Ok(r) => State::Running(r),
            Err(outcome) => State::Failed(outcome),
        };
        Self::with(rt, state)
    }

    fn with(rt: &'a Runtime, mut state: State) -> Self {
        let shared = Arc::<Shared>::default();
        if let State::Running(r) = &mut state {
            r.vm.host.shared = shared.clone();
        }
        Self {
            rt,
            state,
            shared,
            offload: false,
            worker: None,
            move_away: false,
        }
    }

    /// A program continuing a suspended run's state, checked against this runtime.
    pub(crate) fn resume(
        rt: &'a Runtime,
        state: &Snapshot,
    ) -> Result<Self, snapshot::SnapshotError> {
        let running = restore(rt, state, false)?;
        Ok(Self::with(rt, State::Running(running)))
    }

    /// A program resuming a [`HostContinuation`](crate::HostContinuation) with a resume, throw, or abort action.
    pub(crate) fn resume_host(
        rt: &'a Runtime,
        state: &Snapshot,
        action: HostContAction,
    ) -> Result<Self, snapshot::SnapshotError> {
        let mut running = restore(rt, state, true)?;
        let is_abort = matches!(action, HostContAction::Abort(_));
        if let Err(e) = crate::effects::install_host_action(&mut running.vm, action) {
            running.vm.frames.clear();
            running.vm.jobs.clear();
            running.vm.host.restarts.clear();
            running.vm.host.queued.clear();
            running.vm.outcome = Some(Err(e));
            return Ok(Self::with(
                rt,
                State::Failed(Box::new(run::finish(*running))),
            ));
        }
        if is_abort {
            running.abort_root = true;
        }
        Ok(Self::with(rt, State::Running(running)))
    }

    pub(crate) fn is_failed(&self) -> bool {
        matches!(self.state, State::Failed(_))
    }

    /// What suspends this run from another thread.
    pub fn suspender(&self) -> Suspender {
        self.shared.watched.store(true, Ordering::Relaxed);
        Suspender(self.shared.clone())
    }

    /// Runs the program to its end on the calling thread, blocking on asynchronous host work. A host call can
    /// interrupt the run instead ([`HostFunction`](crate::HostFunction)). A program suspended through a
    /// [`Suspender`] needs [`Program::run_resumable`], which returns its state; this one reports a failure.
    pub fn run(self) -> Result<Outcome, Interrupted> {
        self.run_resumable().map(done_or_suspended)
    }

    /// Runs the program as a future on any executor. Asynchronous host calls run on that executor; a timeout wakes
    /// the run from a shared timer thread. Dropping the future interrupts the run and every host call in flight. A
    /// stretch of compute longer than a millisecond continues on a worker thread, so the executor's thread is free
    /// meanwhile; every host function, namespace and accessor still runs on the executor.
    pub async fn run_async(self) -> Result<Outcome, Interrupted> {
        self.run_resumable_async().await.map(done_or_suspended)
    }

    /// Runs the program to its end or until a [`Suspender`] stops it, on the calling thread.
    pub fn run_resumable(mut self) -> Result<RunOutcome, Interrupted> {
        exec::block_on(std::future::poll_fn(|cx| self.advance(cx)))
            .unwrap_or_else(|| self.cannot_wait())
    }

    /// Ends a run waiting on the calling thread, which can't wait (wasm32), with an `ExecutionFailure`.
    fn cannot_wait(&mut self) -> Result<RunOutcome, Interrupted> {
        let mut r = match std::mem::replace(&mut self.state, State::Done) {
            State::Running(r) => r,
            State::HostEffect(inner) => inner.running,
            _ => unreachable!("only a running program waits"),
        };
        r.vm.fatal = Some((
            crate::DiagnosticKind::ExecutionFailure,
            "The run waits for asynchronous host work, which a synchronous run can't wait for on wasm32: drive it as a \
             future, with `execute_async` or `run_async`."
                .into(),
        ));
        let outcome = RunOutcome::Done(run::finish(*r));
        self.shared.finish(&outcome);
        Ok(outcome)
    }

    /// [`Program::run_resumable`] as a future, which moves long stretches of compute as [`Program::run_async`] does.
    pub async fn run_resumable_async(mut self) -> Result<RunOutcome, Interrupted> {
        self.offload = true;
        std::future::poll_fn(|cx| self.advance(cx)).await
    }

    fn advance(&mut self, cx: &mut Context<'_>) -> Poll<Result<RunOutcome, Interrupted>> {
        // Under `Clock::ThreadCpu`, a poll with the run at hand is a stretch of it on this thread (see `cpu.rs`).
        if let State::Running(r) = &mut self.state
            && let Some(c) = &mut r.vm.cpu
        {
            c.enter();
        }
        let poll = self.poll_run(cx);
        if let State::Running(r) = &mut self.state
            && let Some(c) = &mut r.vm.cpu
        {
            c.leave(poll.is_pending());
        }
        poll
    }

    fn poll_run(&mut self, cx: &mut Context<'_>) -> Poll<Result<RunOutcome, Interrupted>> {
        let probe = 0u8;
        if let State::Failed(_) = self.state {
            let State::Failed(outcome) = std::mem::replace(&mut self.state, State::Done) else {
                unreachable!()
            };
            let outcome = RunOutcome::Done(*outcome);
            self.shared.finish(&outcome);
            return Poll::Ready(Ok(outcome));
        }
        loop {
            if matches!(self.state, State::HostEffect(_)) {
                return self.poll_host_effect(cx);
            }
            // Back from a stretch of compute on the worker, or still away running its host code.
            let computed = matches!(self.state, State::Away);
            if computed {
                let Some(worker) = &self.worker else {
                    unreachable!("a run is only away on its worker")
                };
                match worker.poll(cx) {
                    Poll::Ready(mut r) => {
                        if let Some(c) = &mut r.vm.cpu {
                            c.enter();
                        }
                        self.state = State::Running(r);
                    }
                    Poll::Pending => return Poll::Pending,
                }
            }
            let State::Running(r) = &mut self.state else {
                return Poll::Pending;
            };
            if !computed {
                // Between jobs no native frame of the run is on the stack, so it may continue from wherever it is polled.
                r.vm.stack_base = &probe as *const u8 as usize;
                r.vm.stack_budget = run::RUN_STACK_BUDGET;
                if r.vm.check_time().is_err() {
                    break;
                }
                if self.offload {
                    r.vm.host.offload().at = Some(Instant::now() + offload::OFFLOAD_AFTER);
                }
                if !r.started {
                    r.started = true;
                    r.vm.start = Instant::now()
                        .checked_sub(r.active_before)
                        .unwrap_or_else(Instant::now);
                    if let Some(c) = &mut r.vm.cpu {
                        c.start(r.active_before);
                    }
                    r.vm.slice_restart();
                    if round_trips(&self.shared) {
                        r.vm.start_roundtrip(r.round_trip_every);
                    }
                    if r.abort_root {
                        crate::host::cancel_restarts_for_abort(&mut r.vm);
                    } else {
                        snapshot::restart_calls(&mut r.vm);
                    }
                    if r.vm.frames.is_empty() && !r.resumed() {
                        run::call_main(&mut r.vm);
                    }
                }
                for (p, s) in r.vm.host.tasks.poll_ready() {
                    r.vm.host.settled(p);
                    if let crate::host::Settlement::Interrupted = s {
                        crate::host::interrupt(&mut r.vm);
                    }
                    r.vm.inbox.push_back((p, s));
                }
                let away = std::mem::take(&mut self.move_away);
                if let Some(worker) = self.worker.as_ref().filter(|_| away) {
                    r.vm.host.offload().at = None;
                    let State::Running(mut r) = std::mem::replace(&mut self.state, State::Away)
                    else {
                        unreachable!()
                    };
                    if let Some(c) = &mut r.vm.cpu {
                        c.leave(false);
                    }
                    worker.compute(r);
                    continue;
                }
                if r.vm.outcome.is_none()
                    && r.vm.fatal.is_none()
                    && let Err(e) = r.vm.continue_frames()
                    && r.vm.outcome.is_none()
                {
                    r.vm.outcome = Some(Err(e));
                }
                if r.abort_root
                    && r.vm.outcome.is_none()
                    && r.vm.fatal.is_none()
                    && !r.vm.suspended
                    && r.vm.frames.is_empty()
                    && r.vm.jobs.is_empty()
                    && r.vm.host.queued.is_empty()
                {
                    r.vm.outcome = Some(Ok(crate::value::Value::Undef));
                }
                if !r.vm.suspended && r.vm.outcome.is_none() && r.vm.fatal.is_none() {
                    let _ = r.vm.drive();
                }
                if r.abort_root
                    && r.vm.outcome.is_none()
                    && r.vm.fatal.is_none()
                    && !r.vm.suspended
                    && r.vm.frames.is_empty()
                    && r.vm.jobs.is_empty()
                    && r.vm.host.queued.is_empty()
                {
                    r.vm.outcome = Some(Ok(crate::value::Value::Undef));
                }
                // The stop for the host is a safe point: a step that came due on the way finishes here.
                if r.vm.gc_pending() && r.vm.fatal.is_none() {
                    r.vm.gc_point();
                }
                if r.vm.heap_meter.is_some() && r.vm.fatal.is_none() && r.vm.outcome.is_none() {
                    r.vm.heap_point(0);
                }
                #[cfg(feature = "gc-stats")]
                r.vm.publish_stats();
                if let Some(o) = &mut r.vm.host.offload {
                    o.at = None;
                }
            }
            // Check if an unhandled named effect paused for a full `HostEffect` continuation handler (whether it ran
            // locally or on the offload worker thread).
            if r.vm.outcome.is_none()
                && r.vm.fatal.is_none()
                && let Some(pending) = crate::effects::take_pending_host(&mut r.vm)
            {
                match self.handle_pending_host_effect(pending) {
                    HostEffectStep::Done(outcome) => return Poll::Ready(Ok(outcome)),
                    HostEffectStep::Interrupted => return Poll::Ready(Err(Interrupted)),
                    HostEffectStep::Async => continue,
                    HostEffectStep::Fatal => break,
                }
            }
            // The run stopped: the reference's driver starts the host calls queued so far, unless the heap is over its
            // limit.
            let over = matches!(
                r.vm.fatal,
                Some((crate::DiagnosticKind::MemoryLimitExceeded, _))
            );
            if !r.vm.host.queued.is_empty() && !over {
                crate::host::launch(&mut r.vm);
                if r.vm.outcome.is_none() && r.vm.fatal.is_none() && !r.vm.suspended {
                    continue;
                }
            }
            if r.vm.outcome.is_some() || r.vm.fatal.is_some() {
                break;
            }
            // A stop to move only: the stretch continues on the worker, and the next one starts here again. A suspend at
            // the same stop goes first.
            if r.vm.suspended
                && r.vm
                    .host
                    .offload
                    .as_mut()
                    .is_some_and(|o| std::mem::take(&mut o.due))
                && !self.shared.requested.load(Ordering::Relaxed)
            {
                r.vm.suspended = false;
                r.vm.suspend_wanted = false;
                // A browser has no threads to move to: the run yields to its executor instead, which polls it
                // again to continue, so a host on one thread can bound and interleave long stretches of compute.
                #[cfg(target_arch = "wasm32")]
                {
                    cx.waker().wake_by_ref();
                    return Poll::Pending;
                }
                #[cfg(not(target_arch = "wasm32"))]
                {
                    if self.worker.is_none() {
                        self.worker = offload::Worker::spawn().ok();
                    }
                    self.move_away = self.worker.is_some();
                    self.offload = self.move_away;
                    continue;
                }
            }
            if r.vm.suspended {
                match self.checkpoint() {
                    Some(done) => return Poll::Ready(Ok(done)),
                    None => continue,
                }
            }
            let State::Running(r) = &mut self.state else {
                return Poll::Pending;
            };
            if r.vm.host.tasks.has_ready() {
                continue;
            }
            if round_trips(&self.shared) && !r.vm.host.calls.is_empty() {
                // A host stop: save and restore before waiting.
                r.vm.suspend_wanted = true;
                r.vm.suspended = true;
                if let Some(done) = self.checkpoint() {
                    return Poll::Ready(Ok(done));
                }
                let State::Running(r) = &mut self.state else {
                    return Poll::Pending;
                };
                r.vm.suspended = false;
                r.vm.suspend_wanted = false;
            }
            let State::Running(r) = &mut self.state else {
                return Poll::Pending;
            };
            r.vm.host.tasks.set_parent(Some(cx.waker()));
            self.shared.set_waker(cx.waker());
            if self.shared.requested.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(ms) = r.vm.limits.timeout_ms {
                match &mut r.vm.cpu {
                    None if !r.timer_armed => {
                        r.timer_armed = true;
                        exec::wake_at(
                            r.vm.start + Duration::from_millis(ms),
                            &r.vm.host.tasks.parent_waker(),
                        );
                    }
                    // Waits count on the wall clock: wake the run where this one would pass the backstop, unless a
                    // timer armed for an earlier wait is still to fire, which wakes it sooner.
                    Some(c) => {
                        let now = Instant::now();
                        if c.armed.is_none_or(|at| at <= now) {
                            let at = now + c.wait_left(Duration::from_millis(ms));
                            c.armed = Some(at);
                            exec::wake_at(at, &r.vm.host.tasks.parent_waker());
                        }
                    }
                    None => {}
                }
            }
            // A task may have finished between the poll and handing over the waker.
            if r.vm.host.tasks.has_ready() {
                continue;
            }
            return Poll::Pending;
        }
        let State::Running(r) = std::mem::replace(&mut self.state, State::Done) else {
            unreachable!()
        };
        if r.vm.host.interrupted {
            drop(r);
            self.shared
                .finish(&RunOutcome::Done(run::failed_interrupted()));
            return Poll::Ready(Err(Interrupted));
        }
        let outcome = RunOutcome::Done(run::finish(*r));
        self.shared.finish(&outcome);
        Poll::Ready(Ok(outcome))
    }

    /// The run stopped at a safe point: answer a suspend, or make a round trip. Returns the outcome when the run is
    /// suspended for good; otherwise the run goes on.
    fn checkpoint(&mut self) -> Option<RunOutcome> {
        let State::Running(r) = &mut self.state else {
            return None;
        };
        r.vm.suspended = false;
        r.vm.suspend_wanted = false;
        // The reference hands queued calls to its driver at every stop, before anyone can suspend the run.
        crate::host::launch(&mut r.vm);
        let request = self.shared.take_request();
        if request.is_none() && r.skip > 0 {
            r.skip -= 1;
            return None;
        }
        let used = r.vm.time_used();
        let active_ms = used.max(r.active_before).as_millis() as u64;
        let captured = snapshot::capture(
            &r.vm,
            &snapshot::Capture {
                code: &r.code,
                active_ms,
            },
        );
        match request {
            Some(max_bytes) => {
                let result = captured
                    .map_err(|refusal| match refusal {
                        Refusal::Running(calls) => SuspendError::running(
                            calls
                                .into_iter()
                                .map(|(call, path)| RunningCall {
                                    key: r.vm.host.key(call),
                                    path,
                                })
                                .collect(),
                        ),
                        Refusal::Other(message) => SuspendError::other(format!(
                            "The run's state couldn't be saved: {message}"
                        )),
                    })
                    .and_then(|state| {
                        let size = snapshot::to_bytes(&state).len();
                        match max_bytes {
                            Some(max) if size > max => Err(SuspendError::other(format!(
                                "The run's state takes {size} bytes, more than the {max}-byte limit, so it couldn't be suspended."
                            ))),
                            _ => Ok(state),
                        }
                    });
                match result {
                    Ok(state) => {
                        let outcome = RunOutcome::Suspended(Suspended { state });
                        self.detach();
                        self.shared.answer(Ok(outcome.clone()));
                        self.shared.finish(&outcome);
                        Some(outcome)
                    }
                    Err(e) => {
                        self.shared.answer(Err(e));
                        None
                    }
                }
            }
            None => {
                // The round-trip test mode: continue from the state, in a brand-new VM.
                let Ok(state) = captured else {
                    return None;
                };
                // A call whose function can't be found again holds live host values: as the reference does, the
                // round trip waits until it completes.
                if r.vm.host.calls.iter().any(|c| c.path.is_none()) {
                    return None;
                }
                let bytes = snapshot::to_bytes(&state);
                // A large state skips the next round trips in proportion to its size, as the reference's round-trip
                // mode does (at a quarter of its rate, to keep more points): a deep or heavy run still round-trips
                // its large states without paying for it at every point.
                let saved = r.vm.heap.len().saturating_sub(r.vm.snapshot_base.heap);
                let skip = (saved / 800 + bytes.len() / 400_000) as u32;
                let state = snapshot::from_bytes(&bytes).ok()?;
                match restore(self.rt, &state, false) {
                    Ok(mut fresh) => {
                        fresh.vm.host.shared = self.shared.clone();
                        // A round trip is not a pause: the run's clock keeps its start, which the header would
                        // round to whole milliseconds.
                        fresh.active_before = used;
                        // Twice as long each time, so a long loop takes a few round trips, not thousands.
                        fresh.round_trip_every =
                            r.round_trip_every.saturating_mul(2).min(ROUNDTRIP_MAX);
                        fresh.skip = skip;
                        self.detach();
                        self.state = State::Running(fresh);
                        None
                    }
                    Err(e) => {
                        let State::Running(r) = &mut self.state else {
                            return None;
                        };
                        r.vm.fatal = Some((
                            crate::DiagnosticKind::ExecutionFailure,
                            format!("Round trip failed: {}", e.message),
                        ));
                        None
                    }
                }
            }
        }
    }

    /// Detaches the run's calls before its state is dropped for a suspend: idempotent calls are interrupted, durable
    /// ones are left running, and each sees that the run is suspending.
    fn detach(&mut self) {
        let State::Running(r) = &mut self.state else {
            return;
        };
        r.vm.host.suspending.store(true, Ordering::Relaxed);
        for call in &r.vm.host.calls {
            call.detached.store(true, Ordering::Relaxed);
        }
        r.vm.host.calls.clear();
        r.vm.host.tasks.clear();
    }

    #[cold]
    #[inline(never)]
    fn poll_host_effect(&mut self, cx: &mut Context<'_>) -> Poll<Result<RunOutcome, Interrupted>> {
        let State::HostEffect(inner) = &mut self.state else {
            unreachable!()
        };
        if inner.running.vm.check_time().is_err() {
            let State::HostEffect(inner) = std::mem::replace(&mut self.state, State::Done) else {
                unreachable!()
            };
            let outcome = RunOutcome::Done(run::finish(*inner.running));
            self.shared.finish(&outcome);
            return Poll::Ready(Ok(outcome));
        }
        if self.shared.take_request().is_some() {
            self.shared
                .answer(Err(SuspendError::running(vec![RunningCall {
                    key: inner.call_key.clone(),
                    path: format!("effect:{}", inner.op),
                }])));
        }
        match inner.fut.as_mut().poll(cx) {
            Poll::Ready(res) => {
                let State::HostEffect(inner) = std::mem::replace(&mut self.state, State::Done)
                else {
                    unreachable!()
                };
                match run::finish_host_effect(*inner.running, res) {
                    Ok(o) => {
                        let outcome = RunOutcome::Done(o);
                        self.shared.finish(&outcome);
                        Poll::Ready(Ok(outcome))
                    }
                    Err(Interrupted) => {
                        self.shared
                            .finish(&RunOutcome::Done(run::failed_interrupted()));
                        Poll::Ready(Err(Interrupted))
                    }
                }
            }
            Poll::Pending => {
                let r = &mut inner.running;
                r.vm.host.tasks.set_parent(Some(cx.waker()));
                self.shared.set_waker(cx.waker());
                if self.shared.take_request().is_some() {
                    self.shared
                        .answer(Err(SuspendError::running(vec![RunningCall {
                            key: inner.call_key.clone(),
                            path: format!("effect:{}", inner.op),
                        }])));
                }
                if let Some(ms) = r.vm.limits.timeout_ms {
                    match &mut r.vm.cpu {
                        None if !r.timer_armed => {
                            r.timer_armed = true;
                            exec::wake_at(
                                r.vm.start + Duration::from_millis(ms),
                                &r.vm.host.tasks.parent_waker(),
                            );
                        }
                        Some(c) => {
                            let now = Instant::now();
                            if c.armed.is_none_or(|at| at <= now) {
                                let at = now + c.wait_left(Duration::from_millis(ms));
                                c.armed = Some(at);
                                exec::wake_at(at, &r.vm.host.tasks.parent_waker());
                            }
                        }
                        None => {}
                    }
                }
                Poll::Pending
            }
        }
    }

    #[cold]
    #[inline(never)]
    fn handle_pending_host_effect(
        &mut self,
        pending: crate::effects::PendingHostEffect,
    ) -> HostEffectStep {
        let State::Running(r) = &mut self.state else {
            return HostEffectStep::Fatal;
        };
        r.vm.suspended = false;
        r.vm.suspend_wanted = false;
        // Start any queued async/durable host calls before snapshotting so they are captured cleanly.
        if !r.vm.host.queued.is_empty() {
            crate::host::launch(&mut r.vm);
        }
        let used = r.vm.time_used();
        let active_ms = used.max(r.active_before).as_millis() as u64;
        let captured = snapshot::capture(
            &r.vm,
            &snapshot::Capture {
                code: &r.code,
                active_ms,
            },
        );
        let state = match captured {
            Ok(s) => s,
            Err(refusal) => {
                let msg = match refusal {
                    Refusal::Running(_) => {
                        "HostEffect cannot capture while a non-suspendable host call is running."
                            .to_owned()
                    }
                    Refusal::Other(m) => {
                        format!("HostEffect failed to capture continuation: {m}")
                    }
                };
                r.vm.fatal = Some((crate::DiagnosticKind::ExecutionFailure, msg));
                return HostEffectStep::Fatal;
            }
        };
        let durable_detach: Vec<Arc<AtomicBool>> =
            r.vm.host.calls.iter().map(|c| c.detached.clone()).collect();
        let op: Arc<str> = Arc::from(pending.op.as_str());
        let k = crate::HostContinuation {
            op: op.clone(),
            snapshot: state,
            setup: self.rt.setup().clone(),
            state: Arc::new(Mutex::new(crate::host_function::HostContState {
                used: 0,
                aborted: false,
                durable_detach,
            })),
        };
        let call_id = r.vm.host.next_call();
        let call_key = r.vm.host.key(call_id);
        let call = r.vm.host.call(call_id);
        match pending.handler.kind {
            crate::host_function::HostEffectKind::Sync(f) => {
                r.vm.host.enter_sync(call_id, format!("effect:{op}"));
                let res = f(pending.arg, k, &call);
                r.vm.host.leave_sync();
                let State::Running(r) = std::mem::replace(&mut self.state, State::Done) else {
                    unreachable!()
                };
                match run::finish_host_effect(*r, res) {
                    Ok(o) => {
                        let outcome = RunOutcome::Done(o);
                        self.shared.finish(&outcome);
                        HostEffectStep::Done(outcome)
                    }
                    Err(Interrupted) => {
                        self.shared
                            .finish(&RunOutcome::Done(run::failed_interrupted()));
                        HostEffectStep::Interrupted
                    }
                }
            }
            crate::host_function::HostEffectKind::Async(f) => {
                let fut = f(pending.arg, k, call);
                let State::Running(r) = std::mem::replace(&mut self.state, State::Done) else {
                    unreachable!()
                };
                self.state = State::HostEffect(Box::new(HostEffectState {
                    running: r,
                    fut,
                    op,
                    call_key,
                }));
                HostEffectStep::Async
            }
            crate::host_function::HostEffectKind::Fn(_) => unreachable!(),
        }
    }
}

enum HostEffectStep {
    Done(RunOutcome),
    Interrupted,
    Async,
    Fatal,
}

impl Drop for Program<'_> {
    /// A run away on its worker is asked to stop at its next safe point and comes back, so it ends here, where its
    /// host calls are cancelled.
    fn drop(&mut self) {
        let Some(worker) = self.worker.take() else {
            return;
        };
        if let State::Away = self.state {
            self.shared.requested.store(true, Ordering::Relaxed);
            drop(worker.reclaim());
        }
    }
}

fn done_or_suspended(o: RunOutcome) -> Outcome {
    match o {
        RunOutcome::Done(o) => o,
        RunOutcome::Suspended(_) => run::failed_suspended(),
    }
}

/// Rebuilds a suspended run in a fresh VM of this runtime.
fn restore(
    rt: &Runtime,
    state: &Snapshot,
    allow_effect_swap: bool,
) -> Result<Box<Running>, snapshot::SnapshotError> {
    let restored = snapshot::header(state)?;
    let active_ms = restored.active_ms;
    let mut started = run::start_for_resume(rt, restored, allow_effect_swap)?;
    snapshot::restore(&mut started.running.vm, state, &started.bytecode)?;
    let mut r = started.running;
    r.active_before = Duration::from_millis(active_ms);
    // The program's body already started: what runs next comes from the saved frames and jobs.
    r.mark_resumed();
    Ok(r)
}

/// Seals a [`HostContinuation`](crate::HostContinuation) snapshot into an authenticated, encrypted continuation envelope.
pub(crate) fn encode_host_continuation(key: &[u8], op: &str, snapshot: &Snapshot) -> Vec<u8> {
    let payload = serde_json::json!({
        "format": crate::seal::HOST_CONTINUATION_DOMAIN,
        "op": op,
        "snapshot": snapshot.0,
    });
    let bytes = serde_json::to_vec(&payload).expect("host continuation JSON serialization");
    assert!(
        bytes.len() + crate::seal::HEADER_BYTES <= MAX_HOST_CONTINUATION_BYTES,
        "host continuation envelope exceeds {MAX_HOST_CONTINUATION_BYTES}-byte limit"
    );
    crate::seal::seal(key, crate::seal::HOST_CONTINUATION_DOMAIN, &bytes)
}

/// Maximum accepted sealed host continuation envelope size (64 MiB).
const MAX_HOST_CONTINUATION_BYTES: usize = 64 * 1024 * 1024;

/// Authenticates and decrypts a sealed host continuation envelope back into its [`Snapshot`].
pub(crate) fn decode_host_continuation(
    key: &[u8],
    bytes: &[u8],
) -> Result<Snapshot, snapshot::SnapshotError> {
    if bytes.len() > MAX_HOST_CONTINUATION_BYTES {
        return Err(snapshot::SnapshotError::new(
            "Invalid host continuation: payload exceeds maximum size limit.",
        ));
    }
    let plain = crate::seal::open_sealed(key, crate::seal::HOST_CONTINUATION_DOMAIN, bytes)
        .map_err(|msg| snapshot::SnapshotError::new(format!("Invalid host continuation: {msg}")))?;
    let mut parsed: serde_json::Value = serde_json::from_slice(&plain).map_err(|e| {
        snapshot::SnapshotError::new(format!(
            "Invalid host continuation: not valid UTF-8 JSON ({e})."
        ))
    })?;
    let Some(obj) = parsed.as_object_mut() else {
        return Err(snapshot::SnapshotError::new(
            "Invalid host continuation: payload is not an object.",
        ));
    };
    if obj.get("format").and_then(|v| v.as_str()) != Some(crate::seal::HOST_CONTINUATION_DOMAIN) {
        return Err(snapshot::SnapshotError::new(
            "Invalid host continuation: unsupported or malformed format.",
        ));
    }
    if obj.get("op").and_then(|v| v.as_str()).is_none() {
        return Err(snapshot::SnapshotError::new(
            "Invalid host continuation: missing effect operation name.",
        ));
    }
    let Some(snap) = obj.remove("snapshot").filter(|v| v.is_object()) else {
        return Err(snapshot::SnapshotError::new(
            "Invalid host continuation: missing snapshot payload.",
        ));
    };
    Ok(Snapshot(snap))
}

impl Running {
    pub fn new(vm: Vm, code: Arc<str>) -> Self {
        Self {
            vm,
            code,
            started: false,
            timer_armed: false,
            abort_root: false,
            active_before: Duration::ZERO,
            round_trip_every: ROUNDTRIP_TICKS,
            skip: 0,
        }
    }

    fn resumed(&self) -> bool {
        self.vm.resumed
    }

    fn mark_resumed(&mut self) {
        self.vm.resumed = true;
    }
}

pub(crate) fn run_host_continuation(
    setup: crate::runtime::Setup,
    snapshot: Snapshot,
    action: HostContAction,
    owner: Option<crate::HostContinuation>,
) -> Outcome {
    let is_abort = matches!(action, HostContAction::Abort(_));
    let rt = Runtime::from_setup(setup);
    let prog = match Program::resume_host(&rt, &snapshot, action) {
        Ok(p) => {
            if !p.is_failed() {
                if let Some(k) = owner {
                    k.detach_durable();
                }
            } else if !is_abort && let Some(k) = owner {
                k.rollback_branch();
            }
            p
        }
        Err(e) => {
            if !is_abort && let Some(k) = owner {
                k.rollback_branch();
            }
            return run::failed_snapshot(e);
        }
    };
    match prog.run() {
        Ok(o) => o,
        Err(_) => run::failed_interrupted(),
    }
}

pub(crate) async fn run_host_continuation_async(
    setup: crate::runtime::Setup,
    snapshot: Snapshot,
    action: HostContAction,
    owner: Option<crate::HostContinuation>,
) -> Outcome {
    let is_abort = matches!(action, HostContAction::Abort(_));
    let rt = Runtime::from_setup(setup);
    let prog = match Program::resume_host(&rt, &snapshot, action) {
        Ok(p) => {
            if !p.is_failed() {
                if let Some(k) = owner {
                    k.detach_durable();
                }
            } else if !is_abort && let Some(k) = owner {
                k.rollback_branch();
            }
            p
        }
        Err(e) => {
            if !is_abort && let Some(k) = owner {
                k.rollback_branch();
            }
            return run::failed_snapshot(e);
        }
    };
    match prog.run_async().await {
        Ok(o) => o,
        Err(_) => run::failed_interrupted(),
    }
}

/// Round-trip mode leaves alone a program that has a `Suspender`: its owner suspends it.
fn round_trips(shared: &Shared) -> bool {
    roundtrip() && !shared.watched.load(Ordering::Relaxed)
}

/// Whether the round-trip test mode is on: every run is saved to bytes and restored into a brand-new VM at every
/// host stop and after 64 loop iterations, then 128, 256 and so on, proving its state is plain data. Internal; tests turn it on with
/// `FORKSCRIPT_ROUNDTRIP=1` (or `PSYCHOSCRIPT_ROUNDTRIP=1`).
fn roundtrip() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| {
        std::env::var_os("FORKSCRIPT_ROUNDTRIP").is_some_and(|v| v == "1")
            || std::env::var_os("PSYCHOSCRIPT_ROUNDTRIP").is_some_and(|v| v == "1")
    })
}

const ROUNDTRIP_TICKS: u32 = 64;
const ROUNDTRIP_MAX: u32 = 1 << 16;

// A run's state may move to another thread between steps.
const _: () = {
    const fn send<T: Send>() {}
    send::<Running>()
};
