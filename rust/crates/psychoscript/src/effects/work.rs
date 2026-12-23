//! A registration belongs to the handler that installed it, even on a promise
//! from outside the handler. Each enclosing marker indexes the leaf environment
//! in insertion order. The index is a private heap map, so an unreachable scope
//! and its outstanding waits can be collected together.
use super::*;
use crate::vm::{Job, Reaction};
use rustc_hash::FxHashSet;

#[derive(Clone)]
pub(crate) enum Pending {
    Waiting(Reaction),
    Ready(Option<Id>, usize, Job),
    Task(Id, Id),
}

impl Pending {
    fn inner_mut(&mut self) -> Option<&mut Reaction> {
        let r = match self {
            Self::Waiting(r) | Self::Ready(_, _, Job::Reaction { reaction: r, .. }) => r,
            _ => return None,
        };
        Some(match r {
            Reaction::Context(c) => &mut c.reaction,
            _ => r,
        })
    }

    pub(crate) fn reaction(&self) -> Option<&Reaction> {
        match self {
            Self::Waiting(r) | Self::Ready(_, _, Job::Reaction { reaction: r, .. }) => Some(r),
            _ => None,
        }
    }
}

pub(crate) fn environment(job: &Job) -> Option<Id> {
    match job {
        Job::Reaction { reaction, .. } => reaction.environment(),
        Job::Thenable { env, .. } => *env,
    }
}

fn table(vm: &mut Vm, world: u32) -> Id {
    let id = vm.alloc(Obj::new(None, Kind::Map(Box::default())));
    vm.tag_obj(id, world);
    id
}

pub(super) fn ensure_scope(vm: &mut Vm, hid: Id) {
    let h = handler_data(vm, hid);
    if h.work.is_some() {
        return;
    }
    let index = table(vm, h.world);
    let outer = h.async_settling.unwrap_or_else(|| {
        let prev = std::mem::replace(&mut vm.heap.world, h.parent);
        let p = vm.new_promise();
        vm.heap.world = prev;
        p
    });
    if let Kind::Handler(h) = &mut vm.heap[hid as usize].kind {
        h.work = Some(index);
        h.async_settling = Some(outer);
    }
}

pub(crate) fn register(vm: &mut Vm, leaf: Id, source: Option<Id>) {
    update(
        vm,
        leaf,
        Some(leaf),
        Some(source.map_or(Value::Undef, Value::Obj)),
    );
}

pub(crate) fn remove(vm: &mut Vm, leaf: Id) {
    update(vm, leaf, Some(leaf), None);
}

fn update(vm: &mut Vm, leaf: Id, mut env: Option<Id>, value: Option<Value>) {
    while let Some(id) = env {
        let Kind::HandlerEnv(e) = &vm.heap[id as usize].kind else {
            break;
        };
        env = e.parent;
        if let Kind::Handler(h) = &vm.heap[e.handler as usize].kind
            && let Some(index) = h.work
            && let Kind::Map(m) = &mut vm.heap[index as usize].kind
        {
            if let Some(v) = value {
                let before = m.live;
                m.set(MapKey::Obj(leaf), Value::Obj(leaf), v);
                if m.live != before {
                    vm.charge_heap(crate::heap::ENTRY_BYTES);
                }
            } else {
                m.delete(MapKey::Obj(leaf));
            }
        }
    }
}

pub(super) fn entries(vm: &Vm, index: Id) -> Vec<(Id, Option<Id>)> {
    match &vm.heap[index as usize].kind {
        Kind::Map(m) => m
            .iter()
            .filter_map(|(k, v)| Some((k.as_obj()?, v.as_obj())))
            .collect(),
        _ => Vec::new(),
    }
}

fn task_env(vm: &Vm, task: Slot) -> Option<Id> {
    let Kind::Array(a) = &vm.heap[task.obj()? as usize].kind else {
        return None;
    };
    a.get(2)?.obj()
}

