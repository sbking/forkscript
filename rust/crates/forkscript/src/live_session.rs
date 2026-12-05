//! Single-thread live sessions ([`LiveSession`]): a live VM entered directly from Rust closures
//! with zero JS trampoline overhead, GC-tracked pinned [`Root`] handles, GC-reclaimed single-thread
//! closures ([`HostCtx::local_fn`]), and typed thread-local host state ([`LiveSession::set_data`] /
//! [`HostCtx::with_data`]).
//!
//! Unlike the durable, `Send` [`Session`](crate::Session), a `LiveSession` is `!Send + !Sync` and
//! cannot be snapshotted. Its non-`Send` closures and host data live in a thread-local table keyed
//! by a unique non-zero `live_id`, keeping [`Vm`] itself `Send` and adding zero overhead to normal
//! [`Runtime::execute`](crate::Runtime::execute) or durable [`Session`](crate::Session) runs.

use std::any::{Any, TypeId};
use std::cell::RefCell;
use std::marker::PhantomData;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use rustc_hash::FxHashMap;

use crate::host::{Callee, FnEntry};
use crate::program::Program;
use crate::time::Instant;
use crate::value::{Id, Value};
use crate::vm::Vm;
use crate::{
    Args, Code, CompiledModule, Diagnostic, HostCtx, Outcome, ProgramOptions, Runtime, Val,
};

static NEXT_LIVE_ID: AtomicU64 = AtomicU64::new(1);

fn next_live_id() -> u64 {
    loop {
        let id = NEXT_LIVE_ID.fetch_add(1, Ordering::Relaxed);
        if id != 0 {
            return id;
        }
    }
}

#[inline]
fn next_gen(g: u32) -> u32 {
    let n = g.wrapping_add(1);
    if n == 0 { 1 } else { n }
}

// ---------- thread-local store for non-Send closures & typed data ----------

pub(crate) type LocalFn =
    dyn for<'a> Fn(&mut HostCtx<'a>, Args<'a>) -> Result<Val<'a>, Val<'a>> + 'static;

struct LocalFnSlot {
    /// Generation of this slot (starts at 1, skips 0 on wrap).
    generation: u32,
    func: Option<Rc<LocalFn>>,
}

#[derive(Default)]
struct LiveStore {
    fns: Vec<LocalFnSlot>,
    fn_free: Vec<u32>,
    data: FxHashMap<TypeId, Box<dyn Any>>,
}

#[derive(Default)]
struct LiveStores {
    /// 1-entry cache for the most recently accessed `LiveSession` on this thread.
    last: Option<(u64, Rc<RefCell<LiveStore>>)>,
    map: FxHashMap<u64, Rc<RefCell<LiveStore>>>,
}

thread_local! {
    static LIVE_STORES: RefCell<LiveStores> = RefCell::new(LiveStores::default());
}

fn register_live_store(live_id: u64) {
    let store = Rc::new(RefCell::new(LiveStore::default()));
    let prev = LIVE_STORES
        .try_with(|cell| {
            let mut stores = cell.borrow_mut();
            stores.map.insert(live_id, store.clone());
            stores.last.replace((live_id, store))
        })
        .ok()
        .flatten();
    drop(prev);
}

fn unregister_live_store(live_id: u64) {
    let removed = LIVE_STORES
        .try_with(|cell| {
            let mut stores = cell.borrow_mut();
            let cached = stores
                .last
                .take_if(|(id, _)| *id == live_id)
                .map(|(_, s)| s);
            let from_map = stores.map.remove(&live_id);
            (cached, from_map)
        })
        .ok();
    // Drop the store (and all captured closures / typed host data) OUTSIDE the TLS RefCell borrow.
    drop(removed);
}

fn get_live_store(live_id: u64) -> Option<Rc<RefCell<LiveStore>>> {
    let (found, prev) = LIVE_STORES
        .try_with(|cell| {
            {
                let stores = cell.borrow();
                if let Some((cached_id, store)) = &stores.last
                    && *cached_id == live_id
                {
                    return (Some(store.clone()), None);
                }
            }
            let mut stores = cell.borrow_mut();
            let store = stores.map.get(&live_id).cloned();
            let prev = store
                .as_ref()
                .and_then(|s| stores.last.replace((live_id, s.clone())));
            (store, prev)
        })
        .ok()?;
    drop(prev);
    found
}

fn insert_local_fn(live_id: u64, func: Rc<LocalFn>) -> Option<(u32, u32)> {
    let store = get_live_store(live_id)?;
    let mut s = store.borrow_mut();
    if let Some(slot) = s.fn_free.pop() {
        let entry = &mut s.fns[slot as usize];
        entry.func = Some(func);
        return Some((slot, entry.generation));
    }
    let slot = u32::try_from(s.fns.len()).ok()?;
    s.fns.push(LocalFnSlot {
        generation: 1,
        func: Some(func),
    });
    Some((slot, 1))
}

fn lookup_local_fn(live_id: u64, slot: u32, generation: u32) -> Option<Rc<LocalFn>> {
    if generation == 0 {
        return None;
    }
    let (found, prev) = LIVE_STORES
        .try_with(|cell| {
            // Fast path: 1-entry cache hit without hashing or cloning the store Rc.
            {
                let stores = cell.borrow();
                if let Some((cached_id, store)) = &stores.last
                    && *cached_id == live_id
                {
                    let s = store.borrow();
                    let func = s
                        .fns
                        .get(slot as usize)
                        .filter(|e| e.generation == generation)
                        .and_then(|e| e.func.clone());
                    return (func, None);
                }
            }
            let mut stores = cell.borrow_mut();
            let Some(store) = stores.map.get(&live_id).cloned() else {
                return (None, None);
            };
            let func = {
                let s = store.borrow();
                s.fns
                    .get(slot as usize)
                    .filter(|e| e.generation == generation)
                    .and_then(|e| e.func.clone())
            };
            let prev = stores.last.replace((live_id, store));
            (func, prev)
        })
        .ok()?;
    drop(prev);
    found
}

/// Releases reclaimed local closures from `LIVE_STORES` after GC sweeps their JS function objects.
/// Drops all freed `Rc<LocalFn>` values outside every `RefCell` borrow.
pub(crate) fn reclaim_local_fns(reclaimed: &[(u64, u32, u32)]) {
    if reclaimed.is_empty() {
        return;
    }
    let mut to_drop: Vec<Rc<LocalFn>> = Vec::with_capacity(reclaimed.len());
    for &(live_id, slot, generation) in reclaimed {
        let Some(store) = get_live_store(live_id) else {
            continue;
        };
        let mut s = store.borrow_mut();
        if let Some(entry) = s.fns.get_mut(slot as usize)
            && entry.generation == generation
            && let Some(func) = entry.func.take()
        {
            entry.generation = next_gen(entry.generation);
            s.fn_free.push(slot);
            to_drop.push(func);
        }
    }
    // Dropped outside all RefCell borrows so Drop impls may safely re-enter `LIVE_STORES`.
    drop(to_drop);
}

