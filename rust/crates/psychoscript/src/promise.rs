//! Promises and the job queue, following the ECMAScript reaction and thenable-job ordering.

use crate::effects::work;
use crate::native::{Frame, Input, Step};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{Job, NATIVE_FUEL, REQ_NEXT, REQ_RETURN, REQ_THROW, Reaction, Res, Vm};

/// What a `Settle` frame's call is for (see `settle_step`).
pub(crate) const THEN: usize = 0;
pub(crate) const FINALLY: usize = 1;
pub(crate) const THENABLE: usize = 2;
pub(crate) const EXECUTOR: usize = 3;
pub(crate) const TRY: usize = 4;
/// A thenable whose `then` is a program getter: the getter runs in this job, then `then` as a `THENABLE` would,
/// as the reference's `$vmThenableGet`.
pub(crate) const THENABLE_GET: usize = 5;
/// A session call whose export is a getter: the getter runs first in this frame, then what it returns as a `TRY` would.
pub(crate) const SESSION_GET: usize = 6;

// The slots of a `Settle` frame: its kind; the promise it settles (for a thenable job, the resolve function); for a
// thenable job or an executor the reject function, for a `finally` the outcome it restores (its kind, then its value),
// and for `Promise.try` whether its call was counted; then the call: callee, receiver, argument count and arguments.
const SETTLE_KIND: usize = 0;
const SETTLE_TARGET: usize = 1;
const SETTLE_A: usize = 2;
const SETTLE_B: usize = 3;
const SETTLE_F: usize = 4;
const SETTLE_THIS: usize = 5;
const SETTLE_ARGC: usize = 6;
const SETTLE_ARGS: usize = 7;

/// Pushes a `Settle` frame for a promise handler, a `finally` cleanup, a thenable job's `then`, an executor or a
/// `Promise.try` callback: it calls `f` as the reference enters it (`Step::CallSettling`), then settles with how it
/// ended.
#[allow(clippy::too_many_arguments)]
pub(crate) fn enter_settle(
    vm: &mut Vm,
    callee: Value,
    kind: usize,
    target: Value,
    a: Value,
    b: Value,
    f: Value,
    this: Value,
    args: &[Value],
) -> Res {
    let mut slots = vec![
        Value::Num(kind as f64),
        target,
        a,
        b,
        f,
        this,
        Value::Num(args.len() as f64),
    ];
    slots.extend_from_slice(args);
    vm.enter_native_with(
        crate::native::NativeOp::Settle,
        0,
        callee,
        Value::Undef,
        &slots,
    )
}

/// The step of a `Settle` frame.
pub(crate) fn settle_step(vm: &mut Vm, fr: Frame, input: Input) -> Result<Step, Value> {
    let kind = fr.index(vm, SETTLE_KIND);
    let target = fr.get(vm, SETTLE_TARGET);
    let outcome = match input {
        Input::Start => {
            let (f, this, argc) = (
                fr.slot(vm, SETTLE_F),
                fr.slot(vm, SETTLE_THIS),
                fr.index(vm, SETTLE_ARGC),
            );
            let at = fr.base() + SETTLE_ARGS;
            let args: Vec<_> = if kind == SESSION_GET {
                Vec::new()
            } else {
                vm.stack[at..at + argc].to_vec()
            };
            return Ok(fr.catching_list(vm, f, this, &args, Step::CallSettling));
        }
        Input::Returned(r) if kind == SESSION_GET => {
            let f = r.get();
            // A getter may give a labeled function: the session's function, as the value it is.
            #[cfg(feature = "labels")]
            let f = vm.see_through(f);
            if vm.is_callable(&f) {
                fr.set_index(vm, SETTLE_KIND, TRY);
                let (this, argc) = (fr.slot(vm, SETTLE_THIS), fr.index(vm, SETTLE_ARGC));
                let at = fr.base() + SETTLE_ARGS;
                let args: Vec<_> = vm.stack[at..at + argc].to_vec();
                return Ok(fr.catching_list(vm, Slot::pack(f), this, &args, Step::CallSettling));
            }
            let name = match fr.get(vm, SETTLE_A) {
                Value::Str(s) => vm.text(s).to_owned(),
                _ => String::new(),
            };
            let message = format!("The session has no function {name}.");
            let e = vm.type_error(&message);
            if let Some(p) = target.as_obj() {
                vm.reject(p, e);
            }
            return Ok(Step::Done(Value::Undef));
        }
        Input::Returned(r) if kind == THENABLE_GET => {
            let then = r.get();
            let res = target;
            if vm.callable_through(&then) {
                fr.set_index(vm, SETTLE_KIND, THENABLE);
                let (this, rej) = (fr.slot(vm, SETTLE_THIS), fr.slot(vm, SETTLE_B));
                return Ok(fr.catching_list(
                    vm,
                    Slot::pack(then),
                    this,
                    &[Slot::pack(res), rej],
                    Step::CallSettling,
                ));
            }
            // Fulfilled with the thenable itself, without adopting it again.
            if let Some(q) = res.as_obj().and_then(|r| vm.take_resolver(r)) {
                let thenable = fr.get(vm, SETTLE_THIS);
                vm.fulfill(q, thenable);
            }
            return Ok(Step::Done(Value::Undef));
        }
        Input::Returned(r) => Ok(r.get()),
        Input::Threw(e) => Err(e),
        Input::Finished(_) => return Ok(Step::Done(Value::Undef)),
    };
    let p = target.as_obj().unwrap_or(0);
    match (kind, outcome) {
        (THEN, Ok(r)) | (TRY, Ok(r)) => vm.resolve_promise(p, r),
        (THEN, Err(e)) | (TRY, Err(e)) | (FINALLY, Err(e)) | (SESSION_GET, Err(e)) => {
            vm.reject(p, e)
        }
        (FINALLY, Ok(r)) => {
            // As the spec chains `then(valueThunk)` onto the cleanup's promise, the reference passes its outcome
            // through one more promise, a job later.
            let value = fr.slot(vm, SETTLE_B);
            let ok = fr.index(vm, SETTLE_A) == 0;
            let q = vm.promise_resolve(r);
            // The synthetic cleanup reaction belongs to the original finally call, even if
            // the scheduler has since returned to an enclosing exploration frame.
            let site = match &vm.heap[p as usize].kind {
                Kind::Promise(p) => p.site,
                _ => None,
            };
            let cleaned = vm.new_promise();
            if let Kind::Promise(p) = &mut vm.heap[cleaned as usize].kind {
                p.site = site;
            }
            // The cleanup's value is discarded. Only its failure passes on.
            vm.perform_then(
                q,
                Reaction::Restore {
                    derived: cleaned,
                    value: Slot::UNDEF,
                    ok: true,
                },
            );
            vm.perform_then(
                cleaned,
                Reaction::Restore {
                    derived: p,
                    value,
                    ok,
                },
            );
        }
        (THENABLE, Err(e)) | (THENABLE_GET, Err(e)) => {
            if let Some(q) = vm.take_resolver(p) {
                vm.reject(q, e);
            }
        }
        (EXECUTOR, Err(e)) => {
            let rej = fr.get(vm, SETTLE_A);
            vm.call(&rej, Value::Undef, &[e])?;
        }
        _ => {}
    }
    Ok(Step::Done(match kind {
        EXECUTOR => target,
        TRY => {
            if fr.index(vm, SETTLE_B) != 0 {
                vm.bytecode_builtin();
            }
            target
        }
        _ => Value::Undef,
    }))
}

