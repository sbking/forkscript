//! Abort is a sequence of independent cleanups. Keeping the abandoned callers
//! off the stack is important: a return, or a clause that discards an inner
//! continuation, must never resume ordinary code in the caller.
use super::*;
use crate::vm::{Job, Reaction};
use work::Pending;

pub(crate) const STEPS: usize = 7;
const SCHEDULER: usize = 8;
const ASYNC_ROOT: usize = 9;
const DONE: usize = 10;
pub(super) const SLOTS: usize = DONE + 1;

// Slots on the boundary between a cleanup and the operation handlers it
// may perform to. A resumed cleanup can outlive its original driver.
const GENERATOR: usize = 0;
const SCOPE: usize = 1;
const STEP_DONE: usize = 2;
pub(super) const STEP_SLOTS: usize = STEP_DONE + 1;

/// A cleanup can perform to a handler outside the abort. The driver then
/// belongs to the captured stack. Its return world is a number, so copying
/// the object references in the stack alone would leave it in the old shot.
pub(crate) fn remap_parent(
    kind: FrameKind,
    stack: &mut [Slot],
    base: usize,
    map: impl FnOnce(u32) -> u32,
) {
    if matches!(
        kind,
        FrameKind::Native(NativeOp::Effects, ABORT_DRIVER | ABORT_BARRIER)
    ) && let Some(slot) = stack.get_mut(base + AB_PARENT_WORLD)
    {
        *slot = Slot::num(map(slot.f() as u32) as f64);
    }
}

fn completion(vm: &Vm, slot: Slot) -> bool {
    slot == Slot::UNDEF
        || matches!(
            slot.obj()
                .and_then(|id| vm.heap.get(id as usize))
                .map(|o| &o.kind),
            Some(Kind::Promise(_))
        )
}

pub(super) fn valid_step(vm: &Vm, slots: &[Slot]) -> bool {
    completion(vm, slots[STEP_DONE])
        && matches!(
            slots[SCOPE]
                .obj()
                .and_then(|id| vm.heap.get(id as usize))
                .map(|o| &o.kind),
            Some(Kind::HandlerEnv(_))
        )
}

pub(super) struct Root {
    pub chained: bool,
    pub resumed: bool,
}

pub(super) fn valid_driver(vm: &Vm, slots: &[Slot]) -> bool {
    let array = |slot: Slot| match slot.obj().and_then(|id| vm.heap.get(id as usize)) {
        Some(Obj {
            kind: Kind::Array(items),
            ..
        }) => Some(items),
        _ => None,
    };
    let Some(steps) = array(slots[STEPS]) else {
        return false;
    };
    steps.len().is_multiple_of(2)
        && steps.iter().step_by(2).all(|s| {
            matches!(
                s.obj()
                    .and_then(|id| vm.heap.get(id as usize))
                    .map(|o| &o.kind),
                Some(Kind::HandlerEnv(_))
            )
        })
        && array(slots[AB_GUARDS]).is_some()
        && matches!(slots[ASYNC_ROOT].get(), Value::Bool(_))
        && completion(vm, slots[DONE])
}

#[derive(Default)]
struct Plan {
    resumed: bool,
    steps: Vec<Value>,
    edges: FxHashMap<Id, Vec<Id>>,
    todo: Vec<Id>,
}

impl Plan {
    fn follow(&mut self, p: Option<Id>) {
        if let Some(p) = p
            && let Some(list) = self.edges.remove(&p)
        {
            self.todo.extend(list.into_iter().rev());
        }
    }

    fn step(
        &mut self,
        vm: &mut Vm,
        env: Id,
        frame: Option<Box<SavedFrame>>,
        callback: Option<Slot>,
    ) {
        self.steps.push(callback.map_or(Value::Uninit, Slot::get));
        let Kind::HandlerEnv(e) = &vm.heap[env as usize].kind else {
            return;
        };
        let holder = HandlerEnv {
            handler: e.handler,
            world: e.world,
            parent: e.parent,
            parked: frame,
            pending: None,
        };
        let world = holder.world;
        let id = vm.alloc(Obj::new(None, Kind::HandlerEnv(Box::new(holder))));
        vm.tag_obj(id, world);
        self.steps.push(Value::Obj(id));
    }