fn queue(vm: &mut Vm, sched: Option<Id>) -> &mut VecDeque<Job> {
    if let Some(id) = sched
        && let Kind::DelimitedScheduler(d) = &mut vm.heap[id as usize].kind
    {
        return &mut d.queue;
    }
    &mut vm.jobs
}

fn detach_queue(vm: &mut Vm, sched: Option<Id>, owned: &FxHashSet<Id>) {
    let mut jobs = std::mem::take(queue(vm, sched));
    let mut position = 0;
    jobs.retain_mut(|job| {
        let Some(id) = environment(job).filter(|id| owned.contains(id)) else {
            return true;
        };
        if let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind {
            e.pending = Some(Box::new(Pending::Ready(sched, position, job.clone())));
            position += 1;
        }
        false
    });
    *queue(vm, sched) = jobs;
    if let Some(sched) = sched {
        let key = vm.atoms.intern_static("tasks");
        if let Some(id) = vm.get_obj(sched, key).as_obj()
            && let Kind::Array(a) = &mut vm.heap[id as usize].kind
        {
            let mut tasks = std::mem::take(a);
            tasks.retain(|&task| {
                let Some(env) = task_env(vm, task).filter(|id| owned.contains(id)) else {
                    return true;
                };
                if let Kind::HandlerEnv(e) = &mut vm.heap[env as usize].kind {
                    e.pending = Some(Box::new(Pending::Task(id, task.obj().unwrap())));
                }
                false
            });
            if let Kind::Array(a) = &mut vm.heap[id as usize].kind {
                *a = tasks;
            }
        }
    }
}

/// Partition each source once, regardless of the number of waiters on it.
pub(super) fn detach(vm: &mut Vm, h: &HandlerData) -> Vec<(u32, Id)> {
    let Some(index) = h.work else { return vec![] };
    let list = entries(vm, index);
    if list.is_empty() {
        return vec![];
    }
    let owned: FxHashSet<_> = list.iter().map(|&(id, _)| id).collect();
    detach_queue(vm, None, &owned);
    let mut queue = vm.delimited;
    while let Some(id) = queue {
        detach_queue(vm, queue, &owned);
        let Kind::DelimitedScheduler(d) = &vm.heap[id as usize].kind else {
            break;
        };
        queue = d.prev;
    }
    let isolate = handler_spec(vm, h.spec).flags & ISOLATE != 0;
    let mut sources = FxHashSet::default();
    let mut asyncs = Vec::new();
    for (leaf, source) in list {
        if let Some(p) = source
            && sources.insert(p)
            && let Kind::Promise(d) = &mut vm.heap[p as usize].kind
            && d.reactions.has_reactions()
        {
            let old = std::mem::replace(&mut d.reactions, PromiseState::PendingNone);
            let mut live = PromiseState::PendingNone;
            for r in old.iter() {
                if let Some(id) = r.environment().filter(|id| owned.contains(id))
                    && let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind
                {
                    e.pending = Some(Box::new(Pending::Waiting(r.clone())));
                } else {
                    live.push(r.clone());
                }
            }
            if let Kind::Promise(d) = &mut vm.heap[p as usize].kind {
                d.reactions = live;
            }
        }
        let mut cur = Some(leaf);
        while let Some(id) = cur {
            let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind else {
                break;
            };
            cur = e.parent;
            if e.world == h.world {
                e.parent = None;
                update(vm, leaf, cur, None);
                break;
            }
        }
        let Kind::HandlerEnv(e) = &mut vm.heap[leaf as usize].kind else {
            continue;
        };
        // The host may already have settled while its delivery is still queued.
        match e.pending.as_deref_mut().and_then(Pending::inner_mut) {
            Some(Reaction::Host(_, private)) => {
                *private |= isolate;
                continue;
            }
            Some(Reaction::AwaitGen(g) | Reaction::GenReturn(g)) => {
                let g = *g;
                let id = capture_generator(vm, g, h);
                if let Kind::HandlerEnv(e) = &mut vm.heap[leaf as usize].kind
                    && let Some(Reaction::AwaitGen(g) | Reaction::GenReturn(g)) =
                        e.pending.as_deref_mut().and_then(Pending::inner_mut)
                {
                    *g = id;
                }
                continue;
            }
            _ => {}
        }
        if let Some(Reaction::Await(c)) = e
            .pending
            .as_deref()
            .and_then(Pending::reaction)
            .map(Reaction::inner)
        {
            let c = *c;
            if let Some(p) = vm.coroutines[c as usize].promise
                && let Some((saved, _)) = vm.take_coroutine(c)
            {
                vm.unbuild_slots(&saved.stack);
                asyncs.push((c, p));
                if let Kind::HandlerEnv(e) = &mut vm.heap[leaf as usize].kind {
                    e.parked = Some(saved);
                }
            }
        }
    }
    asyncs
}

