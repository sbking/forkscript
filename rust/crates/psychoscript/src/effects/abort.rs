//! Abort is a sequence of independent cleanups. Keeping the abandoned callers
//! off the stack is important: a return, or a clause that discards an inner
//! continuation, must never resume ordinary code in the caller.
use super::*;
use crate::vm::{Job, Reaction};
use work::Pending;

const STEPS: usize = 7;
const SCHEDULER: usize = 8;
const ASYNC_ROOT: usize = 9;
const CALLBACK: usize = 10;
pub(super) const SLOTS: usize = CALLBACK + 1;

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
        && matches!(slots[CALLBACK].get(), Value::Bool(_))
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
        let id = vm.alloc(Obj::new(None, Kind::HandlerEnv(Box::new(holder))));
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
                    // A private producer may still own the head of a shared
                    // queue. Leave live shots alone when aborting a template.
                    if !self.resumed
                        && let Kind::AsyncGenerator(a) = &vm.heap[g as usize].kind
                        && let Some(shared) = a.shared
                        && let Some(ticket) = a.queue.front().map(|r| r.ticket)
                        && let Kind::AsyncGenerator(live) = &mut vm.heap[shared as usize].kind
                        && live.queue.front().is_some_and(|r| r.ticket == ticket)
                    {
                        live.phase = AsyncPhase::Completed;
                        live.state = GenState::Done;
                        live.queue.clear();
                    }
                    match &mut vm.heap[g as usize].kind {
                        Kind::Generator(state) => *state = GenState::Done,
                        Kind::AsyncGenerator(a) => {
                            a.phase = AsyncPhase::Completed;
                            a.state = GenState::Done;
                            a.queue.clear();
                        }
                        _ => {}
                    }
                    p
                }
                _ => None,
            };
            self.follow(result);
            frames.push((f, env));
        }
        // park_range has already flattened stacks across generator boundaries.
        for (mut frame, scope) in frames.into_iter().rev() {
            let base = frame.base;
            let hbase = frame.hbase as usize;
            if !matches!(frame.kind, FrameKind::Native(..))
                && s.handlers[hbase..].iter().any(|h| h.is_finally())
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
                self.step(vm, scope, Some(step), None);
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
            Reaction::Await(_) => {
                if let Some(mut s) = frame {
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
            Value::Bool(false),
        ],
    )
}

/// Recreate just the nested operation handlers, without their abandoned
/// answer promises, queues or return/throw transformations.
fn install(vm: &mut Vm, id: Id) {
    let mut chain = Vec::new();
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
        let mut spec = handler_spec(vm, h.spec);
        spec.ret = Value::Undef;
        spec.throw = Value::Undef;
        h.spec = vm.alloc(Obj::new(None, Kind::HandlerSpec(Box::new(spec))));
        let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
        push_marker(vm, hid);
    }
}

fn advance(vm: &mut Vm, fr: Slots) -> Result<Step, Value> {
    if let Some(list) = fr.get(vm, STEPS).as_obj()
        && let Kind::Array(a) = &mut vm.heap[list as usize].kind
        && let Some(callback) = a.pop()
        && let Some(id) = a.pop().and_then(|s| s.obj())
    {
        let is_callback = callback != Slot::UNINIT;
        fr.set_slot(vm, CALLBACK, Slot::pack(Value::Bool(is_callback)));
        vm.frames.last_mut().expect("driver").pc = crate::native::RETURNED;
        vm.handlers_mut().push(Handler::new(
            crate::native::THREW as u32,
            SLOTS as u32,
            true,
        ));
        vm.delimited = fr.get(vm, SCHEDULER).as_obj();
        install(vm, id);
        let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind else {
            return Err(Value::Undef);
        };
        if let Some(mut s) = e.parked.take() {
            if let Some(f) = s.frame.as_mut()
                && f.func.is_async
            {
                let p = vm.new_promise();
                f.kind = FrameKind::Async(vm.new_coroutine(Some(p)));
            }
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
    let guards = fr.index(vm, AB_PHASE) != 0;
    vm.heap.world = fr.index(vm, AB_PARENT_WORLD) as u32;
    vm.delimited = fr.get(vm, AB_SAVED_DELIMITED).as_obj();
    match input {
        Input::Threw(e) => record(vm, fr, e),
        Input::Returned(r) | Input::Finished(r) if !guards => {
            let callback = matches!(fr.get(vm, CALLBACK), Value::Bool(true));
            if let Some(p) = vm.as_promise(&r.get()) {
                if callback || vm.is_pending(p) {
                    // Save the driver itself in the callbacks' data. A pause
                    // between steps is then an ordinary durable promise wait.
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
                if let Kind::Promise(d) = &vm.heap[p as usize].kind
                    && let PromiseState::Rejected(e) = d.reactions
                {
                    record(vm, fr, e.get());
                    crate::host::handled(vm, p);
                }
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