/// Invokes a single-thread `local_fn` registered in `LIVE_STORES`.
pub(crate) fn call_local(
    vm: &mut Vm,
    live_id: u64,
    slot: u32,
    generation: u32,
    this: Value,
    args: &[Value],
    label: Option<String>,
) -> crate::vm::Res {
    if !vm.live.as_deref().is_some_and(|l| l.live_id == live_id) {
        return Err(vm.type_error("Local host function does not belong to this LiveSession."));
    }
    let Some(func) = lookup_local_fn(live_id, slot, generation) else {
        return Err(vm.type_error("Local host function has been reclaimed."));
    };
    let watched = label.is_some();
    if let Some(label) = label {
        let call = vm.host.next_call();
        vm.host.enter_sync(call, label);
    }
    let span = vm.host_span();
    let mut ctx = HostCtx::new(vm, span);
    let r = (func)(&mut ctx, Args::new(this, args));
    let (vm, span) = ctx.into_parts();
    vm.end_host_span(span);
    if watched {
        vm.host.leave_sync();
    }
    r.map(|v| v.v).map_err(|e| e.v)
}

fn store_set_data<T: 'static>(live_id: u64, val: T) {
    let Some(store) = get_live_store(live_id) else {
        return;
    };
    let old = store
        .borrow_mut()
        .data
        .insert(TypeId::of::<T>(), Box::new(val));
    // Drop any previous value outside the RefCell borrow.
    drop(old);
}

fn store_with_data<T: 'static, R>(live_id: u64, f: impl FnOnce(&T) -> R) -> Option<R> {
    let store = get_live_store(live_id)?;
    let borrow = store.borrow();
    let any = borrow.data.get(&TypeId::of::<T>())?;
    let val = any.downcast_ref::<T>()?;
    Some(f(val))
}

fn store_with_data_mut<T: 'static, R>(live_id: u64, f: impl FnOnce(&mut T) -> R) -> Option<R> {
    let store = get_live_store(live_id)?;
    let mut borrow = store.borrow_mut();
    let any = borrow.data.get_mut(&TypeId::of::<T>())?;
    let val = any.downcast_mut::<T>()?;
    Some(f(val))
}

// ---------- VM-side cold tables (Send, boxed on Vm) ----------

/// A pinned handle to a JavaScript value held by a [`LiveSession`].
///
/// The referenced value stays alive across garbage collection cycles until unpinned via
/// [`LiveSession::unroot`] or [`HostCtx::unroot`]. Stale roots and roots from another session
/// safely resolve to `None` in [`HostCtx::get_root`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Root {
    live_id: u64,
    slot: u32,
    generation: u32,
}

struct RootSlot {
    /// Non-zero generation of this slot (starts at 1, skips 0 on wrap).
    generation: u32,
    val: Option<Value>,
}

/// Cold per-`LiveSession` root table stored in `Vm::live: Option<Box<LiveRoots>>`.
/// Remains `Send` so `Vm: Send` is preserved.
pub(crate) struct LiveRoots {
    pub(crate) live_id: u64,
    pinned: Vec<RootSlot>,
    free: Vec<u32>,
    /// Free indices in `vm.host.functions` reclaimed from GC-swept `local_fn` objects.
    pub(crate) fn_free: Vec<usize>,
}

impl LiveRoots {
    pub(crate) fn new() -> Self {
        let live_id = next_live_id();
        register_live_store(live_id);
        Self {
            live_id,
            pinned: Vec::new(),
            free: Vec::new(),
            fn_free: Vec::new(),
        }
    }

    pub(crate) fn values(&self) -> impl Iterator<Item = &Value> {
        self.pinned.iter().filter_map(|s| s.val.as_ref())
    }

    fn insert(&mut self, v: Value) -> Option<Root> {
        if let Some(slot) = self.free.pop() {
            let entry = &mut self.pinned[slot as usize];
            entry.val = Some(v);
            return Some(Root {
                live_id: self.live_id,
                slot,
                generation: entry.generation,
            });
        }
        let slot = u32::try_from(self.pinned.len()).ok()?;
        self.pinned.push(RootSlot {
            generation: 1,
            val: Some(v),
        });
        Some(Root {
            live_id: self.live_id,
            slot,
            generation: 1,
        })
    }

    fn get(&self, root: Root) -> Option<Value> {
        if root.live_id != self.live_id || root.generation == 0 {
            return None;
        }
        let entry = self.pinned.get(root.slot as usize)?;
        if entry.generation != root.generation {
            return None;
        }
        entry.val
    }

    fn remove(&mut self, root: Root) {
        if root.live_id != self.live_id || root.generation == 0 {
            return;
        }
        let Some(entry) = self.pinned.get_mut(root.slot as usize) else {
            return;
        };
        if entry.generation == root.generation && entry.val.is_some() {
            entry.val = None;
            entry.generation = next_gen(entry.generation);
            self.free.push(root.slot);
        }
    }
}

impl Drop for LiveRoots {
    fn drop(&mut self) {
        unregister_live_store(self.live_id);
    }
}

/// ABA-safe monotonic object identity map (`HostCtx::object_id`), allocated lazily in
/// `Vm::object_ids` and cleared per slot as GC sweeps freed objects.
pub(crate) struct ObjIds {
    next: u64,
    map: FxHashMap<Id, u64>,
}

impl Default for ObjIds {
    fn default() -> Self {
        Self {
            next: 1,
            map: FxHashMap::default(),
        }
    }
}

impl ObjIds {
    pub(crate) fn get_or_assign(&mut self, id: Id) -> u64 {
        *self.map.entry(id).or_insert_with(|| {
            let assigned = self.next;
            let next = assigned.wrapping_add(1);
            self.next = if next == 0 { 1 } else { next };
            assigned
        })
    }

    #[inline]
    pub(crate) fn forget(&mut self, id: Id) {
        self.map.remove(&id);
    }
}

// ---------- LiveSession ----------

/// A single-thread, non-snapshotable live VM session ([`Runtime::live_session`]) designed for
/// high-frequency Rust-to-JS calls with zero JS trampoline overhead.
///
/// Unlike [`Session`](crate::Session), `LiveSession` is `!Send + !Sync`, supports direct
/// [`LiveSession::enter`] closures without `'static` bounds, pins values with O(1) [`Root`] handles,
/// registers GC-reclaimed single-thread closures ([`HostCtx::local_fn`]), and stores typed
/// thread-local host state ([`LiveSession::set_data`]).
pub struct LiveSession {
    program: Program,
    /// Marks `LiveSession` as `!Send + !Sync`.
    _not_send: PhantomData<Rc<()>>,
}

