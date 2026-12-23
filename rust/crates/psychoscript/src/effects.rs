//! Algebraic effects: `Fx.op`, `Fx.handle`, `Fx.perform` and first-class delimited continuations, as the
//! reference's `src/effects.ts` has them.
//!
//! - `Fx.handle(body, handlers, options)` pushes a marker: a native frame (`NativeOp::Effects`, `HANDLE`) whose
//!   slots are `[handler, body, phase]`, the handler a `Kind::Handler` object no program sees (its clauses, its
//!   options and its world). The frame's step calls the body, and applies the `return` or `throw` clause to how it
//!   ends. A marker whose body runs keeps its handler's id in the frame's `yield_pc`, which native frames do not
//!   otherwise use, so `Fx.perform` finds it from the frames alone, whatever stack the slots are on.
//! - `Fx.perform(op, arg)` looks down the frames for the nearest marker with a clause for `op`, parks the frames
//!   above it as they are (`Vm::park_range`, which keeps running generators and native frames such as
//!   `Array.prototype.map`'s), pops the marker and calls the clause with `arg` and a `Kind::Continuation` holding the
//!   parked frames, in the marker's place: what the clause returns is what `Fx.handle` returns.
//! - `k.resume(v)` (or `k(v)`) pushes a marker for the handler again, the parked frames above it (as they were, not as
//!   the base of a run) and a `DELIVER` frame whose step hands `v` to the frame that performed, as that call's result;
//!   `k.throw(e)` throws `e` there instead. A one-shot continuation (`oneShot: true`) gives its own frames back; a
//!   multi-shot one copies them, and every object and cell of its worlds they reach, into fresh worlds
//!   (`relocate.rs`), from the heap as it was when it was captured (`worlds.rs`). Under `isolate: false` only the
//!   control state is copied (handlers, promises and the functions that settle them), from capture time too.
//! - A one-shot continuation an outer fork copies stays one continuation: its copies share a consumption token, so
//!   resuming any of them uses them all. A continuation owns the coroutine records of the async frames it parked
//!   until they run again, and the collector frees them with it.
//! - Resuming counts the continuation's frames toward the call-stack limit as a call does, before anything is copied
//!   or used.
//! - Nothing parks across a Rust frame: a continuation is refused (a TypeError) where the frames above the marker
//!   include the base of a nested run (a getter, a conversion such as `valueOf`, a callback a built-in calls from Rust)
//!   or a conversion's restartable frame, or where `perform` or `resume` themselves were called from Rust.
//! - Also implements `k.abort()` finally unwinding + `ResourceGuard`, async `HandlerEnv` propagation +
//!   `DelimitedScheduler` (`Fx.runDelimited`, `Fx.explorePromises`), the native 3-level progressive SDK
//!   (`Fx.define`, `Fx.intercept`/`handler`/`collector`, `Fx.use`/`provide`/`stack`/`run`), and `HostEffect` bridges.

pub(crate) mod abort;
pub(crate) mod work;

use std::collections::VecDeque;

use rustc_hash::FxHashMap;

use crate::builtins::arg;
use crate::native::{Frame as Slots, Input, NativeOp, Step};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{FrameKind, Handler, NO_YIELD, Res, SavedFrame, Vm};

/// What every lexical op's key starts with, followed by its random nonce; a string `Fx.perform` names can never
/// match a clause whose key starts with it.
pub const LEXICAL_PREFIX: &str = "\0eff-cap:";

/// The name (and key) of the op a delimited sub-scheduler performs at each scheduling point: `Fx.Schedule`.
pub const SCHEDULE_OP_NAME: &str = "Fx.Schedule";

/// The native frame steps of `NativeOp::Effects`.
pub const HANDLE: u16 = 0;
pub const CLAUSE: u16 = 1;
pub const DELIVER: u16 = 2;
pub const ABORT_BARRIER: u16 = 3;
pub const FORK_RESUME: u16 = 4;
pub const DELIMITED_RUN: u16 = 5;
pub const EXPLORE_SCHEDULE: u16 = 6;
pub const SDK_APPLY: u16 = 7;
pub const SDK_CALL: u16 = 8;
pub const SDK_INTERCEPT: u16 = 9;
pub const SDK_PIPELINE: u16 = 10;
pub const HOST_EFFECT_WAIT: u16 = 11;
pub const SUSPEND_SERIALIZE: u16 = 12;
const EXPLORE_REPORT: u16 = 13;
pub(crate) const ABORT_DRIVER: u16 = 14;
const ABORT_CALLBACK: u16 = 15;
const ABORT_STEP: u16 = 16;

/// `HandlerSpec::flags` and `Cont::flags`.
pub const SHALLOW: u8 = 1;
pub const ISOLATE: u8 = 2;
pub const ONE_SHOT: u8 = 4;
/// A resumed shallow handler: its op clauses no longer match.
pub const OPS_OFF: u8 = 8;
/// The body is an async function, whose promise the `return` and `throw` clauses apply to once it settles.
pub const ASYNC: u8 = 16;
/// `HandlerSpec::flags` only. A resolver may have escaped into shared guest data.
const HAS_RESOLVERS: u8 = 32;
/// `Cont::flags`: this continuation has been aborted by `k.abort()` and can no longer be resumed or cloned.
pub const ABORTED: u8 = 32;
/// `Cont::flags`: captured after an `await` or inside a `.then`/`.finally`/thenable callback; resuming clones the
/// pending promise chain onto a fresh per-shot answer promise.
pub const ASYNC_CHAINED: u8 = 64;
/// `Cont::flags`: captured via an `Fx.define` namespace operation's perform (unforgeable tuple-arg marker).
pub const PERFORMED_TUPLE: u8 = 128;

/// Maximum argument count accepted by SDK arity padding (matches `u16::MAX`).
const MAX_SDK_ARITY: usize = u16::MAX as usize;

/// `HandlerData::flags` (per-activation flags, distinct from shared `HandlerSpec::flags`).
pub const H_FROM_ASYNC_WAKE: u8 = 1;
pub const H_CHAINED: u8 = 2;
pub const H_OPS_OFF: u8 = 4;
pub(crate) const H_DELIVERED: u8 = 8;

/// `ResourceGuard::flags`.
pub const GUARD_ONE_SHOT: u8 = 1;
pub const GUARD_ALLOW_SERIALIZE: u8 = 2;
pub const GUARD_RELEASED: u8 = 4;

/// Slots of a `HANDLE` frame.
const H_HANDLER: usize = 0;
const H_BODY: usize = 1;
const H_PHASE: usize = 2;

/// Slots of an `ABORT_BARRIER` frame.
const AB_PARENT_WORLD: usize = 0;
const AB_GUARDS: usize = 1;
const AB_REASON: usize = 2;
const AB_PHASE: usize = 3;
const AB_IDX: usize = 4;
const AB_ERR: usize = 5;
const AB_SAVED_DELIMITED: usize = 6;
/// Promise of an async `finally` frame that suspended on `await` during abort unwinding (else `Undef`).
pub(crate) const AB_PENDING_ASYNC: usize = 7;

/// Slots of a `FORK_RESUME` frame.
const FR_HOOKS: usize = 0;
const FR_INFO: usize = 1;
const FR_IDX: usize = 2;
const FR_K: usize = 3;
const FR_VAL: usize = 4;
const FR_FLAGS: usize = 5;
const FR_DONE: usize = 6;

/// Slots of a `DELIMITED_RUN` frame.
const DR_SCHED: usize = 0;
const DR_FN: usize = 1;
const DR_PROMISE: usize = 2;
const DR_PHASE: usize = 3;
const DR_FIFO: usize = 4;
const DR_STEPS: usize = 5;
const DR_TASKS: usize = 6;
const DR_REPLAY: usize = 7;
const DR_CURSOR: usize = 8;
const DR_CONTENTION: usize = 9;

/// Slots of an `EXPLORE_SCHEDULE` frame.
const ES_COUNT: usize = 0;
const ES_K: usize = 1;
const ES_SEEN: usize = 2;
const ES_MAX: usize = 3;
const ES_OUT: usize = 4;
const ES_IDX: usize = 5;
const ES_RANDOM: usize = 6;

/// Linear / affine resource lifecycle guard (`Fx.guard`).
#[derive(Clone)]
pub struct ResourceGuard {
    pub name: Atom,
    pub flags: u8,
    pub on_fork: Value,
    pub on_suspend: Value,
    pub on_abort: Value,
}

impl ResourceGuard {
    #[inline]
    pub fn one_shot_only(&self) -> bool {
        self.flags & GUARD_ONE_SHOT != 0
    }

    #[inline]
    pub fn allow_serialize(&self) -> bool {
        self.flags & GUARD_ALLOW_SERIALIZE != 0
    }

    #[inline]
    pub fn released(&self) -> bool {
        self.flags & GUARD_RELEASED != 0
    }

    #[inline]
    pub fn release(&mut self) {
        self.flags |= GUARD_RELEASED;
    }
}

/// An effect operation. A lexical op's key is its capability: `LEXICAL_PREFIX` and a random nonce, never shown.
#[derive(Clone)]
pub struct EffectOp {
    pub name: Atom,
    pub key: Atom,
    pub named: bool,
}

/// An `Fx.define(namespace, options?)` namespace: a frozen object whose operations are made the first time a program
/// reads them (`namespace_member`), so it needs no runtime spec. Each made operation is a native performing the op
/// `<name>.<op>` (or, for a lexical namespace, the capability `<prefix>.<op>`) with its arguments as one tuple, kept as
/// a hidden, frozen own property. A namespace and what it makes belong to the whole run, as ops do: no world owns them.
#[derive(Clone)]
pub struct EffectNamespace {
    pub name: Atom,
    /// The namespace itself for a named one; a lexical one's capability, `LEXICAL_PREFIX` and a random nonce.
    pub prefix: Atom,
    pub lexical: bool,
}

/// Names a namespace never makes an operation for: its own metadata, `ops`, `then` (so `await` never takes it for a
/// thenable), the handler clause keys, `Object.prototype`'s members and `toJSON`. The reference's
/// `NAMESPACE_RESERVED` is the same list.
pub const NAMESPACE_RESERVED: &[&str] = &[
    "namespace",
    "name",
    "lexical",
    "ops",
    "then",
    "return",
    "throw",
    "*",
    "constructor",
    "toString",
    "toLocaleString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "toJSON",
];

/// Immutable handler clauses and options, shared by a `HandlerData` activation and any `HandlerEnv` captured across
/// `await` / `.then` boundaries.
#[derive(Clone, Default)]
pub struct HandlerSpec {
    /// Op clauses by the op's key.
    pub clauses: Vec<(Atom, Value)>,
    pub wildcard: Value,
    pub ret: Value,
    pub throw: Value,
    pub flags: u8,
}

impl HandlerSpec {
    /// The clause for an op with this key, and whether it is the wildcard. A lexical op matches only its own clause.
    pub(crate) fn clause(&self, key: Atom, lexical: bool, ops_off: bool) -> Option<(Value, bool)> {
        if ops_off || self.flags & OPS_OFF != 0 {
            return None;
        }
        if let Some((_, f)) = self.clauses.iter().find(|(k, _)| *k == key) {
            return Some((*f, false));
        }
        if !lexical && !matches!(self.wildcard, Value::Undef) {
            return Some((self.wildcard, true));
        }
        None
    }
}

/// One live handler activation on the stack, pairing a shared `HandlerSpec` with its worlds, saved delimited
/// scheduler, and async settlement target.
#[derive(Clone, Default)]
pub struct HandlerData {
    pub spec: Id,
    /// The world the body runs in, and the one the handler was entered from.
    pub world: u32,
    pub parent: u32,
    pub saved_delimited: Option<Id>,
    pub async_settling: Option<Id>,
    /// Leaf environments in current registration order, with their promise sources.
    pub work: Option<Id>,
    /// Shared handles mapped to this shot's promise and resolver state.
    pub aliases: Option<Id>,
    pub flags: u8,
}

/// Each registration has its own chain. While detached, the leaf owns the job
/// and parked stack. A live await keeps its stack in the coroutine table.
#[derive(Clone, Default)]
pub struct HandlerEnv {
    pub handler: Id,
    pub world: u32,
    pub parent: Option<Id>,
    pub pending: Option<Box<work::Pending>>,
    pub parked: Option<Box<SavedFrame>>,
}

/// First-class delimited microtask scheduler (`Fx.runDelimited` / `Fx.explorePromises`).
#[derive(Clone, Default)]
pub struct DelimitedScheduler {
    pub queue: VecDeque<crate::vm::Job>,
    pub prev: Option<Id>,
    pub active: bool,
}

/// Trailed before-image of a coroutine: `(saved, promise, handler_env)`.
pub(crate) type TrailedCoroutine = (Option<Box<SavedFrame>>, Option<Id>, Option<Id>);

/// What a multi-shot continuation's worlds were as it was captured, where it differs from the heap now: each
/// object's, cell's, and coroutine's state before its first write since. Under `isolate: false` only control state
/// (handlers, promises and their resolving functions) is kept, since the shots share everything else.
#[derive(Clone, Default)]
pub struct Trail {
    /// Each before-image is shared, never written once kept: the collector's marking holds on to the one it is in
    /// across steps (`Marker::trace_trail`), and a copy of the trail copies none.
    pub objs: Ordered<Id, std::sync::Arc<Obj>>,
    pub cells: Ordered<u32, Slot>,
    /// Coroutines in covered worlds whose saved frames / handler_env were mutated after capture.
    pub coroutines: Ordered<u32, TrailedCoroutine>,
    /// Whether the write barrier knows of it (`Heap::arm`): a copy's trail is armed only once the copy is complete,
    /// and disarming one that never was changes nothing.
    pub armed: bool,
}

/// One of a trail's tables (its before-images, cells or coroutines), which also lists its keys in the order they were
/// first kept. Entries are only ever added (a relocation replaces the whole table), so a position in that list stays
/// valid while the table grows, and the collector's marking walks a trail by position a part per step
/// (`Marker::trace_trail`) without first collecting its keys. Reads go to the map, whose iteration order is unchanged.
#[derive(Clone)]
pub struct Ordered<K, V> {
    map: FxHashMap<K, V>,
    order: Vec<K>,
}

impl<K, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Ordered {
            map: FxHashMap::default(),
            order: Vec::new(),
        }
    }
}

impl<K: Copy + Eq + std::hash::Hash, V> Ordered<K, V> {
    pub(crate) fn heap_bytes(&self) -> usize {
        crate::mem_stats::vec_bytes(&self.order).saturating_add(
            crate::mem_stats::hash_table_bytes::<(K, V)>(self.map.capacity()),
        )
    }

    /// Keeps `value` for `key`, replacing an earlier one.
    pub fn insert(&mut self, key: K, value: V) {
        if self.map.insert(key, value).is_none() {
            self.order.push(key);
        }
    }

    /// The `i`-th key kept, with its value.
    pub(crate) fn entry_at(&self, i: usize) -> Option<(K, &V)> {
        let key = *self.order.get(i)?;
        self.map.get(&key).map(|v| (key, v))
    }
}

impl<K, V> std::ops::Deref for Ordered<K, V> {
    type Target = FxHashMap<K, V>;

    fn deref(&self) -> &FxHashMap<K, V> {
        &self.map
    }
}

impl<'a, K, V> IntoIterator for &'a Ordered<K, V> {
    type Item = (&'a K, &'a V);
    type IntoIter = std::collections::hash_map::Iter<'a, K, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.map.iter()
    }
}

impl<K, V> IntoIterator for Ordered<K, V> {
    type Item = (K, V);
    type IntoIter = std::collections::hash_map::IntoIter<K, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.map.into_iter()
    }
}

/// A captured delimited continuation.
#[derive(Clone)]
pub struct Cont {
    /// The body's frames, above the handler's marker; `None` once a one-shot continuation resumed or aborted.
    pub saved: Option<Box<SavedFrame>>,
    /// The handler (a `Kind::Handler`) as it was captured.
    pub handler: Id,
    /// The handler's world, and every world below it as it was captured, ascending.
    pub world: u32,
    pub worlds: Box<[u32]>,
    /// The world the performing code ran in.
    pub active: u32,
    /// The op's name, for `k.op` and messages.
    pub op: Atom,
    pub used: u32,
    pub flags: u8,
    /// Every multi-shot continuation's: what its worlds were as it was captured.
    pub trail: Option<Box<Trail>>,
    /// Shared shot counter (a `Kind::SharedCell(Value::Num(count))` no world owns): shared across `k.clone()` and
    /// outer multi-shot forks so one-shot consumption and linear/affine resource guard fork limits hold across every
    /// copy of a continuation.
    pub shot_state: Id,
    /// The coroutine records of the async frames among `saved`, with their promises: the continuation owns them until
    /// its frames run again, and the collector frees them with it (see `Vm::forget_effect_obj`).
    pub asyncs: Vec<(u32, Id)>,
    /// Unreleased `ResourceGuard`s active in `worlds` at capture, paired with each guard's logical owning world.
    pub guards: Vec<(Id, u32)>,
    /// Active delimited scheduler at the moment of `Fx.perform`, restored on resume / abort.
    pub saved_delimited: Option<Id>,
    /// Outer answer promise for async handlers / `.then` callbacks (`ASYNC_CHAINED` substitutes this per shot).
    pub async_settling: Option<Id>,
}

impl Cont {
    /// How many times this logical continuation (or any clone / outer fork copy of it) has been resumed.
    pub(crate) fn shot_count(&self, vm: &Vm) -> u32 {
        match vm.heap.get(self.shot_state as usize).map(|o| &o.kind) {
            Some(Kind::SharedCell(Value::Num(n))) if *n > 0.0 => *n as u32,
            _ => 0,
        }
    }

    /// Whether a one-shot continuation was resumed already, through this copy or another.
    pub(crate) fn consumed(&self, vm: &Vm) -> bool {
        self.saved.is_none() || self.shot_count(vm) > 0
    }

    /// Whether this continuation has been aborted by `k.abort()`.
    pub(crate) fn aborted(&self) -> bool {
        self.flags & ABORTED != 0
    }
}

/// Allocates a fresh shared shot counter in world 0 (`Kind::SharedCell(Value::Num(0.0))`).
pub(crate) fn new_shot_state(vm: &mut Vm) -> Id {
    let world = std::mem::take(&mut vm.heap.world);
    let t = vm.alloc(Obj::new(None, Kind::SharedCell(Value::Num(0.0))));
    vm.heap.world = world;
    t
}

/// Increments a continuation's shared shot counter.
pub(crate) fn inc_shot_state(vm: &mut Vm, shot_state: Id) {
    if let Some(Kind::SharedCell(v)) = vm.heap.get(shot_state as usize).map(|o| &o.kind) {
        let next = match v {
            Value::Num(n) => *n + 1.0,
            _ => 1.0,
        };
        if let Kind::SharedCell(slot) = &mut vm.heap[shot_state as usize].kind {
            *slot = Value::Num(next);
        }
    }
}

/// A pending full host-effect invocation waiting for the driver (`program.rs`) to capture a `HostContinuation`
/// snapshot and run the registered `HostEffect` handler.
pub(crate) struct PendingHostEffect {
    pub op: String,
    pub arg: crate::HostValue,
    pub handler: crate::HostEffect,
}

/// Algebraic effects' own state in the VM.
#[derive(Default)]
pub struct EffectState {
    /// Lexical ops made, mixed into each one's nonce.
    pub(crate) ops: u64,
    // Derived cache. Source slots can be reused between session cells.
    lines: FxHashMap<u32, crate::run::LineIndex>,
    /// Set when an unhandled named effect reaches a full `HostEffect` continuation handler.
    pub(crate) pending_host: Option<PendingHostEffect>,
}

// ---------- setup ----------