/// A host subscriber just transfers an already adopted result. Replaying that
/// transfer as a job would put the subscriber's observers one turn too late.
pub(super) fn reattach(vm: &mut Vm, source: Id, reaction: Reaction) -> Result<(), Value> {
    if matches!(reaction.inner(), Reaction::Host(..))
        && let Kind::Promise(d) = &vm.heap[source as usize].kind
        && let PromiseState::Fulfilled(value) | PromiseState::Rejected(value) = d.reactions
    {
        let job = Job::Reaction {
            reaction,
            value,
            thrown: d.thrown.clone(),
            ok: matches!(d.reactions, PromiseState::Fulfilled(_)),
        };
        let thrown = vm.thrown.take();
        let result = vm.run_job(job);
        vm.thrown = thrown;
        return result;
    }
    vm.attach(source, reaction);
    Ok(())
}

pub(super) fn resume(vm: &mut Vm, h: &HandlerData) -> Result<(), Value> {
    let Some(index) = h.work else { return Ok(()) };
    let mut ready = Vec::new();
    let mut waiting = Vec::new();
    for (leaf, source) in entries(vm, index) {
        let Kind::HandlerEnv(e) = &mut vm.heap[leaf as usize].kind else {
            continue;
        };
        let Some(pending) = e.pending.take() else {
            continue;
        };
        if let Some(mut saved) = e.parked.take()
            && let Some(Reaction::Await(c)) = pending.reaction().map(Reaction::inner)
        {
            crate::cross::rebind_wait(&mut saved, *c);
            let co = &mut vm.coroutines[*c as usize];
            co.saved = Some(saved);
            co.handler_env = Some(leaf);
        }
        if let Some(Reaction::AwaitGen(g) | Reaction::GenReturn(g)) =
            pending.reaction().map(Reaction::inner)
        {
            restart_generator(vm, *g);
        }
        if vm.active_handlers != 0 {
            let parent = capture_handler_env(vm, vm.frames.len());
            let mut cur = Some(leaf);
            while let Some(id) = cur {
                let Kind::HandlerEnv(e) = &mut vm.heap[id as usize].kind else {
                    break;
                };
                cur = e.parent;
                if e.world == h.world {
                    e.parent = parent;
                    update(
                        vm,
                        leaf,
                        parent,
                        Some(source.map_or(Value::Undef, Value::Obj)),
                    );
                    break;
                }
            }
        }
        match *pending {
            Pending::Waiting(r) => {
                if let Some(p) = source {
                    waiting.push((p, r));
                }
            }
            Pending::Ready(sched, pos, job) => ready.push((pos, sched, job)),
            Pending::Task(tasks, task) => {
                if let Kind::Array(a) = &mut vm.heap[tasks as usize].kind {
                    a.push(Slot::pack(Value::Obj(task)));
                }
            }
        }
    }
    ready.sort_by_key(|j| j.0);
    for (_, sched, job) in ready {
        vm.enqueue_job(job, sched);
    }
    for (p, r) in waiting {
        reattach(vm, p, r)?;
    }
    Ok(())
}