impl LiveSession {
    pub(crate) fn start(
        rt: &Runtime,
        code: Code<'_>,
        options: &ProgramOptions,
    ) -> Result<Self, Diagnostic> {
        let mut program = Program::live_session(rt, code, options);
        let outcome = program.drive_session(|_| {});
        match outcome.result {
            Ok(_) => {
                // LiveSession does not expose durable Session::call exports; drop SessionState
                // after startup so top-level return values are never pinned and later eval_compiled
                // / eval_module calls cross their return values normally.
                if let Some(vm) = program.session_vm() {
                    vm.session = None;
                }
                Ok(Self {
                    program,
                    _not_send: PhantomData,
                })
            }
            Err(diag) => Err(diag),
        }
    }

    fn vm(&self) -> &Vm {
        self.program
            .session_vm_ref()
            .expect("live session always owns a running VM")
    }

    fn vm_mut(&mut self) -> &mut Vm {
        self.program
            .session_vm()
            .expect("live session always owns a running VM")
    }

    fn live_id(&self) -> u64 {
        self.vm()
            .live
            .as_deref()
            .expect("live session always has LiveRoots")
            .live_id
    }

    /// Runs `f` directly inside the live VM with no `'static` bound and no JS wrapper overhead.
    ///
    /// Resets per-entry limits (`timeout_ms`, `Clock::ThreadCpu`, `slice_ms`, native stack base),
    /// runs `f(&mut ctx)`, drains ready microtasks/jobs, runs pending/idle GC and heap-limit
    /// accounting when not fatal, and returns `Ok(r)` or `Err(diag)` if a fatal limit/error
    /// occurred (which also sticks for all subsequent entries).
    ///
    /// Garbage collection does not run while `f(&mut ctx)` executes (so unrooted [`Val`] locals
    /// on the Rust stack stay valid, bounded by `MAX_OBJECTS` per single entry); collection runs
    /// immediately after `f` returns. In long-lived render loops, call [`LiveSession::take_logs`]
    /// and [`LiveSession::take_unhandled_rejections`] periodically so buffered logs and rejected
    /// promises do not accumulate.
    pub fn enter<R>(&mut self, f: impl FnOnce(&mut HostCtx<'_>) -> R) -> Result<R, Diagnostic> {
        let probe = 0u8;
        let vm = self.vm_mut();
        if let Some((kind, message)) = vm.fatal.clone() {
            return Err(crate::run::diagnostic(kind, message));
        }

        vm.start = Instant::now();
        vm.start_cpu_meter();
        if let Some(c) = &mut vm.cpu {
            c.enter();
        }
        if vm.limits.slice_ms.is_some() {
            vm.slice_restart();
        }
        vm.stack_base = &probe as *const u8 as usize;
        vm.stack_budget = crate::run::RUN_STACK_BUDGET;
        vm.start_handover_fuel();

        // Ensures `CpuMeter::leave` runs even if `f` panics, and poisons the VM on unwind so a
        // caught panic cannot leave a half-unwound VM usable.
        struct CpuLeave<'v>(&'v mut Vm);
        impl Drop for CpuLeave<'_> {
            fn drop(&mut self) {
                if let Some(c) = &mut self.0.cpu {
                    c.leave(false);
                }
                if std::thread::panicking() {
                    self.0.fatal.get_or_insert_with(|| {
                        (
                            crate::DiagnosticKind::ExecutionFailure,
                            "The host panicked during a live session call.".into(),
                        )
                    });
                }
            }
        }
        let guard = CpuLeave(vm);

        let span = guard.0.host_span();
        let result = {
            let mut ctx = HostCtx::new(guard.0, span);
            let r = f(&mut ctx);
            let (vm, span) = ctx.into_parts();
            vm.end_host_span(span);
            r
        };

        if guard.0.fatal.is_none() {
            guard.0.drain_jobs();
        }
        if guard.0.fatal.is_none() {
            if guard.0.gc_pending() {
                guard.0.gc_point();
            }
            guard.0.gc_idle();
            guard.0.heap_enter_end();
        }
        #[cfg(feature = "gc-stats")]
        guard.0.publish_stats();

        let fatal = guard.0.fatal.clone();
        drop(guard);

        if let Some((kind, message)) = fatal {
            return Err(crate::run::diagnostic(kind, message));
        }
        Ok(result)
    }

    /// Drains and returns all lines logged via `console.*` since the last call.
    ///
    /// Call periodically in long-lived render loops to avoid unbounded log buffering.
    pub fn take_logs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.vm_mut().logs)
            .into_iter()
            .map(|l| crate::strings::host_text(&l).into_owned())
            .collect()
    }

    /// Drains all unhandled promise rejections recorded so far and returns their formatted reasons
    /// without invoking JavaScript.
    ///
    /// Because queued unhandled rejections are GC roots until drained, call periodically in
    /// long-lived render loops so rejected promises and their reasons can be collected.
    pub fn take_unhandled_rejections(&mut self) -> Vec<String> {
        let vm = self.vm_mut();
        let unhandled = std::mem::take(&mut vm.host.unhandled);
        unhandled
            .into_iter()
            .map(|(_, reason)| crate::session::format_val_readonly(vm, reason))
            .collect()
    }

    /// Unpins a slice of [`Root`] handles in O(1) per root without entering JS.
    pub fn unroot(&mut self, roots: &[Root]) {
        if let Some(live) = self.vm_mut().live.as_deref_mut() {
            for &root in roots {
                live.remove(root);
            }
        }
    }

    /// Stores a typed single-thread host value associated with this `LiveSession`, replacing any
    /// previous value of type `T`.
    pub fn set_data<T: 'static>(&mut self, val: T) {
        store_set_data(self.live_id(), val);
    }

    /// Borrows the typed host value `T` stored on this `LiveSession`, if present.
    pub fn with_data<T: 'static, R>(&self, f: impl FnOnce(&T) -> R) -> Option<R> {
        store_with_data(self.live_id(), f)
    }

    /// Mutably borrows the typed host value `T` stored on this `LiveSession`, if present.
    pub fn with_data_mut<T: 'static, R>(&mut self, f: impl FnOnce(&mut T) -> R) -> Option<R> {
        store_with_data_mut(self.live_id(), f)
    }

    /// Measures and returns the live reachable heap bytes of this session in the size model of
    /// [`Limits::max_heap_bytes`](crate::Limits::max_heap_bytes).
    pub fn heap_bytes(&self) -> usize {
        let vm = self.vm();
        let bytes = crate::heap::measure(vm);
        vm.host.run.set_heap_bytes(bytes);
        bytes as usize
    }

    /// Runs one bounded incremental GC step when a cycle is running or due and the VM is not busy.
    pub fn gc_step(&mut self) {
        self.vm_mut().gc_step_bounded();
    }

    /// Finishes any in-progress GC cycle and runs one complete
    /// `Idle -> Mark -> SweepWeak -> Sweep -> Trim -> Idle` collection cycle, reclaiming dead JS
    /// objects and their associated [`HostCtx::local_fn`] closures.
    pub fn collect_garbage(&mut self) {
        self.vm_mut().gc_collect_full();
    }

    /// Merges a precompiled [`CompiledModule`] into this session and executes it synchronously.
    pub fn eval_compiled(&mut self, module: &CompiledModule) -> Outcome {
        self.program
            .drive_session(|vm| crate::session::eval_compiled_in_session(vm, module))
    }

    /// Compiles `source` as a synchronous named module (respecting
    /// [`Limits::max_source_bytes`](crate::Limits::max_source_bytes)) and executes it in this
    /// session.
    pub fn eval_module(&mut self, source: &str, name: &str) -> Outcome {
        let vm = self.vm_mut();
        if vm.fatal.is_some() {
            return self.program.drive_session(|_| {});
        }
        let limit = vm.limits.source_limit();
        let metadata = vm.host.run.metadata();
        match crate::run::compile_module(source, name, limit) {
            Ok(compiled) => self.eval_compiled(&compiled),
            Err(diag) => Outcome {
                result: Err(diag),
                warnings: Vec::new(),
                logs: Vec::new(),
                truncated: false,
                value_truncated: false,
                metadata,
            },
        }
    }

    /// Whether this session has terminated with a fatal error (such as timeout or memory limit).
    pub fn is_fatal(&self) -> bool {
        self.vm().fatal.is_some()
    }
}