pub fn setup(vm: &mut Vm) {
    let op = vm.realm.object_proto;
    let op_proto = vm.plain(op);
    vm.realm.std.effect_op = op_proto;
    vm.methods(
        op_proto,
        &[("toString", 0, op_to_string), ("valueOf", 0, op_to_string)],
    );
    crate::builtins::accessors(vm, op_proto, &["name", "key", "named"]);

    let k_proto = vm.plain(op);
    vm.realm.std.continuation = k_proto;
    vm.methods(
        k_proto,
        &[
            ("resume", 1, k_resume),
            ("resumeShallow", 1, k_resume_shallow),
            ("throw", 1, k_throw),
            ("abort", 1, k_abort),
            ("clone", 0, k_clone),
            ("toBytes", 0, k_to_bytes),
        ],
    );
    crate::builtins::accessors(vm, k_proto, &["used", "aborted", "op", "oneShot"]);

    let cont_global = vm.new_object();
    vm.methods(cont_global, &[("fromBytes", 1, effect_deserialize)]);
    vm.global("Continuation", Value::Obj(cont_global));

    let cell_proto = vm.plain(op);
    vm.realm.std.shared_cell = cell_proto;
    vm.methods(cell_proto, &[("get", 0, cell_get), ("set", 1, cell_set)]);
    crate::builtins::accessors(vm, cell_proto, &["value"]);

    let guard_proto = vm.plain(op);
    vm.realm.std.resource_guard = guard_proto;
    vm.methods(guard_proto, &[("release", 0, guard_release)]);
    crate::builtins::accessors(
        vm,
        guard_proto,
        &["released", "name", "oneShotOnly", "allowSerialize"],
    );

    let sched_proto = vm.plain(op);
    vm.realm.std.delimited_scheduler = sched_proto;

    let fx = vm.new_object();
    vm.methods(
        fx,
        &[
            ("define", 2, fx_define),
            ("intercept", 3, sdk_fx_intercept),
            ("handler", 3, sdk_fx_handler),
            ("collector", 3, sdk_fx_collector),
            ("use", 1, sdk_fx_use),
            ("provide", 2, sdk_fx_provide),
            ("stack", 0, sdk_fx_stack),
            ("run", 1, sdk_fx_run),
            ("runWith", 1, sdk_fx_run_with),
            ("op", 1, effect_op),
            ("named", 1, effect_named),
            ("perform", 2, effect_perform),
            ("handle", 3, effect_handle),
            ("shallow", 2, effect_shallow),
            ("shared", 1, effect_shared),
            ("guard", 1, effect_guard),
            ("runDelimited", 1, effect_run_delimited),
            ("enqueueTask", 2, enqueue_task),
            ("randomState", 0, random_state),
            ("restoreRandomState", 1, restore_random_state),
            ("explorePromises", 2, effect_explore_promises),
            ("explorePromisesReport", 2, effect_explore_promises_report),
            ("serialize", 1, effect_serialize),
            ("deserialize", 1, effect_deserialize),
        ],
    );
    let star = vm.str_val("*");
    vm.constant(fx, "wildcard", star);
    let schedule = vm.atoms.intern(SCHEDULE_OP_NAME);
    let schedule = vm.alloc(Obj::new(
        Some(op_proto),
        Kind::EffectOp(Box::new(EffectOp {
            name: schedule,
            key: schedule,
            named: true,
        })),
    ));
    vm.realm.std.schedule_op = schedule;
    vm.constant(fx, "Schedule", Value::Obj(schedule));
    vm.global("Fx", Value::Obj(fx));
}

/// Internal native functions created at run time by `Fx.explorePromises`, `Fx.runDelimited`, `k.abort()`,
/// `HostEffect`, and the 3-level progressive SDK (`Fx.intercept`/`handler`/`collector`, `Fx.use` pipelines).
pub(crate) fn snapshot_natives() -> [(&'static str, crate::vm::NativeFn); 20] {
    [
        ("fx.explore_body", explore_body),
        ("fx.explore_return", explore_return),
        ("fx.explore_schedule", explore_schedule),
        ("fx.effect_perform", effect_perform),
        ("fx.sdk_perform_op_method", sdk_perform_op_method),
        ("fx.sdk_handler_apply", sdk_handler_apply),
        ("fx.sdk_clause_handler", sdk_clause_handler),
        ("fx.sdk_clause_intercept", sdk_clause_intercept),
        ("fx.sdk_collector_return", sdk_collector_return),
        ("fx.sdk_pipeline_use", sdk_pipeline_use),
        ("fx.sdk_pipeline_provide", sdk_pipeline_provide),
        ("fx.sdk_pipeline_concat", sdk_pipeline_concat),
        ("fx.sdk_pipeline_run", sdk_pipeline_run),
        ("fx.sdk_pipeline_run_with", sdk_pipeline_run_with),
        ("fx.sdk_pipeline_step_thunk", sdk_pipeline_step_thunk),
        ("fx.host_effect_fn_retry", host_effect_fn_retry),
        ("fx.abort_deferred_fulfill", abort_deferred_fulfill),
        ("fx.abort_deferred_reject", abort_deferred_reject),
        ("fx.abort_next", abort::next),
        ("fx.abort_failed", abort::failed),
    ]
}

/// What a saved continuation or state names by position in effects' own layout, for the build id (`snapshot::shape`):
/// the native frame steps and frame slots, the flag bits and the wire version of a continuation's payload. A build
/// that renumbers any of them can never read another's bytes.
pub(crate) const SHAPE: &[(&str, u64)] = &[
    ("contVersion", crate::snapshot::CONTINUATION_VERSION),
    ("HANDLE", HANDLE as u64),
    ("CLAUSE", CLAUSE as u64),
    ("DELIVER", DELIVER as u64),
    ("ABORT_BARRIER", ABORT_BARRIER as u64),
    ("ABORT_DRIVER", ABORT_DRIVER as u64),
    ("ABORT_CALLBACK", ABORT_CALLBACK as u64),
    ("ABORT_STEP", ABORT_STEP as u64),
    ("FORK_RESUME", FORK_RESUME as u64),
    ("DELIMITED_RUN", DELIMITED_RUN as u64),
    ("DR_FIFO", DR_FIFO as u64),
    ("DR_STEPS", DR_STEPS as u64),
    ("DR_TASKS", DR_TASKS as u64),
    ("DR_REPLAY", DR_REPLAY as u64),
    ("DR_CURSOR", DR_CURSOR as u64),
    ("DR_CONTENTION", DR_CONTENTION as u64),
    ("ES_RANDOM", ES_RANDOM as u64),
    ("EXPLORE_SCHEDULE", EXPLORE_SCHEDULE as u64),
    ("SDK_APPLY", SDK_APPLY as u64),
    ("SDK_CALL", SDK_CALL as u64),
    ("SDK_INTERCEPT", SDK_INTERCEPT as u64),
    ("SDK_PIPELINE", SDK_PIPELINE as u64),
    ("HOST_EFFECT_WAIT", HOST_EFFECT_WAIT as u64),
    ("SUSPEND_SERIALIZE", SUSPEND_SERIALIZE as u64),
    ("EXPLORE_REPORT", EXPLORE_REPORT as u64),
    ("AB_PENDING_ASYNC", AB_PENDING_ASYNC as u64),
    ("SHALLOW", SHALLOW as u64),
    ("ISOLATE", ISOLATE as u64),
    ("ONE_SHOT", ONE_SHOT as u64),
    ("OPS_OFF", OPS_OFF as u64),
    ("ASYNC", ASYNC as u64),
    ("ABORTED", ABORTED as u64),
    ("ASYNC_CHAINED", ASYNC_CHAINED as u64),
    ("PERFORMED_TUPLE", PERFORMED_TUPLE as u64),
];

// ---------- effect ops ----------

fn op_name_arg(vm: &mut Vm, v: &Value, what: &str) -> Result<String, Value> {
    match v {
        Value::Str(s) if !vm.text(*s).is_empty() => Ok(vm.text(*s).to_owned()),
        _ => Err(vm.type_error(&format!("{what} expects a non-empty string name."))),
    }
}

/// A fresh lexical capability: `LEXICAL_PREFIX` and a random version-4 UUID.
fn lexical_capability(vm: &mut Vm) -> Result<String, Value> {
    let n = {
        let st = vm.effects.get_or_insert_with(Default::default);
        st.ops += 1;
        st.ops
    };
    let mut b = crate::builtins::web::random_bytes(vm, 16)?;
    for (i, x) in n.to_le_bytes().iter().enumerate() {
        b[i] ^= x;
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = crate::builtins::bytes::hex_encode(&b);
    Ok(format!(
        "{LEXICAL_PREFIX}{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    ))
}

fn make_op(vm: &mut Vm, name: String, named: bool) -> Res {
    if name.starts_with(LEXICAL_PREFIX) {
        return Err(vm.type_error(
            "Effect operation names cannot start with the reserved lexical capability prefix.",
        ));
    }
    let key = if named {
        name.clone()
    } else {
        lexical_capability(vm)?
    };
    let name = vm.intern_key(&name)?;
    let key = vm.intern_key(&key)?;
    let proto = vm.realm.std.effect_op;
    // An op is the program's for the whole run: no world owns it.
    let world = std::mem::take(&mut vm.heap.world);
    let id = vm.alloc(Obj::new(
        Some(proto),
        Kind::EffectOp(Box::new(EffectOp { name, key, named })),
    ));
    vm.heap.world = world;
    Ok(Value::Obj(id))
}

fn effect_op(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let name = op_name_arg(vm, &arg(args, 0), "Fx.op")?;
    let named = match arg(args, 1) {
        opts @ Value::Obj(_) => {
            let k = vm.atoms.intern_static("named");
            let v = vm.get(&opts, k)?;
            vm.truthy(&v)
        }
        _ => false,
    };
    make_op(vm, name, named)
}

fn effect_named(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let name = op_name_arg(vm, &arg(args, 0), "Fx.named")?;
    make_op(vm, name, true)
}

// ---------- Fx.define namespaces ----------

/// A new `Fx.define` namespace, frozen, with its metadata as hidden own properties.
fn make_namespace(vm: &mut Vm, name: String, lexical: bool) -> Res {
    let prefix = if lexical {
        lexical_capability(vm)?
    } else {
        name.clone()
    };
    let name = vm.intern_key(&name)?;
    let prefix = vm.intern_key(&prefix)?;
    let proto = vm.realm.object_proto;
    let world = std::mem::take(&mut vm.heap.world);
    let id = vm.alloc(Obj::new(
        Some(proto),
        Kind::EffectNamespace(Box::new(EffectNamespace {
            name,
            prefix,
            lexical,
        })),
    ));
    vm.heap.world = world;
    let text = Value::Str(vm.atoms.atom_str(name));
    for (key, value) in [
        ("namespace", text),
        ("name", text),
        ("lexical", Value::Bool(lexical)),
    ] {
        let key = vm.atoms.intern_static(key);
        vm.heap.edit(id as usize, |o, shapes| {
            o.props.insert(key, value, FIXED, shapes)
        });
    }
    vm.heap[id as usize].flags |= NON_EXTENSIBLE | SEALED | FROZEN;
    Ok(Value::Obj(id))
}

/// The operation a namespace makes for a read of `key` it has no own property for: the native performing
/// `<name>.<key>`, now kept as a hidden, frozen own property. `None` for a symbol or a reserved name.
pub(crate) fn namespace_member(vm: &mut Vm, id: Id, key: Atom) -> Option<Value> {
    if key <= SYM_LAST {
        return None;
    }
    let Kind::EffectNamespace(ns) = &vm.heap[id as usize].kind else {
        return None;
    };
    let ns = (**ns).clone();
    let member = vm.atoms.text(key).to_owned();
    if NAMESPACE_RESERVED.contains(&member.as_str())
        || vm.heap[id as usize]
            .props
            .find(key, &vm.heap.shapes)
            .is_some()
    {
        return None;
    }
    let name = format!("{}.{member}", vm.atoms.text(ns.name));
    let op_key = format!("{}.{member}", vm.atoms.text(ns.prefix));
    let name = vm.intern_key(&name).ok()?;
    let op_key = vm.intern_key(&op_key).ok()?;
    let op_proto = vm.realm.std.effect_op;
    let fn_proto = vm.realm.function_proto;
    let world = std::mem::take(&mut vm.heap.world);
    let op = vm.alloc(Obj::new(
        Some(op_proto),
        Kind::EffectOp(Box::new(EffectOp {
            name,
            key: op_key,
            named: !ns.lexical,
        })),
    ));
    let perform = vm.alloc(Obj::new(
        Some(fn_proto),
        Kind::Native {
            f: sdk_perform_op_method,
            data: Slot::pack(Value::Obj(op)),
            name: key,
            length: 0,
            ctor: false,
            fast: crate::object::FastMath::None,
        },
    ));
    vm.heap.world = world;
    vm.heap.edit(id as usize, |o, shapes| {
        o.props.insert(key, Value::Obj(perform), FIXED, shapes)
    });
    vm.charge_heap(crate::heap::PROPERTY_BYTES);
    Some(Value::Obj(perform))
}

/// The op a namespace's operation `key` performs, made now if the program has not read it yet; `None` for a reserved
/// name.
fn namespace_op(vm: &mut Vm, id: Id, key: Atom) -> Option<Value> {
    let own = vm.heap[id as usize]
        .props
        .prop(key, &vm.heap.shapes)
        .filter(|p| p.flags & ACCESSOR == 0)
        .map(|p| p.value());
    let perform = match own {
        Some(v) => v,
        None => namespace_member(vm, id, key)?,
    };
    let Value::Obj(fid) = perform else {
        return None;
    };
    match vm.native_data(fid) {
        Value::Obj(op) if matches!(vm.heap[op as usize].kind, Kind::EffectOp(_)) => {
            Some(Value::Obj(op))
        }
        _ => None,
    }
}

fn namespace_id(vm: &Vm, v: &Value) -> Option<Id> {
    match v {
        Value::Obj(id) if matches!(vm.heap[*id as usize].kind, Kind::EffectNamespace(_)) => {
            Some(*id)
        }
        _ => None,
    }
}

/// `{ lexical }` of an `Fx.define` options value, read as the reference's
/// `Boolean(options && options.lexical)`.
fn lexical_option(vm: &mut Vm, options: &Value) -> Result<bool, Value> {
    match options {
        opts @ Value::Obj(_) => {
            let k = vm.atoms.intern_static("lexical");
            let v = vm.get(opts, k)?;
            Ok(vm.truthy(&v))
        }
        _ => Ok(false),
    }
}

/// `Fx.define(namespace, options?)`.
fn fx_define(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let name = match arg(args, 0) {
        Value::Str(s) if !vm.text(s).is_empty() => vm.text(s).to_owned(),
        _ => return Err(vm.type_error("Fx.define expects a non-empty string namespace.")),
    };
    let lexical = lexical_option(vm, &arg(args, 1))?;
    make_namespace(vm, name, lexical)
}

fn this_op(vm: &mut Vm, this: &Value, method: &str) -> Result<EffectOp, Value> {
    if let Value::Obj(id) = this
        && let Kind::EffectOp(op) = &vm.heap[*id as usize].kind
    {
        return Ok((**op).clone());
    }
    Err(crate::builtins::incompatible(
        vm,
        &format!("FxOp.prototype.{method}"),
        this,
    ))
}

/// What an op prints as: a named op's name, a lexical op's `<lexical:name>`, never its key.
fn op_display(vm: &Vm, op: &EffectOp) -> String {
    let name = vm.atoms.text(op.name);
    if op.named {
        name.to_owned()
    } else {
        format!("<lexical:{name}>")
    }
}

fn op_to_string(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    let op = this_op(vm, &this, "toString")?;
    let s = op_display(vm, &op);
    Ok(vm.string_val(s))
}

/// An op's key, as a handler object's property names its clause (`{ [op](arg, k) {} }`).
pub(crate) fn op_key(vm: &Vm, id: Id) -> Option<Atom> {
    match &vm.heap[id as usize].kind {
        Kind::EffectOp(op) => Some(op.key),
        _ => None,
    }
}

// ---------- shared cells ----------

fn effect_shared(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let proto = vm.realm.std.shared_cell;
    // Shared by every branch: no world owns it, so no trail keeps its writes.
    let world = std::mem::take(&mut vm.heap.world);
    let id = vm.alloc(Obj::new(Some(proto), Kind::SharedCell(arg(args, 0))));
    vm.heap.world = world;
    Ok(Value::Obj(id))
}

fn this_cell(vm: &mut Vm, this: &Value, method: &str) -> Result<Id, Value> {
    if let Value::Obj(id) = this
        && matches!(vm.heap[*id as usize].kind, Kind::SharedCell(_))
    {
        return Ok(*id);
    }
    Err(crate::builtins::incompatible(
        vm,
        &format!("SharedCell.prototype.{method}"),
        this,
    ))
}

fn cell_get(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    let id = this_cell(vm, &this, "get")?;
    Ok(match &vm.heap[id as usize].kind {
        Kind::SharedCell(v) => *v,
        _ => Value::Undef,
    })
}

fn cell_set(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = this_cell(vm, &this, "set")?;
    if let Kind::SharedCell(v) = &mut vm.heap[id as usize].kind {
        *v = arg(args, 0);
    }
    Ok(Value::Undef)
}

// ---------- resource guards ----------

fn effect_guard(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let opts = arg(args, 0);
    let mut name = "resource".to_owned();
    let mut one_shot_only = false;
    let mut allow_serialize_raw = None;
    let mut on_fork = Value::Undef;
    let mut on_suspend = Value::Undef;
    let mut on_abort = Value::Undef;

    if let Value::Obj(_) = opts {
        let k_name = vm.atoms.intern_static("name");
        if let Value::Str(s) = vm.get(&opts, k_name)? {
            name = vm.text(s).to_owned();
        }
        let k_one_shot = vm.atoms.intern_static("oneShotOnly");
        let v_one_shot = vm.get(&opts, k_one_shot)?;
        one_shot_only = vm.truthy(&v_one_shot);
        let k_allow = vm.atoms.intern_static("allowSerialize");
        let v_allow = vm.get(&opts, k_allow)?;
        if !matches!(v_allow, Value::Undef) {
            allow_serialize_raw = Some(vm.truthy(&v_allow));
        }
        for (key, dst) in [
            ("onFork", &mut on_fork),
            ("onSuspend", &mut on_suspend),
            ("onAbort", &mut on_abort),
        ] {
            let k = vm.atoms.intern_static(key);
            let v = vm.get(&opts, k)?;
            if matches!(v, Value::Undef | Value::Null) {
                continue;
            }
            if !vm.is_callable(&v) {
                return Err(vm.type_error(&format!("Fx.guard '{key}' hook must be a function.")));
            }
            *dst = v;
        }
    }
    let allow_serialize = allow_serialize_raw.unwrap_or(!one_shot_only);
    let mut flags = 0u8;
    if one_shot_only {
        flags |= GUARD_ONE_SHOT;
    }
    if allow_serialize {
        flags |= GUARD_ALLOW_SERIALIZE;
    }
    let name = vm.intern_key(&name)?;
    let proto = vm.realm.std.resource_guard;
    let world = vm.heap.world;
    let id = vm.alloc(Obj::new(
        Some(proto),
        Kind::ResourceGuard(Box::new(ResourceGuard {
            name,
            flags,
            on_fork,
            on_suspend,
            on_abort,
        })),
    ));
    vm.register_guard(world, id);
    Ok(Value::Obj(id))
}

fn guard_release(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    if let Value::Obj(id) = this
        && matches!(vm.heap[id as usize].kind, Kind::ResourceGuard(_))
    {
        if let Kind::ResourceGuard(g) = &mut vm.heap[id as usize].kind {
            g.release();
        }
        return Ok(Value::Undef);
    }
    Err(crate::builtins::incompatible(
        vm,
        "ResourceGuard.prototype.release",
        &this,
    ))
}

// ---------- properties ----------

/// An effect kind's own accessor named `key`, if it has one (see `exotic.rs`).
pub(crate) fn get_prop(vm: &mut Vm, id: Id, key: Atom) -> Option<Value> {
    let text = vm.atoms.text(key).to_owned();
    let text = text.as_str();
    match &vm.heap[id as usize].kind {
        Kind::EffectOp(op) => {
            let op = (**op).clone();
            match text {
                "name" => Some(Value::Str(vm.atoms.atom_str(op.name))),
                "key" => {
                    let s = op_display(vm, &op);
                    Some(vm.string_val(s))
                }
                "named" => Some(Value::Bool(op.named)),
                _ => None,
            }
        }
        Kind::Continuation(c) => match text {
            "used" => Some(Value::Num(c.used as f64)),
            "aborted" => Some(Value::Bool(c.aborted())),
            "op" => {
                let op = c.op;
                Some(Value::Str(vm.atoms.atom_str(op)))
            }
            "oneShot" => Some(Value::Bool(c.flags & ONE_SHOT != 0)),
            _ => None,
        },
        Kind::SharedCell(v) if text == "value" => Some(*v),
        Kind::ResourceGuard(g) => match text {
            "released" => Some(Value::Bool(g.released())),
            "name" => {
                let name = g.name;
                Some(Value::Str(vm.atoms.atom_str(name)))
            }
            "oneShotOnly" => Some(Value::Bool(g.one_shot_only())),
            "allowSerialize" => Some(Value::Bool(g.allow_serialize())),
            _ => None,
        },
        _ => None,
    }
}

/// Writes an effect kind's accessor: a shared cell's `value`; the others have only getters.
pub(crate) fn set_prop(vm: &mut Vm, id: Id, key: Atom, val: Value) -> Option<Result<(), Value>> {
    let text = vm.atoms.text(key).to_owned();
    let text = text.as_str();
    match &vm.heap[id as usize].kind {
        Kind::SharedCell(_) if text == "value" => {
            if let Kind::SharedCell(v) = &mut vm.heap[id as usize].kind {
                *v = val;
            }
            Some(Ok(()))
        }
        Kind::EffectOp(_) if matches!(text, "name" | "key" | "named") => {
            Some(Err(vm.only_getter(&Value::Obj(id), key)))
        }
        Kind::Continuation(_) if matches!(text, "used" | "aborted" | "op" | "oneShot") => {
            Some(Err(vm.only_getter(&Value::Obj(id), key)))
        }
        Kind::ResourceGuard(_)
            if matches!(text, "released" | "name" | "oneShotOnly" | "allowSerialize") =>
        {
            Some(Err(vm.only_getter(&Value::Obj(id), key)))
        }
        _ => None,
    }
}

/// The console form of an effect kind.
pub(crate) fn inspect(vm: &Vm, id: Id) -> Option<String> {
    Some(match &vm.heap[id as usize].kind {
        Kind::EffectOp(op) => {
            let name = serde_json::to_string(vm.atoms.text(op.name)).unwrap_or_default();
            if op.named {
                format!("FxOp.named({name})")
            } else {
                format!("FxOp({name})")
            }
        }
        Kind::Continuation(c) => format!(
            "Continuation({}, used={}, aborted={})",
            vm.atoms.text(c.op),
            c.used,
            c.aborted(),
        ),
        Kind::SharedCell(_) => "[SharedCell]".to_owned(),
        Kind::EffectNamespace(ns) => {
            let name = serde_json::to_string(vm.atoms.text(ns.name)).unwrap_or_default();
            format!("FxNamespace({name})")
        }
        Kind::ResourceGuard(g) => {
            let name = serde_json::to_string(vm.atoms.text(g.name)).unwrap_or_default();
            format!("ResourceGuard({name}, released={})", g.released())
        }
        Kind::DelimitedScheduler(d) => {
            format!(
                "DelimitedScheduler(pending={}, active={})",
                d.queue.len(),
                d.active
            )
        }
        _ => return None,
    })
}

// ---------- handlers ----------

/// A handler Map's key, and whether it is a string (which may name `return`, `throw` or the wildcard) rather than an
/// op (whose clause it always is, whatever its name).
fn handler_key(vm: &mut Vm, k: &Value) -> Result<(Atom, bool), Value> {
    match k {
        Value::Obj(id) => match op_key(vm, *id) {
            Some(a) => Ok((a, false)),
            None => Err(vm.type_error("Effect handler Map keys must be FxOp values or strings.")),
        },
        Value::Str(s) => Ok((vm.atoms.intern_id(*s), true)),
        _ => Err(vm.type_error("Effect handler Map keys must be FxOp values or strings.")),
    }
}

/// Files clause `f` under `key`: `return`, `throw` or the wildcard when the key is a string naming one (`special`),
/// else an op's. A later clause for the same key replaces the earlier one, in its place, as a JS `Map` would.
fn add_clause(vm: &Vm, d: &mut HandlerSpec, key: Atom, special: bool, f: Value) {
    let named = match vm.atoms.text(key) {
        "return" if special => Some(&mut d.ret),
        "throw" if special => Some(&mut d.throw),
        "*" if special => Some(&mut d.wildcard),
        _ => None,
    };
    if let Some(clause) = named {
        *clause = f;
        return;
    }
    match d.clauses.iter_mut().find(|(k, _)| *k == key) {
        Some(c) => c.1 = f,
        None => d.clauses.push((key, f)),
    }
}

/// The text a clause's key shows in a message: a lexical op's key is its capability, so it is never shown.
fn clause_label(vm: &Vm, key: Atom) -> String {
    let t = vm.atoms.text(key);
    if t.starts_with(LEXICAL_PREFIX) {
        "<lexical op>".to_owned()
    } else {
        t.to_owned()
    }
}

fn parse_handlers(vm: &mut Vm, handlers: &Value, options: &Value) -> Result<HandlerSpec, Value> {
    let Value::Obj(hid) = *handlers else {
        return Err(
            vm.type_error("Fx.handle expects a handler object or Map as its second argument.")
        );
    };
    let mut d = HandlerSpec {
        flags: ISOLATE,
        ..HandlerSpec::default()
    };
    if let Kind::Map(m) = &vm.heap[hid as usize].kind {
        let entries: Vec<(Value, Value)> = m.iter().collect();
        for (k, f) in entries {
            if !vm.is_callable(&f) {
                return Err(vm.type_error("Effect handler clause must be a function."));
            }
            let (key, special) = handler_key(vm, &k)?;
            add_clause(vm, &mut d, key, special, f);
        }
    } else {
        let keys: Vec<Atom> = vm.heap[hid as usize]
            .props
            .iter(&vm.heap.shapes)
            .filter(|p| p.flags & ENUMERABLE != 0 && p.key > SYM_LAST)
            .map(|p| p.key)
            .collect();
        for key in keys {
            let f = vm.get(handlers, key)?;
            if matches!(f, Value::Undef) {
                continue;
            }
            if !vm.is_callable(&f) {
                let label = clause_label(vm, key);
                return Err(vm.type_error(&format!(
                    "Effect handler clause '{label}' must be a function."
                )));
            }
            add_clause(vm, &mut d, key, true, f);
        }
    }
    if let Value::Obj(_) = options {
        for (name, flag) in [
            ("shallow", SHALLOW),
            ("isolate", ISOLATE),
            ("oneShot", ONE_SHOT),
        ] {
            let k = vm.atoms.intern_static(name);
            let v = vm.get(options, k)?;
            if matches!(v, Value::Undef) {
                continue;
            }
            if vm.truthy(&v) {
                d.flags |= flag;
            } else {
                d.flags &= !flag;
            }
        }
    }
    Ok(d)
}

fn effect_handle(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    enter_handle(vm, args, callee, false)
}

fn effect_shallow(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    enter_handle(vm, args, callee, true)
}

fn enter_handle(vm: &mut Vm, args: &[Value], callee: Id, shallow: bool) -> Res {
    let body = arg(args, 0);
    if !vm.is_callable(&body) {
        return Err(vm.type_error("Fx.handle expects a function as its first argument."));
    }
    let mut spec = parse_handlers(vm, &arg(args, 1), &arg(args, 2))?;
    if shallow {
        spec.flags |= SHALLOW;
    }
    let is_async_body = if let Value::Obj(b) = body
        && let Kind::Closure(c) = &vm.heap[b as usize].kind
        && c.proto.is_async
        && !c.proto.is_generator
    {
        spec.flags |= ASYNC;
        true
    } else {
        false
    };
    enter_handle_spec(vm, body, spec, is_async_body, Value::Obj(callee))
}

fn enter_handle_spec(
    vm: &mut Vm,
    body: Value,
    spec: HandlerSpec,
    is_async_body: bool,
    callee: Value,
) -> Res {
    if vm.frames.len() >= 3 * crate::vm::MAX_DEPTH {
        return Err(vm.range_error("Maximum call stack size exceeded"));
    }
    let parent = vm.heap.world;
    let saved_delimited = vm.delimited;
    let async_settling = is_async_body.then(|| vm.new_promise());
    let spec_id = vm.alloc(Obj::new(None, Kind::HandlerSpec(Box::new(spec))));
    if parent != 0 {
        vm.tag_obj(spec_id, parent);
    }
    let world = vm.alloc_world(parent);
    let data = HandlerData {
        spec: spec_id,
        world,
        parent,
        saved_delimited,
        async_settling,
        work: None,
        aliases: None,
        flags: 0,
    };
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(data))));
    vm.tag_obj(hid, world);
    vm.heap.world = world;
    let phase = Value::Num(0.0);
    if let Err(e) = vm.enter_native_with(
        NativeOp::Effects,
        HANDLE,
        callee,
        Value::Undef,
        &[Value::Obj(hid), body, phase],
    ) {
        vm.heap.world = parent;
        vm.delimited = saved_delimited;
        return Err(e);
    }
    if let Some(f) = vm.frames.last_mut() {
        f.yield_pc = hid;
    }
    vm.active_handlers += 1;
    Ok(Value::Undef)
}

pub(crate) fn handler_data(vm: &Vm, hid: Id) -> HandlerData {
    match vm.heap.get(hid as usize).map(|o| &o.kind) {
        Some(Kind::Handler(h)) => (**h).clone(),
        _ => HandlerData::default(),
    }
}

fn handler_spec(vm: &Vm, sid: Id) -> Option<&HandlerSpec> {
    match vm.heap.get(sid as usize).map(|o| &o.kind) {
        Some(Kind::HandlerSpec(s)) => Some(s),
        _ => None,
    }
}

/// Captures the enclosing active `HANDLE` frames in `vm.frames[0..end_exclusive]` as an immutable `HandlerEnv` chain
/// so async continuations (`await`, `.then`, `.finally`, thenables) keep their dynamic handler scope when they wake.
pub(crate) fn capture_handler_env(vm: &mut Vm, end_exclusive: usize) -> Option<Id> {
    if vm.active_handlers == 0 {
        return None;
    }
    let mut parent = None;
    let saved_world = vm.heap.world;
    for i in 0..end_exclusive.min(vm.frames.len()) {
        let f = &vm.frames[i];
        if f.kind != FrameKind::Native(NativeOp::Effects, HANDLE) || f.yield_pc == NO_YIELD {
            continue;
        }
        let handler = f.yield_pc;
        let world = work::ensure_scope(vm, handler);
        vm.heap.world = world;
        parent = Some(vm.alloc(Obj::new(
            None,
            Kind::HandlerEnv(Box::new(HandlerEnv {
                handler,
                world,
                parent,
                ..Default::default()
            })),
        )));
    }
    vm.heap.world = saved_world;
    parent
}

/// Reinstall the registering scope, independent of the promise the job settles.
pub(crate) fn restore_handler_env_on_wake(
    vm: &mut Vm,
    env_id: Id,
    as_base: bool,
) -> Option<(usize, u32, Option<Id>)> {
    let mut chain = Vec::new();
    let mut cur = Some(env_id);
    while let Some(id) = cur {
        let Some(Kind::HandlerEnv(e)) = vm.heap.get(id as usize).map(|o| &o.kind) else {
            break;
        };
        chain.push(handler_data(vm, e.handler));
        cur = e.parent;
    }
    chain.reverse();
    let orig_world = vm.heap.world;
    let orig_delimited = vm.delimited;
    let mut pushed = 0usize;
    for item in chain {
        // Avoid duplicating a handler spec that is already active on the current stack.
        let already_active = vm.frames.iter().any(|f| {
            f.kind == FrameKind::Native(NativeOp::Effects, HANDLE)
                && f.yield_pc != NO_YIELD
                && matches!(
                    vm.heap.get(f.yield_pc as usize).map(|o| &o.kind),
                    Some(Kind::Handler(h)) if h.world == item.world
                )
        });
        if already_active {
            continue;
        }
        let mut data = item;
        let world = data.world;
        data.parent = vm.heap.world;
        data.flags = (data.flags & H_OPS_OFF) | H_FROM_ASYNC_WAKE;
        let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(data))));
        vm.tag_obj(hid, world);
        push_marker(vm, hid);
        vm.entered = false;
        if pushed == 0
            && as_base
            && let Some(f) = vm.frames.last_mut()
        {
            f.is_base = true;
        }
        pushed += 1;
        vm.heap.world = world;
    }
    (pushed > 0).then_some((pushed, orig_world, orig_delimited))
}