    fn stack(&mut self, vm: &mut Vm, s: &mut SavedFrame, mut env: Id) {
        let Some(mut first) = s.frame.take() else {
            return;
        };
        first.base = 0;
        first.hbase = 0;
        let mut frames = Vec::with_capacity(s.above.len() + 1);
        for f in std::iter::once(first).chain(s.above.drain(..)) {
            let mut generator = None;
            let result = match f.kind {
                FrameKind::Native(NativeOp::Effects, HANDLE) if f.yield_pc != NO_YIELD => {
                    let handler = f.yield_pc;
                    let h = handler_data(vm, handler);
                    env = vm.alloc(Obj::new(
                        None,
                        Kind::HandlerEnv(Box::new(HandlerEnv {
                            handler,
                            world: h.world,
                            parent: Some(env),
                            ..Default::default()
                        })),
                    ));
                    h.async_settling
                }
                FrameKind::Native(NativeOp::Settle, _) => s
                    .stack
                    .get(f.base + 3)
                    .and_then(|v| v.obj())
                    .and_then(|id| {
                        if matches!(vm.heap[id as usize].kind, Kind::Promise(_)) {
                            return Some(id);
                        }
                        let state = vm.native_data(id).as_obj()?;
                        match vm.heap[state as usize].kind {
                            Kind::Resolvers { promise, .. } => Some(promise),
                            _ => None,
                        }
                    }),
                FrameKind::Async(c) => {
                    let p = vm.coroutines[c as usize].promise;
                    vm.free_coroutine(c);
                    p
                }
                FrameKind::Generator(g, _) => {
                    let p = vm.generator_request(g).as_obj();
                    // A private producer may own the head of a shared queue.
                    // Leave requests already taken by a live shot alone.
                    generator = match &vm.heap[g as usize].kind {
                        Kind::AsyncGenerator(a) if a.shared.is_some() => a.shared.filter(|&shared| {
                            !self.resumed && matches!(&vm.heap[shared as usize].kind,
                                Kind::AsyncGenerator(live) if live.queue.front().is_some_and(|r| a.queue.front().is_some_and(|own| own.ticket == r.ticket)))
                        }),
                        _ => Some(g),
                    };
                    if let Some(id) = generator {
                        match &mut vm.heap[id as usize].kind {
                            Kind::Generator(state) => *state = GenState::Running(blank_saved()),
                            Kind::AsyncGenerator(a) => {
                                a.phase = AsyncPhase::Executing;
                                a.state = GenState::Running(blank_saved());
                            }
                            _ => {}
                        }
                    }
                    p
                }
                _ => None,
            };
            self.follow(result);
            frames.push((f, env, generator));
        }
        // park_range has already flattened stacks across generator boundaries.
        for (mut frame, scope, generator) in frames.into_iter().rev() {
            let base = frame.base;
            let hbase = frame.hbase as usize;
            if !matches!(frame.kind, FrameKind::Native(..))
                && (generator.is_some() || s.handlers[hbase..].iter().any(|h| h.is_finally()))
            {
                let mut step = empty_saved();
                step.stack = s.stack.split_off(base);
                step.handlers = s.handlers.split_off(hbase);
                // Only handlers installed by the cleanup itself may catch errors.
                step.handlers.retain(|h| h.is_finally());
                frame.base = 2;
                frame.hbase = 0;
                frame.kind = FrameKind::Normal;
                frame.is_base = false;
                frame.yield_pc = NO_YIELD;
                step.frame = Some(frame);
                self.step(
                    vm,
                    scope,
                    Some(step),
                    generator.map(|g| Slot::pack(Value::Obj(g))),
                );
            } else {
                s.stack.truncate(base);
                s.handlers.truncate(hbase);
            }
        }
    }