// ---------- HostCtx live-session methods ----------

impl<'a> HostCtx<'a> {
    /// Pins `v` in this [`LiveSession`]'s root table so it survives garbage collection across
    /// [`LiveSession::enter`] calls. Returns `None` outside a [`LiveSession`] or if `v` is doomed.
    pub fn root(&mut self, v: Val<'a>) -> Option<Root> {
        let vm = self.vm_mut();
        vm.live.as_deref()?;
        if vm.gc_is_doomed(v.v) {
            return None;
        }
        // SATB write barrier: keep newly rooted values alive if an incremental mark is active.
        if vm.heap.marking() {
            vm.gc_shade_value(v.v);
        }
        vm.live.as_deref_mut()?.insert(v.v)
    }

    /// Resolves a pinned [`Root`] back to a [`Val`] in O(1). Returns `None` if the root was
    /// unrooted, belongs to a different [`LiveSession`], or points to a doomed slot.
    pub fn get_root(&self, root: Root) -> Option<Val<'a>> {
        let vm = self.vm();
        let v = vm.live.as_deref()?.get(root)?;
        if vm.gc_is_doomed(v) {
            return None;
        }
        Some(Val::of(v))
    }

    /// Unpins `root` in O(1). Safe no-op for stale roots, foreign roots, or outside a
    /// [`LiveSession`].
    pub fn unroot(&mut self, root: Root) {
        if let Some(live) = self.vm_mut().live.as_deref_mut() {
            live.remove(root);
        }
    }

    /// Creates a JS function backed by a single-thread Rust closure (no `Send + Sync` required).
    /// The closure is automatically reclaimed from thread-local storage when GC sweeps the JS
    /// function object.
    ///
    /// Returns `Err(TypeError)` if called outside a [`LiveSession`].
    pub fn local_fn<F>(&mut self, name: &str, f: F) -> Result<Val<'a>, Val<'a>>
    where
        F: for<'b> Fn(&mut HostCtx<'b>, Args<'b>) -> Result<Val<'b>, Val<'b>> + 'static,
    {
        let Some(live_id) = self.vm().live.as_deref().map(|l| l.live_id) else {
            return Err(
                self.type_error("HostCtx::local_fn can only be called inside a LiveSession.")
            );
        };
        let func: Rc<LocalFn> = Rc::new(f);
        let Some((slot, generation)) = insert_local_fn(live_id, func) else {
            return Err(self.type_error("Failed to register local host function."));
        };
        let vm = self.vm_mut();
        let entry = FnEntry {
            f: Callee::Local {
                live_id,
                slot,
                generation,
            },
            label: name.to_owned(),
            path: None,
            owner: None,
            installed: false,
            reclaimable: true,
            copies: 0,
        };
        let index = match vm.live.as_deref_mut().and_then(|l| l.fn_free.pop()) {
            Some(idx) => {
                vm.host.functions[idx] = entry;
                idx
            }
            None => {
                let idx = vm.host.functions.len();
                vm.host.functions.push(entry);
                idx
            }
        };
        let fn_name = crate::strings::external_text(name.to_owned());
        let made = crate::host::native(
            vm,
            &fn_name,
            0,
            crate::host::host_native,
            Value::Num(index as f64),
        );
        Ok(Val::of(made))
    }

    /// Stores a typed single-thread host value on the enclosing [`LiveSession`]. No-op outside a
    /// [`LiveSession`].
    pub fn set_data<T: 'static>(&mut self, val: T) {
        if let Some(live_id) = self.vm().live.as_deref().map(|l| l.live_id) {
            store_set_data(live_id, val);
        }
    }

    /// Borrows the typed host value `T` on the enclosing [`LiveSession`], if present.
    pub fn with_data<T: 'static, R>(&self, f: impl FnOnce(&T) -> R) -> Option<R> {
        let live_id = self.vm().live.as_deref()?.live_id;
        store_with_data(live_id, f)
    }

    /// Mutably borrows the typed host value `T` on the enclosing [`LiveSession`], if present.
    pub fn with_data_mut<T: 'static, R>(&mut self, f: impl FnOnce(&mut T) -> R) -> Option<R> {
        let live_id = self.vm().live.as_deref()?.live_id;
        store_with_data_mut(live_id, f)
    }
}