/// Rolls back `HANDLE` markers pushed by `restore_handler_env_on_wake` if pushing/restoring the waking frame fails.
pub(crate) fn rollback_handler_env_wake(
    vm: &mut Vm,
    (count, orig_world, orig_delimited): (usize, u32, Option<Id>),
) {
    for _ in 0..count {
        if !vm.frames.is_empty() {
            vm.drop_top_frame();
        }
    }
    vm.heap.world = orig_world;
    vm.delimited = orig_delimited;
    vm.recount_active_handlers();
}

/// A marker's body ended: perform no longer finds it, and the run is back in the world and scheduler it was entered from.
fn body_done(vm: &mut Vm, h: &HandlerData) {
    if let Some(f) = vm.frames.last_mut()
        && f.yield_pc != NO_YIELD
    {
        f.yield_pc = NO_YIELD;
        vm.active_handlers = vm.active_handlers.saturating_sub(1);
    }
    vm.heap.world = h.parent;
    vm.delimited = h.saved_delimited;
}

/// Required slots for a restored effect activation, excluding a child call.
/// SDK dispatch stores a variable-length argument list after the fixed header.
pub(crate) fn valid_frame(sub: u16, slots: &[Slot], marker: u32, vm: &Vm) -> bool {
    let min = match sub {
        HANDLE => H_PHASE + 1,
        CLAUSE => 5,
        DELIVER => 2,
        ABORT_BARRIER => AB_PENDING_ASYNC + 1,
        ABORT_DRIVER => abort::SLOTS,
        ABORT_CALLBACK => 1,
        ABORT_STEP => abort::STEP_SLOTS,
        FORK_RESUME => FR_DONE + 1,
        DELIMITED_RUN => DR_CONTENTION + 1,
        EXPLORE_SCHEDULE => ES_RANDOM + 1,
        EXPLORE_REPORT | SDK_APPLY => 6,
        SDK_CALL | SDK_INTERCEPT => {
            let header = if sub == SDK_CALL { 2 } else { 4 };
            let Some(Value::Num(argc)) = slots.get(header - 1).map(|s| s.get()) else {
                return false;
            };
            return argc >= 0.0
                && argc.fract() == 0.0
                && argc <= slots.len().saturating_sub(header) as f64;
        }
        SDK_PIPELINE | HOST_EFFECT_WAIT | SUSPEND_SERIALIZE => 4,
        _ => return false,
    };
    if slots.len() < min {
        return false;
    }
    if sub == ABORT_STEP {
        return abort::valid_step(vm, slots);
    }
    if sub == ABORT_DRIVER {
        return abort::valid_driver(vm, slots);
    }
    if sub == HANDLE {
        let Some(id) = slots[H_HANDLER].get().as_obj() else {
            return false;
        };
        if (marker != NO_YIELD && id != marker)
            || !matches!(
                vm.heap.get(id as usize).map(|o| &o.kind),
                Some(Kind::Handler(_))
            )
        {
            return false;
        }
    }
    true
}

/// The steps of `NativeOp::Effects` frames.
pub(crate) fn step(vm: &mut Vm, sub: u16, fr: Slots, input: Input) -> Result<Step, Value> {
    match sub {
        HANDLE => handle_step(vm, fr, input),
        CLAUSE => clause_step(vm, fr, input),
        DELIVER => deliver_step(vm, fr, input),
        ABORT_BARRIER => abort_barrier_step(vm, fr, input),
        ABORT_DRIVER => abort::drive(vm, fr, input),
        ABORT_STEP => abort::finish_step(vm, fr, input),
        ABORT_CALLBACK => match input {
            Input::Start => fr.call_slots(vm, fr.slot(vm, 0), Slot::UNDEF, []),
            Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
            Input::Threw(e) => Err(e),
        },
        FORK_RESUME => fork_resume_step(vm, fr, input),
        DELIMITED_RUN => delimited_run_step(vm, fr, input),
        EXPLORE_SCHEDULE => explore_schedule_step(vm, fr, input),
        EXPLORE_REPORT => explore_report_step(vm, fr, input),
        SDK_APPLY => sdk_apply_step(vm, fr, input),
        SDK_CALL => sdk_call_step(vm, fr, input),
        SDK_INTERCEPT => sdk_intercept_step(vm, fr, input),
        SDK_PIPELINE => sdk_pipeline_step(vm, fr, input),
        HOST_EFFECT_WAIT => host_effect_wait_step(vm, fr, input),
        SUSPEND_SERIALIZE => suspend_serialize_step(vm, fr, input),
        _ => Ok(Step::Done(Value::Undef)),
    }
}