impl Vm {
    pub fn new_promise(&mut self) -> Id {
        self.promise_with_state(PromiseState::PendingNone)
    }

    fn promise_with_state(&mut self, reactions: PromiseState) -> Id {
        let proto = self.realm.promise_proto;
        let site = self.call_location();
        self.alloc(Obj::new(
            Some(proto),
            Kind::Promise(Box::new(PromiseData {
                reactions,
                site,
                thrown: None,
            })),
        ))
    }

    pub fn as_promise(&self, v: &Value) -> Option<Id> {
        match v {
            Value::Obj(id) if matches!(self.heap[*id as usize].kind, Kind::Promise(_)) => {
                Some(if self.active_handlers != 0 {
                    work::bound(self, *id)
                } else {
                    *id
                })
            }
            _ => None,
        }
    }

    pub fn is_pending(&self, p: Id) -> bool {
        matches!(&self.heap[p as usize].kind, Kind::Promise(d) if d.reactions.is_pending())
    }

    // A reaction belongs to the context where it registered. When that queue has
    // closed, follow its parent rather than the context of the settling callback.
    fn open_scheduler(&self, mut cur: Option<Id>) -> Option<Id> {
        // A malformed chain must never make the driver spin.
        for _ in 0..4096 {
            let id = cur?;
            let Kind::DelimitedScheduler(s) = &self.heap.get(id as usize)?.kind else {
                return None;
            };
            if s.active {
                return Some(id);
            }
            cur = s.prev;
        }
        None
    }

    pub(crate) fn active_delimited(&self) -> Option<Id> {
        self.open_scheduler(self.delimited)
    }

    pub(crate) fn enqueue_job(&mut self, job: Job, preferred: Option<Id>) {
        if let Some(id) = self.open_scheduler(preferred)
            && let Kind::DelimitedScheduler(s) = &mut self.heap[id as usize].kind
        {
            s.queue.push_back(job);
        } else {
            self.jobs.push_back(job);
        }
    }

    fn enqueue_reaction(
        &mut self,
        reaction: Reaction,
        value: Slot,
        thrown: Option<Box<crate::object::Thrown>>,
        ok: bool,
    ) {
        // A plain reaction has neither a scheduler to route through nor
        // a handler to restore. It goes straight to the program queue.
        if !matches!(reaction, Reaction::Context(_)) {
            self.jobs.push_back(Job::Reaction {
                reaction,
                value,
                thrown,
                ok,
            });
            return;
        }
        // After routing, only the environment belongs in the job. A queue
        // must not keep a closed scheduler (or itself) alive via a reaction.
        let sched = reaction.scheduler();
        let reaction = match reaction {
            Reaction::Context(ctx) if ctx.env.is_none() => ctx.reaction,
            Reaction::Context(mut ctx) => {
                ctx.sched = None;
                Reaction::Context(ctx)
            }
            other => other,
        };
        self.enqueue_job(
            Job::Reaction {
                reaction,
                value,
                thrown,
                ok,
            },
            sched,
        );
    }

    pub(crate) fn enqueue_thenable(&mut self, promise: Id, thenable: Value, then: Value) {
        let env = crate::effects::capture_handler_env(self, self.frames.len());
        let thenable = if env.is_some() {
            self.as_promise(&thenable).map_or(thenable, Value::Obj)
        } else {
            thenable
        };
        let sched = self.active_delimited();
        if let Some(e) = env {
            work::register(self, e, None);
        }
        self.enqueue_job(
            Job::Thenable {
                promise,
                thenable: Slot::pack(thenable),
                then: Slot::pack(then),
                env,
            },
            sched,
        );
    }