// `Vm`, `Session`, and `Program` remain `Send` even with `LiveSession` support.
const _: () = {
    const fn is_send<T: Send>() {}
    is_send::<Vm>();
    is_send::<crate::Session>();
    is_send::<Program>();
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object::{FROZEN, Kind, Obj};

    #[test]
    fn doomed_values_rejected_in_sweep_weak_and_sweep() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session(
                "const wm = new WeakMap(); wm.set({}, 1); return undefined;",
                &ProgramOptions::new(),
            )
            .unwrap();

        // Pin a live object and also create an unreferenced (doomed) object directly on the heap.
        let (live_id, doomed_id, live_root) = {
            let vm = session.vm_mut();
            let live_obj = vm.alloc(Obj::new(None, Kind::Ordinary));
            vm.heap[live_obj as usize].flags |= FROZEN;
            let doomed_obj = vm.alloc(Obj::new(None, Kind::Ordinary));
            vm.heap[doomed_obj as usize].flags |= FROZEN;
            let live_root = vm
                .live
                .as_deref_mut()
                .unwrap()
                .insert(Value::Obj(live_obj))
                .unwrap();
            (live_obj, doomed_obj, live_root)
        };

        // Run GC up to SweepWeak (or Sweep if WeakMap wasn't reached): allocate a WeakMap root so
        // marking reaches a weak table and enters SweepWeak (`Phase::Mark && !heap.marking()`).
        let wm_root = session
            .enter(|ctx| {
                let wm = ctx
                    .eval_module(
                        "const m = new WeakMap(); for (let i = 0; i < 64; i++) m.set({}, i); return m;",
                        "wm.js",
                    )
                    .unwrap();
                ctx.root(wm).unwrap()
            })
            .unwrap();

        // Advance incremental GC step by step to observe SweepWeak and Sweep phases.
        let vm = session.vm_mut();
        // Force a fresh cycle, then allocate enough transient objects after `live_id` so the
        // next `Sweep` spans multiple steps (pausing with `live_id < obj_sweep.0 < doomed_2`).
        vm.gc_collect_full();
        for _ in 0..4000 {
            vm.alloc(Obj::new(None, Kind::Ordinary));
        }
        let doomed_2 = vm.alloc(Obj::new(None, Kind::Ordinary));
        vm.heap[doomed_2 as usize].flags |= FROZEN;

        // Start a cycle manually via gc_step_bounded by requesting collection, then step until
        // `doomed_2` becomes doomed (in SweepWeak or ahead of obj_sweep cursor in Sweep).
        let mut saw_doomed = false;
        let mut saw_live_behind_sweep = false;
        // Trigger a cycle via allocation or directly starting GC.
        vm.gc_start_for_test();
        for _ in 0..10_000 {
            if vm.gc_is_doomed(Value::Obj(doomed_2)) {
                saw_doomed = true;
                // Verify HostCtx rejects doomed_2 for root, get_root, is_frozen, object_id, and set_global.
                let mut ctx = HostCtx::new(vm, None);
                let doomed_val = Val::of(Value::Obj(doomed_2));
                assert!(ctx.root(doomed_val).is_none());
                assert!(!ctx.is_frozen(doomed_val));
                assert!(ctx.object_id(doomed_val).is_none());
                // Live root must STILL resolve cleanly!
                let kept = ctx.get_root(live_root).expect("live root must stay valid");
                assert!(ctx.is_frozen(kept));
                assert!(ctx.object_id(kept).is_some());
                // Also verify a synthetic root pointing to doomed_2 is rejected by get_root!
                let synthetic = ctx
                    .vm_mut()
                    .live
                    .as_deref_mut()
                    .unwrap()
                    .insert(Value::Obj(doomed_2))
                    .unwrap();
                assert!(ctx.get_root(synthetic).is_none());
                ctx.unroot(synthetic);
            }
            if !vm.gc_is_doomed(Value::Obj(live_id)) && vm.gc_in_sweep_past(live_id) {
                saw_live_behind_sweep = true;
                let ctx = HostCtx::new(vm, None);
                assert!(ctx.get_root(live_root).is_some());
            }
            if vm.gc_step_one_for_test() {
                break;
            }
        }
        assert!(
            saw_doomed,
            "expected to observe doomed object during SweepWeak/Sweep"
        );
        assert!(
            saw_live_behind_sweep,
            "expected to observe live object behind sweep cursor"
        );
        let _ = doomed_id;
        session.unroot(&[live_root, wm_root]);
    }

    /// Every `gc_step` stays within its budget however large the heap and a continuation's trail grow: marking traces a
    /// before-image a chunk at a time, and world reclamation scans the world tables and the heap a part per step.
    #[test]
    fn gc_steps_stay_bounded_as_the_heap_and_trails_grow() {
        let cycle = |n: usize| {
            let rt = Runtime::make();
            let mut session = rt
                .live_session("return undefined;", &ProgramOptions::new())
                .unwrap();
            // A multi-shot continuation keeps its handler's world, `n` objects are tagged with it, and the first write
            // after the capture gives its trail a before-image of an array of the `n` objects.
            let code = format!(
                r#"
                  const Park = Fx.op("Park")
                  let k, big
                  const keep = []
                  Fx.handle(() => {{
                    for (let i = 0; i < {n}; i++) keep.push({{ i }})
                    big = keep.slice()
                    return Fx.perform(Park, 0)
                  }}, {{ [Park](v, kk) {{ k = kk; return 0 }} }})
                  big[0] = 1
                  return [k, big, keep]
                "#
            );
            let root = session
                .enter(|ctx| {
                    let kept = ctx.eval_module(&code, "trail.js").unwrap();
                    ctx.root(kept).unwrap()
                })
                .unwrap();
            session.collect_garbage();
            session.vm_mut().gc_start_for_test();
            let (mut most, mut steps) = (0, 0);
            loop {
                session.gc_step();
                most = most.max(session.vm().gc.step_work);
                steps += 1;
                if session.vm().gc_idle_for_test() {
                    break;
                }
                assert!(steps < 1_000_000, "the cycle never ended");
            }
            session.unroot(&[root]);
            (most, steps)
        };
        let (small, small_steps) = cycle(20_000);
        let (large, large_steps) = cycle(300_000);
        for (n, most) in [(20_000, small), (300_000, large)] {
            assert!(
                most <= Vm::GC_STEP_BOUND,
                "a step did {most} work units with {n} objects (bound {})",
                Vm::GC_STEP_BOUND
            );
        }
        assert!(
            large_steps > small_steps,
            "{large_steps} steps for the large heap, {small_steps} for the small"
        );
    }

    /// A fresh world under `parent`, kept live by an object the host keeps, which is tagged with it.
    fn live_world(vm: &mut Vm, parent: u32) -> (u32, Root) {
        let w = vm.alloc_world(parent);
        let id = vm.alloc(Obj::new(None, Kind::Ordinary));
        vm.tag_obj(id, w);
        let root = vm
            .live
            .as_deref_mut()
            .unwrap()
            .insert(Value::Obj(id))
            .unwrap();
        (w, root)
    }

    /// Runs the cycle `gc_start_for_test` began in the smallest steps, calling `between` after each step that leaves
    /// worlds being reclaimed. Returns the most work a step did.
    fn step_cycle(vm: &mut Vm, mut between: impl FnMut(&mut Vm)) -> usize {
        let (mut most, mut steps) = (0, 0);
        loop {
            let done = vm.gc_step_one_for_test();
            most = most.max(vm.gc.step_work);
            if done {
                return most;
            }
            if vm.gc.reclaim.is_some() {
                between(vm);
            }
            steps += 1;
            assert!(steps < 10_000_000, "the cycle never ended");
        }
    }

    /// The world tree is whole: every world not free is listed once, under its parent, where its slot says, and no
    /// free one anywhere; the free list names free worlds once each.
    fn check_world_tree(vm: &Vm) {
        let w = vm.heap.worlds.as_deref().unwrap();
        let n = w.parent.len();
        let mut listed = vec![0u32; n];
        for (p, kids) in w.kids.iter().enumerate() {
            for (i, &c) in kids.iter().enumerate() {
                listed[c as usize] += 1;
                assert_eq!(
                    w.parent[c as usize], p as u32,
                    "world {c} is listed under {p}, but its parent is {}",
                    w.parent[c as usize]
                );
                assert_eq!(w.slot[c as usize] as usize, i, "world {c}'s slot");
            }
        }
        for (x, &count) in listed.iter().enumerate().skip(1) {
            let free = w.parent[x] == crate::worlds::FREE_WORLD;
            assert_eq!(
                count,
                u32::from(!free),
                "world {x} (free: {free}) is listed {count} times"
            );
        }
        let mut free = w.free.clone();
        free.sort_unstable();
        free.dedup();
        assert_eq!(free.len(), w.free.len(), "a world is free twice");
        for x in free {
            assert_eq!(w.parent[x as usize], crate::worlds::FREE_WORLD);
        }
    }

    /// A step stays within its budget however many before-images a continuation's trail keeps: marking walks the
    /// trail an entry at a time instead of first listing every one, for objects and for closure cells alike.
    #[test]
    fn gc_steps_stay_bounded_however_many_before_images_a_trail_keeps() {
        let cycle = |n: usize| {
            let rt = Runtime::make();
            let mut session = rt
                .live_session("return undefined;", &ProgramOptions::new())
                .unwrap();
            // `n` objects and `n` closure cells are made in the handler's world; each is written once after the
            // capture, so the multi-shot continuation's trail keeps `n` distinct before-images of each kind.
            let code = format!(
                r#"
                  const Park = Fx.op("Park")
                  let k
                  const objs = [], sets = []
                  Fx.handle(() => {{
                    for (let i = 0; i < {n}; i++) {{
                      objs.push({{ i }})
                      let c = i
                      sets.push(v => {{ c = v }})
                    }}
                    return Fx.perform(Park, 0)
                  }}, {{ [Park](v, kk) {{ k = kk; return 0 }} }})
                  for (const o of objs) o.i = -1
                  for (const set of sets) set(-1)
                  return [k, objs, sets]
                "#
            );
            let root = session
                .enter(|ctx| {
                    let kept = ctx.eval_module(&code, "images.js").unwrap();
                    ctx.root(kept).unwrap()
                })
                .unwrap();
            let vm = session.vm_mut();
            let widest = (0..vm.heap.len())
                .filter_map(|i| match vm.heap.get(i).map(|o| &o.kind) {
                    Some(Kind::Continuation(c)) => {
                        c.trail.as_ref().map(|t| t.objs.len().min(t.cells.len()))
                    }
                    _ => None,
                })
                .max()
                .unwrap_or(0);
            assert!(
                widest >= n,
                "the trail keeps {widest} images of each kind, not {n}"
            );
            vm.gc_start_for_test();
            let most = step_cycle(vm, |_| {});
            session.unroot(&[root]);
            most
        };
        for n in [2_000, 60_000] {
            let most = cycle(n);
            assert!(
                most <= Vm::GC_STEP_BOUND,
                "a step did {most} work units with {n} before-images (bound {})",
                Vm::GC_STEP_BOUND
            );
        }
    }

    /// A step stays within its budget however many children one world has: a dead world leaves its parent's list in
    /// O(1) rather than by a scan of the whole list.
    #[test]
    fn gc_steps_stay_bounded_however_many_children_a_world_has() {
        for n in [2_000, 150_000] {
            let rt = Runtime::make();
            let mut session = rt
                .live_session("return undefined;", &ProgramOptions::new())
                .unwrap();
            let vm = session.vm_mut();
            let (parent, kept) = live_world(vm, 0);
            for _ in 0..n / 2 {
                vm.alloc_world(parent);
            }
            let (child, kept_child) = live_world(vm, parent);
            for _ in 0..n / 2 {
                vm.alloc_world(parent);
            }
            vm.gc_start_for_test();
            let most = step_cycle(vm, |_| {});
            assert!(
                most <= Vm::GC_STEP_BOUND,
                "a step did {most} work units with {n} children (bound {})",
                Vm::GC_STEP_BOUND
            );
            check_world_tree(vm);
            let w = vm.heap.worlds.as_deref().unwrap();
            assert_eq!(w.kids[parent as usize], [child]);
            assert_eq!(&*w.subtree(parent), [parent, child]);
            session.unroot(&[kept, kept_child]);
        }
    }

    /// Reclamation publishes a dead world's id for reuse only once no parent lists it: worlds made between its steps
    /// under another parent reuse those ids, and each is its own parent's child alone, so a capture's subtree is
    /// exact.
    #[test]
    fn a_reused_world_id_is_never_a_child_of_its_old_parent() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        let vm = session.vm_mut();
        let (old, kept_old) = live_world(vm, 0);
        let (new, kept_new) = live_world(vm, 0);
        let dead = 100_000;
        for _ in 0..dead {
            vm.alloc_world(old);
        }
        let n = vm.heap.worlds.as_deref().unwrap().parent.len() as u32;
        vm.gc_start_for_test();
        let mut made = Vec::new();
        step_cycle(vm, |vm| made.push(vm.alloc_world(new)));
        assert!(
            made.iter().any(|&x| x < n),
            "no world made during reclamation reused a freed id"
        );
        check_world_tree(vm);
        let w = vm.heap.worlds.as_deref().unwrap();
        assert_eq!(&*w.subtree(old), [old]);
        let mut under_new = made.clone();
        under_new.push(new);
        under_new.sort_unstable();
        assert_eq!(&*w.subtree(new), &under_new[..]);
        session.unroot(&[kept_old, kept_new]);
    }

    /// Every world made while worlds are reclaimed is kept with its ancestors, however many there are and however long
    /// their walks to a live ancestor take in all: none is freed, and none loses its parent.
    #[test]
    fn every_world_made_during_reclamation_is_kept() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        let (root, kept) = live_world(session.vm_mut(), 0);
        for _ in 0..10_000 {
            session.vm_mut().alloc_world(root);
        }
        // The dead worlds' ids are free when the next cycle starts, and most of the table.
        session.collect_garbage();
        let vm = session.vm_mut();
        let (free, n) = {
            let w = vm.heap.worlds.as_deref().unwrap();
            (w.free.len(), w.parent.len())
        };
        assert!(2 * free > n, "{free} of {n} worlds are free");
        vm.gc_start_for_test();
        // A chain as long as the free list, each world under the last, all made between two steps: they reuse the
        // free ids, and keeping them walks two hops for each, more than there are worlds.
        let mut chain = Vec::new();
        step_cycle(vm, |vm| {
            if chain.is_empty() {
                let mut at = root;
                for _ in 0..free {
                    at = vm.alloc_world(at);
                    chain.push(at);
                }
            }
        });
        assert_eq!(chain.len(), free);
        check_world_tree(vm);
        let w = vm.heap.worlds.as_deref().unwrap();
        let mut parent = root;
        for &x in &chain {
            assert_eq!(
                w.parent[x as usize], parent,
                "world {x}, made during reclamation, lost its parent"
            );
            parent = x;
        }
        assert!(w.within(parent, root));
        session.unroot(&[kept]);
    }

    /// The stage world reclamation is in, if it is in progress.
    fn reclaim_stage(vm: &Vm) -> Option<&'static str> {
        vm.gc.reclaim.as_deref().map(|r| r.stage_for_test())
    }

    /// Whether reclamation has judged which worlds live (the heap scanned) and unlinked none yet.
    fn judged_before_unlink(vm: &Vm) -> bool {
        matches!(reclaim_stage(vm), Some("Ancestors" | "Disarm"))
    }

    /// A continuation captured after reclamation scanned the heap names its handler's whole subtree, dead worlds still
    /// linked under it included. Those are kept: none is freed, so no world made later reuses an id the continuation
    /// still names, and a copy of it never takes an unrelated world for one of its own.
    #[test]
    fn a_continuation_captured_while_worlds_are_reclaimed_keeps_every_world_it_names() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        // `k1`, one-shot, is captured before anything is made under its handler's world, and runs in that world again.
        // `resume` runs it in a multi-shot handler, whose world it moves under, and that captures `k2` over both.
        let api = session
            .enter(|ctx| {
                let out = ctx.eval_module(
                    r#"
                      const Wait = Fx.op("Wait"), Park = Fx.op("Park")
                      let k1, k2
                      Fx.handle(() => {
                        const box = { n: Fx.perform(Wait, 0) }
                        return Fx.perform(Park, box) + box.n
                      }, {
                        [Wait](v, k) { k1 = k; return "waiting" },
                      }, { oneShot: true })
                      return {
                        first() { return k1 },
                        resume() {
                          const k = k1
                          k1 = null
                          Fx.handle(() => k.resume(7), { [Park](box, k) { k2 = k; return "parked" } })
                          return k2
                        },
                        shots() { return k2.resume(1) * 100 + k2.resume(2) },
                      }
                    "#,
                    "wait.js",
                );
                ctx.root(out.unwrap()).unwrap()
            })
            .unwrap();
        let call = |session: &mut LiveSession, name: &str| {
            session
                .enter(|ctx| {
                    let o = ctx.get_root(api).unwrap();
                    let f = ctx.get(o, name).unwrap();
                    ctx.call(f, o, &[]).unwrap().v
                })
                .unwrap()
        };
        let k1 = call(&mut session, "first");
        let vm = session.vm_mut();
        let Value::Obj(k1) = k1 else {
            panic!("no continuation")
        };
        let Kind::Continuation(c) = &vm.heap[k1 as usize].kind else {
            panic!("no continuation")
        };
        let world = c.world;
        vm.gc_collect_full();
        // Worlds under it that nothing names (shots that are over), and many more elsewhere, so reclamation takes
        // steps.
        let dead: Vec<u32> = (0..64).map(|_| vm.alloc_world(world)).collect();
        for _ in 0..200_000 {
            vm.alloc_world(0);
        }
        vm.gc_start_for_test();
        let mut k2 = None;
        let mut steps = 0;
        loop {
            let vm = session.vm_mut();
            if vm.gc_step_one_for_test() {
                break;
            }
            steps += 1;
            assert!(steps < 10_000_000, "the cycle never ended");
            if k2.is_none() && judged_before_unlink(vm) {
                // A multi-shot handler resumes `k1`, whose world moves under the handler's with its dead children,
                // and captures `k2` over all of them.
                let made = call(&mut session, "resume");
                let Value::Obj(id) = made else {
                    panic!("no second continuation")
                };
                k2 = Some(id);
                // The session may finish the cycle as it goes idle, after the capture: what matters is that the
                // capture named worlds reclamation had judged dead and not unlinked yet.
                let vm = session.vm_mut();
                let Kind::Continuation(c) = &vm.heap[id as usize].kind else {
                    panic!("no second continuation")
                };
                assert!(
                    dead.iter().all(|x| c.worlds.contains(x)),
                    "the capture did not name the dead worlds"
                );
            }
        }
        let Some(k2) = k2 else {
            panic!("reclamation never reached the point of the capture")
        };
        let vm = session.vm_mut();
        check_world_tree(vm);
        let (own, names) = match &vm.heap[k2 as usize].kind {
            Kind::Continuation(c) => (c.world, c.worlds.to_vec()),
            _ => panic!("no second continuation"),
        };
        {
            let w = vm.heap.worlds.as_deref().unwrap();
            for &x in &names {
                assert_ne!(
                    w.parent[x as usize],
                    crate::worlds::FREE_WORLD,
                    "world {x}, which the continuation names, was freed"
                );
                assert!(w.within(x, own), "world {x} left the continuation's tree");
            }
        }
        // Every free id is reused, under a world of its own: none is one the continuation names.
        let free = vm.heap.worlds.as_deref().unwrap().free.len();
        let unrelated = vm.alloc_world(0);
        let made: Vec<u32> = (0..free).map(|_| vm.alloc_world(unrelated)).collect();
        for x in &made {
            assert!(
                !names.contains(x),
                "world {x}, made under another world, is one the continuation names"
            );
        }
        check_world_tree(vm);
        // Both shots run, each in copies of the continuation's own worlds.
        let shots = call(&mut session, "shots");
        assert!(
            matches!(shots, Value::Num(n) if n == 809.0),
            "the shots gave {:?}",
            shots.as_num()
        );
        check_world_tree(session.vm_mut());
        session.unroot(&[api]);
    }

    /// A world moved under another while worlds are reclaimed keeps its new parent: the parent is kept with its
    /// ancestors, even one marking found nothing in.
    #[test]
    fn a_world_moved_while_worlds_are_reclaimed_keeps_its_new_parent() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        let vm = session.vm_mut();
        // A cycle in progress (one a stress run began) would free the empty worlds made below as it ends.
        vm.gc_collect_full();
        let (child, kept) = live_world(vm, 0);
        let grand = vm.alloc_world(0);
        let parent = vm.alloc_world(grand);
        for _ in 0..200_000 {
            vm.alloc_world(0);
        }
        vm.gc_start_for_test();
        let mut moved = false;
        step_cycle(vm, |vm| {
            if !moved && judged_before_unlink(vm) {
                vm.worlds_mut().reparent(child, parent);
                moved = true;
            }
        });
        assert!(moved, "reclamation never reached the point of the move");
        check_world_tree(vm);
        let w = vm.heap.worlds.as_deref().unwrap();
        for x in [parent, grand] {
            assert_ne!(
                w.parent[x as usize],
                crate::worlds::FREE_WORLD,
                "world {x} was freed"
            );
        }
        assert_eq!(w.parent[child as usize], parent);
        assert_eq!(w.parent[parent as usize], grand);
        assert!(w.within(child, grand));
        session.unroot(&[kept]);
    }

    /// A chain of worlds made while worlds are reclaimed, each under the last and each with a fresh id past the table
    /// marking saw, is kept in time linear in its length: each world's walk stops at the first world already kept.
    #[test]
    fn keeping_a_chain_of_fresh_worlds_takes_linear_work() {
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        let vm = session.vm_mut();
        vm.gc_collect_full();
        let (root, kept) = live_world(vm, 0);
        for _ in 0..100 {
            vm.alloc_world(root);
        }
        assert!(vm.heap.worlds.as_deref().unwrap().free.is_empty());
        vm.gc_start_for_test();
        let length = 20_000;
        let mut chain = Vec::new();
        let (mut work, mut steps) = (0, 0);
        loop {
            let reclaiming = vm.gc.reclaim.is_some();
            let done = vm.gc_step_one_for_test();
            if reclaiming {
                work += vm.gc.step_work;
            }
            if done {
                break;
            }
            steps += 1;
            assert!(steps < 10_000_000, "the cycle never ended");
            if chain.is_empty() && vm.gc.reclaim.is_some() {
                let mut at = root;
                for _ in 0..length {
                    at = vm.alloc_world(at);
                    chain.push(at);
                }
            }
        }
        assert_eq!(chain.len(), length);
        let n = vm.heap.worlds.as_deref().unwrap().parent.len();
        let bound = 4 * (vm.heap.len() + vm.cells.len() + n) + 8 * length;
        assert!(
            work <= bound,
            "reclamation did {work} work units keeping {length} fresh worlds (bound {bound})"
        );
        check_world_tree(vm);
        let w = vm.heap.worlds.as_deref().unwrap();
        let mut parent = root;
        for &x in &chain {
            assert_eq!(w.parent[x as usize], parent, "world {x} lost its parent");
            parent = x;
        }
        session.unroot(&[kept]);
    }

    /// Runs the cycle `gc_start_for_test` began in the smallest steps. Returns the most work a step did.
    fn most_step_work(vm: &mut Vm) -> usize {
        step_cycle(vm, |_| {})
    }

    /// A step stays within its budget however wide one frame a trailed coroutine saved is: marking walks a saved
    /// frame's arguments and upvalues a range at a time, rather than the whole frame as one part.
    #[test]
    fn gc_steps_stay_bounded_however_wide_a_trailed_coroutines_saved_frame_is() {
        let n = 100_000;
        let rt = Runtime::make();
        let mut session = rt
            .live_session("return undefined;", &ProgramOptions::new())
            .unwrap();
        // An async function called with `n` arguments it declares no parameters for waits in a multi-shot handler's
        // world; the continuation is captured, and the wake trails the coroutine with the frame it saved, whose extra
        // arguments are the `n` objects.
        let code = format!(
            r#"
              const Park = Fx.op("Park")
              let k, go
              async function wide() {{
                await new Promise(r => {{ go = r }})
                return arguments.length
              }}
              const args = []
              for (let i = 0; i < {n}; i++) args.push({{ i }})
              let done
              Fx.handle(() => {{
                done = wide(...args)
                return Fx.perform(Park, 0)
              }}, {{ [Park](v, kk) {{ k = kk; return 0 }} }})
              go()
              return [k, done]
            "#
        );
        let root = session
            .enter(|ctx| {
                let kept = ctx.eval_module(&code, "wide.js").unwrap();
                ctx.root(kept).unwrap()
            })
            .unwrap();
        let vm = session.vm_mut();
        let (k, saved) = (0..vm.heap.len())
            .find_map(|i| match vm.heap.get(i).map(|o| &o.kind) {
                Some(Kind::Continuation(c)) => c.trail.as_ref().and_then(|t| {
                    t.coroutines
                        .values()
                        .filter_map(|(s, _, _)| s.as_deref())
                        .find(|s| s.frame.as_ref().is_some_and(|f| f.extra.len() >= n))
                        .map(|s| (i, s.clone()))
                }),
                _ => None,
            })
            .expect("a trail keeps the coroutine's saved frame with its arguments");
        vm.gc_collect_full();
        vm.gc_start_for_test();
        let most = most_step_work(vm);
        assert!(
            most <= Vm::GC_STEP_BOUND,
            "a step did {most} work units with a saved frame of {n} arguments (bound {})",
            Vm::GC_STEP_BOUND
        );
        // The same frame with as many upvalues, each a cell that alone keeps an object.
        let mut wide = saved;
        let upvals: Vec<u32> = (0..n)
            .map(|i| {
                let o = vm.alloc(Obj::new(None, Kind::Array(vec![Value::Num(i as f64)])));
                let c = vm.new_cell() as u32;
                vm.cells[c as usize] = crate::value::Slot::pack(Value::Obj(o));
                c
            })
            .collect();
        if let Some(f) = wide.frame.as_deref_mut() {
            f.upvals = upvals.into();
        }
        match &mut vm.heap.raw_mut(k).kind {
            Kind::Continuation(c) => c
                .trail
                .as_deref_mut()
                .expect("a trail")
                .coroutines
                .insert(u32::MAX, (Some(Box::new(wide)), None, None)),
            _ => panic!("not a continuation"),
        };
        vm.gc_collect_full();
        vm.gc_start_for_test();
        let most = most_step_work(vm);
        assert!(
            most <= Vm::GC_STEP_BOUND,
            "a step did {most} work units with a saved frame of {n} upvalues (bound {})",
            Vm::GC_STEP_BOUND
        );
        session.unroot(&[root]);
    }

    /// In a run with weak tables the barrier queues each white object it traces for marking to see again, black
    /// already. A step pays for each it takes, so a backlog the program queues between two steps is taken over
    /// later steps rather than all in one.
    #[test]
    fn gc_steps_pay_for_each_black_object_the_barrier_queued() {
        let n = 200_000;
        let rt = Runtime::make();
        let mut session = rt
            .live_session(
                "const wm = new WeakMap(); wm.set({}, 1); return undefined;",
                &ProgramOptions::new(),
            )
            .unwrap();
        let vm = session.vm_mut();
        assert!(vm.heap.weak, "the run has made a weak table");
        vm.gc_collect_full();
        let ids: Vec<Id> = (0..n)
            .map(|_| vm.alloc(Obj::new(None, Kind::Ordinary)))
            .collect();
        let list = vm.new_array(ids.iter().map(|&id| Value::Obj(id)).collect());
        let root = vm.live.as_deref_mut().unwrap().insert(list).unwrap();
        vm.gc_start_for_test();
        // Before marking reaches the list, the program writes each of its objects: the barrier traces each and
        // queues it.
        let before = vm.gc_grey_len_for_test();
        for &id in &ids {
            vm.heap[id as usize].flags |= FROZEN;
        }
        let queued = vm.gc_grey_len_for_test() - before;
        assert_eq!(queued, n, "the barrier queued {queued} of {n} objects");
        // Each entry a step takes costs a unit, and what it pushes only lengthens the stack: a step may shorten it
        // by no more than the work it may do.
        let mut steps = 0;
        loop {
            let grey = vm.gc_grey_len_for_test();
            let done = vm.gc_step_one_for_test();
            let taken = grey.saturating_sub(vm.gc_grey_len_for_test());
            assert!(
                taken <= Vm::GC_STEP_BOUND && vm.gc.step_work <= Vm::GC_STEP_BOUND,
                "a step took {taken} queued objects for {} work units (bound {})",
                vm.gc.step_work,
                Vm::GC_STEP_BOUND
            );
            if done {
                break;
            }
            steps += 1;
            assert!(steps < 10_000_000, "the cycle never ended");
        }
        session.unroot(&[root]);
    }
}