fn handle_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let Some(hid) = fr.get(vm, H_HANDLER).as_obj() else {
        return Ok(Step::Done(Value::Undef));
    };
    let h = handler_data(vm, hid);
    let phase = fr.index(vm, H_PHASE);
    match input {
        Input::Start => fr.catching(vm, fr.slot(vm, H_BODY), Slot::UNDEF, []),
        Input::Returned(r) | Input::Finished(r) => {
            // Resolve the public handle while its branch bindings are still in scope.
            let inner = vm.as_promise(&r.get());
            let r = inner.map_or(r, |p| Slot::pack(Value::Obj(p)));
            let v = r.get();
            if phase == 0 {
                body_done(vm, &h);
                if h.flags & H_CHAINED != 0 {
                    return Ok(Step::Done(h.async_settling.map_or(v, Value::Obj)));
                }
                if h.flags & H_FROM_ASYNC_WAKE != 0 {
                    return Ok(Step::Done(Value::Undef));
                }
            }
            let spec = handler_spec(vm, h.spec).ok_or(Value::Undef)?;
            let (ret, throw) = (spec.ret, spec.throw);
            let asynchronous = spec.flags & ASYNC != 0 && phase == 0;
            if phase == 0 && (!asynchronous || inner.is_none()) && vm.is_callable(&ret) {
                fr.set_index(vm, H_PHASE, 1);
                return fr.catching(vm, Slot::pack(ret), Slot::UNDEF, [r]);
            }
            let Some(outer) = h.async_settling else {
                return Ok(Step::Done(v));
            };
            let Some(inner) = inner else {
                vm.fulfill(outer, v);
                return Ok(Step::Done(v));
            };
            if !asynchronous && !vm.is_pending(inner) {
                // A synchronous body returning a settled promise keeps its identity.
                if let Kind::Promise(p) = &vm.heap[inner as usize].kind {
                    match p.reactions {
                        PromiseState::Fulfilled(s) => vm.fulfill(outer, s.get()),
                        PromiseState::Rejected(s) => {
                            vm.reject(outer, s.get());
                            crate::host::handled(vm, outer);
                        }
                        _ => {}
                    }
                }
                return Ok(Step::Done(v));
            }
            let reaction = if asynchronous && (vm.is_callable(&ret) || vm.is_callable(&throw)) {
                crate::vm::Reaction::Then {
                    on_ful: Slot::pack(ret),
                    on_rej: Slot::pack(throw),
                    derived: outer,
                }
            } else {
                crate::vm::Reaction::Resolve(outer)
            };
            // A finished body with no other work cannot perform again.
            // Keep the bridge's turn without creating a registration index.
            if h.work.is_none() && vm.active_handlers == 0 && !vm.is_pending(inner) {
                vm.perform_then(inner, reaction);
                return Ok(Step::Done(Value::Obj(outer)));
            }
            // The bridge belongs to the handled computation. Its transformation
            // callback, if any, runs in the enclosing scope.
            work::ensure_scope(vm, hid);
            let parent = capture_handler_env(vm, vm.frames.len());
            let env = vm.alloc(Obj::new(
                None,
                Kind::HandlerEnv(Box::new(HandlerEnv {
                    world: h.world,
                    handler: hid,
                    parent,
                    ..Default::default()
                })),
            ));
            vm.tag_obj(env, h.world);
            vm.register_reaction(inner, reaction, Some(env));
            Ok(Step::Done(Value::Obj(outer)))
        }
        Input::Threw(e) => {
            if phase == 0 {
                body_done(vm, &h);
                let throw = handler_spec(vm, h.spec).ok_or(Value::Undef)?.throw;
                if vm.is_callable(&throw) {
                    vm.receive_host_failure(&e);
                    fr.set_index(vm, H_PHASE, 2);
                    return fr.catching(vm, Slot::pack(throw), Slot::UNDEF, [Slot::pack(e)]);
                }
            }
            if let Some(outer) = h.async_settling {
                vm.reject(outer, e);
                if h.flags & H_FROM_ASYNC_WAKE != 0 {
                    return Ok(Step::Done(Value::Undef));
                }
                crate::host::handled(vm, outer);
            }
            Err(e)
        }
    }
}

/// Slots: `[clause, arg, k, op, settling]`, `op` uninitialized unless the wildcard matched, `settling` an outer
/// promise when captured from a woken async handler marker (else `Undef`).
fn clause_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let settling = fr.get(vm, 4).as_obj();
    match input {
        Input::Start => {
            let (f, a, k, op) = (
                fr.slot(vm, 0),
                fr.slot(vm, 1),
                fr.slot(vm, 2),
                fr.slot(vm, 3),
            );
            if settling.is_some() {
                if op == Slot::UNINIT {
                    fr.catching(vm, f, Slot::UNDEF, [a, k])
                } else {
                    fr.catching(vm, f, Slot::UNDEF, [a, k, op])
                }
            } else if op == Slot::UNINIT {
                fr.call_slots(vm, f, Slot::UNDEF, [a, k])
            } else {
                fr.call_slots(vm, f, Slot::UNDEF, [a, k, op])
            }
        }
        Input::Returned(r) | Input::Finished(r) => {
            if let Some(outer) = settling {
                vm.resolve_promise(outer, r.get());
                return Ok(Step::Done(Value::Undef));
            }
            Ok(Step::Done(r.get()))
        }
        Input::Threw(e) => {
            if let Some(outer) = settling {
                vm.reject(outer, e);
                return Ok(Step::Done(Value::Undef));
            }
            Err(e)
        }
    }
}

/// Slots: `[value, mode]`: hands `value` to the frame below as its call's result (mode 0), throws it there (1),
/// or raises an uncatchable `Kind::Abort(value)` sentinel for `k.abort()` (2).
fn deliver_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let v = fr.get(vm, 0);
            match fr.index(vm, 1) {
                0 => Ok(Step::Done(v)),
                1 => Err(v),
                _ => {
                    let world = std::mem::take(&mut vm.heap.world);
                    let id = vm.alloc(Obj::new(None, Kind::Abort(v)));
                    vm.heap.world = world;
                    Err(Value::Obj(id))
                }
            }
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

/// Runs the next unreleased guard's `onAbort` hook in an `ABORT_BARRIER` frame, releasing guards without one inline.
fn run_next_abort_guard(vm: &mut Vm, fr: Slots) -> Result<Step, Value> {
    let guards_id = fr.get(vm, AB_GUARDS).as_obj();
    let mut idx = fr.index(vm, AB_IDX);
    let reason = fr.slot(vm, AB_REASON);
    if let Some(arr_id) = guards_id {
        loop {
            let gid = match &vm.heap[arr_id as usize].kind {
                Kind::Array(items) => items.get(idx).and_then(|s| s.obj()),
                _ => None,
            };
            let Some(gid) = gid else {
                break;
            };
            idx += 1;
            let on_abort = match &mut vm.heap[gid as usize].kind {
                Kind::ResourceGuard(g) if !g.released() => {
                    g.release();
                    Some(g.on_abort)
                }
                _ => None,
            };
            if let Some(hook) = on_abort
                && vm.is_callable(&hook)
            {
                fr.set_index(vm, AB_IDX, idx);
                return fr.catching(vm, Slot::pack(hook), Slot::UNDEF, [reason]);
            }
        }
    }
    fr.set_index(vm, AB_IDX, idx);
    let err = fr.get(vm, AB_ERR);
    if !matches!(err, Value::Uninit) {
        return Err(err);
    }
    Ok(Step::Done(Value::Undef))
}

/// Barrier frame installed by `k.abort()`: stops `Kind::Abort` unwinds, catches real user errors thrown by `finally`
/// blocks, restores the caller's world and delimited scheduler, runs every remaining unreleased guard's `onAbort`
/// hook, and rethrows any real error after all hooks have run. If an async `finally` suspends on `await`, defers
/// guard `onAbort` hooks until that `finally` promise settles.
fn abort_barrier_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let phase = fr.index(vm, AB_PHASE);
    match input {
        Input::Start => {
            if phase == 1 {
                return run_next_abort_guard(vm, fr);
            }
            Ok(Step::Done(Value::Undef))
        }
        Input::Returned(r) | Input::Finished(r) => {
            if phase == 0 {
                let parent_world = fr.index(vm, AB_PARENT_WORLD) as u32;
                let saved_delimited = fr.get(vm, AB_SAVED_DELIMITED).as_obj();
                vm.heap.world = parent_world;
                vm.delimited = saved_delimited;
                if let Some(pending_p) = fr.get(vm, AB_PENDING_ASYNC).as_obj()
                    && r.get().as_obj() == Some(pending_p)
                {
                    let guards_arr = fr.get(vm, AB_GUARDS);
                    let reason = fr.get(vm, AB_REASON);
                    let world = std::mem::take(&mut vm.heap.world);
                    let data = vm.new_array(vec![guards_arr, reason]);
                    let on_ful = vm.native_fn("", 1, abort_deferred_fulfill, data);
                    let on_rej = vm.native_fn("", 1, abort_deferred_reject, data);
                    let derived = vm.new_promise();
                    vm.heap.world = world;
                    vm.perform_then(
                        pending_p,
                        crate::vm::Reaction::Then {
                            on_ful: Slot::pack(on_ful),
                            on_rej: Slot::pack(on_rej),
                            derived,
                        },
                    );
                    return Ok(Step::Done(Value::Obj(derived)));
                }
                fr.set_index(vm, AB_PHASE, 1);
                fr.set_index(vm, AB_IDX, 0);
            }
            run_next_abort_guard(vm, fr)
        }
        Input::Threw(e) => {
            if phase == 0 {
                vm.heap.world = fr.index(vm, AB_PARENT_WORLD) as u32;
                vm.delimited = fr.get(vm, AB_SAVED_DELIMITED).as_obj();
                if !vm.is_abort(e) {
                    fr.set_slot(vm, AB_ERR, Slot::pack(e));
                }
                fr.set_index(vm, AB_PHASE, 1);
                fr.set_index(vm, AB_IDX, 0);
            } else if matches!(fr.get(vm, AB_ERR), Value::Uninit) {
                fr.set_slot(vm, AB_ERR, Slot::pack(e));
            }
            run_next_abort_guard(vm, fr)
        }
    }
}

fn enter_deferred_abort_guards(vm: &mut Vm, callee: Id, err: Value) -> Res {
    let (guards_arr, reason) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                items.get(1).copied().map(Slot::get).unwrap_or(Value::Undef),
            ),
            _ => (Value::Undef, Value::Undef),
        },
        _ => (Value::Undef, Value::Undef),
    };
    let parent_world = vm.heap.world;
    let saved_del = vm.delimited.map_or(Value::Undef, Value::Obj);
    vm.enter_native_with(
        NativeOp::Effects,
        ABORT_BARRIER,
        Value::Obj(callee),
        Value::Undef,
        &[
            Value::Num(parent_world as f64),
            guards_arr,
            reason,
            Value::Num(1.0),
            Value::Num(0.0),
            err,
            saved_del,
            Value::Undef,
        ],
    )?;
    Ok(Value::Undef)
}

fn abort_deferred_fulfill(vm: &mut Vm, _this: Value, _args: &[Value], callee: Id) -> Res {
    enter_deferred_abort_guards(vm, callee, Value::Uninit)
}

fn abort_deferred_reject(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let e = arg(args, 0);
    let err = if vm.is_abort(e) { Value::Uninit } else { e };
    enter_deferred_abort_guards(vm, callee, err)
}

// ---------- delimited scheduler & promise exploration ----------

// Like the task list, this private map is part of the scheduler's heap graph.
// Relocation rewrites keys to the very promises the shot's jobs will observe.
// Only a completed shot may publish a warning. Sibling copies share a flag
// so one rejection before a fork is reported at most once.
fn rejection_map(vm: &mut Vm, sched: Id) -> Option<Id> {
    let key = vm.atoms.intern_static("unhandled");
    vm.heap[sched as usize]
        .props
        .get(key, &vm.heap.shapes)?
        .as_obj()
}

fn track_rejection(vm: &mut Vm, sched: Id, promise: Id, marker: Value) {
    let id = rejection_map(vm, sched).unwrap_or_else(|| {
        let map = vm.alloc(Obj::new(None, Kind::Map(Box::default())));
        let key = vm.atoms.intern_static("unhandled");
        vm.define_hidden(sched, key, Value::Obj(map));
        map
    });
    if let Kind::Map(map) = &mut vm.heap[id as usize].kind {
        map.set(MapKey::Obj(promise), Value::Obj(promise), marker);
    }
}

pub(crate) fn track_delimited_rejection(vm: &mut Vm, sched: Id, promise: Id) {
    let marker = vm.alloc(Obj::new(None, Kind::SharedCell(Value::Bool(false))));
    track_rejection(vm, sched, promise, Value::Obj(marker));
}

pub(crate) fn handle_delimited_rejection(vm: &mut Vm, promise: Id) {
    let mut current = vm.delimited;
    // A nested computation can observe an enclosing scheduler's promise.
    // Bound the walk as in Vm::open_scheduler.
    for _ in 0..4096 {
        let Some(id) = current else { break };
        let Kind::DelimitedScheduler(s) = &vm.heap[id as usize].kind else {
            break;
        };
        current = s.prev;
        if let Some(map) = rejection_map(vm, id)
            && let Kind::Map(records) = &mut vm.heap[map as usize].kind
            && records.delete(MapKey::Obj(promise))
        {
            return;
        }
    }
}

fn close_delimited(vm: &mut Vm, sched: Id) {
    let prev = match &mut vm.heap[sched as usize].kind {
        Kind::DelimitedScheduler(s) => {
            s.active = false;
            s.prev
        }
        _ => None,
    };
    if vm.delimited == Some(sched) {
        vm.delimited = prev;
    }
    if let Some(id) = rejection_map(vm, sched)
        && let Kind::Map(records) = &mut vm.heap[id as usize].kind
    {
        let records = std::mem::take(records);
        let outer = vm.active_delimited();
        for (promise, marker) in records.iter() {
            let (Value::Obj(p), Value::Obj(flag)) = (promise, marker) else {
                continue;
            };
            if let Some(parent) = outer {
                track_rejection(vm, parent, p, marker);
            } else if let Kind::Promise(data) = &vm.heap[p as usize].kind
                && let PromiseState::Rejected(reason) = data.reactions
            {
                vm.host.unhandled.push((p, reason.get(), Some(flag)));
            }
        }
    }
}

// The job already owns its registration site through the suspended coroutine or the promise
// created for a callback/combinator. Read it before dispatch can resume and reuse the frame.
fn job_site(vm: &Vm, job: &crate::vm::Job) -> Option<crate::bytecode::CallSite> {
    use crate::vm::{Job, Reaction};
    let Job::Reaction { reaction, .. } = job else {
        return None;
    };
    let suspended_site = |saved: &SavedFrame| {
        let frame = saved.frame.as_deref()?;
        let offset = *frame.func.meta.pos.get(frame.pc.checked_sub(1)?)?;
        Some(crate::bytecode::CallSite::from_tag(
            frame.func.source_tag,
            offset,
        ))
    };
    let id = match reaction.inner() {
        Reaction::Await(c) => {
            return suspended_site(vm.coroutines.get(*c as usize)?.saved.as_ref()?);
        }
        Reaction::AwaitGen(g) => {
            if let Kind::AsyncGenerator(generator) = &vm.heap[*g as usize].kind
                && let GenState::Suspended(saved) = &generator.state
            {
                return suspended_site(saved);
            }
            return None;
        }
        Reaction::Then { derived, .. }
        | Reaction::Finally { derived, .. }
        | Reaction::Restore { derived, .. }
        | Reaction::Resolve(derived) => *derived,
        Reaction::Comb { comb, .. } => match &vm.heap[*comb as usize].kind {
            Kind::Combinator(c) => c.promise,
            _ => return None,
        },
        _ => return None,
    };
    match &vm.heap[id as usize].kind {
        Kind::Promise(p) => p.site,
        _ => None,
    }
}

fn trace_job(vm: &mut Vm, fr: Slots, job: &crate::vm::Job, idx: usize) {
    let Some(steps) = fr.get(vm, DR_STEPS).as_obj() else {
        return;
    };
    let step = vm.new_object();
    let key = vm.atoms.intern_static("jobIndex");
    vm.define(step, key, Value::Num(idx as f64));
    if let Some(site) = job_site(vm, job)
        && let Some((offset, source)) = vm.call_site_code(Some(site))
        && !source.text.is_empty()
    {
        let index = vm
            .effects
            .get_or_insert_with(Default::default)
            .lines
            .entry(site.source())
            .or_default();
        let (line, column) = index.lookup(source, offset);
        for (name, number) in [("line", line), ("column", column)] {
            let key = vm.atoms.intern_static(name);
            vm.define(step, key, Value::Num(number as f64));
        }
    }
    vm.heap.mark_contained_id(step);
    if let Kind::Array(items) = &mut vm.heap[steps as usize].kind {
        items.push(Slot::pack(Value::Obj(step)));
        vm.charge_elements(1);
    }
}

fn cursor(vm: &mut Vm) -> Value {
    vm.host
        .providers
        .as_ref()
        .and_then(|p| p.math_state)
        .map_or(Value::Undef, |n| vm.str_val(&n.to_string()))
}

fn random_state(vm: &mut Vm, _: Value, _: &[Value], _: Id) -> Res {
    Ok(cursor(vm))
}

fn restore_random_state(vm: &mut Vm, _: Value, args: &[Value], _: Id) -> Res {
    restore_cursor(vm, arg(args, 0))
}

fn restore_cursor(vm: &mut Vm, saved: Value) -> Res {
    let value = match saved {
        Value::Str(s) => vm
            .text(s)
            .parse::<u64>()
            .ok()
            .filter(|n| n.to_string() == vm.text(s)),
        _ => None,
    };
    match (
        vm.host
            .providers
            .as_mut()
            .and_then(|p| p.math_state.as_mut()),
        value,
    ) {
        (Some(cursor), Some(n)) => *cursor = n,
        (None, None) if matches!(saved, Value::Undef) => (),
        _ => return Err(vm.range_error("Invalid deterministic random state.")),
    }
    Ok(Value::Undef)
}

// The scheduler is private to the VM. Its own array is part of the normal object
// graph, so GC, snapshots and continuation relocation preserve callback aliases.
fn enqueue_task(vm: &mut Vm, _: Value, args: &[Value], _: Id) -> Res {
    let label = arg(args, 0);
    let callback = arg(args, 1);
    if let Some(sched) = vm.delimited
        && matches!(&vm.heap[sched as usize].kind, Kind::DelimitedScheduler(s) if s.active)
        && matches!(label, Value::Str(_))
        && vm.is_callable(&callback)
    {
        let key = vm.atoms.intern_static("tasks");
        if let Some(id) = vm.get(&Value::Obj(sched), key)?.as_obj() {
            let env = capture_handler_env(vm, vm.frames.len());
            if let Some(e) = env {
                work::register(vm, e, None);
            }
            let entry = vm.new_array(vec![label, callback, env.map_or(Value::Undef, Value::Obj)]);
            vm.heap.mark_contained(entry);
            if let Kind::Array(items) = &mut vm.heap[id as usize].kind {
                items.push(Slot::pack(entry));
                vm.charge_elements(1);
                return Ok(Value::Undef);
            }
        }
    }
    Err(vm.type_error("Fx.enqueueTask expects a label and callback inside a delimited scheduler."))
}

fn enter_delimited_run(
    vm: &mut Vm,
    async_fn: Value,
    callee: Value,
    fifo: bool,
    report_trace: Option<bool>,
    replay: Value,
    contention: Value,
) -> Res {
    if !vm.is_callable(&async_fn) {
        return Err(vm.type_error("Fx.runDelimited expects a function as its first argument."));
    }
    let proto = vm.realm.std.delimited_scheduler;
    let prev = vm.delimited;
    let sched = vm.alloc(Obj::new(
        Some(proto),
        Kind::DelimitedScheduler(Box::new(DelimitedScheduler {
            queue: VecDeque::new(),
            prev,
            active: true,
        })),
    ));
    vm.delimited = Some(sched);
    let tasks = vm.new_array(Vec::new());
    let key = vm.atoms.intern_static("tasks");
    vm.define(sched, key, tasks);
    // An untraced report still captures rejections. Direct calls propagate them.
    let steps = match report_trace {
        Some(true) => vm.new_array(Vec::new()),
        Some(false) => Value::Bool(false),
        None => Value::Undef,
    };
    if let Err(e) = vm.enter_native_with(
        NativeOp::Effects,
        DELIMITED_RUN,
        callee,
        Value::Undef,
        &[
            Value::Obj(sched),
            async_fn,
            Value::Undef,
            Value::Num(0.0),
            Value::Bool(fifo),
            steps,
            tasks,
            replay,
            Value::Num(0.0),
            contention,
        ],
    ) {
        close_delimited(vm, sched);
        return Err(e);
    }
    Ok(Value::Undef)
}

fn effect_run_delimited(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    enter_delimited_run(
        vm,
        arg(args, 0),
        Value::Obj(callee),
        false,
        None,
        Value::Undef,
        Value::Undef,
    )
}