    pub fn settle(&mut self, p: Id, outcome: Result<Value, Value>) {
        let Kind::Promise(d) = &mut self.heap[p as usize].kind else {
            return;
        };
        if !d.reactions.is_pending() {
            return;
        }
        let (ok, val_slot) = match &outcome {
            Ok(v) => (true, Slot::pack(*v)),
            Err(e) => (false, Slot::pack(*e)),
        };
        let next_state = if ok {
            PromiseState::Fulfilled(val_slot)
        } else {
            PromiseState::Rejected(val_slot)
        };
        let prev = std::mem::replace(&mut d.reactions, next_state);
        let thrown = if let Err(e) = outcome {
            let site = d.site;
            let thrown = Box::new(self.rejected_at(p, &e, site));
            if let Kind::Promise(d) = &mut self.heap[p as usize].kind {
                d.thrown = Some(thrown.clone());
            }
            // The end of a branch `k.abort()` abandoned is not a failure of the program.
            if !prev.has_reactions() && !self.is_abort(e) {
                crate::host::unhandled(self, p, e);
            }
            Some(thrown)
        } else {
            d.thrown = None;
            None
        };
        match prev {
            PromiseState::PendingNone => {}
            PromiseState::PendingOne(r) => self.enqueue_reaction(*r, val_slot, thrown, ok),
            PromiseState::PendingMany(list) => {
                for r in list.0 {
                    self.enqueue_reaction(r, val_slot, thrown.clone(), ok);
                }
            }
            PromiseState::Fulfilled(_) | PromiseState::Rejected(_) => unreachable!(),
        }
    }

    pub fn fulfill(&mut self, p: Id, v: Value) {
        self.settle(p, Ok(v));
    }

    pub fn reject(&mut self, p: Id, e: Value) {
        self.settle(p, Err(e));
    }

    #[inline]
    pub fn perform_then(&mut self, p: Id, reaction: Reaction) {
        if self.active_handlers == 0 && self.delimited.is_none() {
            return self.attach(p, reaction);
        }
        let env = crate::effects::capture_handler_env(self, self.frames.len());
        self.register_reaction(p, reaction, env)
    }

    pub(crate) fn register_reaction(&mut self, p: Id, reaction: Reaction, env: Option<Id>) {
        let sched = self.active_delimited();
        if let Some(e) = env {
            work::register(self, e, self.is_pending(p).then_some(p));
        }
        self.attach(p, reaction.with_context(sched, env));
    }

    #[inline]
    pub(crate) fn attach(&mut self, p: Id, reaction: Reaction) {
        let Kind::Promise(d) = &mut self.heap[p as usize].kind else {
            return;
        };
        let (ok, val_slot) = match &d.reactions {
            PromiseState::PendingNone
            | PromiseState::PendingOne(_)
            | PromiseState::PendingMany(_) => {
                d.reactions.push(reaction);
                return;
            }
            PromiseState::Fulfilled(v) => (true, *v),
            PromiseState::Rejected(e) => (false, *e),
        };
        let thrown = d.thrown.clone();
        if !ok {
            crate::host::handled(self, p);
        }
        self.enqueue_reaction(reaction, val_slot, thrown, ok);
    }

    /// A promise's resolve function: adopts thenables through a job, fulfills with anything else.
    pub fn resolve_promise(&mut self, p: Id, v: Value) {
        if !self.is_pending(p) {
            return;
        }
        #[cfg(feature = "labels")]
        if let Value::Lbl(_) = v {
            return self.resolve_labeled(p, v);
        }
        if let Value::Obj(id) = v {
            if id == p {
                let e = self.type_error("Chaining cycle detected for promise #<Promise>");
                self.reject(p, e);
                return;
            }
            // A namespace is no object to the reference, so never a thenable, though `then` names a path in it.
            let namespace = matches!(self.heap[id as usize].kind, Kind::Namespace(_));
            let then_key = self.names.then;
            if !namespace && self.has_program_getter(id, then_key) {
                self.enqueue_thenable(p, v, Value::Undef);
                return;
            }
            let then = if namespace {
                Value::Undef
            } else {
                self.get_obj(id, then_key)
            };
            if self.callable_through(&then) {
                self.enqueue_thenable(p, v, then);
                return;
            }
        }
        self.fulfill(p, v);
    }

    /// `Promise.resolve`: a promise passes through, anything else is wrapped.
    pub fn promise_resolve(&mut self, v: Value) -> Id {
        if let Some(p) = self.as_promise(&v) {
            return p;
        }
        let p = self.new_promise();
        self.resolve_promise(p, v);
        p
    }

    pub fn await_value(&mut self, v: Value, c: u32, env: Option<Id>) {
        // A scalar cannot be a thenable. Keep its promise allocation (object
        // limits, collection and call site) and still queue the reaction in
        // registration order, without a second trip through the heap.
        if matches!(
            v,
            Value::Undef
                | Value::Null
                | Value::Bool(_)
                | Value::Num(_)
                | Value::Str(_)
                | Value::Sym(_)
        ) {
            let value = Slot::pack(v);
            let p = self.promise_with_state(PromiseState::Fulfilled(value));
            if let Some(env) = env {
                self.register_reaction(p, Reaction::Await(c), Some(env));
                return;
            }
            self.enqueue_job(
                Job::Reaction {
                    reaction: Reaction::Await(c),
                    value,
                    thrown: None,
                    ok: true,
                },
                self.delimited,
            );
            return;
        }
        let p = self.promise_resolve(v);
        if env.is_none() && self.delimited.is_none() {
            self.attach(p, Reaction::Await(c));
        } else {
            self.register_reaction(p, Reaction::Await(c), env);
        }
    }

    pub fn create_resolvers(&mut self, p: Id) -> (Value, Value) {
        if self.active_handlers != 0 {
            work::note_resolvers(self);
        }
        let proto = self.realm.object_proto;
        let state = self.alloc(Obj::new(
            Some(proto),
            Kind::Resolvers {
                promise: p,
                done: false,
            },
        ));
        let resolve = self.native_fn("", 1, resolver_resolve, Value::Obj(state));
        let reject = self.native_fn("", 1, resolver_reject, Value::Obj(state));
        (resolve, reject)
    }

    /// A root job starts a driver loop. A delimited job leaves the new frames
    /// above its scheduler marker for the current dispatch loop.
    fn finish_job(&mut self, inline: bool, pushed_markers: bool) -> Result<bool, Value> {
        if inline {
            return Ok(true);
        }
        if pushed_markers {
            self.entered = false;
        } else {
            self.take_entered();
        }
        let outer = std::mem::replace(&mut self.resumable_run, true);
        let r = self.run();
        self.resumable_run = outer;
        r.map(|_| false)
    }