    fn job(&mut self, vm: &mut Vm, id: Id) {
        let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind else {
            return;
        };
        let Some(pending) = e.pending.take() else {
            return;
        };
        let frame = e.parked.take();
        let Some(r) = pending.reaction() else {
            if let Pending::Ready(_, _, Job::Thenable { promise, .. }) = *pending {
                self.follow(Some(promise));
            }
            return;
        };
        let result = match *r.inner() {
            Reaction::Await(c) => {
                if let Some(mut s) = frame {
                    if is_parked(&s) {
                        vm.free_coroutine(c);
                    }
                    self.stack(vm, &mut s, id);
                }
                None
            }
            Reaction::Finally { cleanup, derived } => {
                self.step(vm, id, None, Some(cleanup));
                Some(derived)
            }
            Reaction::Comb { comb, .. } => match &vm.heap[comb as usize].kind {
                Kind::Combinator(c) => Some(c.promise),
                _ => None,
            },
            Reaction::AwaitGen(g) => {
                if let Kind::AsyncGenerator(a) = &mut vm.heap[g as usize].kind
                    && let GenState::Suspended(mut s) =
                        std::mem::replace(&mut a.state, GenState::Done)
                {
                    self.stack(vm, &mut s, id);
                }
                None
            }
            Reaction::GenReturn(g) => vm.generator_request(g).as_obj(),
            Reaction::Cross(id) => crate::cross::wait_result(vm, id),
            Reaction::Then { derived, .. }
            | Reaction::Restore { derived, .. }
            | Reaction::Resolve(derived)
            | Reaction::FromSync { made: derived, .. } => Some(derived),
            #[cfg(feature = "labels")]
            Reaction::Relabel { target, .. } => Some(target),
            _ => None,
        };
        self.follow(result);
    }
}

pub(super) fn begin(
    vm: &mut Vm,
    mut saved: Box<SavedFrame>,
    h: HandlerData,
    guards: Vec<Id>,
    scheduler: Option<Id>,
    reason: Value,
    root: Root,
) -> Res {
    // With no pending registrations, guards, generators or finally blocks,
    // discarding the frames only needs to release their coroutine records.
    if h.work.is_none()
        && guards.is_empty()
        && saved.splits.is_empty()
        && !saved.handlers.iter().any(|h| h.is_finally())
    {
        for frame in saved.frame.iter().chain(&saved.above) {
            if let FrameKind::Async(c) = frame.kind {
                vm.free_coroutine(c);
            }
        }
        return Ok(Value::Undef);
    }
    let async_root = root.chained
        || saved
            .frame
            .as_ref()
            .is_some_and(|f| matches!(f.kind, FrameKind::Async(_)));
    let mut plan = Plan {
        resumed: root.resumed,
        ..Plan::default()
    };
    let entries = h
        .work
        .map(|index| work::entries(vm, index))
        .unwrap_or_default();
    for &(leaf, source) in &entries {
        let Kind::HandlerEnv(e) = &vm.heap[leaf as usize].kind else {
            continue;
        };
        // A cleanup may still await a call that has already started.
        if let Some(r) = e.pending.as_deref().and_then(Pending::reaction)
            && matches!(r.inner(), Reaction::Host(..))
            && let Some(p) = source
        {
            work::reattach(vm, p, r.inner().clone())?;
            continue;
        }
        let from = match e.pending.as_deref() {
            Some(Pending::Waiting(_)) => source,
            Some(Pending::Ready(_, _, Job::Thenable { thenable, .. })) => thenable.obj(),
            _ => None,
        };
        if let Some(p) = from {
            plan.edges.entry(p).or_default().push(leaf);
        }
    }
    let world = h.world;
    let root = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
    let env = vm.alloc(Obj::new(
        None,
        Kind::HandlerEnv(Box::new(HandlerEnv {
            handler: root,
            world,
            ..Default::default()
        })),
    ));
    plan.stack(vm, &mut saved, env);
    // Consume each registration once. Following promise edges first also
    // handles joins and cycles without recursing on the Rust stack.
    let mut rest = entries.into_iter();
    while let Some(id) = plan.todo.pop().or_else(|| rest.next().map(|(id, _)| id)) {
        plan.job(vm, id);
    }
    if plan.steps.is_empty() && guards.is_empty() {
        return Ok(Value::Undef);
    }
    plan.steps.reverse();
    let steps = vm.new_array(plan.steps);
    let guards = vm.new_array(guards.into_iter().map(Value::Obj).collect());
    vm.enter_native_with(
        NativeOp::Effects,
        ABORT_DRIVER,
        Value::Undef,
        Value::Undef,
        &[
            Value::Num(vm.heap.world as f64),
            guards,
            reason,
            Value::Num(0.),
            Value::Num(0.),
            Value::Uninit,
            vm.delimited.map_or(Value::Undef, Value::Obj),
            steps,
            scheduler.map_or(Value::Undef, Value::Obj),
            Value::Bool(async_root),
            Value::Undef,
        ],
    )
}

