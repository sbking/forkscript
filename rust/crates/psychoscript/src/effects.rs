//! Algebraic effects: `Effect.op`, `Effect.handle`, `Effect.perform` and first-class delimited continuations, as the
//! reference's `src/effects.ts` has them.
//!
//! - `Effect.handle(body, handlers, options)` pushes a marker: a native frame (`NativeOp::Effects`, `HANDLE`) whose
//!   slots are `[handler, body, phase]`, the handler a `Kind::Handler` object no program sees (its clauses, its
//!   options and its world). The frame's step calls the body, and applies the `return` or `throw` clause to how it
//!   ends. A marker whose body runs keeps its handler's id in the frame's `yield_pc`, which native frames do not
//!   otherwise use, so `Effect.perform` finds it from the frames alone, whatever stack the slots are on.
//! - `Effect.perform(op, arg)` looks down the frames for the nearest marker with a clause for `op`, parks the frames
//!   above it as they are (`Vm::park_range`, which keeps running generators and native frames such as
//!   `Array.prototype.map`'s), pops the marker and calls the clause with `arg` and a `Kind::Continuation` holding the
//!   parked frames, in the marker's place: what the clause returns is what `Effect.handle` returns.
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
//!
//! The rest of the reference (async handler environments, `k.abort`, guards, delimited schedulers, serialized
//! continuations and host effects) is not here yet.

use rustc_hash::FxHashMap;

use crate::builtins::arg;
use crate::native::{Frame as Slots, Input, NativeOp, Step};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{FrameKind, Handler, NO_YIELD, Res, SavedFrame, Vm};

/// What every lexical op's key starts with, followed by its random nonce; a string `Effect.perform` names can never
/// match a clause whose key starts with it.
pub const LEXICAL_PREFIX: &str = "\0eff-cap:";

/// The native frame steps of `NativeOp::Effects`.
pub const HANDLE: u16 = 0;
pub const CLAUSE: u16 = 1;
pub const DELIVER: u16 = 2;

/// `HandlerData::flags` and `Cont::flags`.
pub const SHALLOW: u8 = 1;
pub const ISOLATE: u8 = 2;
pub const ONE_SHOT: u8 = 4;
/// A resumed shallow handler: its op clauses no longer match.
pub const OPS_OFF: u8 = 8;
/// The body is an async function, whose promise the `return` and `throw` clauses apply to once it settles.
pub const ASYNC: u8 = 16;

/// Slots of a `HANDLE` frame.
const H_HANDLER: usize = 0;
const H_BODY: usize = 1;
const H_PHASE: usize = 2;

/// An effect operation. A lexical op's key is its capability: `LEXICAL_PREFIX` and a random nonce, never shown.
#[derive(Clone)]
pub struct EffectOp {
    pub name: Atom,
    pub key: Atom,
    pub named: bool,
}

/// A handler's clauses and options, and the world its body runs in.
#[derive(Clone, Default)]
pub struct HandlerData {
    /// Op clauses by the op's key.
    pub clauses: Vec<(Atom, Value)>,
    pub wildcard: Value,
    pub ret: Value,
    pub throw: Value,
    pub flags: u8,
    /// The world the body runs in, and the one the handler was entered from.
    pub world: u32,
    pub parent: u32,
}