fn delimited_run_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let Some(sched) = fr.get(vm, DR_SCHED).as_obj() else {
        return Ok(Step::Done(Value::Undef));
    };
    let phase = fr.index(vm, DR_PHASE);
    let hbase = vm.frames.last().map_or(0, |f| f.hbase as usize);
    match input {
        Input::Start => {
            fr.set_index(vm, DR_PHASE, 1);
            let f = fr.slot(vm, DR_FN);
            vm.handlers_mut().push(Handler::new(
                crate::native::THREW as u32,
                (DR_CONTENTION + 1) as u32,
                true,
            ));
            fr.call_slots(vm, f, Slot::UNDEF, [])
        }
        Input::Threw(e) => {
            vm.handlers_mut().truncate(hbase);
            close_delimited(vm, sched);
            Err(e)
        }
        Input::Finished(r) => {
            vm.handlers_mut().truncate(hbase);
            close_delimited(vm, sched);
            Ok(Step::Done(r.get()))
        }
        Input::Returned(r) => {
            vm.handlers_mut().truncate(hbase);
            let mut resumed = (phase == 3).then(|| r.get());
            if phase == 1 {
                fr.set_slot(vm, DR_PROMISE, r);
            }
            fr.set_index(vm, DR_PHASE, 2);
            loop {
                vm.delimited = Some(sched);
                let jobs = match &vm.heap[sched as usize].kind {
                    Kind::DelimitedScheduler(s) => s.queue.len(),
                    _ => 0,
                };
                let tasks = fr.get(vm, DR_TASKS).as_obj();
                let count = if jobs > 0 {
                    jobs
                } else {
                    tasks.map_or(0, |id| vm.array_len(id))
                };
                let replay = fr.get(vm, DR_REPLAY).as_obj();
                if count == 0 {
                    if replay.is_some_and(|id| fr.index(vm, DR_CURSOR) != vm.array_len(id)) {
                        close_delimited(vm, sched);
                        return Err(
                            vm.range_error("Invalid replay microtask schedule: unused picks.")
                        );
                    }
                    let promise = fr.get(vm, DR_PROMISE);
                    if let Some(pid) = vm.as_promise(&promise) {
                        crate::host::handled(vm, pid);
                    }
                    close_delimited(vm, sched);
                    let steps = fr.get(vm, DR_STEPS);
                    let (value, rejected) = if let Some(pid) = vm.as_promise(&promise)
                        && let Kind::Promise(p) = &vm.heap[pid as usize].kind
                    {
                        match &p.reactions {
                            PromiseState::Fulfilled(v) => (v.get(), false),
                            PromiseState::Rejected(e) => (e.get(), true),
                            _ => {
                                let proto = vm.realm.error_proto;
                                return Err(vm.make_error(
                                    proto,
                                    "Delimited async computation did not settle (0 pending jobs remaining).",
                                ));
                            }
                        }
                    } else {
                        (promise, false)
                    };
                    if matches!(steps, Value::Undef) {
                        return if rejected {
                            Err(value)
                        } else {
                            Ok(Step::Done(value))
                        };
                    }
                    return Ok(Step::Done(vm.new_array(vec![
                        value,
                        steps,
                        Value::Bool(rejected),
                    ])));
                }
                // One choice per contested arrival or (only in stress mode) ready queue.
                // Replay consumes the same choices in place, without capturing continuations.
                let fifo = jobs > 0 && matches!(fr.get(vm, DR_FIFO), Value::Bool(true));
                let choice = if let Some(pick) = resumed.take() {
                    pick
                } else if count == 1 || fifo {
                    if count > 1
                        && let Some(id) = fr.get(vm, DR_CONTENTION).as_obj()
                        && let Kind::SharedCell(v) = &mut vm.heap[id as usize].kind
                    {
                        *v = Value::Bool(true);
                    }
                    Value::Num(0.0)
                } else if let Some(id) = replay {
                    let at = fr.index(vm, DR_CURSOR);
                    let pick = match &vm.heap[id as usize].kind {
                        Kind::Array(items) => items.get(at).copied().map(Slot::get),
                        _ => None,
                    };
                    let Some(Value::Num(n)) = pick.filter(|v| matches!(v, Value::Num(n) if *n >= 0.0 && *n < count as f64 && n.fract() == 0.0)) else {
                        close_delimited(vm, sched);
                        return Err(vm.range_error("Invalid replay microtask or task index."));
                    };
                    fr.set_index(vm, DR_CURSOR, at + 1);
                    Value::Num(n)
                } else {
                    fr.set_index(vm, DR_PHASE, 3);
                    let schedule_op = vm.realm.std.schedule_op;
                    vm.handlers_mut().push(Handler::new(
                        crate::native::THREW as u32,
                        (DR_CONTENTION + 1) as u32,
                        true,
                    ));
                    if let Some(f) = vm.frames.last_mut() {
                        f.pc = crate::native::RETURNED;
                    }
                    let result = effect_perform_impl(
                        vm,
                        Value::Obj(schedule_op),
                        Value::Num(count as f64),
                        false,
                    );
                    if result.is_ok() && vm.entered {
                        return Ok(Step::Pushed);
                    }
                    vm.handlers_mut().truncate(hbase);
                    fr.set_index(vm, DR_PHASE, 2);
                    match result {
                        Ok(pick) => pick,
                        Err(e) => {
                            close_delimited(vm, sched);
                            return Err(e);
                        }
                    }
                };
                let idx = match choice {
                    Value::Num(n) if n.is_finite() && n.fract() == 0.0 => n as isize,
                    _ => 0,
                };
                if idx < 0 || (idx as usize) >= count {
                    close_delimited(vm, sched);
                    return Err(vm.range_error(&format!(
                        "Delimited scheduler index {idx} out of range (0..{}).",
                        count - 1
                    )));
                }
                let idx = idx as usize;
                vm.handlers_mut().push(Handler::new(
                    crate::native::THREW as u32,
                    (DR_CONTENTION + 1) as u32,
                    true,
                ));
                if jobs == 0 {
                    let task = match tasks.map(|id| &mut vm.heap[id as usize].kind) {
                        Some(Kind::Array(items)) if idx < items.len() => items.remove(idx).get(),
                        _ => return Err(vm.type_error("Invalid scheduled task.")),
                    };
                    if let Some(env) = vm.get_elem(&task, &Value::Num(2.0))?.as_obj() {
                        work::remove(vm, env);
                    }
                    let callback = vm.get_elem(&task, &Value::Num(1.0))?;
                    if let Some(steps) = fr.get(vm, DR_STEPS).as_obj() {
                        let label = vm.get_elem(&task, &Value::Num(0.0))?;
                        let step = vm.new_object();
                        let key = vm.atoms.intern_static("jobIndex");
                        vm.define(step, key, Value::Num(idx as f64));
                        let key = vm.atoms.intern_static("task");
                        vm.define(step, key, label);
                        vm.heap.mark_contained_id(step);
                        if let Kind::Array(items) = &mut vm.heap[steps as usize].kind {
                            items.push(Slot::pack(Value::Obj(step)));
                            vm.charge_elements(1);
                        }
                    }
                    return fr.call_slots(vm, Slot::pack(callback), Slot::UNDEF, []);
                }
                let job = match &mut vm.heap[sched as usize].kind {
                    Kind::DelimitedScheduler(s) => s.queue.remove(idx),
                    _ => None,
                };
                if let Some(job) = job {
                    trace_job(vm, fr, &job, idx);
                    match vm.begin_job_inline(job) {
                        Ok(true) => return Ok(Step::Pushed),
                        Ok(false) => vm.handlers_mut().truncate(hbase),
                        Err(e) => {
                            vm.handlers_mut().truncate(hbase);
                            close_delimited(vm, sched);
                            return Err(e);
                        }
                    }
                }
            }
        }
    }
}

fn effect_explore_promises(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    explore_promises(vm, args, callee, false)
}

fn effect_explore_promises_report(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    explore_promises(vm, args, callee, true)
}

fn explore_promises(vm: &mut Vm, args: &[Value], callee: Id, report: bool) -> Res {
    let async_fn = arg(args, 0);
    if !vm.is_callable(&async_fn) {
        return Err(vm.type_error(if report {
            "Fx.explorePromisesReport expects a function as its first argument."
        } else {
            "Fx.explorePromises expects a function as its first argument."
        }));
    }
    let mut max_branches = 1024.0;
    let opts = arg(args, 1);
    if let Value::Obj(_) = opts {
        let k = vm.atoms.intern_static("maxBranches");
        match vm.get(&opts, k)? {
            Value::Num(n) if report || !n.is_nan() => max_branches = n,
            Value::Undef => (),
            _ if report => {
                return Err(vm.range_error("maxBranches must be a positive safe integer."));
            }
            _ => (),
        }
    }
    if report
        && (!(1.0..=9_007_199_254_740_991.0).contains(&max_branches) || max_branches.fract() != 0.0)
    {
        return Err(vm.range_error("maxBranches must be a positive safe integer."));
    }
    let mut fifo = true;
    let mut trace = false;
    if let Value::Obj(_) = opts {
        let key = vm.atoms.intern_static("order");
        fifo = match vm.get(&opts, key)? {
            Value::Undef => true,
            Value::Str(s) if vm.text(s) == "fifo" => true,
            Value::Str(s) if vm.text(s) == "adversarial" => false,
            _ => return Err(vm.range_error("order must be fifo or adversarial.")),
        };
        if report {
            let key = vm.atoms.intern_static("trace");
            trace = matches!(vm.get(&opts, key)?, Value::Bool(true));
        }
    }
    let replay = if report && opts.as_obj().is_some() {
        let key = vm.atoms.intern_static("replay");
        let input = vm.get(&opts, key)?;
        match input {
            Value::Undef => Value::Undef,
            Value::Obj(id) if matches!(vm.heap[id as usize].kind, Kind::Array(_)) => {
                let mut picks = Vec::new();
                for i in 0..vm.array_len(id) {
                    picks.push(vm.get_elem(&input, &Value::Num(i as f64))?);
                }
                vm.new_array(picks)
            }
            _ => return Err(vm.range_error("Invalid replay microtask schedule.")),
        }
    } else {
        Value::Undef
    };
    let contention = if trace {
        Value::Obj(new_shot_state(vm))
    } else {
        Value::Undef
    };
    let config = vm.new_array(vec![
        async_fn,
        Value::Bool(fifo),
        if report {
            Value::Bool(trace)
        } else {
            Value::Undef
        },
        replay,
        contention,
    ]);
    let budget = Value::Obj(new_shot_state(vm));
    let initial = cursor(vm);
    vm.enter_native_sub(
        NativeOp::Effects,
        EXPLORE_REPORT,
        callee,
        Value::Undef,
        &[
            config,
            budget,
            Value::Num(max_branches),
            initial,
            Value::Bool(report),
            contention,
        ],
    )
}

fn explore_report_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let budget = fr.get(vm, 1);
    let max = fr.get(vm, 2);
    match input {
        Input::Start => {
            // Also restore the enclosing cursor on rejection or invalid replay.
            vm.handlers_mut()
                .push(Handler::new(crate::native::THREW as u32, 6, true));
            start_exploration(vm, fr.get(vm, 0), budget, max, fr.callee(vm).get())?;
            Ok(Step::Pushed)
        }
        Input::Returned(result) | Input::Finished(result) => {
            restore_cursor(vm, fr.get(vm, 3))?;
            let outcomes = result.get();
            if matches!(fr.get(vm, 4), Value::Bool(false)) {
                return Ok(Step::Done(outcomes));
            }
            let count = outcomes.as_obj().map_or(0, |id| vm.array_len(id));
            let truncated = budget.as_obj().is_some_and(|id| {
                matches!(vm.heap[id as usize].kind, Kind::SharedCell(Value::Null))
            });
            let report = vm.new_object();
            for (name, value) in [
                ("outcomes", outcomes),
                ("truncated", Value::Bool(truncated)),
                ("exploredBranches", Value::Num(count as f64)),
                ("maxBranches", max),
            ] {
                let key = vm.atoms.intern_static(name);
                vm.define(report, key, value);
            }
            if let Some(id) = fr.get(vm, 5).as_obj()
                && matches!(
                    vm.heap[id as usize].kind,
                    Kind::SharedCell(Value::Bool(true))
                )
            {
                let key = vm.atoms.intern_static("fifoContended");
                vm.define(report, key, Value::Bool(true));
            }
            Ok(Step::Done(Value::Obj(report)))
        }
        Input::Threw(error) => {
            restore_cursor(vm, fr.get(vm, 3))?;
            Err(error)
        }
    }
}

fn start_exploration(vm: &mut Vm, config: Value, budget: Value, max: Value, callee: Value) -> Res {
    let world = std::mem::take(&mut vm.heap.world);
    let state = vm.new_array(vec![budget, max]);
    let body = vm.native_fn("", 0, explore_body, config);
    let ret = vm.native_fn("return", 1, explore_return, config);
    let sched_clause = vm.native_fn(SCHEDULE_OP_NAME, 2, explore_schedule, state);
    vm.heap.world = world;
    let sched_key = vm.atoms.intern(SCHEDULE_OP_NAME);
    let spec = HandlerSpec {
        clauses: vec![(sched_key, sched_clause)],
        wildcard: Value::Undef,
        ret,
        throw: Value::Undef,
        flags: ISOLATE,
    };
    enter_handle_spec(vm, body, spec, false, callee)
}

fn explore_body(vm: &mut Vm, _this: Value, _args: &[Value], callee: Id) -> Res {
    let config = vm.native_data(callee);
    let async_fn = vm.get_elem(&config, &Value::Num(0.0))?;
    let fifo = matches!(vm.get_elem(&config, &Value::Num(1.0))?, Value::Bool(true));
    let report_trace = match vm.get_elem(&config, &Value::Num(2.0))? {
        Value::Bool(trace) => Some(trace),
        _ => None,
    };
    let replay = vm.get_elem(&config, &Value::Num(3.0))?;
    let contention = vm.get_elem(&config, &Value::Num(4.0))?;
    enter_delimited_run(
        vm,
        async_fn,
        Value::Obj(callee),
        fifo,
        report_trace,
        replay,
        contention,
    )
}

fn explore_return(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let config = vm.native_data(callee);
    let trace = vm.get_elem(&config, &Value::Num(2.0))?;
    let report = matches!(trace, Value::Bool(_));
    let result = arg(args, 0);
    let value = if report {
        vm.get_elem(&result, &Value::Num(0.0))?
    } else {
        result
    };
    let obj = vm.new_object();
    let vk = vm.names.value;
    let sk = vm.atoms.intern_static("schedule");
    let replay = vm.get_elem(&config, &Value::Num(3.0))?;
    let sched = if replay.as_obj().is_some() {
        replay
    } else {
        vm.new_array(Vec::new())
    };
    vm.define(obj, vk, value);
    vm.define(obj, sk, sched);
    if matches!(trace, Value::Bool(true)) {
        let key = vm.atoms.intern_static("steps");
        let steps = vm.get_elem(&result, &Value::Num(1.0))?;
        vm.define(obj, key, steps);
    }
    if report && matches!(vm.get_elem(&result, &Value::Num(2.0))?, Value::Bool(true)) {
        let key = vm.atoms.intern_static("rejected");
        vm.define(obj, key, Value::Bool(true));
    }
    let state = cursor(vm);
    if !matches!(state, Value::Undef) {
        let key = vm.atoms.intern_static("randomState");
        vm.define(obj, key, state);
    }
    Ok(vm.new_array(vec![Value::Obj(obj)]))
}

fn explore_schedule(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let ready_count = match arg(args, 0) {
        Value::Num(n) if n > 0.0 => n.trunc() as usize,
        _ => 0,
    };
    let k = arg(args, 1);
    let (seen, max_branches) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                items
                    .get(1)
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Num(1024.0)),
            ),
            _ => (Value::Undef, Value::Num(1024.0)),
        },
        _ => (Value::Undef, Value::Num(1024.0)),
    };
    let out = vm.new_array(Vec::new());
    let state = cursor(vm);
    vm.enter_native_with(
        NativeOp::Effects,
        EXPLORE_SCHEDULE,
        Value::Obj(callee),
        Value::Undef,
        &[
            Value::Num(ready_count as f64),
            k,
            seen,
            max_branches,
            out,
            Value::Num(0.0),
            state,
        ],
    )?;
    Ok(Value::Undef)
}

fn explore_schedule_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let count = fr.index(vm, ES_COUNT);
    let out = fr.get(vm, ES_OUT);
    let idx = fr.index(vm, ES_IDX);
    match input {
        Input::Start => {}
        Input::Returned(r) => {
            let choice = idx.saturating_sub(1);
            if let Value::Obj(res_id) = r.get()
                && let Kind::Array(items) = &vm.heap[res_id as usize].kind
            {
                let items = items.clone();
                let sk = vm.atoms.intern_static("schedule");
                for item in items.into_iter().map(Slot::get) {
                    // Each leaf owns its result record, including its optional job trace.
                    let Some(entry) = item.as_obj() else { continue };
                    let sched = vm.get(&item, sk)?;
                    let mut new_sched = vec![Value::Num(choice as f64)];
                    if let Value::Obj(sid) = sched
                        && let Kind::Array(prev) = &vm.heap[sid as usize].kind
                    {
                        new_sched.extend(prev.iter().copied().map(Slot::get));
                    }
                    let sched_arr = vm.new_array(new_sched);
                    vm.define(entry, sk, sched_arr);
                    if let Value::Obj(out_id) = out
                        && let Kind::Array(out_items) = &mut vm.heap[out_id as usize].kind
                    {
                        out_items.push(Slot::pack(Value::Obj(entry)));
                        vm.charge_elements(1);
                    }
                }
            }
        }
        Input::Finished(r) => return Ok(Step::Done(r.get())),
        Input::Threw(e) => return Err(e),
    }
    if idx >= count {
        return Ok(Step::Done(out));
    }
    let max_branches = match fr.get(vm, ES_MAX) {
        Value::Num(n) => n,
        _ => 1024.0,
    };
    if idx > 0
        && let Some(seen_id) = fr.get(vm, ES_SEEN).as_obj()
    {
        let cur = match &vm.heap[seen_id as usize].kind {
            Kind::SharedCell(Value::Num(n)) => *n,
            Kind::SharedCell(Value::Null) => return Ok(Step::Done(out)),
            _ => 0.0,
        };
        let cutoff = cur + 1.0 >= max_branches;
        if let Kind::SharedCell(v) = &mut vm.heap[seen_id as usize].kind {
            *v = if cutoff {
                Value::Null
            } else {
                Value::Num(cur + 1.0)
            };
        }
        if cutoff {
            return Ok(Step::Done(out));
        }
    }
    restore_cursor(vm, fr.get(vm, ES_RANDOM))?;
    fr.set_index(vm, ES_IDX, idx + 1);
    let k = fr.slot(vm, ES_K);
    fr.call_slots(vm, k, Slot::UNDEF, [Slot::num(idx as f64)])
}

/// Runs `ResourceGuard` `onFork` hooks sequentially before performing the actual multi-shot resume.
fn fork_resume_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start | Input::Returned(_) => {
            if fr.index(vm, FR_DONE) != 0 {
                return Ok(Step::Done(match input {
                    Input::Returned(r) => r.get(),
                    _ => Value::Undef,
                }));
            }
            let idx = fr.index(vm, FR_IDX);
            let hooks_id = fr.get(vm, FR_HOOKS).as_obj();
            let next_hook = hooks_id.and_then(|arr_id| match &vm.heap[arr_id as usize].kind {
                Kind::Array(items) => items.get(idx).copied().map(Slot::get),
                _ => None,
            });
            if let Some(hook) = next_hook {
                fr.set_index(vm, FR_IDX, idx + 1);
                return fr.call_slots(vm, Slot::pack(hook), Slot::UNDEF, [fr.slot(vm, FR_INFO)]);
            }
            fr.set_index(vm, FR_DONE, 1);
            let k = fr.get(vm, FR_K).as_obj().unwrap_or(0);
            let val = fr.get(vm, FR_VAL);
            let flags = fr.index(vm, FR_FLAGS);
            let shallow = flags & 1 != 0;
            let throw = flags & 2 != 0;
            resume_with_hooks(vm, k, val, shallow, throw, true)?;
            Ok(Step::Pushed)
        }
        Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