    fn job_call(
        &mut self,
        inline: bool,
        env: Option<Id>,
        enter: impl FnOnce(&mut Self) -> Res,
    ) -> Result<bool, Value> {
        let wake = env.and_then(|e| crate::effects::restore_handler_env_on_wake(self, e, !inline));
        if let Err(e) = enter(self) {
            if let Some(rb) = wake {
                crate::effects::rollback_handler_env_wake(self, rb);
            }
            return Err(e);
        }
        self.finish_job(inline, wake.is_some())
    }

    /// Marks a resolver pair used; returns its promise if this is the first use.
    pub(crate) fn take_resolver(&mut self, callee: Id) -> Option<Id> {
        let Kind::Native { data, .. } = &self.heap[callee as usize].kind else {
            return None;
        };
        let state = data.obj()?;
        let state = if self.active_handlers != 0 {
            work::bound(self, state)
        } else {
            state
        };
        match &mut self.heap[state as usize].kind {
            Kind::Resolvers { promise, done } if !*done => {
                *done = true;
                Some(*promise)
            }
            _ => None,
        }
    }

    pub fn run_job(&mut self, job: Job) -> Result<(), Value> {
        self.dispatch_job(job, false).map(|_| ())
    }

    pub(crate) fn begin_job_inline(&mut self, job: Job) -> Result<bool, Value> {
        self.dispatch_job(job, true)
    }

    fn dispatch_job(&mut self, job: Job, inline: bool) -> Result<bool, Value> {
        match job {
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => {
                if let Some(e) = env {
                    work::remove(self, e);
                }
                let thenable = thenable.get();
                let then = then.get();
                let intrinsic = matches!(then, Value::Obj(t) if t == self.realm.promise_then);
                if intrinsic && let Some(q) = self.as_promise(&thenable) {
                    self.register_reaction(q, Reaction::Resolve(promise), env);
                    return Ok(false);
                }
                self.job_call(inline, env, |vm| {
                    let (res, rej) = vm.create_resolvers(promise);
                    if let Value::Undef = then {
                        // A labeled thenable's getter runs on the labeled receiver.
                        #[cfg(feature = "labels")]
                        let holder = vm.see_through(thenable);
                        #[cfg(not(feature = "labels"))]
                        let holder = thenable;
                        let getter = match holder {
                            Value::Obj(id) => vm
                                .accessor_on_chain(id, vm.names.then)
                                .map_or(Value::Undef, |a| a.get),
                            _ => Value::Undef,
                        };
                        enter_settle(
                            vm,
                            Value::Undef,
                            THENABLE_GET,
                            res,
                            res,
                            rej,
                            getter,
                            thenable,
                            &[],
                        )
                    } else {
                        enter_settle(
                            vm,
                            Value::Undef,
                            THENABLE,
                            res,
                            rej,
                            Value::Undef,
                            then,
                            thenable,
                            &[res, rej],
                        )
                    }
                })
            }
            Job::Reaction {
                reaction,
                value,
                thrown,
                ok,
            } => {
                let outcome = if ok {
                    Ok(value.get())
                } else {
                    Err(value.get())
                };
                // A rejection goes on as thrown where it was first thrown.
                if let (Err(e), Some(t)) = (&outcome, thrown) {
                    self.thrown = Some(Box::new((*e, *t)));
                }
                self.run_reaction(reaction, outcome, inline)
            }
        }
    }