impl HandlerData {
    /// The clause for an op with this key, and whether it is the wildcard. A lexical op matches only its own clause.
    fn clause(&self, key: Atom, lexical: bool) -> Option<(Value, bool)> {
        if self.flags & OPS_OFF != 0 {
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

/// What a multi-shot continuation's worlds were as it was captured, where it differs from the heap now: each
/// object's and cell's state before its first write since. Under `isolate: false` only control state (handlers,
/// promises and their resolving functions) is kept, since the shots share everything else.
#[derive(Clone, Default)]
pub struct Trail {
    pub objs: FxHashMap<Id, Obj>,
    pub cells: FxHashMap<u32, Slot>,
    /// Whether the write barrier knows of it (`Heap::arm`): a copy's trail is armed only once the copy is complete,
    /// and disarming one that never was changes nothing.
    pub armed: bool,
}

/// A captured delimited continuation.
#[derive(Clone)]
pub struct Cont {
    /// The body's frames, above the handler's marker; `None` once a one-shot continuation resumed.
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
    /// A one-shot continuation's consumption token (a `Kind::SharedCell` no world owns, `true` once resumed): every copy
    /// of it an outer fork makes shares it, so resuming any one of them uses them all.
    pub token: Option<Id>,
    /// The coroutine records of the async frames among `saved`, with their promises: the continuation owns them until
    /// its frames run again, and the collector frees them with it (see `Vm::forget_effect_obj`).
    pub asyncs: Vec<(u32, Id)>,
}

impl Cont {
    /// Whether a one-shot continuation was resumed already, through this copy or another.
    pub(crate) fn consumed(&self, vm: &Vm) -> bool {
        self.saved.is_none()
            || self.token.is_some_and(|t| {
                matches!(
                    vm.heap.get(t as usize).map(|o| &o.kind),
                    Some(Kind::SharedCell(Value::Bool(true)))
                )
            })
    }
}

/// Algebraic effects' own state in the VM.
#[derive(Default)]
pub struct EffectState {
    /// Lexical ops made, mixed into each one's nonce.
    pub(crate) ops: u64,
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
            ("clone", 0, k_clone),
        ],
    );
    crate::builtins::accessors(vm, k_proto, &["used", "aborted", "op", "oneShot"]);

    let cell_proto = vm.plain(op);
    vm.realm.std.shared_cell = cell_proto;
    vm.methods(cell_proto, &[("get", 0, cell_get), ("set", 1, cell_set)]);
    crate::builtins::accessors(vm, cell_proto, &["value"]);

    let effect = vm.new_object();
    vm.methods(
        effect,
        &[
            ("op", 1, effect_op),
            ("named", 1, effect_named),
            ("perform", 2, effect_perform),
            ("handle", 3, effect_handle),
            ("shallow", 2, effect_shallow),
            ("shared", 1, effect_shared),
        ],
    );
    let star = vm.str_val("*");
    vm.constant(effect, "wildcard", star);
    let schedule = vm.atoms.intern("Effect.Schedule");
    let schedule = vm.alloc(Obj::new(
        Some(op_proto),
        Kind::EffectOp(Box::new(EffectOp {
            name: schedule,
            key: schedule,
            named: true,
        })),
    ));
    vm.constant(effect, "Schedule", Value::Obj(schedule));
    vm.global("Effect", Value::Obj(effect));
}

// ---------- effect ops ----------

fn op_name_arg(vm: &mut Vm, v: &Value, what: &str) -> Result<String, Value> {
    match v {
        Value::Str(s) if !vm.text(*s).is_empty() => Ok(vm.text(*s).to_owned()),
        _ => Err(vm.type_error(&format!("{what} expects a non-empty string name."))),
    }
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
        let n = {
            let st = vm.effects.get_or_insert_with(Default::default);
            st.ops += 1;
            st.ops
        };
        let mut b = crate::builtins::web::random_bytes(vm, 16);
        for (i, x) in n.to_le_bytes().iter().enumerate() {
            b[i] ^= x;
        }
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let h = crate::builtins::bytes::hex_encode(&b);
        format!(
            "{LEXICAL_PREFIX}{}-{}-{}-{}-{}",
            &h[0..8],
            &h[8..12],
            &h[12..16],
            &h[16..20],
            &h[20..32]
        )
    };
    let name = vm.atoms.intern(&name);
    let key = vm.atoms.intern(&key);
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
    let name = op_name_arg(vm, &arg(args, 0), "Effect.op")?;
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
    let name = op_name_arg(vm, &arg(args, 0), "Effect.named")?;
    make_op(vm, name, true)
}

fn this_op(vm: &mut Vm, this: &Value, method: &str) -> Result<EffectOp, Value> {
    if let Value::Obj(id) = this
        && let Kind::EffectOp(op) = &vm.heap[*id as usize].kind
    {
        return Ok((**op).clone());
    }
    Err(crate::builtins::incompatible(
        vm,
        &format!("EffectOp.prototype.{method}"),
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
            "aborted" => Some(Value::Bool(false)),
            "op" => {
                let op = c.op;
                Some(Value::Str(vm.atoms.atom_str(op)))
            }
            "oneShot" => Some(Value::Bool(c.flags & ONE_SHOT != 0)),
            _ => None,
        },
        Kind::SharedCell(v) if text == "value" => Some(*v),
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
        _ => None,
    }
}