/// A sibling can wake with a marker saved before this resolver was created.
/// All markers share the spec. This hint only enables a search, so it is
/// safe for it to stay set across shots that never expose a resolver.
pub(crate) fn note_resolvers(vm: &mut Vm) {
    for f in &vm.frames {
        if f.kind == FrameKind::Native(NativeOp::Effects, HANDLE)
            && f.yield_pc != NO_YIELD
            && let Kind::Handler(h) = &vm.heap[f.yield_pc as usize].kind
        {
            let id = h.spec;
            if let Kind::HandlerSpec(spec) = &mut vm.heap[id as usize].kind {
                spec.flags |= HAS_RESOLVERS;
            }
        }
    }
}

/// A shared object can still hold the original handle after an enclosing
/// resume copied the promise. Keep that binding with the computation that
/// now owns the completion, even if it resumes elsewhere.
pub(super) fn capture_bindings(vm: &mut Vm, hid: Id, fi: usize) {
    let h = handler_data(vm, hid);
    let mut additions = Vec::new();
    let owned = |p| {
        vm.heap
            .worlds
            .as_ref()
            .is_some_and(|w| w.within(vm.obj_world(p), h.world))
    };
    for f in vm.frames[..fi].iter().rev() {
        if f.kind == FrameKind::Native(NativeOp::Effects, HANDLE)
            && f.yield_pc != NO_YIELD
            && let Kind::Handler(outer) = &vm.heap[f.yield_pc as usize].kind
            && let Some(a) = outer.aliases
            && let Kind::Map(m) = &vm.heap[a as usize].kind
        {
            for (key, value) in m.iter() {
                if let (Some(handle), Some(target)) = (key.as_obj(), value.as_obj())
                    && owned(target)
                {
                    additions.push((handle, target));
                }
            }
        }
    }
    // A resolver may be reachable only through a shared closure. Discover
    // it here without rooting every pair created since the handler started.
    if matches!(&vm.heap[h.spec as usize].kind, Kind::HandlerSpec(s) if s.flags & HAS_RESOLVERS != 0)
    {
        for (id, live) in crate::snapshot::reachable(vm).into_iter().enumerate() {
            if live
                && let Kind::Resolvers {
                    promise,
                    done: false,
                } = vm.heap[id].kind
                && owned(promise)
            {
                additions.extend([(id as Id, id as Id), (promise, promise)]);
            }
        }
    }
    if additions.is_empty() {
        return;
    }
    let aliases = h.aliases.unwrap_or_else(|| table(vm, h.world));
    if let Kind::Map(m) = &mut vm.heap[aliases as usize].kind {
        let before = m.live;
        for (handle, target) in additions {
            let key = MapKey::Obj(handle);
            if m.get(key).is_none() {
                m.set(key, Value::Obj(handle), Value::Obj(target));
            }
        }
        let added = m.live - before;
        vm.charge_heap(added as u64 * crate::heap::ENTRY_BYTES);
    }
    if let Kind::Handler(h) = &mut vm.heap[hid as usize].kind {
        h.aliases = Some(aliases);
    }
}

/// A handle reached through shared guest data keeps its identity, but waiting
/// on it or invoking its resolver selects this shot's private state.
#[cold]
pub(crate) fn bound(vm: &Vm, handle: Id) -> Id {
    let mut id = handle;
    for f in &vm.frames {
        if f.kind == FrameKind::Native(NativeOp::Effects, HANDLE)
            && f.yield_pc != NO_YIELD
            && let Kind::Handler(h) = &vm.heap[f.yield_pc as usize].kind
            && let Some(a) = h.aliases
            && let Kind::Map(m) = &vm.heap[a as usize].kind
        {
            // A shared inner continuation can be resumed again after an outer
            // shot copied the same handle. Its own binding takes precedence.
            // A nested capture may instead have seen only the enclosing copy.
            if let Some(Value::Obj(target)) = m.get(MapKey::Obj(handle)) {
                id = target;
            } else if id != handle
                && let Some(Value::Obj(target)) = m.get(MapKey::Obj(id))
            {
                id = target;
            }
        }
    }
    id
}