/// Recreate just the nested operation handlers, without their abandoned
/// answer promises, queues or return/throw transformations.
fn install(vm: &mut Vm, id: Id) -> Option<Id> {
    let mut chain = Vec::new();
    let mut installed = None;
    let mut env = Some(id);
    while let Some(id) = env {
        let Kind::HandlerEnv(e) = &vm.heap[id as usize].kind else {
            break;
        };
        chain.push(handler_data(vm, e.handler));
        env = e.parent;
    }
    for (i, mut h) in chain.into_iter().rev().enumerate() {
        let parent = vm.heap.world;
        vm.heap.world = h.world;
        if i == 0 && h.aliases.is_none() {
            continue;
        }
        h.parent = parent;
        h.saved_delimited = vm.delimited;
        h.flags = if i == 0 {
            H_OPS_OFF
        } else {
            h.flags & H_OPS_OFF
        };
        h.work = None;
        h.async_settling = None;
        let mut spec = handler_spec(vm, h.spec)?.clone();
        spec.ret = Value::Undef;
        spec.throw = Value::Undef;
        h.spec = vm.alloc(Obj::new(None, Kind::HandlerSpec(Box::new(spec))));
        let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
        push_marker(vm, hid);
        installed = Some(hid);
    }
    installed
}

fn advance(vm: &mut Vm, fr: Slots) -> Result<Step, Value> {
    if let Some(list) = fr.get(vm, STEPS).as_obj()
        && let Kind::Array(a) = &mut vm.heap[list as usize].kind
        && let Some(callback) = a.pop()
        && let Some(id) = a.pop().and_then(|s| s.obj())
    {
        vm.frames.last_mut().expect("driver").pc = crate::native::RETURNED;
        vm.handlers_mut().push(Handler::new(
            crate::native::THREW as u32,
            SLOTS as u32,
            true,
        ));
        vm.delimited = fr.get(vm, SCHEDULER).as_obj();
        let installed = install(vm, id);
        let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind else {
            return Err(Value::Undef);
        };
        if let Some(mut s) = e.parked.take() {
            // The step only needs its current scope when waking from await.
            // Keeping the abandoned chain here would also capture its stale
            // answer promises if the cleanup itself performs.
            if let Some(handler) = installed {
                e.handler = handler;
                e.parent = None;
            }
            vm.enter_native_with(
                NativeOp::Effects,
                ABORT_STEP,
                Value::Undef,
                Value::Undef,
                &[callback.get(), Value::Obj(id), Value::Undef],
            )?;
            vm.frames.last_mut().expect("step").pc = crate::native::RETURNED;
            vm.handlers_mut().push(Handler::new(
                crate::native::THREW as u32,
                STEP_SLOTS as u32,
                true,
            ));
            vm.restore_frame_as(&mut s, false);
            vm.enter_native_with(
                NativeOp::Effects,
                DELIVER,
                Value::Undef,
                Value::Undef,
                &[Value::Undef, Value::Num(2.)],
            )?;
        } else {
            vm.enter_native_with(
                NativeOp::Effects,
                ABORT_CALLBACK,
                Value::Undef,
                Value::Undef,
                &[callback.get()],
            )?;
        }
        vm.entered = false;
        return Ok(Step::Pushed);
    }
    fr.set_index(vm, AB_PHASE, 1);
    run_next_abort_guard(vm, fr)
}