// ---------- perform ----------

/// Whether a continuation can't be captured or reinstated now: a Rust frame waits on the call, a conversion's
/// replay or a native `JSON.stringify` walk holds state outside the frames, or a host call holds the run's state
/// outside its frames: a cooperative `Returned::Block` waiting on the driving thread (`Vm::pending_block`, whose
/// answer goes to whatever frames are on top) or a typed array's bytes lent to a synchronous host call (`Vm::lends`,
/// moved out of the heap until the call returns).
fn at_boundary(vm: &Vm) -> bool {
    vm.rust_native
        || vm.json_walk != 0
        || vm.convert_req.is_some()
        || !vm.replay.is_empty()
        || vm.replay_meter.is_some()
        || vm.pending_block.is_some()
        || !vm.lends.is_empty()
}

fn boundary_error(vm: &mut Vm, what: &str) -> Value {
    vm.type_error(&format!(
        "{what} cannot cross a native call boundary (a getter, a conversion such as valueOf, or a callback a built-in runs from native code); perform the effect outside it."
    ))
}

fn unhandled(vm: &mut Vm, name: Atom) -> Value {
    let text = vm.atoms.text(name).to_owned();
    let proto = vm.realm.error_proto;
    let e = vm.make_error(proto, &format!("Unhandled effect: {text}"));
    if let Value::Obj(id) = e {
        let (nk, ek) = (vm.names.name, vm.atoms.intern_static("effect"));
        let n = vm.str_val("UnhandledEffectError");
        vm.define_hidden(id, nk, n);
        let s = Value::Str(vm.atoms.atom_str(name));
        vm.define_hidden(id, ek, s);
    }
    e
}

fn effect_perform(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    effect_perform_impl(vm, arg(args, 0), arg(args, 1), false)
}

fn unwrap_host_arg(vm: &Vm, payload: Value, is_tuple: bool) -> Value {
    if !is_tuple {
        return payload;
    }
    if let Value::Obj(id) = payload
        && let Kind::Array(items) = &vm.heap[id as usize].kind
    {
        return match items.len() {
            0 => Value::Undef,
            1 => items[0].get(),
            _ => payload,
        };
    }
    payload
}

fn wrap_guest_arg(vm: &mut Vm, payload: Value, is_tuple: bool) -> Value {
    if !is_tuple {
        return payload;
    }
    if let Value::Obj(id) = payload
        && matches!(vm.heap[id as usize].kind, Kind::Array(_))
    {
        let box_id = vm.new_object();
        let k_tag = vm.atoms.intern_static("$effTuple");
        let k_args = vm.atoms.intern_static("args");
        vm.define(box_id, k_tag, Value::Bool(true));
        vm.define(box_id, k_args, payload);
        return Value::Obj(box_id);
    }
    payload
}

fn effect_perform_impl(vm: &mut Vm, opv: Value, raw_payload: Value, is_tuple: bool) -> Res {
    let (key, name, lexical) = match opv {
        Value::Obj(id) => match &vm.heap[id as usize].kind {
            Kind::EffectOp(op) => (op.key, op.name, !op.named),
            _ => {
                return Err(vm.type_error("Fx.perform expects an FxOp or operation name string."));
            }
        },
        Value::Str(s) => {
            let a = vm.atoms.intern_id(s);
            (a, a, false)
        }
        _ => {
            return Err(vm.type_error("Fx.perform expects an FxOp or operation name string."));
        }
    };
    // A plain string can never name a lexical op's clause, even one spelling its key.
    let forged = !lexical && vm.atoms.text(key).starts_with(LEXICAL_PREFIX);
    let mut found = None;
    if !forged {
        for fi in (0..vm.frames.len()).rev() {
            let f = &vm.frames[fi];
            if f.kind != FrameKind::Native(NativeOp::Effects, HANDLE) || f.yield_pc == NO_YIELD {
                continue;
            }
            let hid = f.yield_pc;
            if let Kind::Handler(h) = &vm.heap[hid as usize].kind
                && let Some(Kind::HandlerSpec(spec)) = vm.heap.get(h.spec as usize).map(|o| &o.kind)
                && let Some((clause, wildcard)) =
                    spec.clause(key, lexical, h.flags & H_OPS_OFF != 0)
            {
                found = Some((fi, hid, clause, wildcard));
                break;
            }
        }
    }
    let Some((fi, hid, clause, wildcard)) = found else {
        // No guest handler matched: check registered host effects for named operations!
        if !lexical && !forged {
            let op_name = vm.atoms.text(name).to_owned();
            if let Some(host_eff) = vm.host.lookup_host_effect(&op_name) {
                let host_arg = unwrap_host_arg(vm, raw_payload, is_tuple);
                match host_eff.kind {
                    crate::host_function::HostEffectKind::Fn(hf) => {
                        return crate::host::invoke_host_effect_fn(vm, &hf, host_arg, &op_name);
                    }
                    crate::host_function::HostEffectKind::Sync(_)
                    | crate::host_function::HostEffectKind::Async(_) => {
                        if !vm.in_resumable
                            || vm.rust_native
                            || vm.json_walk != 0
                            || vm.convert_req.is_some()
                            || !vm.replay.is_empty()
                            || vm.run_depth > 1
                            || vm.frames.iter().skip(1).any(|f| f.is_base)
                        {
                            return Err(boundary_error(vm, "Fx.perform"));
                        }
                        let crossed = crate::host::cross_host_effect_arg(vm, host_arg, &op_name)?;
                        let op_str = vm.string_val(op_name.clone());
                        vm.effects.get_or_insert_with(Default::default).pending_host =
                            Some(PendingHostEffect {
                                op: op_name,
                                arg: crossed,
                                handler: host_eff,
                            });
                        vm.enter_native_with(
                            NativeOp::Effects,
                            HOST_EFFECT_WAIT,
                            Value::Undef,
                            Value::Undef,
                            &[Value::Num(0.0), Value::Undef, op_str, host_arg],
                        )?;
                        return Ok(Value::Undef);
                    }
                }
            }
        }
        return Err(unhandled(vm, name));
    };
    // A captured range never holds a conversion's frame or an `EntryPause` (upstream's suspend-at-entry and
    // cooperative-block frame, #183/#219): both stand for state outside the frames.
    if at_boundary(vm)
        || vm.frames[fi + 1..].iter().any(|f| {
            f.is_base
                || matches!(
                    f.kind,
                    FrameKind::Native(NativeOp::Convert | NativeOp::EntryPause, _)
                )
        })
    {
        return Err(boundary_error(vm, "Fx.perform"));
    }
    let payload = wrap_guest_arg(vm, raw_payload, is_tuple);
    let op_arg = if wildcard { opv } else { Value::Uninit };
    capture(vm, fi, hid, clause, payload, op_arg, name, is_tuple);
    Ok(Value::Undef)
}

fn empty_saved() -> Box<SavedFrame> {
    Box::new(SavedFrame {
        frame: None,
        stack: Vec::new(),
        handlers: Vec::new(),
        started: true,
        above: Vec::new(),
        splits: Vec::new(),
        #[cfg(feature = "labels")]
        label_frames: Box::default(),
    })
}

/// Parks the frames above marker `fi`, pops the marker and calls `clause` in its place with the payload and the
/// continuation.
#[allow(clippy::too_many_arguments)]
fn capture(
    vm: &mut Vm,
    fi: usize,
    hid: Id,
    clause: Value,
    payload: Value,
    op_arg: Value,
    name: Atom,
    is_tuple: bool,
) {
    let active = vm.heap.world;
    let h = handler_data(vm, hid);
    let flags = handler_spec(vm, h.spec).map_or(0, |s| s.flags);
    if vm.active_handlers > 1 || flags & HAS_RESOLVERS != 0 {
        work::capture_bindings(vm, hid, fi, &h, flags);
    }
    let guards = vm.collect_active_guards(h.world, active);
    let mut asyncs = work::detach(vm, &h, flags);
    let captured_delimited = vm.delimited;
    let mut saved = if fi + 1 < vm.frames.len() {
        vm.park_range(fi + 1, None).0
    } else {
        empty_saved()
    };
    if !saved.splits.is_empty() {
        for f in saved.frame.iter_mut().chain(&mut saved.above) {
            if let FrameKind::Generator(g, _) = &mut f.kind {
                *g = work::capture_generator(vm, *g, &h, flags);
            }
        }
    }
    // A continuation's frames may run again from more than one place (a shot, a clone): none grows a string in place.
    vm.unbuild_slots(&saved.stack);
    let is_base = vm.drop_top_frame();
    vm.heap.world = h.parent;
    vm.delimited = h.saved_delimited;
    let worlds = vm.worlds_mut().subtree(h.world);
    // A reclamation in progress may have judged these worlds before the continuation named them: it keeps them.
    vm.note_live_worlds(&worlds);
    let one_shot = flags & ONE_SHOT != 0;
    asyncs.extend(vm.parked_coroutines(&saved));
    let shot_state = new_shot_state(vm);
    let wake_target = h.async_settling;
    let async_chained = (h.flags & (H_FROM_ASYNC_WAKE | H_CHAINED) != 0) && wake_target.is_some();
    if async_chained
        && wake_target.is_some_and(|p| !vm.is_pending(p))
        && let Kind::Handler(marker) = &mut vm.heap[hid as usize].kind
    {
        marker.flags |= H_DELIVERED;
    }
    let clause_settling = if h.flags & H_FROM_ASYNC_WAKE != 0 {
        wake_target
    } else {
        None
    };
    let mut cflags = flags & (ONE_SHOT | ISOLATE | SHALLOW);
    if async_chained {
        cflags |= ASYNC_CHAINED;
    }
    if is_tuple {
        cflags |= PERFORMED_TUPLE;
    }
    let proto = vm.realm.std.continuation;
    let cont = Cont {
        saved: Some(saved),
        handler: hid,
        world: h.world,
        worlds,
        active,
        op: name,
        used: 0,
        flags: cflags,
        trail: (!one_shot).then(Default::default),
        shot_state,
        asyncs,
        guards,
        saved_delimited: captured_delimited,
        async_settling: wake_target,
    };
    vm.charge_heap(crate::heap::cont_bytes(&cont));
    let k = vm.alloc(Obj::new(Some(proto), Kind::Continuation(Box::new(cont))));
    vm.own_coroutines(k);
    vm.arm_trail(k);
    let settling_val = clause_settling.map_or(Value::Undef, Value::Obj);
    let _ = vm.enter_native_with(
        NativeOp::Effects,
        CLAUSE,
        Value::Undef,
        Value::Undef,
        &[clause, payload, Value::Obj(k), op_arg, settling_val],
    );
    if let Some(f) = vm.frames.last_mut() {
        f.is_base = is_base;
    }
}

// ---------- resume & abort ----------

fn this_cont(vm: &mut Vm, this: &Value, method: &str) -> Result<Id, Value> {
    if let Value::Obj(id) = this
        && matches!(vm.heap[*id as usize].kind, Kind::Continuation(_))
    {
        return Ok(*id);
    }
    Err(crate::builtins::incompatible(
        vm,
        &format!("Continuation.prototype.{method}"),
        this,
    ))
}

fn k_resume(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "resume")?;
    resume(vm, k, arg(args, 0), false, false)
}

fn k_resume_shallow(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "resumeShallow")?;
    resume(vm, k, arg(args, 0), true, false)
}

fn k_throw(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "throw")?;
    resume(vm, k, arg(args, 0), false, true)
}

/// `k(v)`, a continuation called as a function.
pub(crate) fn resume_value(vm: &mut Vm, this: Value, args: &[Value]) -> Res {
    let k = this_cont(vm, &this, "resume")?;
    resume(vm, k, arg(args, 0), false, false)
}

fn k_clone(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "clone")?;
    if at_boundary(vm) {
        return Err(boundary_error(vm, "Cloning a continuation"));
    }
    let (one_shot, aborted, op, guards) = match &vm.heap[k as usize].kind {
        Kind::Continuation(c) => (c.flags & ONE_SHOT != 0, c.aborted(), c.op, c.guards.clone()),
        _ => (false, false, 0, Vec::new()),
    };
    if aborted {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!("Cannot clone aborted continuation for '{name}'.")));
    }
    if one_shot {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!("Cannot clone one-shot continuation for '{name}'.")));
    }
    for (gid, _) in guards {
        if let Some(Kind::ResourceGuard(g)) = vm.heap.get(gid as usize).map(|o| &o.kind)
            && !g.released()
            && g.one_shot_only()
            && !vm.is_callable(&g.on_fork)
        {
            let name = vm.atoms.text(g.name).to_owned();
            return Err(vm.type_error(&format!(
                "Cannot clone continuation holding one-shot resource '{name}'."
            )));
        }
    }
    crate::relocate::template(vm, k).map(Value::Obj)
}

/// Slots of a `SUSPEND_SERIALIZE` frame: `[hooks_arr, info, idx, k]`.
const SS_HOOKS: usize = 0;
const SS_INFO: usize = 1;
const SS_IDX: usize = 2;
const SS_K: usize = 3;

fn finish_serialize_continuation(vm: &mut Vm, k: Id) -> Res {
    let bytes = match crate::snapshot::serialize_continuation(vm, k) {
        Ok(b) => b,
        Err(crate::snapshot::ContSerErr::Type(msg)) => return Err(vm.type_error(&msg)),
        Err(crate::snapshot::ContSerErr::Range(msg)) => return Err(vm.range_error(&msg)),
    };
    Ok(crate::builtins::bytes::new_bytes(vm, bytes, false))
}

fn serialize_cont_with_hooks(vm: &mut Vm, k: Id, skip_hooks: bool) -> Res {
    let (flags, op, aborted, consumed, guards) = match &vm.heap[k as usize].kind {
        Kind::Continuation(c) => (c.flags, c.op, c.aborted(), c.consumed(vm), c.guards.clone()),
        _ => return Err(vm.type_error("Fx.serialize expects a Continuation.")),
    };
    if aborted {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!(
            "Cannot serialize aborted continuation for '{name}'."
        )));
    }
    if flags & ONE_SHOT != 0 && consumed {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!(
            "Cannot serialize consumed one-shot continuation for '{name}'."
        )));
    }
    if !skip_hooks && !guards.is_empty() {
        let isolate = flags & ISOLATE != 0;
        let mut suspend_hooks = Vec::new();
        for &(gid, _) in &guards {
            let guard_obj = if isolate {
                match &vm.heap[k as usize].kind {
                    Kind::Continuation(c) => c
                        .trail
                        .as_deref()
                        .and_then(|t| t.objs.get(&gid).map(|o| &**o))
                        .or_else(|| vm.heap.get(gid as usize)),
                    _ => vm.heap.get(gid as usize),
                }
            } else {
                vm.heap.get(gid as usize)
            };
            if let Some(Kind::ResourceGuard(g)) = guard_obj.map(|o| &o.kind) {
                if g.released() {
                    continue;
                }
                if !g.allow_serialize() && !vm.is_callable(&g.on_suspend) {
                    let name = vm.atoms.text(g.name).to_owned();
                    return Err(
                        vm.type_error(&format!("Resource '{name}' does not allow serialization."))
                    );
                }
                if vm.is_callable(&g.on_suspend) {
                    suspend_hooks.push(g.on_suspend);
                }
            }
        }
        if !suspend_hooks.is_empty() {
            let hooks_arr = vm.new_array(suspend_hooks);
            let info = vm.new_object();
            let op_k = vm.atoms.intern_static("op");
            let op_v = Value::Str(vm.atoms.atom_str(op));
            vm.define(info, op_k, op_v);
            vm.enter_native_with(
                NativeOp::Effects,
                SUSPEND_SERIALIZE,
                Value::Undef,
                Value::Undef,
                &[hooks_arr, Value::Obj(info), Value::Num(0.0), Value::Obj(k)],
            )?;
            return Ok(Value::Undef);
        }
    }
    finish_serialize_continuation(vm, k)
}

fn suspend_serialize_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Threw(e) => Err(e),
        Input::Start | Input::Returned(_) | Input::Finished(_) => {
            let idx = fr.index(vm, SS_IDX);
            let next_hook = match fr.get(vm, SS_HOOKS) {
                Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
                    Kind::Array(items) => items.get(idx).copied().map(Slot::get),
                    _ => None,
                },
                _ => None,
            };
            if let Some(hook) = next_hook {
                fr.set_index(vm, SS_IDX, idx + 1);
                let info = fr.slot(vm, SS_INFO);
                return fr.call_slots(vm, Slot::pack(hook), Slot::UNDEF, [info]);
            }
            let Some(k) = fr.get(vm, SS_K).as_obj() else {
                return Err(vm.type_error("Fx.serialize expects a Continuation."));
            };
            let bytes = serialize_cont_with_hooks(vm, k, true)?;
            Ok(Step::Done(bytes))
        }
    }
}

fn k_to_bytes(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "toBytes")?;
    if vm.pending_block.is_some() || !vm.lends.is_empty() {
        return Err(boundary_error(vm, "Serializing a continuation"));
    }
    serialize_cont_with_hooks(vm, k, false)
}

fn effect_serialize(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let k_val = arg(args, 0);
    let Some(k) = k_val.as_obj().filter(|&id| {
        matches!(
            vm.heap.get(id as usize).map(|o| &o.kind),
            Some(Kind::Continuation(_))
        )
    }) else {
        return Err(vm.type_error("Fx.serialize expects a Continuation."));
    };
    serialize_cont_with_hooks(vm, k, false)
}

fn effect_deserialize(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let input = arg(args, 0);
    let raw = match input {
        Value::Obj(id) => match &vm.heap[id as usize].kind {
            Kind::Bytes(b) if b.elem == crate::builtins::bytes::Elem::U8 => b.data(vm).to_vec(),
            _ => {
                return Err(
                    vm.type_error("Fx.deserialize expects a Uint8Array produced by Fx.serialize.")
                );
            }
        },
        _ => {
            return Err(
                vm.type_error("Fx.deserialize expects a Uint8Array produced by Fx.serialize.")
            );
        }
    };
    match crate::snapshot::deserialize_continuation(vm, &raw) {
        Ok(k_id) => Ok(Value::Obj(k_id)),
        Err(msg) => {
            let err = vm.make_error(vm.realm.error_proto, &msg);
            if let Value::Obj(eid) = err {
                let nk = vm.atoms.intern_static("name");
                let nv = vm.str_val("SnapshotError");
                vm.define_hidden(eid, nk, nv);
            }
            Err(err)
        }
    }
}

// The copied branch owns fresh coroutine records. A reference to the consumed
// continuation can still be copied by an outer handler, so unlink the original
// parked environments before returning their coroutine IDs to the free list.
fn release_template(vm: &mut Vm, k: Id) {
    vm.heap.disarm(k);
    let Kind::Continuation(c) = &mut vm.heap[k as usize].kind else {
        return;
    };
    c.saved = None;
    c.trail = None;
    c.guards.clear();
    c.saved_delimited = None;
    let hid = c.handler;
    let old_asyncs = std::mem::take(&mut c.asyncs);
    if let Kind::Handler(h) = &mut vm.heap[hid as usize].kind {
        let work = h.work.take();
        h.aliases = None;
        // Earlier markers of this same scope can still be reachable from
        // the clause of a consumed one-shot. They share the registration
        // index, whose parked frames refer to the records released below.
        if let Some(index) = work
            && let Kind::Map(m) = &mut vm.heap[index as usize].kind
        {
            **m = Default::default();
        }
    }
    for (c, _) in old_asyncs {
        if vm
            .coroutines
            .get(c as usize)
            .is_some_and(|co| co.owner == Some(k))
        {
            vm.free_coroutine(c);
        }
    }
}