/// The console form of an effect kind.
pub(crate) fn inspect(vm: &Vm, id: Id) -> Option<String> {
    Some(match &vm.heap[id as usize].kind {
        Kind::EffectOp(op) => {
            let name = serde_json::to_string(vm.atoms.text(op.name)).unwrap_or_default();
            if op.named {
                format!("EffectOp.named({name})")
            } else {
                format!("EffectOp({name})")
            }
        }
        Kind::Continuation(c) => format!(
            "Continuation({}, used={}, aborted=false)",
            vm.atoms.text(c.op),
            c.used
        ),
        Kind::SharedCell(_) => "[SharedCell]".to_owned(),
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
            None => {
                Err(vm.type_error("Effect handler Map keys must be EffectOp values or strings."))
            }
        },
        Value::Str(s) => Ok((vm.atoms.intern_id(*s), true)),
        _ => Err(vm.type_error("Effect handler Map keys must be EffectOp values or strings.")),
    }
}

/// Files clause `f` under `key`: `return`, `throw` or the wildcard when the key is a string naming one (`special`),
/// else an op's. A later clause for the same key replaces the earlier one, in its place, as a JS `Map` would.
fn add_clause(vm: &Vm, d: &mut HandlerData, key: Atom, special: bool, f: Value) {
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

fn parse_handlers(vm: &mut Vm, handlers: &Value, options: &Value) -> Result<HandlerData, Value> {
    let Value::Obj(hid) = *handlers else {
        return Err(
            vm.type_error("Effect.handle expects a handler object or Map as its second argument.")
        );
    };
    let mut d = HandlerData {
        flags: ISOLATE,
        ..HandlerData::default()
    };
    if let Kind::Map(m) = &vm.heap[hid as usize].kind {
        let entries: Vec<(Value, Value)> = m.iter().copied().collect();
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
            .items
            .iter()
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
        return Err(vm.type_error("Effect.handle expects a function as its first argument."));
    }
    let mut d = parse_handlers(vm, &arg(args, 1), &arg(args, 2))?;
    if shallow {
        d.flags |= SHALLOW;
    }
    if let Value::Obj(b) = body
        && let Kind::Closure(c) = &vm.heap[b as usize].kind
        && c.proto.is_async
        && !c.proto.is_generator
    {
        d.flags |= ASYNC;
    }
    if vm.frames.len() >= 3 * crate::vm::MAX_DEPTH {
        return Err(vm.range_error("Maximum call stack size exceeded"));
    }
    let parent = vm.heap.world;
    let world = vm.alloc_world(parent);
    d.world = world;
    d.parent = parent;
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(d))));
    vm.tag_obj(hid, world);
    vm.heap.world = world;
    let phase = Value::Num(0.0);
    if let Err(e) = vm.enter_native_with(
        NativeOp::Effects,
        HANDLE,
        Value::Obj(callee),
        Value::Undef,
        &[Value::Obj(hid), body, phase],
    ) {
        vm.heap.world = parent;
        return Err(e);
    }
    if let Some(f) = vm.frames.last_mut() {
        f.yield_pc = hid;
    }
    Ok(Value::Undef)
}

fn handler_data(vm: &Vm, hid: Id) -> HandlerData {
    match &vm.heap[hid as usize].kind {
        Kind::Handler(h) => (**h).clone(),
        _ => HandlerData::default(),
    }
}

/// A marker's body ended: perform no longer finds it, and the run is back in the world it was entered from.
fn body_done(vm: &mut Vm, h: &HandlerData) {
    if let Some(f) = vm.frames.last_mut() {
        f.yield_pc = NO_YIELD;
    }
    vm.heap.world = h.parent;
}

/// The steps of `NativeOp::Effects` frames.
pub(crate) fn step(vm: &mut Vm, sub: u16, fr: Slots, input: Input) -> Result<Step, Value> {
    match sub {
        HANDLE => handle_step(vm, fr, input),
        CLAUSE => clause_step(vm, fr, input),
        DELIVER => deliver_step(vm, fr, input),
        _ => Ok(Step::Done(Value::Undef)),
    }
}