fn record(vm: &mut Vm, fr: Slots, e: Value) {
    if !vm.is_abort(e) && matches!(fr.get(vm, AB_ERR), Value::Uninit) {
        fr.set_slot(vm, AB_ERR, Slot::pack(e));
    }
}

pub(super) fn drive(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let done = fr.get(vm, DONE).as_obj();
    let result = drive_inner(vm, fr, input);
    finish(vm, done, result)
}

fn drive_inner(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let guards = fr.index(vm, AB_PHASE) != 0;
    vm.heap.world = fr.index(vm, AB_PARENT_WORLD) as u32;
    vm.delimited = fr.get(vm, AB_SAVED_DELIMITED).as_obj();
    match input {
        Input::Threw(e) => record(vm, fr, e),
        Input::Returned(r) | Input::Finished(r) if !guards => {
            if let Some(p) = vm.as_promise(&r.get()) {
                // A callback or an inner clause returned a promise. Even an
                // already settled one resumes the driver on the next turn.
                let data = vm.new_array((0..SLOTS).map(|i| fr.get(vm, i)).collect());
                let on_ful = Slot::pack(vm.native_fn("", 1, next, data));
                let on_rej = Slot::pack(vm.native_fn("", 1, failed, data));
                let derived = vm.new_promise();
                vm.perform_then(
                    p,
                    Reaction::Then {
                        on_ful,
                        on_rej,
                        derived,
                    },
                );
                return Ok(Step::Done(Value::Obj(derived)));
            }
        }
        _ => {}
    }
    match advance(vm, fr) {
        Err(e) if matches!(fr.get(vm, ASYNC_ROOT), Value::Bool(true)) => {
            let p = vm.new_promise();
            vm.reject(p, e);
            Ok(Step::Done(Value::Obj(p)))
        }
        r => r,
    }
}

fn restart(vm: &mut Vm, callee: Id, err: Option<Value>) -> Res {
    let Some(id) = vm.native_data(callee).as_obj() else {
        return Err(Value::Undef);
    };
    let Kind::Array(a) = &vm.heap[id as usize].kind else {
        return Err(Value::Undef);
    };
    if a.len() != SLOTS {
        return Err(Value::Undef);
    }
    let mut values: Vec<_> = a.iter().map(|s| s.get()).collect();
    values[AB_PARENT_WORLD] = Value::Num(vm.heap.world as f64);
    values[AB_SAVED_DELIMITED] = vm.delimited.map_or(Value::Undef, Value::Obj);
    values[ASYNC_ROOT] = Value::Bool(false);
    values[DONE] = Value::Undef;
    if let Some(e) = err
        && !vm.is_abort(e)
        && matches!(values[AB_ERR], Value::Uninit)
    {
        values[AB_ERR] = e;
    }
    vm.enter_native_with(
        NativeOp::Effects,
        ABORT_DRIVER,
        Value::Obj(callee),
        Value::Undef,
        &values,
    )
}

pub(super) fn next(vm: &mut Vm, _: Value, _: &[Value], callee: Id) -> Res {
    restart(vm, callee, None)
}
pub(super) fn failed(vm: &mut Vm, _: Value, args: &[Value], callee: Id) -> Res {
    restart(vm, callee, Some(arg(args, 0)))
}