fn k_abort(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let k = this_cont(vm, &this, "abort")?;
    let reason = arg(args, 0);
    let (aborted, one_shot, async_chained, consumed, frames, counted) =
        match &vm.heap[k as usize].kind {
            Kind::Continuation(c) => {
                let (frames, counted) = c.saved.as_deref().map_or((0, 0), saved_depth);
                (
                    c.aborted(),
                    c.flags & ONE_SHOT != 0,
                    c.flags & ASYNC_CHAINED != 0,
                    c.consumed(vm),
                    frames,
                    counted,
                )
            }
            _ => return Ok(Value::Undef),
        };
    if aborted {
        return Ok(Value::Undef);
    }
    if at_boundary(vm) {
        return Err(boundary_error(vm, "Aborting a continuation"));
    }
    if vm.frames.len() + frames + 2 >= 3 * crate::vm::MAX_DEPTH
        || (vm.frames.len() + counted > crate::vm::MAX_DEPTH
            && vm.counted_depth() + counted > crate::vm::MAX_DEPTH + 1)
    {
        return Err(vm.range_error("Maximum call stack size exceeded"));
    }
    if one_shot && consumed {
        if let Kind::Continuation(c) = &mut vm.heap[k as usize].kind {
            c.flags |= ABORTED;
        }
        return Ok(Value::Undef);
    }
    let parent_world = vm.heap.world;
    let (saved, h, branch_guards, branch_delimited) = if one_shot && !async_chained {
        let (saved, hid, guards, asyncs, saved_delimited, shot_state) =
            match &mut vm.heap[k as usize].kind {
                Kind::Continuation(c) => {
                    c.flags |= ABORTED;
                    (
                        c.saved.take(),
                        c.handler,
                        std::mem::take(&mut c.guards),
                        std::mem::take(&mut c.asyncs),
                        c.saved_delimited.take(),
                        c.shot_state,
                    )
                }
                _ => (None, parent_world, Vec::new(), Vec::new(), None, 0),
            };
        inc_shot_state(vm, shot_state);
        for (c, _) in asyncs {
            if let Some(co) = vm.coroutines.get_mut(c as usize)
                && co.owner == Some(k)
            {
                co.owner = None;
            }
        }
        let gids: Vec<Id> = guards.into_iter().map(|(g, _)| g).collect();
        (
            saved.unwrap_or_else(empty_saved),
            handler_data(vm, hid),
            gids,
            saved_delimited,
        )
    } else {
        let (saved, h, gids, branch_delimited) = crate::relocate::abort_copy(vm, k)?;
        if one_shot {
            let shot_state = match &vm.heap[k as usize].kind {
                Kind::Continuation(c) => c.shot_state,
                _ => 0,
            };
            inc_shot_state(vm, shot_state);
        }
        if let Kind::Continuation(c) = &mut vm.heap[k as usize].kind {
            c.flags |= ABORTED;
        }
        release_template(vm, k);
        (saved, h, gids, branch_delimited)
    };
    abort::begin(
        vm,
        saved,
        h,
        branch_guards,
        branch_delimited,
        reason,
        abort::Root {
            chained: async_chained,
            resumed: consumed,
        },
    )
}

/// Pushes a marker for handler `hid` whose body is running (as the one a capture popped was).
fn push_marker(vm: &mut Vm, hid: Id) {
    let phase = Value::Num(0.0);
    let _ = vm.enter_native_with(
        NativeOp::Effects,
        HANDLE,
        Value::Undef,
        Value::Undef,
        &[Value::Obj(hid), Value::Undef, phase],
    );
    if let Some(f) = vm.frames.last_mut() {
        f.pc = crate::native::RETURNED;
        f.yield_pc = hid;
    }
    vm.active_handlers += 1;
    vm.handlers_mut().push(Handler {
        pc: crate::native::THREW as u32,
        sp: 3,
    });
}

/// Resumes continuation `k` with `value`, or throws it into `k` (`throw`); `shallow` resumes it as a shallow
/// handler's, whose op clauses no longer match.
fn resume(vm: &mut Vm, k: Id, value: Value, shallow: bool, throw: bool) -> Res {
    resume_with_hooks(vm, k, value, shallow, throw, false)
}

fn resume_with_hooks(
    vm: &mut Vm,
    k: Id,
    value: Value,
    shallow: bool,
    throw: bool,
    skip_hooks: bool,
) -> Res {
    let (flags, op, frames, counted, consumed, aborted, shot_count, guards) =
        match &vm.heap[k as usize].kind {
            Kind::Continuation(c) => {
                let (frames, counted) = c.saved.as_deref().map_or((0, 0), saved_depth);
                (
                    c.flags,
                    c.op,
                    frames,
                    counted,
                    c.consumed(vm),
                    c.aborted(),
                    c.shot_count(vm),
                    c.guards.clone(),
                )
            }
            _ => return Ok(Value::Undef),
        };
    if aborted {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!(
            "Continuation for effect '{name}' has been aborted and cannot be resumed."
        )));
    }
    let one_shot = flags & ONE_SHOT != 0;
    if one_shot && consumed {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!(
            "Continuation for effect '{name}' is one-shot and has already been resumed."
        )));
    }
    if at_boundary(vm) {
        return Err(boundary_error(vm, "Resuming a continuation"));
    }
    // Enforce linear / affine resource guards across multi-shot resumption (shared via `shot_state`).
    // Under `isolate: true`, inspect the trailed capture-time before-image so `resume` and `abort` stay consistent.
    if !skip_hooks && !guards.is_empty() && shot_count > 0 {
        let isolate = flags & ISOLATE != 0;
        let mut fork_hooks = Vec::new();
        for &(gid, _) in &guards {
            let guard_obj = if isolate {
                match &vm.heap[k as usize].kind {
                    Kind::Continuation(c) => c
                        .trail
                        .as_deref()
                        .and_then(|t| t.objs.get(&gid).map(|o| &**o))
                        .or_else(|| vm.heap.get(gid as usize)),
                    _ => vm.heap.get(gid as usize),
                }
            } else {
                vm.heap.get(gid as usize)
            };
            if let Some(Kind::ResourceGuard(g)) = guard_obj.map(|o| &o.kind) {
                if g.released() {
                    continue;
                }
                if g.one_shot_only() && !vm.is_callable(&g.on_fork) {
                    let name = vm.atoms.text(g.name).to_owned();
                    return Err(vm.type_error(&format!(
                        "Resource '{name}' is one-shot only and cannot be forked across multi-shot resumption."
                    )));
                }
                if vm.is_callable(&g.on_fork) {
                    fork_hooks.push(g.on_fork);
                }
            }
        }
        if !fork_hooks.is_empty() {
            let hooks_arr = vm.new_array(fork_hooks);
            let info = vm.new_object();
            let op_k = vm.atoms.intern_static("op");
            let op_v = Value::Str(vm.atoms.atom_str(op));
            vm.define(info, op_k, op_v);
            let shot_k = vm.atoms.intern_static("shot");
            vm.define(info, shot_k, Value::Num((shot_count + 1) as f64));
            let mode_flags = (shallow as u8) | ((throw as u8) << 1);
            let _ = vm.enter_native_with(
                NativeOp::Effects,
                FORK_RESUME,
                Value::Undef,
                Value::Undef,
                &[
                    hooks_arr,
                    Value::Obj(info),
                    Value::Num(0.0),
                    Value::Obj(k),
                    value,
                    Value::Num(mode_flags as f64),
                    Value::Num(0.0),
                ],
            );
            return Ok(Value::Undef);
        }
    }
    // The program's call depth, as a call checks it, before anything is copied or used: the frames that count
    // (all but native ones) may be `MAX_DEPTH` above the program's. Three times that in frames of any kind is the
    // physical ceiling.
    if vm.frames.len() + frames + 2 >= 3 * crate::vm::MAX_DEPTH
        || (vm.frames.len() + counted > crate::vm::MAX_DEPTH
            && vm.counted_depth() + counted > crate::vm::MAX_DEPTH + 1)
    {
        return Err(vm.range_error("Maximum call stack size exceeded"));
    }
    let shallow = shallow || flags & SHALLOW != 0;
    let async_chained = flags & ASYNC_CHAINED != 0;
    let (mut saved, hid, active, branch_guards, branch_delimited) = if one_shot && !async_chained {
        in_place(vm, k, shallow)
    } else {
        let shot = crate::relocate::shot(vm, k, shallow)?;
        if one_shot {
            release_template(vm, k);
        }
        shot
    };
    for (gid, owner) in branch_guards {
        if matches!(
            vm.heap.get(gid as usize).map(|o| &o.kind),
            Some(Kind::ResourceGuard(g)) if !g.released()
        ) {
            vm.register_guard(owner, gid);
        }
    }
    // A generator the copy shares (one made outside its worlds, or any under `isolate: false`) may have been left
    // suspended or done by an earlier shot: it runs its body here again, and must keep this caller's stack.
    if !saved.splits.is_empty() {
        take_over_generators(vm, &saved);
    }
    if let Kind::Handler(h) = &vm.heap[hid as usize].kind
        && let Some(index) = h.work
    {
        work::resume(vm, index, h.world)?;
    }
    push_marker(vm, hid);
    vm.heap.world = active;
    vm.delimited = branch_delimited;
    vm.restore_frame_as(&mut saved, false);
    let mode = Value::Num(if throw { 1.0 } else { 0.0 });
    let _ = vm.enter_native_with(
        NativeOp::Effects,
        DELIVER,
        Value::Undef,
        Value::Undef,
        &[value, mode],
    );
    Ok(Value::Undef)
}

/// How many frames a saved frame holds, and how many of them count toward the call-stack limit (all but native ones).
fn saved_depth(s: &SavedFrame) -> (usize, usize) {
    let all = s.frame.iter().chain(s.above.iter());
    let counted = all
        .clone()
        .filter(|f| !matches!(f.kind, FrameKind::Native(..)))
        .count();
    (all.count(), counted)
}

/// A one-shot continuation gives its own frames back, its worlds now under the world resuming it.
fn in_place(vm: &mut Vm, k: Id, shallow: bool) -> crate::relocate::Shot {
    let parent = vm.heap.world;
    let prev_delimited = vm.delimited;
    let (saved, handler, world, active, shot_state, asyncs, guards, saved_delimited) =
        match &mut vm.heap[k as usize].kind {
            Kind::Continuation(c) => {
                c.used += 1;
                (
                    c.saved.take(),
                    c.handler,
                    c.world,
                    c.active,
                    c.shot_state,
                    std::mem::take(&mut c.asyncs),
                    std::mem::take(&mut c.guards),
                    c.saved_delimited.take(),
                )
            }
            _ => (None, 0, 0, 0, 0, Vec::new(), Vec::new(), None),
        };
    inc_shot_state(vm, shot_state);
    // Its async frames run again: their records are the run's once more.
    for (c, _) in asyncs {
        if let Some(co) = vm.coroutines.get_mut(c as usize)
            && co.owner == Some(k)
        {
            co.owner = None;
        }
    }
    vm.worlds_mut().reparent(world, parent);
    let mut h = handler_data(vm, handler);
    h.parent = parent;
    h.world = world;
    h.saved_delimited = prev_delimited;
    h.flags &= !(H_FROM_ASYNC_WAKE | H_CHAINED);

    if shallow {
        h.flags |= H_OPS_OFF;
    }
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
    vm.tag_obj(hid, world);
    (
        saved.unwrap_or_else(empty_saved),
        hid,
        active,
        guards,
        saved_delimited,
    )
}

/// A shot shares the generators it does not copy (every one under `isolate: false`, and under `isolate: true` those
/// made outside the continuation's worlds): one whose body this shot holds mid-run is running that body again,
/// whatever an earlier shot left it as.
fn take_over_generators(vm: &mut Vm, saved: &SavedFrame) {
    let gens: Vec<Id> = saved
        .frame
        .iter()
        .chain(saved.above.iter())
        .filter_map(|f| match f.kind {
            FrameKind::Generator(g, _) => Some(g),
            _ => None,
        })
        .collect();
    for g in gens {
        work::restart_generator(vm, g);
        let state = match &mut vm.heap[g as usize].kind {
            Kind::Generator(s) => s,
            Kind::AsyncGenerator(a) => &mut a.state,
            _ => continue,
        };
        if !matches!(state, GenState::Running(_)) {
            *state = GenState::Running(empty_saved());
        }
    }
}

/// A fresh saved frame with nothing in it.
pub(crate) fn blank_saved() -> Box<SavedFrame> {
    empty_saved()
}

/// Takes any pending `HostEffect` invocation captured during the last VM step.
pub(crate) fn take_pending_host(vm: &mut Vm) -> Option<PendingHostEffect> {
    vm.effects.as_mut().and_then(|e| e.pending_host.take())
}

/// Native retry trampoline for `HostEffect::Fn` comodels when `TranslatePromises::Await` or `READ_FOR_CALL`
/// re-invokes the callee after awaiting argument promises or reading guest getters.
pub(crate) fn host_effect_fn_retry(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let op_name = match vm.native_data(callee) {
        Value::Str(s) => vm.text(s).to_owned(),
        _ => return Err(vm.type_error("HostEffect retry callee is malformed.")),
    };
    let Some(host_eff) = vm.host.lookup_host_effect(&op_name) else {
        return Err(vm.type_error(&format!(
            "Host effect '{op_name}' is not available in this runtime."
        )));
    };
    let crate::host_function::HostEffectKind::Fn(hf) = host_eff.kind else {
        return Err(vm.type_error(&format!(
            "Host effect '{op_name}' is not a tail-resumptive function."
        )));
    };
    crate::host::invoke_host_effect_fn(vm, &hf, arg(args, 0), &op_name)
}

/// Native frame step for `HOST_EFFECT_WAIT`: suspends while mode == 0 (rebuilding `pending_host` if restored from a
/// suspend/round-trip snapshot before dispatch), or delivers a `HostContinuation` resume (1), throw (2), or abort (3)
/// action once restored.
fn host_effect_wait_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let mode = fr.index(vm, 0);
            let val = fr.get(vm, 1);
            match mode {
                0 => {
                    if vm
                        .effects
                        .as_ref()
                        .and_then(|e| e.pending_host.as_ref())
                        .is_none()
                        && let Value::Str(op_s) = fr.get(vm, 2)
                    {
                        let op_name = vm.text(op_s).to_owned();
                        let host_arg = fr.get(vm, 3);
                        let Some(handler) = vm.host.lookup_host_effect(&op_name) else {
                            return Err(vm.type_error(&format!(
                                "Host effect '{op_name}' is not available in this runtime."
                            )));
                        };
                        let crossed = crate::host::cross_host_effect_arg(vm, host_arg, &op_name)?;
                        vm.effects.get_or_insert_with(Default::default).pending_host =
                            Some(PendingHostEffect {
                                op: op_name,
                                arg: crossed,
                                handler,
                            });
                    }
                    Ok(Step::Suspend)
                }
                1 => Ok(Step::Done(val)),
                2 => Err(val),
                _ => {
                    let world = std::mem::take(&mut vm.heap.world);
                    let id = vm.alloc(Obj::new(None, Kind::Abort(val)));
                    vm.heap.world = world;
                    Err(Value::Obj(id))
                }
            }
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

/// Configures a restored VM (whose top frame is `HOST_EFFECT_WAIT`) to perform a `HostContinuation` action.
pub(crate) fn install_host_action(
    vm: &mut Vm,
    action: crate::program::HostContAction,
) -> Result<(), Value> {
    let Some(top) = vm.frames.last() else {
        return Err(vm.type_error("HostContinuation has no suspended frame to resume."));
    };
    if top.kind != FrameKind::Native(NativeOp::Effects, HOST_EFFECT_WAIT) {
        return Err(vm.type_error("HostContinuation snapshot is not paused at a host effect."));
    }
    let base = top.base;
    match action {
        crate::program::HostContAction::Resume(hv) => {
            let val = crate::host::value_from_host(vm, &hv, "HostContinuation.resume")?;
            vm.stack[base] = Slot::num(1.0);
            vm.stack[base + 1] = Slot::pack(val);
        }
        crate::program::HostContAction::Throw(err) => {
            let ev = crate::host::error_value_from_host(vm, err, "HostContinuation.throw");
            vm.stack[base] = Slot::num(2.0);
            vm.stack[base + 1] = Slot::pack(ev);
        }
        crate::program::HostContAction::Abort(reason) => {
            let rv = crate::host::value_from_host(vm, &reason, "HostContinuation.abort")?;
            vm.stack[base] = Slot::num(3.0);
            vm.stack[base + 1] = Slot::pack(rv);
            let active_world = vm.heap.world;
            let guards = vm.collect_active_guards(0, active_world);
            let guard_vals: Vec<Value> = guards.into_iter().map(|(g, _)| Value::Obj(g)).collect();
            let world = std::mem::take(&mut vm.heap.world);
            let guards_arr = vm.new_array(guard_vals);
            vm.heap.world = world;
            let (mut saved, _) = vm.park_range(0, None);
            if let Some(f) = saved.frame.as_deref_mut() {
                f.is_base = false;
            }
            let _ = vm.enter_native_with(
                NativeOp::Effects,
                ABORT_BARRIER,
                Value::Undef,
                Value::Undef,
                &[
                    Value::Num(0.0),
                    guards_arr,
                    rv,
                    Value::Num(0.0),
                    Value::Num(0.0),
                    Value::Uninit,
                    Value::Undef,
                    Value::Undef,
                ],
            );
            if let Some(f) = vm.frames.last_mut() {
                f.pc = crate::native::RETURNED;
                f.is_base = true;
            }
            vm.handlers_mut()
                .push(Handler::new(crate::native::THREW as u32, 8, true));
            vm.heap.world = active_world;
            vm.restore_frame_as(&mut saved, false);
            vm.entered = false;
        }
    }
    Ok(())
}

// ---------- Guest 3-level progressive SDK ----------

/// How many parameters a function declares before any rest parameter, defaulted ones too (the reference's
/// `$FormalCount`); a native's or bound function's `length`.
fn formal_count(vm: &Vm, f: &Value) -> usize {
    match f {
        Value::Obj(fid) => match &vm.heap[*fid as usize].kind {
            Kind::Closure(c) => c.proto.nparams as usize,
            Kind::Native { length, .. } => *length as usize,
            Kind::Bound(b) => {
                let base_n = match b.0 {
                    Value::Obj(tid) => match &vm.heap[tid as usize].kind {
                        Kind::Closure(c) => c.proto.nparams as usize,
                        Kind::Native { length, .. } => *length as usize,
                        _ => 0,
                    },
                    _ => 0,
                };
                base_n.saturating_sub(b.2.len())
            }
            _ => 0,
        },
        _ => 0,
    }
}

fn sdk_perform_op_method(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let op = vm.native_data(callee);
    let arr = vm.new_array(args.to_vec());
    effect_perform_impl(vm, op, arr, true)
}

fn make_sdk_handler(vm: &mut Vm, args: &[Value], mode: u8, label: &str) -> Res {
    let effect_def = arg(args, 0);
    if namespace_id(vm, &effect_def).is_none() {
        return Err(vm.type_error(&format!(
            "{label} expects an Fx.define namespace as its first argument."
        )));
    }
    let impl_or_factory = arg(args, 1);
    let options = arg(args, 2);
    let data = vm.new_array(vec![
        effect_def,
        impl_or_factory,
        options,
        Value::Num(mode as f64),
    ]);
    let apply_fn = vm.native_fn("apply", 1, sdk_handler_apply, data);
    let obj = vm.new_object();
    let k_tag = vm.atoms.intern_static("$effHandler");
    let k_eff = vm.atoms.intern_static("effect");
    let k_apply = vm.atoms.intern_static("apply");
    vm.define(obj, k_tag, Value::Bool(true));
    vm.define(obj, k_eff, effect_def);
    vm.define(obj, k_apply, apply_fn);
    Ok(Value::Obj(obj))
}