fn handle_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let body = fr.slot(vm, H_BODY);
            fr.catching(vm, body, Slot::UNDEF, [])
        }
        Input::Returned(r) => {
            if fr.index(vm, H_PHASE) != 0 {
                return Ok(Step::Done(r.get()));
            }
            let Value::Obj(hid) = fr.get(vm, H_HANDLER) else {
                return Ok(Step::Done(r.get()));
            };
            let h = handler_data(vm, hid);
            body_done(vm, &h);
            let v = r.get();
            let has_ret = vm.is_callable(&h.ret);
            if h.flags & ASYNC != 0
                && let Some(p) = vm.as_promise(&v)
            {
                // An async body's promise: the clauses apply to how it settles.
                if !has_ret && !vm.is_callable(&h.throw) {
                    return Ok(Step::Done(v));
                }
                let derived = vm.new_promise();
                vm.perform_then(
                    p,
                    crate::vm::Reaction::Then {
                        on_ful: h.ret,
                        on_rej: h.throw,
                        derived,
                    },
                );
                return Ok(Step::Done(Value::Obj(derived)));
            }
            if has_ret {
                fr.set_index(vm, H_PHASE, 1);
                return fr.call_slots(vm, Slot::pack(h.ret), Slot::UNDEF, [r]);
            }
            Ok(Step::Done(v))
        }
        Input::Threw(e) => {
            let Value::Obj(hid) = fr.get(vm, H_HANDLER) else {
                return Err(e);
            };
            if fr.index(vm, H_PHASE) != 0 {
                return Err(e);
            }
            let h = handler_data(vm, hid);
            body_done(vm, &h);
            if vm.is_callable(&h.throw) {
                vm.receive_host_failure(&e);
                fr.set_index(vm, H_PHASE, 2);
                return fr.call_slots(vm, Slot::pack(h.throw), Slot::UNDEF, [Slot::pack(e)]);
            }
            Err(e)
        }
        Input::Finished(r) => Ok(Step::Done(r.get())),
    }
}

/// Slots: `[clause, arg, k, op]`, `op` uninitialized unless the wildcard matched.
fn clause_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let (f, a, k, op) = (
                fr.slot(vm, 0),
                fr.slot(vm, 1),
                fr.slot(vm, 2),
                fr.slot(vm, 3),
            );
            if op == Slot::UNINIT {
                fr.call_slots(vm, f, Slot::UNDEF, [a, k])
            } else {
                fr.call_slots(vm, f, Slot::UNDEF, [a, k, op])
            }
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

/// Slots: `[value, mode]`: hands `value` to the frame below as its call's result (mode 0), or throws it there (1).
fn deliver_step(vm: &mut Vm, fr: Slots, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let v = fr.get(vm, 0);
            if fr.index(vm, 1) == 0 {
                Ok(Step::Done(v))
            } else {
                Err(v)
            }
        }
        Input::Returned(r) | Input::Finished(r) => Ok(Step::Done(r.get())),
        Input::Threw(e) => Err(e),
    }
}

// ---------- perform ----------

/// Whether a continuation can't be captured or reinstated now: a Rust frame waits on the call, or a conversion's
/// replay or a native `JSON.stringify` walk holds state outside the frames.
fn at_boundary(vm: &Vm) -> bool {
    vm.rust_native
        || vm.json_walk != 0
        || vm.convert_req.is_some()
        || !vm.replay.is_empty()
        || vm.replay_meter.is_some()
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
    let opv = arg(args, 0);
    let (key, name, lexical) = match opv {
        Value::Obj(id) => match &vm.heap[id as usize].kind {
            Kind::EffectOp(op) => (op.key, op.name, !op.named),
            _ => {
                return Err(
                    vm.type_error("Effect.perform expects an EffectOp or operation name string.")
                );
            }
        },
        Value::Str(s) => {
            let a = vm.atoms.intern_id(s);
            (a, a, false)
        }
        _ => {
            return Err(
                vm.type_error("Effect.perform expects an EffectOp or operation name string.")
            );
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
                && let Some((clause, wildcard)) = h.clause(key, lexical)
            {
                found = Some((fi, hid, clause, wildcard));
                break;
            }
        }
    }
    let Some((fi, hid, clause, wildcard)) = found else {
        return Err(unhandled(vm, name));
    };
    if at_boundary(vm)
        || vm.frames[fi + 1..]
            .iter()
            .any(|f| f.is_base || matches!(f.kind, FrameKind::Native(NativeOp::Convert, _)))
    {
        return Err(boundary_error(vm, "Effect.perform"));
    }
    let payload = arg(args, 1);
    let op_arg = if wildcard { opv } else { Value::Uninit };
    capture(vm, fi, hid, clause, payload, op_arg, name);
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
    })
}