    fn run_reaction(
        &mut self,
        reaction: Reaction,
        outcome: Result<Value, Value>,
        inline: bool,
    ) -> Result<bool, Value> {
        let crate::vm::ReactionContext { reaction, env, .. } = reaction.split_context();
        if let Some(e) = env {
            work::remove(self, e);
        }
        match reaction {
            Reaction::Context(_) => unreachable!("a reaction has only one registration"),
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
            } => {
                let (handler, arg, ok) = match outcome {
                    Ok(v) => (on_ful.get(), v, true),
                    Err(e) => (on_rej.get(), e, false),
                };
                if self.is_callable(&handler) {
                    // A program's rejection handler receives the reason; a promise adopting another passes it on.
                    if !ok && !self.is_resolver(&handler) {
                        self.receive_host_failure(&arg);
                    }
                    let env = env.and_then(|id| match &self.heap[id as usize].kind {
                        Kind::HandlerEnv(e)
                            if crate::effects::handler_data(self, e.handler).async_settling
                                == Some(derived) =>
                        {
                            e.parent
                        }
                        _ => Some(id),
                    });
                    let d = Value::Obj(derived);
                    return self.job_call(inline, env, |vm| {
                        enter_settle(
                            vm,
                            Value::Undef,
                            THEN,
                            d,
                            Value::Undef,
                            Value::Undef,
                            handler,
                            Value::Undef,
                            &[arg],
                        )
                    });
                } else if ok {
                    self.resolve_reaction(derived, arg, env);
                } else {
                    self.reject(derived, arg);
                }
                Ok(false)
            }
            Reaction::Await(c) if inline => {
                let Some((mut saved, env)) = self.take_coroutine(c) else {
                    return Ok(false);
                };
                if saved.frame.is_none() {
                    self.coroutines[c as usize].saved = Some(saved);
                    return Ok(false);
                }
                let wake =
                    env.and_then(|e| crate::effects::restore_handler_env_on_wake(self, e, false));
                if let Some(f) = saved.frame.as_deref_mut() {
                    f.is_base = false;
                }
                let cleanup = crate::effects::abort::is_parked(&saved);
                let restored = self.restore_frame_as(&mut saved, false);
                if cleanup {
                    crate::effects::abort::wake(self, c);
                } else {
                    self.coroutines[c as usize].saved = Some(saved);
                }
                if !restored {
                    if let Some(rb) = wake {
                        crate::effects::rollback_handler_env_wake(self, rb);
                    }
                    return Ok(false);
                }
                let (val, mode) = match outcome {
                    Ok(v) => (v, 0.0),
                    Err(e) => (e, 1.0),
                };
                self.enter_native_with(
                    crate::native::NativeOp::Effects,
                    crate::effects::DELIVER,
                    Value::Undef,
                    Value::Undef,
                    &[val, Value::Num(mode)],
                )?;
                Ok(true)
            }
            Reaction::Await(c) => {
                let outer = std::mem::replace(&mut self.resumable_run, !inline);
                let r = self.resume_coroutine(c, outcome);
                self.resumable_run = outer;
                r.map(|_| false)
            }
            Reaction::Host(target, isolate) => {
                let value = match outcome {
                    Ok(v) | Err(v) => v,
                };
                let v = if isolate {
                    crate::relocate::delivery(self, target, value)?
                } else {
                    value
                };
                self.settle(target, if outcome.is_ok() { Ok(v) } else { Err(v) });
                Ok(false)
            }
            Reaction::Resolve(target) => {
                match outcome {
                    Ok(v) => self.resolve_reaction(target, v, env),
                    Err(e) => self.reject(target, e),
                }
                Ok(false)
            }
            Reaction::Comb { comb, index } => {
                self.combinator_step(comb, index as usize, outcome, env);
                Ok(false)
            }
            Reaction::Finally { cleanup, derived } => {
                let (failed, value) = match outcome {
                    Ok(v) => (0.0, v),
                    Err(e) => (1.0, e),
                };
                let d = Value::Obj(derived);
                self.job_call(inline, env, |vm| {
                    enter_settle(
                        vm,
                        Value::Undef,
                        FINALLY,
                        d,
                        Value::Num(failed),
                        value,
                        cleanup.get(),
                        Value::Undef,
                        &[],
                    )
                })
            }
            Reaction::Restore { derived, value, ok } => {
                match outcome {
                    Ok(_) if ok => self.resolve_reaction(derived, value.get(), env),
                    Ok(_) => self.reject(derived, value.get()),
                    Err(e) => self.reject(derived, e),
                }
                Ok(false)
            }
            Reaction::AwaitGen(g) if env.is_some() => {
                let wake =
                    env.and_then(|e| crate::effects::restore_handler_env_on_wake(self, e, !inline));
                if self
                    .enter_generator_at(g, crate::vm::Resume::Iter, false, false)
                    .is_none()
                {
                    if let Some(rb) = wake {
                        crate::effects::rollback_handler_env_wake(self, rb);
                    }
                    return Ok(false);
                }
                let (value, mode) = match outcome {
                    Ok(v) => (v, 0.0),
                    Err(e) => (e, 1.0),
                };
                self.enter_native_with(
                    crate::native::NativeOp::Effects,
                    crate::effects::DELIVER,
                    Value::Undef,
                    Value::Undef,
                    &[value, Value::Num(mode)],
                )?;
                self.entered = false;
                self.finish_job(inline, wake.is_some())
            }
            Reaction::AwaitGen(g) => {
                let outer = std::mem::replace(&mut self.resumable_run, !inline);
                let r = self.run_async_generator(g, REQ_NEXT, outcome, true);
                self.resumable_run = outer;
                r.map(|_| false)
            }
            Reaction::GenReturn(g) => {
                self.async_generator_finish(g, outcome);
                Ok(false)
            }
            Reaction::FromSync { made, done, close } => {
                match outcome {
                    Ok(v) => {
                        let r = self.iter_result(v, done);
                        self.resolve_promise(made, r);
                    }
                    Err(e) => {
                        if let Some(sync) = close {
                            let closed = self.iter_close(&Value::Obj(sync));
                            if self.fatal.is_some() {
                                closed?;
                            }
                        }
                        self.reject(made, e);
                    }
                }
                Ok(false)
            }
            Reaction::Cross(id) => {
                // Waiting for the next argument and retrying the call both
                // use the handlers and promise bindings of the original wait.
                let wake =
                    env.and_then(|e| crate::effects::restore_handler_env_on_wake(self, e, !inline));
                let result = crate::cross::advance(self, id, Some(outcome));
                if result.is_ok() && self.entered {
                    return self.finish_job(inline, wake.is_some());
                }
                if let Some(markers) = wake {
                    crate::effects::rollback_handler_env_wake(self, markers);
                }
                result.map(|()| false)
            }
            Reaction::Program => {
                if self.outcome.is_none() {
                    self.outcome = Some(outcome);
                }
                Ok(false)
            }
            #[cfg(feature = "labels")]
            Reaction::Relabel { target, set } => {
                let outcome = match outcome {
                    Ok(v) => Ok(self.relabel(v, set)),
                    Err(e) => Err(self.relabel(e, set)),
                };
                self.settle(target, outcome);
                Ok(false)
            }
        }
    }

    /// Passing on a fulfillment performs resolution again. An object may have
    /// gained a then method, whose job belongs to the registering handler.
    fn resolve_reaction(&mut self, promise: Id, v: Value, env: Option<Id>) {
        if !v.may_hold_obj() {
            return self.fulfill(promise, v);
        }
        let wake = env.and_then(|e| crate::effects::restore_handler_env_on_wake(self, e, false));
        self.resolve_promise(promise, v);
        if let Some(rb) = wake {
            crate::effects::rollback_handler_env_wake(self, rb);
        }
    }

    fn combinator_step(&mut self, comb: Id, index: usize, outcome: Res, env: Option<Id>) {
        let Kind::Combinator(c) = &mut self.heap[comb as usize].kind else {
            return;
        };
        // A forged state can duplicate a job or supply an out-of-range index.
        // Losers still take their scheduled turn but cannot resolve again.
        if c.decided || !c.valid_reaction(index) {
            return;
        }
        let promise = c.promise;
        let kind = c.kind;
        match (kind, outcome) {
            (CombKind::Race | CombKind::Any, Ok(v)) => {
                c.decided = true;
                return self.resolve_reaction(promise, v, env);
            }
            (CombKind::Race | CombKind::All, Err(e)) => {
                c.decided = true;
                return self.reject(promise, e);
            }
            _ => {}
        }
        // A reason allSettled or any keeps for the program is the program's own.
        if let Err(e) = outcome {
            self.receive_host_failure(&e);
        }
        let value = if kind == CombKind::AllSettled {
            let o = self.new_object();
            let (status, key, v) = match outcome {
                Ok(v) => ("fulfilled", self.names.value, v),
                Err(e) => ("rejected", self.names.reason, e),
            };
            let status = self.static_str(status);
            self.define(o, self.names.status, status);
            self.define(o, key, v);
            Value::Obj(o)
        } else {
            match outcome {
                Ok(v) | Err(v) => v,
            }
        };
        self.heap.mark_contained(value);
        let Kind::Combinator(c) = &mut self.heap[comb as usize].kind else {
            return;
        };
        c.values[index] = value;
        c.remaining -= 1;
        if c.remaining == 0 {
            c.decided = true;
            let values = std::mem::take(&mut c.values);
            self.complete_combination(promise, kind, values, env);
        }
    }

    pub(crate) fn complete_combination(
        &mut self,
        promise: Id,
        kind: CombKind,
        values: Vec<Value>,
        env: Option<Id>,
    ) {
        let arr = self.new_array_marked(values);
        if kind == CombKind::Any {
            let proto = self.realm.aggregate_error_proto;
            let e = self.make_error(proto, "All promises were rejected");
            if let Value::Obj(eid) = e {
                let errors = self.names.errors;
                self.define_hidden(eid, errors, arr);
            }
            self.reject(promise, e);
        } else {
            self.resolve_reaction(promise, arr, env);
        }
    }
}