/// A generator paused at yield remains a shared guest object. While running,
/// its stack and in-flight requests are control state, even in a shared shot.
pub(super) fn capture_generator(vm: &mut Vm, g: Id, h: &HandlerData) -> Id {
    let Kind::AsyncGenerator(a) = &vm.heap[g as usize].kind else {
        return g;
    };
    let owned = vm
        .heap
        .worlds
        .as_ref()
        .is_some_and(|w| w.within(vm.obj_world(g), h.world));
    if owned && a.shared.is_none() && handler_spec(vm, h.spec).flags & ISOLATE != 0 {
        return g;
    }
    let shared = a.shared;
    if let Some(live) = shared {
        // A request may have queued since this producer was copied. Take it
        // into the template only while we still own the live head.
        if let Kind::AsyncGenerator(other) = &vm.heap[live as usize].kind
            && let Some(front) = a.queue.front()
            && other
                .queue
                .front()
                .is_some_and(|r| r.ticket == front.ticket)
            && other.queue.len() > a.queue.len()
        {
            let pending = other
                .queue
                .iter()
                .skip(a.queue.len())
                .cloned()
                .collect::<Vec<_>>();
            if let Kind::AsyncGenerator(a) = &mut vm.heap[g as usize].kind {
                a.queue.extend(pending);
            }
        }
        // A producer copied by an enclosing handler can be outside this
        // capture. Bring it under the handler that now owns the wait.
        if owned {
            return g;
        }
    }
    let Kind::AsyncGenerator(a) = &vm.heap[g as usize].kind else {
        return g;
    };
    let mut body = a.clone();
    body.shared = Some(shared.unwrap_or(g));
    let id = vm.alloc(Obj::new(None, Kind::AsyncGenerator(body)));
    vm.tag_obj(id, h.world);
    if let Kind::AsyncGenerator(a) = &mut vm.heap[id as usize].kind
        && let GenState::Suspended(s) = &mut a.state
        && let Some(f) = &mut s.frame
        && let FrameKind::Generator(r, _) = &mut f.kind
    {
        *r = id;
    }
    if shared.is_none()
        && let Kind::AsyncGenerator(a) = &mut vm.heap[g as usize].kind
    {
        a.state = GenState::Running(blank_saved());
    }
    id
}

pub(super) fn restart_generator(vm: &mut Vm, g: Id) {
    let Kind::AsyncGenerator(a) = &vm.heap[g as usize].kind else {
        return;
    };
    let Some(shared) = a.shared else { return };
    if matches!(&vm.heap[shared as usize].kind, Kind::AsyncGenerator(s) if s.queue.is_empty()) {
        let queue = a.queue.clone();
        if let Kind::AsyncGenerator(s) = &mut vm.heap[shared as usize].kind {
            s.queue = queue;
            s.phase = AsyncPhase::Executing;
            s.state = GenState::Running(blank_saved());
        }
    }
}

pub(crate) fn publish_yield(vm: &mut Vm, g: Id) {
    let Kind::AsyncGenerator(a) = &mut vm.heap[g as usize].kind else {
        return;
    };
    let Some(shared) = a.shared else { return };
    let mut state = std::mem::replace(&mut a.state, GenState::Done);
    if let GenState::Suspended(s) = &mut state
        && let Some(f) = &mut s.frame
        && let FrameKind::Generator(r, _) = &mut f.kind
    {
        *r = shared;
    }
    if let Kind::AsyncGenerator(s) = &mut vm.heap[shared as usize].kind {
        s.state = state;
        s.phase = AsyncPhase::Yield;
    }
}