// The generator remains executing inside its own finally. Its caller can
// close or advance it only after the cleanup (including any awaits) ends.
pub(super) fn finish_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    if let Some(g) = fr.slot(vm, GENERATOR).obj() {
        match &mut vm.heap[g as usize].kind {
            Kind::Generator(state) => *state = GenState::Done,
            Kind::AsyncGenerator(a) => {
                a.phase = AsyncPhase::Completed;
                a.state = GenState::Done;
                a.queue.clear();
            }
            _ => {}
        }
    }
    let result = match input {
        Input::Threw(e) if !vm.is_abort(e) => Err(e),
        _ => Ok(Step::Done(Value::Undef)),
    };
    finish(vm, fr.slot(vm, STEP_DONE).obj(), result)
}

fn finish(vm: &mut Vm, done: Option<Id>, result: Result<Step, Value>) -> Result<Step, Value> {
    let Some(p) = done else { return result };
    match result {
        Ok(Step::Done(v)) => vm.resolve_promise(p, v),
        Err(e) => vm.reject(p, e),
        other => return other,
    }
    Ok(Step::Done(Value::Obj(p)))
}

pub(crate) fn is_parked(s: &SavedFrame) -> bool {
    s.frame.as_ref().is_some_and(|f| {
        matches!(
            f.kind,
            FrameKind::Native(NativeOp::Effects, ABORT_DRIVER | ABORT_STEP)
        )
    })
}

pub(crate) fn in_step(vm: &Vm, fi: usize) -> bool {
    fi > 0 && vm.frames[fi - 1].kind == FrameKind::Native(NativeOp::Effects, ABORT_STEP)
}

/// An await in a finally parks the cleanup loop itself. Resuming a separate
/// promise chain for each step would let other jobs run between a cleanup
/// finishing and its caller's finally starting.
pub(crate) fn suspend(vm: &mut Vm, fi: usize, pc: usize, value: Value) -> Option<Value> {
    let step = fi - 1;
    let mut root = step;
    while root > 0 && vm.frames[root - 1].kind == FrameKind::Native(NativeOp::Effects, HANDLE) {
        root -= 1;
    }
    let (root, slot) = if root > 0
        && vm.frames[root - 1].kind == FrameKind::Native(NativeOp::Effects, ABORT_DRIVER)
    {
        (root - 1, DONE)
    } else {
        (step, STEP_DONE)
    };
    let base = vm.frames[root].base;
    let source = vm.promise_resolve(value);
    let done = vm.stack[base + slot].obj().unwrap_or_else(|| {
        let p = vm.new_promise();
        vm.stack[base + slot] = Slot::pack(Value::Obj(p));
        p
    });
    let env = capture_handler_env(vm, root);
    if slot == DONE {
        vm.heap.world = vm.stack[base + AB_PARENT_WORLD].f() as u32;
        vm.delimited = vm.stack[base + AB_SAVED_DELIMITED].obj();
    }
    vm.frames[fi].pc = pc;
    let (saved, is_base) = vm.park_range(root, None);
    let c = vm.new_coroutine(Some(done));
    vm.coroutines[c as usize].saved = Some(saved);
    vm.coroutines[c as usize].handler_env = env;
    vm.register_reaction(source, Reaction::Await(c), env);
    if is_base {
        return Some(Value::Obj(done));
    }
    vm.push(Value::Obj(done));
    None
}

pub(crate) fn wake(vm: &mut Vm, c: u32) {
    // This record represents only the wait. Completion belongs to the
    // driver (or the standalone step), including across subsequent awaits.
    vm.free_coroutine(c);
    let Some(index) = vm.frames.len().checked_sub(2) else {
        return;
    };
    let step = &vm.frames[index];
    if step.kind == FrameKind::Native(NativeOp::Effects, ABORT_STEP)
        && let Some(id) = vm.stack[step.base + SCOPE].obj()
        && let Kind::HandlerEnv(e) = &vm.heap[id as usize].kind
    {
        vm.heap.world = e.world;
    }
}