/// Natives promises make at run time, which a snapshot names like the built-ins'.
pub fn snapshot_natives() -> [(&'static str, crate::vm::NativeFn); 2] {
    [
        ("resolver_resolve", resolver_resolve),
        ("resolver_reject", resolver_reject),
    ]
}

fn resolver_resolve(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Result<Value, Value> {
    if let Some(p) = vm.take_resolver(callee) {
        vm.resolve_promise(p, args.first().cloned().unwrap_or_default());
    }
    Ok(Value::Undef)
}

fn resolver_reject(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Result<Value, Value> {
    if let Some(p) = vm.take_resolver(callee) {
        // A new throw, where the promise was made.
        vm.thrown = None;
        vm.reject(p, args.first().cloned().unwrap_or_default());
    }
    Ok(Value::Undef)
}

// ---------- async generators ----------

impl Vm {
    /// Creates the async iterator prototypes. Runs while built-ins are set up.
    pub fn setup_async_iteration(&mut self) {
        let op = self.realm.object_proto;
        let aip = self.alloc(Obj::new(Some(op), Kind::Ordinary));
        let f = self.native_fn("[Symbol.asyncIterator]", 0, async_iter_self, Value::Undef);
        self.define_hidden(aip, SYM_ASYNC_ITERATOR, f);
        let agp = self.alloc(Obj::new(Some(aip), Kind::Ordinary));
        let fp = self.realm.function_proto;
        let agfp = self.alloc(Obj::new(Some(fp), Kind::Ordinary));
        self.realm.async_generator_function_proto = agfp;
        let ck = self.names.constructor;
        self.heap.edit(agp as usize, |o, shapes| {
            o.props.push_new(ck, Value::Obj(agfp), 0, shapes)
        });
        self.method(agp, "next", 1, async_gen_next);
        self.method(agp, "return", 1, async_gen_return);
        self.method(agp, "throw", 1, async_gen_throw);
        self.realm.async_generator_proto = agp;
        self.realm.async_from_sync_proto = self.alloc(Obj::new(Some(aip), Kind::Ordinary));
        self.realm.async_function_proto = self.alloc(Obj::new(Some(fp), Kind::Ordinary));
        // Each generator function's default `prototype`'s prototype, read-only as the reference's.
        let pk = self.names.prototype;
        let (gfp, gp) = (
            self.realm.generator_function_proto,
            self.realm.generator_proto,
        );
        self.heap.edit(gfp as usize, |o, shapes| {
            o.props.insert(pk, Value::Obj(gp), 0, shapes)
        });
        let (agfp, agp) = (
            self.realm.async_generator_function_proto,
            self.realm.async_generator_proto,
        );
        self.heap.edit(agfp as usize, |o, shapes| {
            o.props.insert(pk, Value::Obj(agp), 0, shapes)
        });
    }

    pub(crate) fn generator_request(&self, g: Id) -> Value {
        match &self.heap[g as usize].kind {
            Kind::AsyncGenerator(a) => a
                .queue
                .front()
                .map_or(Value::Undef, |r| Value::Obj(work::bound(self, r.promise))),
            _ => Value::Undef,
        }
    }

    fn async_gen(&mut self, g: Id) -> Option<&mut AsyncGen> {
        match &mut self.heap[g as usize].kind {
            Kind::AsyncGenerator(a) => Some(a),
            _ => None,
        }
    }

    /// AsyncGenerator.prototype.next/return/throw: queue the request with its promise, and run the body now if it
    /// waits for one. A request that arrives while the body runs is answered when the body reaches it.
    fn async_gen_request(&mut self, this: Value, kind: u8, v: Value) -> Res {
        let p = self.new_promise();
        let g = match this {
            Value::Obj(g) if self.is_async_generator(g) => g,
            _ => {
                let name = ["next", "throw", "return"][kind as usize];
                let e = self.type_error(&format!(
                    "AsyncGenerator.prototype.{name} called on incompatible receiver."
                ));
                self.reject(p, e);
                return Ok(Value::Obj(p));
            }
        };
        let Some(a) = self.async_gen(g) else {
            return Ok(Value::Obj(p));
        };
        let phase = a.phase;
        if kind == REQ_NEXT && phase == AsyncPhase::Completed {
            let r = self.iter_result(Value::Undef, true);
            self.resolve_promise(p, r);
            return Ok(Value::Obj(p));
        }
        if kind == REQ_THROW && matches!(phase, AsyncPhase::Start | AsyncPhase::Completed) {
            if let Some(a) = self.async_gen(g) {
                a.phase = AsyncPhase::Completed;
                a.state = GenState::Done;
            }
            self.reject(p, v);
            return Ok(Value::Obj(p));
        }
        if self.active_handlers != 0
            && let Some(head) = self.generator_request(g).as_obj()
        {
            // A sibling can enqueue on a shared iterator. A capture must
            // include both the producer and the caller to own this request.
            let producer = self.obj_world(head);
            let mut owner = self.heap.world;
            if let Some(worlds) = self.heap.worlds.as_ref() {
                while owner != 0 && !worlds.within(producer, owner) {
                    owner = worlds.parent_of(owner);
                }
                self.tag_obj(p, owner);
            }
        }
        let Some(a) = self.async_gen(g) else {
            return Ok(Value::Obj(p));
        };
        a.queue.push_back(AsyncRequest {
            ticket: p,
            kind,
            value: v,
            promise: p,
        });
        if kind == REQ_RETURN && matches!(phase, AsyncPhase::Start | AsyncPhase::Completed) {
            a.phase = AsyncPhase::AwaitingReturn;
            a.state = GenState::Done;
            self.await_return(g);
            return Ok(Value::Obj(p));
        }
        if !matches!(phase, AsyncPhase::Start | AsyncPhase::Yield) {
            return Ok(Value::Obj(p));
        }
        a.phase = AsyncPhase::Executing;
        if self.active_handlers != 0 && !self.rust_native {
            // Keep the request on the VM stack. Nesting a Rust run here would
            // put a native boundary between a perform and its handler.
            if let Some(wants) = self.enter_generator_at(g, crate::vm::Resume::Iter, false, true) {
                self.entered = true;
                if kind == REQ_NEXT {
                    if wants {
                        self.push(v);
                    }
                } else {
                    let frame = self.frames.last_mut().expect("entered generator");
                    let at = frame.yield_pc as usize;
                    if kind == REQ_RETURN
                        || matches!(
                            frame.func.code.get(at),
                            Some(crate::bytecode::Op::YieldStar(_))
                        )
                    {
                        frame.pc = at + if kind == REQ_RETURN { 1 } else { 2 };
                        self.push(v);
                    } else {
                        self.enter_native_with(
                            crate::native::NativeOp::Effects,
                            crate::effects::DELIVER,
                            Value::Undef,
                            Value::Undef,
                            &[v, Value::Num(1.0)],
                        )?;
                    }
                }
            }
        } else {
            self.run_async_generator(g, kind, Ok(v), false)?;
        }
        Ok(Value::Obj(p))
    }

    /// Answers the oldest request with an iterator result, or rejects it.
    fn complete_step(&mut self, g: Id, outcome: Result<Value, Value>, done: bool) {
        let Some(front) = self.async_gen(g).and_then(|a| a.queue.pop_front()) else {
            return;
        };
        if let Some(shared) = self.async_gen(g).and_then(|a| a.shared) {
            let live = self.async_gen(shared);
            if let Some(live) = live
                && live.queue.front().is_none_or(|r| r.ticket == front.ticket)
            {
                live.queue.pop_front();
                let next = live.queue.front().cloned();
                if done && next.is_none() {
                    live.phase = AsyncPhase::Completed;
                    live.state = GenState::Done;
                }
                if let Some(next) = next
                    && let Some(a) = self.async_gen(g)
                    && a.queue.is_empty()
                {
                    a.queue.push_back(next);
                }
            } else if let Some(a) = self.async_gen(g)
                && a.queue.is_empty()
            {
                // A sibling took the live head. We can still serve our private
                // requests, one of which might own the next live head. Never
                // publish a stale yield after losing the last request.
                a.shared = None;
            }
        }
        let p = if self.active_handlers != 0 {
            work::bound(self, front.promise)
        } else {
            front.promise
        };
        match outcome {
            Ok(v) => {
                let r = self.iter_result(v, done);
                self.resolve_promise(p, r);
            }
            Err(e) => self.reject(p, e),
        }
    }

    /// A `yield` answered the oldest request. Returns the next queued request to continue with, or suspends.
    pub fn async_generator_yielded(&mut self, g: Id, v: Value) -> Option<(u8, Value)> {
        self.complete_step(g, Ok(v), false);
        let a = self.async_gen(g)?;
        match a.queue.front() {
            Some(r) => Some((r.kind, r.value)),
            None => {
                a.phase = AsyncPhase::Yield;
                None
            }
        }
    }

    /// The body returned or threw: answer the oldest request with that, then the rest in order.
    pub fn async_generator_finish(&mut self, g: Id, outcome: Result<Value, Value>) {
        self.complete_step(g, outcome, true);
        self.drain_requests(g);
    }

    /// AsyncGeneratorDrainQueue: once the body has ended, answer the remaining requests in order.
    fn drain_requests(&mut self, g: Id) {
        loop {
            let Some(a) = self.async_gen(g) else { return };
            a.phase = AsyncPhase::Completed;
            let Some(front) = a.queue.front() else { return };
            let (kind, value) = (front.kind, front.value);
            if kind == REQ_RETURN {
                a.phase = AsyncPhase::AwaitingReturn;
                self.await_return(g);
                return;
            }
            let outcome = if kind == REQ_THROW {
                Err(value)
            } else {
                Ok(Value::Undef)
            };
            self.complete_step(g, outcome, true);
        }
    }

    /// AsyncGeneratorAwaitReturn: a `return(value)` on an ended or unstarted generator settles once `value` does.
    fn await_return(&mut self, g: Id) {
        let Some(v) = self
            .async_gen(g)
            .and_then(|a| a.queue.front().map(|r| r.value))
        else {
            return;
        };
        let p = self.promise_resolve(v);
        self.perform_then(p, Reaction::GenReturn(g));
    }
}

fn async_iter_self(_vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    Ok(this)
}

fn async_gen_next(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    request(vm, this, REQ_NEXT, args)
}

fn async_gen_return(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    request(vm, this, REQ_RETURN, args)
}

fn async_gen_throw(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    request(vm, this, REQ_THROW, args)
}

/// An async generator's request. The reference's native returns before the body runs, so a call from bytecode spends
/// its fifty first and the call costs nothing more.
fn request(vm: &mut Vm, this: Value, kind: u8, args: &[Value]) -> Res {
    let counted = vm.host.meter.counted;
    if counted {
        vm.fuel(NATIVE_FUEL);
    }
    let r = vm.async_gen_request(this, kind, args.first().copied().unwrap_or_default());
    if counted && r.is_ok() {
        vm.bytecode_builtin();
    }
    r
}

#[cfg(test)]
mod effect_queues {
    use super::*;
    use crate::effects::DelimitedScheduler;
    use crate::host::RunHost;
    use crate::strings::Strings;

    fn machine() -> Vm {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        vm.setup();
        vm
    }

    fn scheduler(vm: &mut Vm, prev: Option<Id>) -> Id {
        vm.alloc(Obj::new(
            None,
            Kind::DelimitedScheduler(Box::new(DelimitedScheduler {
                active: true,
                prev,
                ..Default::default()
            })),
        ))
    }

    fn queue(vm: &Vm, id: Option<Id>) -> &std::collections::VecDeque<Job> {
        match id {
            None => &vm.jobs,
            Some(i) => match &vm.heap[i as usize].kind {
                Kind::DelimitedScheduler(s) => &s.queue,
                _ => panic!("expected scheduler"),
            },
        }
    }

    fn pending(vm: &Vm, id: Id) -> &PromiseState {
        let Kind::Promise(p) = &vm.heap[id as usize].kind else {
            panic!("expected promise")
        };
        &p.reactions
    }

    #[test]
    fn compact_reactions_keep_registration_order_across_settlement_worlds() {
        for count in [0usize, 1, 2, 10_000] {
            let mut vm = machine();
            let a = scheduler(&mut vm, None);
            let b = scheduler(&mut vm, None);
            let owners = [None, Some(a), Some(b)];
            let mut expected: [Vec<Id>; 3] = Default::default();
            let p = vm.new_promise();
            for i in 0..count {
                let bucket = i % owners.len();
                vm.delimited = owners[bucket];
                let target = vm.new_promise();
                expected[bucket].push(target);
                vm.perform_then(p, Reaction::Resolve(target));
            }
            let state = pending(&vm, p);
            match count {
                0 => {
                    assert!(matches!(state, PromiseState::PendingNone));
                    assert_eq!(state.heap_bytes(), 0);
                }
                1 => {
                    assert!(
                        matches!(state, PromiseState::PendingOne(r) if matches!(**r, Reaction::Resolve(_)))
                    );
                    assert_eq!(state.heap_bytes(), std::mem::size_of::<Reaction>());
                }
                _ => assert!(matches!(state, PromiseState::PendingMany(_))),
            }
            assert_eq!(state.reactions().len(), count);
            for (i, r) in state.iter().enumerate() {
                assert_eq!(r.scheduler(), owners[i % 3]);
                assert_eq!(matches!(r, Reaction::Context(_)), i % 3 != 0);
            }
            // The registering queues are no longer the active one.
            let other = scheduler(&mut vm, None);
            vm.delimited = Some(other);
            vm.fulfill(p, Value::Num(17.0));
            assert!(queue(&vm, Some(other)).is_empty());
            for (id, targets) in owners.into_iter().zip(expected) {
                let actual: Vec<Id> = queue(&vm, id)
                    .iter()
                    .map(|job| {
                        let Job::Reaction {
                            reaction,
                            value,
                            ok: true,
                            ..
                        } = job
                        else {
                            panic!("expected fulfilled reaction")
                        };
                        assert_eq!(value.f(), 17.0);
                        let Reaction::Resolve(target) = reaction.inner() else {
                            panic!("expected resolve")
                        };
                        *target
                    })
                    .collect();
                assert_eq!(actual, targets);
            }
        }
    }

    #[test]
    fn already_settled_reactions_run_in_the_registering_queue() {
        let mut vm = machine();
        let p = vm.new_promise();
        vm.fulfill(p, Value::Num(7.0));
        let owner = scheduler(&mut vm, None);
        vm.delimited = Some(owner);
        vm.perform_then(p, Reaction::Program);
        assert_eq!(
            queue(&vm, Some(owner)).len(),
            1,
            "settled reaction lost its scheduler"
        );
        assert!(vm.jobs.is_empty());
    }

    #[test]
    fn closing_a_registration_queue_forwards_only_to_its_parent() {
        let mut vm = machine();
        let parent = scheduler(&mut vm, None);
        let child = scheduler(&mut vm, Some(parent));
        let sibling = scheduler(&mut vm, Some(parent));
        let p = vm.new_promise();
        vm.delimited = Some(child);
        vm.perform_then(p, Reaction::Program);
        let Kind::DelimitedScheduler(s) = &mut vm.heap[child as usize].kind else {
            unreachable!()
        };
        s.active = false;
        vm.delimited = Some(sibling);
        vm.fulfill(p, Value::Null);
        assert_eq!(queue(&vm, Some(parent)).len(), 1);
        assert!(queue(&vm, Some(child)).is_empty());
        assert!(queue(&vm, Some(sibling)).is_empty());
        assert!(vm.jobs.is_empty());
    }
}