fn sdk_fx_intercept(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    make_sdk_handler(vm, args, 1, "Fx.intercept")
}

fn sdk_fx_handler(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    make_sdk_handler(vm, args, 0, "Fx.handler")
}

fn sdk_fx_collector(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    make_sdk_handler(vm, args, 2, "Fx.collector")
}

fn sdk_handler_apply(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let body_fn = arg(args, 0);
    let (effect_def, impl_or_factory, options, mode) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                items.get(1).copied().map(Slot::get).unwrap_or(Value::Undef),
                items.get(2).copied().map(Slot::get).unwrap_or(Value::Undef),
                items
                    .get(3)
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Num(0.0)),
            ),
            _ => (Value::Undef, Value::Undef, Value::Undef, Value::Num(0.0)),
        },
        _ => (Value::Undef, Value::Undef, Value::Undef, Value::Num(0.0)),
    };
    vm.enter_native_with(
        NativeOp::Effects,
        SDK_APPLY,
        Value::Obj(callee),
        Value::Undef,
        &[
            Value::Num(0.0),
            body_fn,
            effect_def,
            impl_or_factory,
            options,
            mode,
        ],
    )?;
    Ok(Value::Undef)
}

/// Slots: `[phase, body_fn, effect_def, impl_or_factory, options, mode]`.
fn sdk_apply_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let phase = fr.index(vm, 0);
    match input {
        Input::Start => {
            let impl_or_factory = fr.get(vm, 3);
            if vm.is_callable(&impl_or_factory) {
                fr.set_index(vm, 0, 1);
                return fr.call_slots(vm, Slot::pack(impl_or_factory), Slot::UNDEF, []);
            }
            sdk_finish_apply(vm, fr, impl_or_factory)
        }
        Input::Returned(r) => {
            if phase == 1 {
                sdk_finish_apply(vm, fr, r.get())
            } else {
                Ok(Step::Done(r.get()))
            }
        }
        Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

fn sdk_finish_apply(vm: &mut Vm, fr: Slots, impl_obj: Value) -> Result<Step, Value> {
    let body_fn = fr.get(vm, 1);
    if !vm.is_callable(&body_fn) {
        return Err(vm.type_error("Fx.handle expects a function as its first argument."));
    }
    let effect_def = fr.get(vm, 2);
    let options = fr.get(vm, 4);
    let mode = fr.index(vm, 5);
    let is_intercept = mode == 1;
    let is_collector = mode == 2;
    let Value::Obj(impl_id) = impl_obj else {
        return Err(vm.type_error("Effect handler implementation must be an object."));
    };
    let mut spec = HandlerSpec {
        flags: ISOLATE,
        ..HandlerSpec::default()
    };
    if let Value::Obj(_) = options {
        for (name, flag) in [
            ("shallow", SHALLOW),
            ("isolate", ISOLATE),
            ("oneShot", ONE_SHOT),
        ] {
            let k = vm.atoms.intern_static(name);
            let v = vm.get(&options, k)?;
            if matches!(v, Value::Undef) {
                continue;
            }
            if vm.truthy(&v) {
                spec.flags |= flag;
            } else {
                spec.flags &= !flag;
            }
        }
    }
    let is_async_body = if let Value::Obj(b) = body_fn
        && let Kind::Closure(c) = &vm.heap[b as usize].kind
        && c.proto.is_async
        && !c.proto.is_generator
    {
        spec.flags |= ASYNC;
        true
    } else {
        false
    };
    let namespace = namespace_id(vm, &effect_def);
    let keys: Vec<Atom> = vm.heap[impl_id as usize]
        .props
        .iter(&vm.heap.shapes)
        .filter(|p| p.flags & ENUMERABLE != 0 && p.key > SYM_LAST)
        .map(|p| p.key)
        .collect();
    let mut has_return = false;
    for key in keys {
        let user_fn = vm.get(&impl_obj, key)?;
        if matches!(user_fn, Value::Undef) {
            continue;
        }
        if !vm.is_callable(&user_fn) {
            let label = clause_label(vm, key);
            return Err(vm.type_error(&format!(
                "Effect handler clause '{label}' must be a function."
            )));
        }
        let name_str = vm.atoms.text(key).to_owned();
        if name_str == "return" {
            has_return = true;
            spec.ret = user_fn;
            continue;
        }
        if name_str == "throw" {
            spec.throw = user_fn;
            continue;
        }
        // The same op the namespace's own function performs, made now if the program has not read it yet (a reserved
        // name, such as the wildcard, stays a plain clause key). An operation declares no arity, so the clause's
        // parameters before its k (or next) say where k goes.
        let op_val = match namespace.and_then(|ns| namespace_op(vm, ns, key)) {
            Some(op) => op,
            None => Value::Str(vm.atoms.atom_str(key)),
        };
        let declared_arity = formal_count(vm, &user_fn)
            .saturating_sub(1)
            .min(MAX_SDK_ARITY) as f64;
        let (clause_key, special) = handler_key(vm, &op_val)?;
        let wrapper = if is_intercept {
            let data = vm.new_array(vec![user_fn, Value::Num(declared_arity), op_val]);
            vm.native_fn("", 2, sdk_clause_intercept, data)
        } else {
            let data = vm.new_array(vec![user_fn, Value::Num(declared_arity)]);
            vm.native_fn("", 2, sdk_clause_handler, data)
        };
        add_clause(vm, &mut spec, clause_key, special, wrapper);
    }
    if is_collector && !has_return {
        spec.ret = vm.native_fn("return", 1, sdk_collector_return, Value::Undef);
    }
    fr.set_index(vm, 0, 2);
    enter_handle_spec(vm, body_fn, spec, is_async_body, Value::Undef)?;
    Ok(Step::Pushed)
}

fn cont_performed_tuple(vm: &Vm, k: Value) -> bool {
    matches!(
        k,
        Value::Obj(kid) if matches!(
            vm.heap.get(kid as usize).map(|o| &o.kind),
            Some(Kind::Continuation(c)) if c.flags & PERFORMED_TUPLE != 0
        )
    )
}

fn sdk_unpack_args(
    vm: &mut Vm,
    raw_arg: Value,
    declared_arity: usize,
    performed_tuple: bool,
) -> Result<Vec<Value>, Value> {
    let mut args = if performed_tuple && let Value::Obj(id) = raw_arg {
        let k_tag = vm.atoms.intern_static("$effTuple");
        if matches!(vm.get_obj(id, k_tag), Value::Bool(true)) {
            let k_args = vm.atoms.intern_static("args");
            match vm.get_obj(id, k_args) {
                Value::Obj(aid) => match &vm.heap[aid as usize].kind {
                    Kind::Array(items) => items.iter().copied().map(Slot::get).collect(),
                    _ => vec![raw_arg],
                },
                _ => vec![raw_arg],
            }
        } else {
            vec![raw_arg]
        }
    } else {
        vec![raw_arg]
    };
    let target = args.len().max(declared_arity.min(MAX_SDK_ARITY));
    if target >= MAX_SDK_ARITY {
        return Err(vm.range_error("Maximum call stack size exceeded"));
    }
    if target > args.len() {
        let pad = target - args.len();
        vm.charge_heap(crate::heap::ELEMENT_BYTES * pad as u64);
        if vm.fatal.is_some() {
            return Err(Value::Undef);
        }
        args.resize(target, Value::Undef);
    }
    Ok(args)
}

fn sdk_clause_handler(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let raw_arg = arg(args, 0);
    let k = arg(args, 1);
    let (user_fn, arity) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                match items.get(1).copied().map(Slot::get) {
                    Some(Value::Num(n)) if n.is_finite() && n > 0.0 => {
                        (n.trunc() as usize).min(MAX_SDK_ARITY)
                    }
                    _ => 0,
                },
            ),
            _ => (Value::Undef, 0),
        },
        _ => (Value::Undef, 0),
    };
    let performed_tuple = cont_performed_tuple(vm, k);
    let mut call_args = sdk_unpack_args(vm, raw_arg, arity, performed_tuple)?;
    call_args.push(k);
    let mut slots = Vec::with_capacity(2 + call_args.len());
    slots.push(user_fn);
    slots.push(Value::Num(call_args.len() as f64));
    slots.extend(call_args);
    vm.enter_native_with(
        NativeOp::Effects,
        SDK_CALL,
        Value::Obj(callee),
        Value::Undef,
        &slots,
    )?;
    Ok(Value::Undef)
}

/// Slots: `[callee, argc, arg0, ...]`.
fn sdk_call_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let f = fr.slot(vm, 0);
            let argc = fr.index(vm, 1);
            let at = fr.base() + 2;
            let args: Vec<Slot> = vm.stack[at..at + argc].to_vec();
            vm.stack.push(f);
            vm.stack.push(Slot::UNDEF);
            vm.stack.extend_from_slice(&args);
            Ok(Step::Call(argc))
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

fn sdk_clause_intercept(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let raw_arg = arg(args, 0);
    let k = arg(args, 1);
    let (user_fn, arity, op_val) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                match items.get(1).copied().map(Slot::get) {
                    Some(Value::Num(n)) if n.is_finite() && n > 0.0 => {
                        (n.trunc() as usize).min(MAX_SDK_ARITY)
                    }
                    _ => 0,
                },
                items.get(2).copied().map(Slot::get).unwrap_or(Value::Undef),
            ),
            _ => (Value::Undef, 0, Value::Undef),
        },
        _ => (Value::Undef, 0, Value::Undef),
    };
    let performed_tuple = cont_performed_tuple(vm, k);
    let mut call_args = sdk_unpack_args(vm, raw_arg, arity, performed_tuple)?;
    let next_fn = vm.native_fn("next", 0, sdk_perform_op_method, op_val);
    call_args.push(next_fn);
    let mut slots = Vec::with_capacity(4 + call_args.len());
    slots.push(Value::Num(0.0));
    slots.push(k);
    slots.push(user_fn);
    slots.push(Value::Num(call_args.len() as f64));
    slots.extend(call_args);
    vm.enter_native_with(
        NativeOp::Effects,
        SDK_INTERCEPT,
        Value::Obj(callee),
        Value::Undef,
        &slots,
    )?;
    Ok(Value::Undef)
}

/// Slots: `[phase, k, user_fn, argc, arg0, ...]`.
fn sdk_intercept_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    let phase = fr.index(vm, 0);
    match input {
        Input::Start => {
            fr.set_index(vm, 0, 1);
            let f = fr.slot(vm, 2);
            let argc = fr.index(vm, 3);
            let at = fr.base() + 4;
            let args: Vec<Slot> = vm.stack[at..at + argc].to_vec();
            vm.stack.push(f);
            vm.stack.push(Slot::UNDEF);
            vm.stack.extend_from_slice(&args);
            Ok(Step::Call(argc))
        }
        Input::Returned(r) => {
            if phase == 1 {
                fr.set_index(vm, 0, 2);
                let k = fr.slot(vm, 1);
                return fr.call_slots(vm, k, Slot::UNDEF, [r]);
            }
            Ok(Step::Done(r.get()))
        }
        Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

fn sdk_collector_return(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    Ok(vm.new_array(vec![arg(args, 0)]))
}

fn make_pipeline_entry(vm: &mut Vm, handler: Value, cap_key: Value) -> Value {
    let obj = vm.new_object();
    let k_h = vm.atoms.intern_static("handler");
    let k_c = vm.atoms.intern_static("capKey");
    vm.define(obj, k_h, handler);
    vm.define(obj, k_c, cap_key);
    Value::Obj(obj)
}

fn extract_pipeline_entries(vm: &mut Vm, item: Value) -> Result<Vec<Value>, Value> {
    if let Value::Obj(id) = item {
        let k_tag = vm.atoms.intern_static("$effPipeline");
        if matches!(vm.get_obj(id, k_tag), Value::Bool(true)) {
            let k_entries = vm.atoms.intern_static("$entries");
            if let Value::Obj(eid) = vm.get_obj(id, k_entries)
                && let Kind::Array(items) = &vm.heap[eid as usize].kind
            {
                return Ok(items.iter().copied().map(Slot::get).collect());
            }
        }
    }
    Ok(vec![make_pipeline_entry(vm, item, Value::Undef)])
}

fn make_pipeline(vm: &mut Vm, entries: Vec<Value>) -> Value {
    let entries_arr = vm.new_array(entries);
    let obj = vm.new_object();
    let k_tag = vm.atoms.intern_static("$effPipeline");
    let k_entries = vm.atoms.intern_static("$entries");
    vm.define(obj, k_tag, Value::Bool(true));
    vm.define(obj, k_entries, entries_arr);
    for (name, len, f) in [
        ("use", 1u8, sdk_pipeline_use as crate::vm::NativeFn),
        ("provide", 2, sdk_pipeline_provide),
        ("concat", 1, sdk_pipeline_concat),
        ("run", 1, sdk_pipeline_run),
        ("runWith", 1, sdk_pipeline_run_with),
    ] {
        let k = vm.atoms.intern_static(name);
        let m = vm.native_fn(name, len, f, entries_arr);
        vm.define(obj, k, m);
    }
    Value::Obj(obj)
}

fn pipeline_entries_of(vm: &Vm, callee: Id) -> Vec<Value> {
    match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => items.iter().copied().map(Slot::get).collect(),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn sdk_pipeline_use(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let mut entries = pipeline_entries_of(vm, callee);
    entries.extend(extract_pipeline_entries(vm, arg(args, 0))?);
    Ok(make_pipeline(vm, entries))
}

fn sdk_pipeline_provide(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let mut entries = pipeline_entries_of(vm, callee);
    entries.push(make_pipeline_entry(vm, arg(args, 1), arg(args, 0)));
    Ok(make_pipeline(vm, entries))
}

fn sdk_pipeline_concat(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let mut entries = pipeline_entries_of(vm, callee);
    entries.extend(extract_pipeline_entries(vm, arg(args, 0))?);
    Ok(make_pipeline(vm, entries))
}

fn enter_pipeline_run(
    vm: &mut Vm,
    entries: Vec<Value>,
    fn_val: Value,
    extra_args: &[Value],
    with_caps: bool,
) -> Res {
    let mut call_args = Vec::with_capacity(extra_args.len() + usize::from(with_caps));
    if with_caps {
        let caps = vm.new_object();
        let k_h = vm.atoms.intern_static("handler");
        let k_c = vm.atoms.intern_static("capKey");
        let k_eff = vm.atoms.intern_static("effect");
        for entry in &entries {
            let h = vm.get(entry, k_h)?;
            let cap_key = vm.get(entry, k_c)?;
            let eff = match h {
                Value::Obj(_) => vm.get(&h, k_eff)?,
                _ => Value::Undef,
            };
            if !matches!(cap_key, Value::Undef) && !matches!(eff, Value::Undef) {
                let s = crate::builtins::builtin_string(vm, &cap_key)?;
                let key = vm.intern_key(&s)?;
                vm.define(caps, key, eff);
            }
            if let Some(ns) = namespace_id(vm, &eff)
                && let Kind::EffectNamespace(n) = &vm.heap[ns as usize].kind
            {
                // A namespace's name is its own; reading it as a property would make an operation.
                let key = n.name;
                vm.define(caps, key, eff);
            }
        }
        call_args.push(Value::Obj(caps));
    }
    call_args.extend_from_slice(extra_args);
    let entries_arr = vm.new_array(entries);
    let args_arr = vm.new_array(call_args);
    vm.enter_native_with(
        NativeOp::Effects,
        SDK_PIPELINE,
        Value::Undef,
        Value::Undef,
        &[entries_arr, Value::Num(0.0), fn_val, args_arr],
    )?;
    Ok(Value::Undef)
}

fn sdk_pipeline_run(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let entries = pipeline_entries_of(vm, callee);
    let fn_val = arg(args, 0);
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    enter_pipeline_run(vm, entries, fn_val, rest, false)
}

fn sdk_pipeline_run_with(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let entries = pipeline_entries_of(vm, callee);
    let fn_val = arg(args, 0);
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    enter_pipeline_run(vm, entries, fn_val, rest, true)
}

fn sdk_pipeline_step_thunk(vm: &mut Vm, _this: Value, _args: &[Value], callee: Id) -> Res {
    let (entries_arr, idx, fn_val, args_arr) = match vm.native_data(callee) {
        Value::Obj(arr_id) => match &vm.heap[arr_id as usize].kind {
            Kind::Array(items) => (
                items
                    .first()
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Undef),
                items
                    .get(1)
                    .copied()
                    .map(Slot::get)
                    .unwrap_or(Value::Num(0.0)),
                items.get(2).copied().map(Slot::get).unwrap_or(Value::Undef),
                items.get(3).copied().map(Slot::get).unwrap_or(Value::Undef),
            ),
            _ => (Value::Undef, Value::Num(0.0), Value::Undef, Value::Undef),
        },
        _ => (Value::Undef, Value::Num(0.0), Value::Undef, Value::Undef),
    };
    vm.enter_native_with(
        NativeOp::Effects,
        SDK_PIPELINE,
        Value::Obj(callee),
        Value::Undef,
        &[entries_arr, idx, fn_val, args_arr],
    )?;
    Ok(Value::Undef)
}

/// Slots: `[entries_arr, idx, fn_val, args_arr]`.
fn sdk_pipeline_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let entries_arr = fr.get(vm, 0);
            let idx = fr.index(vm, 1);
            let fn_val = fr.get(vm, 2);
            let args_arr = fr.get(vm, 3);
            let entry = match entries_arr {
                Value::Obj(eid) => match &vm.heap[eid as usize].kind {
                    Kind::Array(items) => items.get(idx).copied().map(Slot::get),
                    _ => None,
                },
                _ => None,
            };
            if let Some(entry) = entry {
                let k_h = vm.atoms.intern_static("handler");
                let h = vm.get(&entry, k_h)?;
                let k_apply = vm.atoms.intern_static("apply");
                let apply_fn = vm.get(&h, k_apply)?;
                let next_data = vm.new_array(vec![
                    entries_arr,
                    Value::Num((idx + 1) as f64),
                    fn_val,
                    args_arr,
                ]);
                let next_thunk = vm.native_fn("", 0, sdk_pipeline_step_thunk, next_data);
                return fr.call_slots(
                    vm,
                    Slot::pack(apply_fn),
                    Slot::pack(h),
                    [Slot::pack(next_thunk)],
                );
            }
            let call_args: Vec<Value> = match args_arr {
                Value::Obj(aid) => match &vm.heap[aid as usize].kind {
                    Kind::Array(items) => items.iter().copied().map(Slot::get).collect(),
                    _ => Vec::new(),
                },
                _ => Vec::new(),
            };
            let argc = call_args.len();
            vm.stack.push(Slot::pack(fn_val));
            vm.stack.push(Slot::UNDEF);
            for a in call_args {
                vm.stack.push(Slot::pack(a));
            }
            Ok(Step::Call(argc))
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

fn sdk_fx_use(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let entries = extract_pipeline_entries(vm, arg(args, 0))?;
    Ok(make_pipeline(vm, entries))
}

fn sdk_fx_provide(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let entry = make_pipeline_entry(vm, arg(args, 1), arg(args, 0));
    Ok(make_pipeline(vm, vec![entry]))
}

fn sdk_fx_stack(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let mut entries = Vec::new();
    for item in args {
        entries.extend(extract_pipeline_entries(vm, *item)?);
    }
    Ok(make_pipeline(vm, entries))
}

fn sdk_fx_run(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let fn_val = arg(args, 0);
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    enter_pipeline_run(vm, Vec::new(), fn_val, rest, false)
}

fn sdk_fx_run_with(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let fn_val = arg(args, 0);
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    enter_pipeline_run(vm, Vec::new(), fn_val, rest, true)
}