/// Parks the frames above marker `fi`, pops the marker and calls `clause` in its place with the payload and the
/// continuation.
fn capture(
    vm: &mut Vm,
    fi: usize,
    hid: Id,
    clause: Value,
    payload: Value,
    op_arg: Value,
    name: Atom,
) {
    let active = vm.heap.world;
    let h = handler_data(vm, hid);
    let saved = if fi + 1 < vm.frames.len() {
        vm.park_range(fi + 1, None).0
    } else {
        empty_saved()
    };
    let is_base = vm.drop_top_frame();
    vm.heap.world = h.parent;
    let worlds = vm.worlds_mut().subtree(h.world);
    let one_shot = h.flags & ONE_SHOT != 0;
    let asyncs = vm.parked_coroutines(&saved);
    vm.charge_heap(crate::heap::saved_bytes(&saved));
    let token = one_shot.then(|| new_token(vm));
    let proto = vm.realm.std.continuation;
    let cont = Cont {
        saved: Some(saved),
        handler: hid,
        world: h.world,
        worlds,
        active,
        op: name,
        used: 0,
        flags: h.flags & (ONE_SHOT | ISOLATE | SHALLOW),
        trail: (!one_shot).then(Default::default),
        token,
        asyncs,
    };
    let k = vm.alloc(Obj::new(Some(proto), Kind::Continuation(Box::new(cont))));
    vm.own_coroutines(k);
    vm.heap.arm(k);
    let _ = vm.enter_native_with(
        NativeOp::Effects,
        CLAUSE,
        Value::Undef,
        Value::Undef,
        &[clause, payload, Value::Obj(k), op_arg],
    );
    if let Some(f) = vm.frames.last_mut() {
        f.is_base = is_base;
    }
}

/// A one-shot continuation's consumption token: a shared cell no world owns, so no trail keeps a write to it and no
/// fork copies it.
pub(crate) fn new_token(vm: &mut Vm) -> Id {
    let world = std::mem::take(&mut vm.heap.world);
    let t = vm.alloc(Obj::new(None, Kind::SharedCell(Value::Bool(false))));
    vm.heap.world = world;
    t
}

// ---------- resume ----------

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
    let (one_shot, op) = match &vm.heap[k as usize].kind {
        Kind::Continuation(c) => (c.flags & ONE_SHOT != 0, c.op),
        _ => (false, 0),
    };
    if one_shot {
        let name = vm.atoms.text(op).to_owned();
        return Err(vm.type_error(&format!("Cannot clone one-shot continuation for '{name}'.")));
    }
    crate::relocate::template(vm, k).map(Value::Obj)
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
    vm.handlers_mut().push(Handler {
        pc: crate::native::THREW as u32,
        sp: 3,
    });
}

/// Resumes continuation `k` with `value`, or throws it into `k` (`throw`); `shallow` resumes it as a shallow
/// handler's, whose op clauses no longer match.
fn resume(vm: &mut Vm, k: Id, value: Value, shallow: bool, throw: bool) -> Res {
    let (flags, op, frames, counted, consumed) = match &vm.heap[k as usize].kind {
        Kind::Continuation(c) => {
            let (frames, counted) = c.saved.as_deref().map_or((0, 0), saved_depth);
            (c.flags, c.op, frames, counted, c.consumed(vm))
        }
        _ => return Ok(Value::Undef),
    };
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
    let (mut saved, hid, active) = if one_shot {
        in_place(vm, k, shallow)
    } else {
        crate::relocate::shot(vm, k, shallow)?
    };
    // A generator the copy shares (one made outside its worlds, or any under `isolate: false`) may have been left
    // suspended or done by an earlier shot: it runs its body here again, and must keep this caller's stack.
    take_over_generators(vm, &saved);
    push_marker(vm, hid);
    vm.heap.world = active;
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
fn in_place(vm: &mut Vm, k: Id, shallow: bool) -> (Box<SavedFrame>, Id, u32) {
    let parent = vm.heap.world;
    let (saved, handler, world, active, token, asyncs) = match &mut vm.heap[k as usize].kind {
        Kind::Continuation(c) => {
            c.used += 1;
            (
                c.saved.take(),
                c.handler,
                c.world,
                c.active,
                c.token,
                std::mem::take(&mut c.asyncs),
            )
        }
        _ => (None, 0, 0, 0, None, Vec::new()),
    };
    if let Some(t) = token
        && let Kind::SharedCell(v) = &mut vm.heap[t as usize].kind
    {
        *v = Value::Bool(true);
    }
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
    if shallow {
        h.flags |= OPS_OFF;
    }
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
    vm.tag_obj(hid, world);
    (saved.unwrap_or_else(empty_saved), hid, active)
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
