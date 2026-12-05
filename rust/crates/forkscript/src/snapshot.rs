//! Saving a run's state as plain data and restoring it into a fresh VM, the counterpart of the reference's
//! `src/snapshot*`.
//!
//! - **Code is never saved.** A snapshot keeps the program's source; restoring compiles it again and refuses it when
//!   the bytecode differs, so a pc always means the same instruction.
//! - **Built-ins are saved by position.** A fresh run makes the same objects, strings and host globals in the same
//!   order before the program starts (the base). Only base objects the run changed are saved, and everything made
//!   after the base is saved whole.
//! - **Natives are named** by their index in a table of every native the VM can make, built once per process.
//! - **Host calls in flight** are saved by kind: an idempotent call as queued, to run again with the same key; a
//!   started durable call with its data, to wait on again. Any other one in flight refuses the suspend.
//! - **The state is hashed.** The header keeps a hash of the state's JSON, so a state damaged or edited since it was
//!   saved is refused whole; restoring checks what it reads, but trusts the frames and stack to fit the bytecode.

use std::collections::VecDeque;
use std::fmt;
use std::sync::Arc;
use std::sync::OnceLock;

use rustc_hash::FxHashMap;
use serde_json::{Value as J, json};

use crate::host::{self, CallKind, Callee, FnEntry, ResultRoot, Settled, Settlement};
use crate::host_function::{HostError, HostFunction, HostValue};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{
    Coroutine, Frame, FrameKind, Handler, Job, NativeFn, Reaction, Resume, SavedFrame, Vm,
};
use crate::{DiagnosticKind, Json, Limits};

/// Bumped whenever the shape of saved state changes.
pub const FORMAT: u64 = 4;

/// A run's saved state: plain JSON, with a `header` that says where it can resume. A state changed since it was saved
/// is refused, by a hash of it in the header; the hash guards against damage, not forgery, so resume only states your
/// own runtimes saved.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot(pub Json);

/// The state as bytes, to store or send.
pub fn to_bytes(state: &Snapshot) -> Vec<u8> {
    serde_json::to_vec(&state.0).unwrap_or_default()
}

/// A state read back from [`to_bytes`].
pub fn from_bytes(bytes: &[u8]) -> Result<Snapshot, SnapshotError> {
    serde_json::from_slice(bytes)
        .map(Snapshot)
        .map_err(|e| SnapshotError::new(format!("Invalid snapshot: {e}.")))
}

/// Why a state cannot resume here: another build, other host globals, a changed source, or malformed data.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotError {
    pub message: String,
}

impl SnapshotError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SnapshotError {}

fn invalid(message: impl fmt::Display) -> SnapshotError {
    SnapshotError::new(format!("Invalid snapshot: {message}"))
}

type R<T> = Result<T, SnapshotError>;

/// What a fresh run has made before its program starts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Base {
    pub heap: usize,
    pub bufs: usize,
    pub atoms: usize,
    pub cells: usize,
    pub functions: usize,
}

impl Base {
    pub fn of(vm: &Vm) -> Base {
        let (bufs, atoms) = vm.atoms.counts();
        Base {
            heap: vm.heap.len(),
            bufs,
            atoms,
            cells: vm.cells.len(),
            functions: vm.host.functions.len(),
        }
    }

    fn json(&self) -> J {
        json!([self.heap, self.bufs, self.atoms, self.cells, self.functions])
    }
}

// ---------- the native table ----------

struct Natives {
    list: Vec<NativeFn>,
    index: FxHashMap<usize, u32>,
    /// Heap length right after `Vm::setup()` (core realm objects always at fixed indices).
    core_heap: usize,
    /// Native function pointers belonging to host bridges (forbidden inside portable continuations).
    host_natives: Vec<usize>,
    /// Identifies what a fresh VM makes, for the build id.
    shape: u64,
}

/// A fresh VM with every lazy group made, and how many objects it had before them.
fn image() -> (Vm, usize) {
    let mut vm = Vm::new(
        host::RunHost::bare(),
        Limits::default(),
        crate::strings::Strings::fresh(),
    );
    vm.setup();
    let base = vm.heap.len();
    for bit in 0..16 {
        crate::builtins::ensure(&mut vm, 1 << bit);
    }
    (vm, base)
}

/// The natives made outside the image, with their names.
fn named_natives() -> impl Iterator<Item = (&'static str, NativeFn)> {
    host::snapshot_natives()
        .into_iter()
        .chain(crate::builtins::array::snapshot_natives())
        .chain(crate::promise::snapshot_natives())
        .chain(crate::effects::snapshot_natives())
}

/// Where the effect prototypes start in a state's `std` list: after upstream's built-ins (`bigint` at 16,
/// `data_view` at 17, `crypto` at 18), so neither side's slots move when the other grows.
const EFFECT_STD: usize = 19;

fn natives() -> &'static Natives {
    static TABLE: OnceLock<Natives> = OnceLock::new();
    TABLE.get_or_init(|| {
        let (mut vm, base) = image();
        let (names, mut list): (Vec<_>, Vec<NativeFn>) = named_natives().unzip();
        let mut host_natives: Vec<usize> = host::snapshot_natives()
            .iter()
            .map(|(_, f)| *f as usize)
            .collect();
        host_natives.push((crate::effects::host_effect_fn_retry as NativeFn) as usize);
        for o in vm.heap.iter() {
            if let Kind::Native { f, .. } = &o.kind {
                list.push(*f);
            }
        }
        // Numbered by position, not by address: an optimized build may fold natives with the same code into one
        // address, which would renumber the ones after them. A native is saved as its address's first position.
        let mut index = FxHashMap::default();
        for (i, f) in list.iter().enumerate() {
            index.entry(*f as usize).or_insert(i as u32);
        }
        let mut natives = Natives {
            list,
            index,
            core_heap: base,
            host_natives,
            shape: 0,
        };
        natives.shape = shape(&mut vm, base, &natives, &names);
        natives
    })
}

/// A hash of what a snapshot refers to by position: the natives the heap doesn't hold and the native-frame steps, by
/// name in order, then every string, atom, object, cell and global of `vm` (from `image`) and the code of the bytecode
/// built-ins. Natives in the heap are named by their objects. Nothing in it is an address or in hash order, so a build
/// hashes the same on every platform and profile. The `locale` feature makes the same image, and a state resumes under
/// any locale provider, so it is not in it.
fn shape(vm: &mut Vm, base: usize, natives: &Natives, names: &[&str]) -> u64 {
    use std::io::Write;
    crate::builtins::array::from_async_code(vm, false);
    let vm = &*vm;
    let mut h = Fnv(0xcbf2_9ce4_8422_2325);
    let (bufs, atoms) = vm.atoms.counts();
    for n in [
        FORMAT,
        base as u64,
        natives.list.len() as u64,
        bufs as u64,
        atoms as u64,
    ] {
        h.n(n);
    }
    for name in names {
        h.text(name);
    }
    // What a continuation names by position: effects' frame steps and flags, its payload version and its std slots.
    for (name, n) in crate::effects::SHAPE {
        h.text(name);
        h.n(*n);
    }
    h.n(STD_SLOT_COUNT as u64);
    // Writing to it can't fail.
    for op in (0..).map_while(crate::native::NativeOp::from_code) {
        let _ = write!(h, "{op:?},");
    }
    for id in 0..bufs {
        h.text(vm.atoms.get(id as crate::strings::StrId));
    }
    for a in 0..atoms {
        h.n(vm.atoms.atom_str(a as crate::strings::Atom) as u64);
    }
    let mut enc = Enc {
        vm,
        natives,
        protos: FxHashMap::default(),
    };
    for o in vm.heap.iter() {
        h.n(o.proto.map_or(u64::MAX, u64::from));
        h.n(o.flags as u64);
        h.n(o.props.items.len() as u64);
        for p in o.props.items.iter() {
            h.n(p.key as u64);
            h.val(&p.value());
            h.n(p.flags as u64);
        }
        match &o.kind {
            Kind::Ordinary => h.n(0),
            // Its number is its address's first position, which folding changes; its object names it.
            Kind::Native {
                data,
                name,
                length,
                ctor,
                ..
            } => {
                h.n(1);
                h.val(data);
                h.n(*name as u64);
                h.n(*length as u64);
                h.n(*ctor as u64);
            }
            k => {
                h.n(2);
                let saved = enc.kind(k).unwrap_or_else(|e| J::from(e.message));
                let _ = serde_json::to_writer(&mut h, &saved);
            }
        }
    }
    let mut global_map: Vec<_> = vm.global_map.iter().collect();
    global_map.sort_by_key(|(a, _)| **a);
    for (a, v) in global_map {
        h.n(*a as u64);
        h.val(v);
    }
    for v in vm
        .cells
        .iter()
        .map(|s| s.get())
        .chain(vm.globals.iter().copied())
        .chain(vm.consts.iter().copied())
    {
        h.val(&v);
    }
    for p in &vm.protos {
        let _ = write!(h, "{:?}|{};", p.code, p.nlocals);
    }
    h.0
}

/// The build a snapshot belongs to: the package version and a hash of what its snapshots refer to by position.
pub fn build_id() -> String {
    format!("{}+{:016x}", env!("CARGO_PKG_VERSION"), natives().shape)
}

/// FNV-1a, for the build, source and state hashes.
fn hash(bytes: &[u8]) -> u64 {
    fnv(0xcbf2_9ce4_8422_2325, bytes)
}

fn fnv(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// The hash of a state's JSON text, made as it is written: the header keeps it, so a state changed since (truncated,
/// corrupted, edited) is refused before anything of it is read. It guards against damage, not forgery.
fn state_hash(state: &J) -> String {
    let mut h = Fnv(0xcbf2_9ce4_8422_2325);
    // Writing to it can't fail, and a `J` always serializes.
    let _ = serde_json::to_writer(&mut h, state);
    hex(h.0)
}

/// FNV-1a over what is written to it.
struct Fnv(u64);

impl std::io::Write for Fnv {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = fnv(self.0, bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Fnv {
    /// A number at once, as FNV-1a takes a byte.
    fn n(&mut self, n: u64) {
        self.0 = (self.0 ^ n).wrapping_mul(0x0100_0000_01b3);
    }

    fn text(&mut self, s: &str) {
        self.n(s.len() as u64);
        self.0 = fnv(self.0, s.as_bytes());
    }

    /// A value as `val` saves it: a NaN as one, whatever its bits.
    fn val(&mut self, v: &Value) {
        let (tag, n) = match *v {
            Value::Undef => (0, 0),
            Value::Null => (1, 0),
            Value::Bool(b) => (2, b as u64),
            Value::Num(x) if x.is_nan() => (3, 0),
            Value::Num(x) => (4, x.to_bits()),
            Value::Str(s) => (5, s as u64),
            Value::Obj(o) => (6, o as u64),
            Value::Sym(s) => (7, s as u64),
            Value::Big(b) => (8, b as u64),
            Value::Uninit => (9, 0),
        };
        self.n(tag);
        self.n(n);
    }
}

fn hex(h: u64) -> String {
    format!("{h:016x}")
}

/// The shape of a run's host globals and host effects: their names, the functions among them by label (with whether
/// they have `snapshot` hooks or are durable), their namespaces, and registered `HostEffect` operations.
pub(crate) fn hosts_id(
    globals: &[(String, HostValue)],
    effects: &[(String, crate::HostEffect)],
) -> String {
    fn shape(v: &HostValue, label: &str, text: &mut String) {
        match v {
            HostValue::Function(f) => {
                text.push_str(label);
                text.push_str(if f.snapshot.is_some() { "+;" } else { ";" });
                for (k, item) in f.properties.iter() {
                    shape(item, &format!("{label}.{k}"), text);
                }
            }
            HostValue::Durable(f) => {
                text.push_str(label);
                text.push_str("~;");
                for (k, item) in f.properties.iter() {
                    shape(item, &format!("{label}.{k}"), text);
                }
            }
            HostValue::Namespace(_) => {
                text.push_str(label);
                text.push_str("*;");
            }
            HostValue::Object(fields) => {
                for (k, item) in fields {
                    shape(item, &format!("{label}.{k}"), text);
                }
            }
            _ => {}
        }
    }
    let mut text = String::new();
    for (name, value) in globals {
        text.push_str(name);
        text.push(',');
        shape(value, name, &mut text);
        text.push('\n');
    }
    if !effects.is_empty() {
        text.push_str("--effects--\n");
        for (op, eff) in effects {
            text.push_str(op);
            match &eff.kind {
                crate::host_function::HostEffectKind::Fn(f) => {
                    text.push_str(if f.idempotent { ":fi\n" } else { ":f\n" });
                }
                crate::host_function::HostEffectKind::Sync(_) => text.push_str(":s\n"),
                crate::host_function::HostEffectKind::Async(_) => text.push_str(":a\n"),
            }
        }
    }
    hex(hash(text.as_bytes()))
}

/// The bytecode of a compiled program, for checking a restore compiles the same instructions.
pub fn bytecode_hash(program: &crate::bytecode::Program) -> String {
    let mut text = String::new();
    for p in &program.protos {
        text.push_str(&format!("{:?}|{:?}|{}\n", p.code, p.pos, p.nlocals));
    }
    text.push_str(&format!("{}", program.consts.len()));
    hex(hash(text.as_bytes()))
}

// ---------- values ----------

fn num(n: f64) -> J {
    if n.is_nan() {
        return J::from("NaN");
    }
    if n.is_infinite() {
        return J::from(if n > 0.0 { "Inf" } else { "-Inf" });
    }
    if n == 0.0 && n.is_sign_negative() {
        return J::from("-0");
    }
    serde_json::Number::from_f64(n).map_or(J::Null, J::Number)
}

fn val(v: &Value) -> J {
    match v {
        Value::Undef => J::from("u"),
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Num(n) => num(*n),
        Value::Str(s) => J::from(format!("s{s}")),
        Value::Obj(o) => J::from(format!("o{o}")),
        Value::Sym(s) => J::from(format!("y{s}")),
        Value::Big(b) => J::from(format!("b{b}")),
        Value::Uninit => J::from("i"),
    }
}

fn slot(s: &Slot) -> J {
    val(&s.get())
}

fn vals(items: &[Value]) -> J {
    J::Array(items.iter().map(val).collect())
}

/// Encodes a call site: plain `offset` when in `Vm::code` (preserving the existing format),
/// or `[offset, source]` when in a loaded named module.
fn call_site(s: &Option<crate::bytecode::CallSite>) -> J {
    match s {
        None => J::Null,
        Some(s) if s.is_program() => json!(s.offset()),
        Some(s) => json!([s.offset(), s.source()]),
    }
}

/// Where a rejection's reason was thrown, as `[offset, trace]` (or `[offset, trace, source]` for a module).
fn thrown(t: &Option<Box<crate::object::Thrown>>) -> J {
    match t {
        Some(t) if t.source == 0 => json!([t.offset, t.trace]),
        Some(t) => json!([t.offset, t.trace, t.source]),
        None => J::Null,
    }
}

/// A failure's stack lines, as the run writes them: at most 10 `    at` lines naming program or loaded module places,
/// each name at most 200 characters. They reach a diagnostic's message, so a saved state can't make them anything else.
fn trace_from(j: Option<&J>, modules: &[Arc<crate::bytecode::ModuleSource>]) -> R<Option<String>> {
    let text = match j {
        None | Some(J::Null) => return Ok(None),
        Some(j) => string(j)?,
    };
    let max_name = modules
        .iter()
        .map(|m| m.name.chars().count())
        .max()
        .unwrap_or(0);
    let max_line = 240usize.saturating_add(max_name);
    let max_total = 4_000usize.saturating_add(max_name.saturating_mul(10));
    let has_known_file = |line: &str| {
        line.contains("<program>:")
            || modules.iter().any(|m| {
                line.match_indices(&*m.name)
                    .any(|(i, _)| line[i + m.name.len()..].starts_with(':'))
            })
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let valid = text.len() <= max_total
        && lines.first() == Some(&"")
        && lines.len() <= 11
        && lines[1..].iter().all(|l| {
            l.strip_prefix("    at ")
                .is_some_and(|l| has_known_file(l) && l.chars().count() <= max_line)
        });
    if !valid {
        return Err(invalid("a failure's stack is not stack lines."));
    }
    Ok(Some(text))
}

fn outcome(o: &Result<Value, Value>) -> J {
    match o {
        Ok(v) => json!(["ok", val(v)]),
        Err(e) => json!(["err", val(e)]),
    }
}

fn opt_id(id: Option<Id>) -> J {
    id.map_or(J::Null, J::from)
}

/// A crossing to the host in progress (`cross::Cross`).
fn cross(c: &crate::cross::Cross) -> J {
    use crate::cross::{Step, Waiting};
    let stack: Vec<J> = c
        .stack
        .iter()
        .map(|v| {
            let step = match &v.step {
                Step::Start => json!(["s"]),
                Step::Array {
                    target,
                    out,
                    len,
                    i,
                } => json!(["a", val(target), out, len, i]),
                Step::Object {
                    target,
                    out,
                    names,
                    i,
                } => json!(["o", val(target), out, vals(names), i]),
            };
            json!([val(&v.holder), val(&v.key), v.depth, step])
        })
        .collect();
    let waiting = match c.waiting {
        Waiting::No => 0,
        Waiting::Root => 1,
        Waiting::Value => 2,
        Waiting::Getter => 3,
    };
    json!([
        "x",
        vals(&c.roots),
        vals(&c.crossed),
        stack,
        vals(&c.ancestors),
        json!(["result"]),
        waiting,
        c.owed
    ])
}

// ---------- capture ----------

/// What a capture needs to know beyond the VM.
pub struct Capture<'c> {
    pub code: &'c str,
    pub active: std::time::Duration,
    pub carried: crate::cpu::Carried,
}

struct Enc<'v> {
    vm: &'v Vm,
    natives: &'v Natives,
    protos: FxHashMap<usize, usize>,
}

/// Why a suspend was refused: the calls that block it, or a state that can't be saved.
pub enum Refusal {
    Running(Vec<(u64, String)>),
    Other(String),
}

/// Saves the VM's state as it is now. The VM must be at a safe point: between jobs, or stopped at a back-edge.
pub fn capture(vm: &Vm, c: &Capture) -> Result<Snapshot, Refusal> {
    let running: Vec<(u64, String)> = vm
        .host
        .calls
        .iter()
        .filter(|call| {
            call.holds_functions
                || match &call.kind {
                    CallKind::Blocking => true,
                    CallKind::Idempotent => false,
                    CallKind::Durable(data, ..) => data.lock().map(|d| d.is_none()).unwrap_or(true),
                }
        })
        .map(|call| (call.call, call.label.clone()))
        .collect();
    if !running.is_empty() {
        let mut running = running;
        running.sort_by_key(|(call, _)| *call);
        return Err(Refusal::Running(running));
    }
    let mut enc = Enc {
        vm,
        natives: natives(),
        protos: vm
            .protos
            .iter()
            .enumerate()
            .map(|(i, p)| (Arc::as_ptr(p) as usize, i))
            .collect(),
    };
    let state = enc.state(c).map_err(|e| Refusal::Other(e.message))?;
    let base = vm.snapshot_base;
    // The run accepted its source when it started: it compiles again whatever its size.
    let fresh = &mut crate::strings::Strings::fresh();
    let program =
        crate::run::compile(c.code, fresh, c.code.len()).map_err(|e| Refusal::Other(e.message))?;
    let limits = *vm.limits;
    // Deep metadata is saved flat: as plain JSON, it would pass the nesting limit of the JSON reader in `from_bytes`.
    let (metadata, metadata_data) = vm.host.run.update_metadata(|m| {
        let deep = nested_past(m, FLAT_METADATA);
        let json = if deep { J::Null } else { m.to_json() };
        (json, (deep || !well_formed(m)).then(|| data_value(m)))
    });
    let mut header = json!({
        "build": build_id(),
        "hosts": hosts_id(&vm.host.globals, &vm.host.effects),
        "globalsHosts": hosts_id(&vm.host.globals, &[]),
        "runId": vm.host.run.id.get().cloned(),
        "metadata": metadata,
        "metadataData": metadata_data,
        "source": {
            "code": c.code,
            "hash": hex(hash(c.code.as_bytes())),
            "bytecode": bytecode_hash(&program),
        },
        "limits": {
            "timeoutMs": limits.timeout_ms,
            "maxOutputBytes": limits.max_output_bytes,
        },
        "budget": {
            "activeMs": c.active.as_millis() as u64,
            "activeUs": c.active.as_micros() as u64,
        },
        "base": base.json(),
        "state": state_hash(&state),
    });
    if let Some(n) = limits.max_heap_bytes {
        header["limits"]["maxHeapBytes"] = json!(n);
    }
    // What the run spent besides its active time, in microseconds, so that a resume goes on from it (`cpu::Carried`):
    // a round trip makes one, which would lose a stretch rounded to milliseconds.
    let us = |d: std::time::Duration| json!(d.as_micros() as u64);
    // The run's time is its CPU time (`activeMs` too); a wall-clock run's header is as it always was.
    if limits.clock == crate::Clock::ThreadCpu {
        header["limits"]["clock"] = json!("threadCpu");
        header["budget"]["totalUs"] = us(c.carried.total);
        header["budget"]["waitedUs"] = us(c.carried.waited);
    }
    if let Some(ms) = limits.slice_ms {
        header["limits"]["sliceMs"] = json!(ms);
        header["budget"]["stretchUs"] = us(c.carried.stretch);
        if limits.clock == crate::Clock::ThreadCpu {
            header["budget"]["stretchTotalUs"] = us(c.carried.stretch_total);
        }
    }
    if let Some(n) = limits.max_value_depth {
        header["limits"]["maxValueDepth"] = json!(n);
    }
    Ok(Snapshot(
        json!({ "format": FORMAT, "header": header, "state": state }),
    ))
}

impl Enc<'_> {
    fn state(&mut self, c: &Capture) -> R<J> {
        let vm = self.vm;
        let base = vm.snapshot_base;
        let (texts, atoms) = vm.atoms.save_from(base.bufs, base.atoms);
        let baseline = baseline(vm, c.code)?;
        let mut changed = Vec::new();
        for (id, o) in vm.heap.iter().enumerate().take(base.heap) {
            let now = self.obj(o)?;
            let fresh = baseline.get(id);
            if fresh != Some(&now) {
                changed.push(json!([id, now]));
            }
        }
        let mut rest = Vec::new();
        for o in vm.heap.iter().skip(base.heap) {
            rest.push(self.obj(o)?);
        }
        let mut global_map: Vec<(&u32, &Value)> = vm.global_map.iter().collect();
        global_map.sort_by_key(|(a, _)| **a);
        let host = self.host(c)?;
        let std = &vm.realm.std;
        let mut state = json!({
            "strings": texts
                .iter()
                .map(|s| {
                    if s.builtin {
                        json!([s.text, s.builder, true])
                    } else {
                        json!([s.text, s.builder])
                    }
                })
                .collect::<Vec<_>>(),
            "atoms": atoms,
            "cells": vm.cells[base.cells.min(vm.cells.len())..].iter().map(slot).collect::<Vec<_>>(),
            "changed": changed,
            "heap": rest,
            "stack": vm.stack.iter().map(slot).collect::<Vec<_>>(),
            "frames": vm.frames.iter().map(|f| self.frame(f)).collect::<R<Vec<_>>>()?,
            "handlers": vm.handlers_ref().iter().map(handler).collect::<Vec<_>>(),
            "globals": vals(&vm.globals),
            "code": vm.protos.len(),
            "globalMap": global_map.iter().map(|(a, v)| json!([a, val(v)])).collect::<Vec<_>>(),
            "templates": vm.template_objs_ref().iter().map(|t| opt_id(*t)).collect::<Vec<_>>(),
            "jobs": vm.jobs.iter().map(|j| self.job(j)).collect::<Vec<_>>(),
            "inbox": vm.inbox.iter().map(|(p, s)| self.settlement(*p, s)).collect::<R<Vec<_>>>()?,
            "coroutines": vm.coroutines.iter().map(|co| self.coroutine(co)).collect::<R<Vec<_>>>()?,
            "logs": vm.logs,
            "console": vm.console.as_ref().map(|c| json!({
                "counts": c.counts,
                "timers": c.timers,
                "indent": c.indent,
            })),
            "rng": vm.rng.to_string(),
            "arraysWalked": vm.arrays_walked,
            "lazyBuiltins": vm.lazy_builtins,
            "std": [std.regexp, std.date, std.uint8, std.buffer, std.text_encoder, std.text_decoder,
                    std.weak_map, std.weak_set, std.iterator_helper, std.uri_error, std.url, std.params,
                    std.headers, std.loaded, std.array_buffer, std.typed, std.bigint, std.data_view, std.crypto,
                    std.effect_op, std.continuation, std.shared_cell, std.resource_guard,
                    std.delimited_scheduler, std.schedule_op],
            "world": vm.heap.world,
            "worlds": worlds_json(vm),
            "delimited": opt_id(vm.delimited),
            "host": host,
        });
        // Only a session's state has one (`session.rs`).
        if let Some(s) = &vm.session {
            state["session"] = json!({ "exports": s.exports.as_ref().map(val) });
        }
        // Only runs that loaded named modules emit `modules`, keeping single-file snapshots unchanged.
        if let Some(loaded) = vm.loaded_code.as_deref()
            && !loaded.sources.is_empty()
        {
            state["modules"] = json!({
                "sources": loaded
                    .sources
                    .iter()
                    .map(|s| json!([&*s.name, &*s.code]))
                    .collect::<Vec<_>>(),
                "loads": loaded.loads,
            });
        }
        Ok(state)
    }

    fn host(&mut self, _c: &Capture) -> R<J> {
        let h = &self.vm.host;
        let base = self.vm.snapshot_base;
        // Each result its owner's hooks can bring back, as the data its `encode` made.
        let mut results = Vec::new();
        for root in &h.results {
            let Some(hooks) = h.hooks(&root.owner) else {
                continue;
            };
            let data = encode(&hooks, &root.owner, &root.value)?;
            results.push(json!([
                root.owner,
                host_value(&data),
                root.functions.start,
                root.functions.end
            ]));
        }
        let functions: Vec<J> = h.functions[base.functions.min(h.functions.len())..]
            .iter()
            .map(|f| {
                let (name, length, own) = match &f.f {
                    Callee::Fn(hf) => (hf.name(), hf.length, hf.own_name),
                    Callee::Durable(_) | Callee::Local { .. } | Callee::Reclaimed => ("", 0, false),
                };
                json!([
                    f.label,
                    f.path.as_deref().map(texts),
                    f.owner,
                    f.installed,
                    name,
                    length,
                    own
                ])
            })
            .collect();
        let mut suggestions: Vec<(&Id, &Vec<crate::HostString>)> = h.suggestions.iter().collect();
        suggestions.sort_by_key(|(id, _)| **id);
        let mut modules: Vec<(&String, &Value)> = h.modules_loaded.iter().collect();
        modules.sort_by(|a, b| a.0.cmp(b.0));
        let mut namespaces: Vec<(&String, &Value)> = h.namespaces.iter().collect();
        namespaces.sort_by(|a, b| a.0.cmp(b.0));
        let mut calls = Vec::new();
        for call in &h.calls {
            let args = J::Array(call.args.iter().map(host_value).collect());
            let start = match &call.kind {
                CallKind::Idempotent => json!(["again"]),
                CallKind::Durable(data, ..) => {
                    match data.lock().ok().and_then(|d| d.as_deref().map(data_value)) {
                        Some(data) => json!(["wait", data]),
                        None => continue,
                    }
                }
                CallKind::Blocking => continue,
            };
            if !call.args.iter().all(plain_arg) {
                return Err(SnapshotError::new(format!(
                    "The call {} ({}) holds arguments with no data form.",
                    h.key(call.call),
                    call.label
                )));
            }
            let mut entry = json!([
                start,
                call.promise,
                call.call,
                call.label,
                call.path.as_deref().map(texts),
                args,
                call.owner,
                call_site(&call.site)
            ]);
            // A tag's raw strings, only for a call that has them.
            if let (Some(raw), J::Array(entry)) = (&call.raw, &mut entry) {
                entry.push(texts(raw));
            }
            calls.push(entry);
        }
        Ok(json!({
            "nextCall": h.next_call,
            "functions": functions,
            "results": results,
            "suggestions": suggestions.iter().map(|(id, s)| json!([id, texts(s)])).collect::<Vec<_>>(),
            "promiseLike": opt_id(h.promise_like),
            "unhandled": h.unhandled.iter().map(|(p, v)| json!([p, val(v)])).collect::<Vec<_>>(),
            "modules": modules.iter().map(|(k, v)| json!([k, val(v)])).collect::<Vec<_>>(),
            "namespaces": namespaces.iter().map(|(k, v)| json!([k, val(v)])).collect::<Vec<_>>(),
            "calls": calls,
        }))
    }

    fn obj(&mut self, o: &Obj) -> R<J> {
        let props: Vec<J> = o
            .props
            .items
            .iter()
            .map(|p| json!([p.key, val(&p.value()), p.flags]))
            .collect();
        Ok(json!([
            opt_id(o.proto),
            o.flags,
            props,
            self.kind(&o.kind)?
        ]))
    }

    fn kind(&mut self, k: &Kind) -> R<J> {
        Ok(match k {
            Kind::Ordinary => J::from("o"),
            Kind::Array(items) => json!(["a", vals(items)]),
            Kind::Arguments(items) => json!(["g", vals(items)]),
            Kind::Closure(c) => {
                let proto = self.proto(&c.proto)?;
                json!([
                    "c",
                    proto,
                    c.upvals.to_vec(),
                    val(&c.this),
                    val(&c.home),
                    val(&c.fields)
                ])
            }
            Kind::Native {
                f,
                data,
                name,
                length,
                ctor,
                ..
            } => {
                let Some(i) = self.natives.index.get(&(*f as usize)).map(|&i| i as usize) else {
                    return Err(SnapshotError::new(
                        "The run can't be suspended: it holds a native function this build can't name.",
                    ));
                };
                json!(["n", i, val(data), name, length, ctor])
            }
            Kind::Bound(b) => json!(["b", val(&b.0), val(&b.1), vals(&b.2)]),
            Kind::Error(f) => match f {
                None => json!(["e", J::Null]),
                // A host's failure keeps that it is one: its kind may be named like the language's.
                Some(f) if f.source == 0 => {
                    json!(["e", [f.kind.name(), f.message, f.offset, f.host, f.trace]])
                }
                Some(f) => json!([
                    "e",
                    [
                        f.kind.name(),
                        f.message,
                        f.offset,
                        f.host,
                        f.trace,
                        f.source
                    ]
                ]),
            },
            Kind::Promise(d) => {
                let state = match &d.state {
                    PromiseState::Pending => json!(["pending"]),
                    PromiseState::Fulfilled(v) => json!(["ok", val(v)]),
                    PromiseState::Rejected(e) => json!(["err", val(e)]),
                };
                let reactions: Vec<J> = d
                    .reactions
                    .iter()
                    .map(|sr| match sr.sched {
                        Some(s) => json!([reaction(&sr.reaction), s]),
                        None => reaction(&sr.reaction),
                    })
                    .collect();
                json!(["p", state, reactions, call_site(&d.site), thrown(&d.thrown)])
            }
            Kind::Map(m) => json!(["m", map(m)]),
            Kind::Set(m) => json!(["s", map(m)]),
            Kind::WeakMap(m) => json!(["wm", map(m)]),
            Kind::WeakSet(m) => json!(["ws", map(m)]),
            Kind::Generator(g) => json!(["gen", self.gen_state(g)?]),
            Kind::ArrayIter { target, pos, kind } => json!(["ai", target, pos, iter_kind(*kind)]),
            Kind::MapIter { target, pos, kind } => json!(["mi", target, pos, iter_kind(*kind)]),
            Kind::ExoticIter { target, pos, kind } => {
                json!(["xi", target, pos, iter_kind(*kind)])
            }
            Kind::StrIter { s, pos } => json!(["si", s, pos]),
            Kind::Cross(c) => cross(c),
            Kind::ListIter { items, pos } => json!(["li", vals(items), pos]),
            Kind::Namespace(ns) => json!(["t", (!ns.is_root()).then_some(ns.parent), ns.name]),
            Kind::Resolvers { promise, done } => json!(["r", promise, done]),
            Kind::Combinator(c) => {
                let kind = match c.kind {
                    CombKind::All => 0,
                    CombKind::AllSettled => 1,
                    CombKind::Any => 2,
                };
                json!(["cb", kind, c.promise, vals(&c.values), c.remaining])
            }
            Kind::RegExp(r) => json!(["re", r.source, r.flags, num(r.last_index)]),
            Kind::Date(t) => json!(["d", num(*t)]),
            Kind::Bytes(b) => json!(["y", b.store, b.start, b.len, b.buffer, b.elem.code()]),
            Kind::Storage(data) => json!(["st", bytes_hex(data)]),
            // Hexadecimal converts in linear time either way; decimal is quadratic for large values.
            Kind::BigInt(n) => json!(["bi", n.to_big().to_str_radix(16)]),
            Kind::TextDecoder(d) => {
                json!(["td", d.fatal, d.ignore_bom, bytes_hex(&d.queued), d.seen])
            }
            Kind::IterHelper(h) => {
                use crate::builtins::iterator::{HelperOp, HelperState};
                let op = match &h.op {
                    HelperOp::Wrap => json!(["wrap"]),
                    HelperOp::Map(f) => json!(["map", val(f)]),
                    HelperOp::Filter(f) => json!(["filter", val(f)]),
                    HelperOp::Take(n) => json!(["take", num(*n)]),
                    HelperOp::Drop(n) => json!(["drop", num(*n)]),
                    HelperOp::FlatMap(f, inner) => json!([
                        "flatmap",
                        val(f),
                        inner.map_or(J::Null, |(a, b)| json!([val(&a), val(&b)]))
                    ]),
                };
                let state = match h.state {
                    HelperState::Start => 0,
                    HelperState::Suspended => 1,
                    HelperState::Running => 2,
                    HelperState::Done => 3,
                };
                json!([
                    "ih",
                    val(&h.iter),
                    val(&h.next),
                    op,
                    num(h.counter),
                    state,
                    val(&h.site)
                ])
            }
            Kind::Url(u) => json!(["url", u.url.as_str(), u.params]),
            Kind::SearchParams(p) => json!(["sp", p.list, opt_id(p.url)]),
            Kind::Headers(h) => json!(["h", h.list]),
            Kind::AsyncGenerator(a) => {
                let phase = match a.phase {
                    AsyncPhase::Start => 0,
                    AsyncPhase::Yield => 1,
                    AsyncPhase::Executing => 2,
                    AsyncPhase::AwaitingReturn => 3,
                    AsyncPhase::Completed => 4,
                };
                let queue: Vec<J> = a
                    .queue
                    .iter()
                    .map(|r| json!([r.kind, val(&r.value), r.promise]))
                    .collect();
                json!(["ag", self.gen_state(&a.state)?, phase, queue])
            }
            Kind::AsyncFromSync { sync, next } => json!(["afs", sync, val(next)]),
            Kind::Accessor(a) => json!(["acc", val(&a.get), val(&a.set)]),
            Kind::EffectOp(op) => json!(["eo", op.name, op.key, op.named]),
            Kind::EffectNamespace(ns) => json!(["en", ns.name, ns.prefix, ns.lexical]),
            Kind::SharedCell(v) => json!(["sc", val(v)]),
            Kind::HandlerSpec(s) => json!([
                "hs",
                s.clauses
                    .iter()
                    .map(|(k, f)| json!([k, val(f)]))
                    .collect::<Vec<_>>(),
                val(&s.wildcard),
                val(&s.ret),
                val(&s.throw),
                s.flags
            ]),
            Kind::Handler(h) => json!([
                "hd",
                h.spec,
                h.world,
                h.parent,
                opt_id(h.saved_delimited),
                opt_id(h.async_settling),
                opt_id(h.async_inner),
                h.flags
            ]),
            Kind::HandlerEnv(e) => json!([
                "he",
                e.spec,
                e.world,
                opt_id(e.parent),
                opt_id(e.async_settling),
                opt_id(e.async_inner),
                e.ops_off
            ]),
            Kind::DelimitedScheduler(d) => json!([
                "ds",
                d.queue.iter().map(|j| self.job(j)).collect::<Vec<_>>(),
                opt_id(d.prev),
                d.active
            ]),
            Kind::Abort(v) => json!(["ab", val(v)]),
            Kind::ResourceGuard(g) => json!([
                "rg",
                g.name,
                g.flags,
                val(&g.on_fork),
                val(&g.on_suspend),
                val(&g.on_abort)
            ]),
            Kind::Continuation(c) => {
                let saved = match &c.saved {
                    Some(s) => self.saved(s)?,
                    None => J::Null,
                };
                let trail = match &c.trail {
                    None => J::Null,
                    Some(t) => {
                        let mut objs: Vec<(&Id, &Obj)> =
                            t.objs.iter().map(|(id, o)| (id, &**o)).collect();
                        objs.sort_by_key(|(id, _)| **id);
                        let mut images = Vec::with_capacity(objs.len());
                        for (id, o) in objs {
                            images.push(json!([id, self.obj(o)?]));
                        }
                        let mut cells: Vec<(&u32, &Slot)> = t.cells.iter().collect();
                        cells.sort_by_key(|(c, _)| **c);
                        let mut coros: Vec<(&u32, _)> = t.coroutines.iter().collect();
                        coros.sort_by_key(|(cid, _)| **cid);
                        let mut coro_list = Vec::with_capacity(coros.len());
                        for (cid, (s, p, e)) in coros {
                            let sv = match s {
                                Some(s) => self.saved(s)?,
                                None => J::Null,
                            };
                            coro_list.push(json!([cid, sv, opt_id(*p), opt_id(*e)]));
                        }
                        json!([
                            images,
                            cells
                                .iter()
                                .map(|(c, s)| json!([c, slot(s)]))
                                .collect::<Vec<_>>(),
                            t.armed,
                            coro_list
                        ])
                    }
                };
                json!([
                    "k",
                    saved,
                    c.handler,
                    c.world,
                    c.worlds.to_vec(),
                    c.active,
                    c.op,
                    c.used,
                    c.flags,
                    trail,
                    c.shot_state,
                    c.asyncs
                        .iter()
                        .map(|(r, p)| json!([r, p]))
                        .collect::<Vec<_>>(),
                    c.guards
                        .iter()
                        .map(|(g, w)| json!([g, w]))
                        .collect::<Vec<_>>(),
                    opt_id(c.saved_delimited),
                    opt_id(c.async_settling),
                    opt_id(c.async_inner)
                ])
            }
        })
    }

    fn proto(&self, p: &Arc<crate::bytecode::FuncProto>) -> R<usize> {
        self.protos
            .get(&(Arc::as_ptr(p) as usize))
            .copied()
            .ok_or_else(|| {
                SnapshotError::new("The run can't be suspended: a function is not this run's code.")
            })
    }

    fn gen_state(&self, g: &GenState) -> R<J> {
        Ok(match g {
            GenState::Done => json!(["done"]),
            GenState::Suspended(s) => json!(["susp", self.saved(s)?]),
            GenState::Running(s) => json!(["run", self.saved(s)?]),
        })
    }

    fn saved(&self, s: &SavedFrame) -> R<J> {
        let frame = match &s.frame {
            Some(f) => self.frame(f)?,
            None => J::Null,
        };
        let mut out = json!([
            frame,
            s.stack.iter().map(slot).collect::<Vec<_>>(),
            s.handlers.iter().map(handler).collect::<Vec<_>>(),
            s.started
        ]);
        if !s.above.is_empty()
            && let J::Array(items) = &mut out
        {
            items.push(J::Array(
                s.above
                    .iter()
                    .map(|f| self.frame(f))
                    .collect::<R<Vec<_>>>()?,
            ));
            if !s.splits.is_empty() {
                items.push(json!(s.splits));
            }
        }
        Ok(out)
    }

    fn frame(&self, f: &Frame) -> R<J> {
        let kind = match f.kind {
            FrameKind::Normal => json!(["n"]),
            FrameKind::Native(op, sub) => json!(["x", op.code(), sub]),
            FrameKind::Async(c) => json!(["a", c]),
            FrameKind::Generator(g, r) => {
                let r = match r {
                    Resume::Iter => json!("i"),
                    Resume::Delegate => json!("d"),
                    Resume::Collect(a) => json!(["c", a]),
                    Resume::Result => json!("r"),
                    Resume::Native => json!("x"),
                };
                json!(["g", g, r])
            }
        };
        // A native frame's code is not the program's: its step function is in its mode.
        let proto = match f.kind {
            FrameKind::Native(..) => 0,
            _ => self.proto(&f.func)?,
        };
        Ok(json!([
            proto,
            f.pc,
            f.base,
            f.upvals.to_vec(),
            f.hbase,
            vals(&f.extra),
            f.argc,
            kind,
            f.is_base,
            f.yield_pc
        ]))
    }

    fn coroutine(&self, c: &Coroutine) -> R<J> {
        let saved = match &c.saved {
            Some(s) => self.saved(s)?,
            None => J::Null,
        };
        Ok(json!([
            saved,
            opt_id(c.promise),
            opt_id(c.owner),
            opt_id(c.handler_env)
        ]))
    }

    fn job(&self, j: &Job) -> J {
        match j {
            Job::Reaction(r, o, t) => json!(["r", reaction(r), outcome(o), thrown(t)]),
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => json!(["t", promise, val(thenable), val(then), opt_id(*env)]),
        }
    }

    fn settlement(&self, p: Id, s: &Settlement) -> R<J> {
        Ok(match s {
            Settlement::Undefined => json!([p, "undef"]),
            Settlement::Failure(f) => {
                let (kind, message, suggestions) = f.parts();
                json!([p, "fail", kind.name(), text(message), texts(suggestions)])
            }
            Settlement::Lost(message, site) => json!([p, "lost", message, call_site(site)]),
            Settlement::Host(h) => {
                let Settled {
                    result,
                    label,
                    owner,
                    site,
                } = h.as_ref();
                let (ok, v) = match &**result {
                    Ok(v) => (true, v),
                    Err(v) => (false, v),
                };
                let hooks = owner.as_deref().and_then(|o| self.vm.host.hooks(o));
                let encoded = match (hooks, owner) {
                    (Some(hooks), Some(owner)) if ok && has_functions(v) => {
                        Some(encode(&hooks, owner, v)?)
                    }
                    _ => None,
                };
                let (hooked, data) = (encoded.is_some(), encoded.as_ref().unwrap_or(v));
                // The reference saves a value with no data form (a live response) as a `Lost`, which can't cross into
                // the program once the run resumes: the call fails there, at the place that names it.
                if ok && let Some(at_label) = lost_path(data, label) {
                    let message =
                        format!("{at_label} produced a Lost, which the program cannot hold.");
                    return Ok(json!([p, "lost", message, call_site(site)]));
                }
                json!([
                    p,
                    "host",
                    ok,
                    label,
                    owner,
                    hooked,
                    host_value(data),
                    call_site(site)
                ])
            }
            Settlement::Interrupted => json!([p, "interrupted"]),
        })
    }
}

/// What a host function's `snapshot` hooks save of a value it returned: plain data, or why they can't.
fn encode(hooks: &crate::SnapshotHooks, owner: &str, v: &HostValue) -> R<HostValue> {
    let data = (hooks.encode)(v).map_err(|e| {
        SnapshotError::new(format!(
            "The host function {owner} couldn't save a value it returned: {}",
            e.message
        ))
    })?;
    if !plain(&data) {
        return Err(SnapshotError::new(format!(
            "The host function {owner} couldn't save a value it returned: it gave data that isn't plain."
        )));
    }
    Ok(data)
}

/// An argument a resumed call can be given again: anything but a function.
fn plain_arg(v: &HostValue) -> bool {
    let mut fns = Vec::new();
    collect_functions(v, &mut fns);
    fns.is_empty()
        && !matches!(
            v,
            HostValue::Durable(_) | HostValue::Namespace(_) | HostValue::Response(_)
        )
}

fn handler(h: &Handler) -> J {
    json!([h.pc, h.sp])
}

fn iter_kind(k: IterKind) -> u8 {
    match k {
        IterKind::Keys => 0,
        IterKind::Values => 1,
        IterKind::Entries => 2,
    }
}

/// The live entries with their logical positions, which iterators and native frames hold.
fn map(m: &OrderedMap) -> J {
    let entries: Vec<J> = m
        .positioned()
        .map(|(p, k, v)| json!([p, val(&k), val(&v)]))
        .collect();
    json!([m.end(), entries])
}

fn reaction(r: &Reaction) -> J {
    match r {
        Reaction::Then {
            on_ful,
            on_rej,
            derived,
            env,
        } => json!(["then", val(on_ful), val(on_rej), derived, opt_id(*env)]),
        Reaction::Await(c) => json!(["await", c]),
        Reaction::Resolve(t) => json!(["resolve", t]),
        Reaction::Comb { comb, index } => json!(["comb", comb, index]),
        Reaction::Finally {
            cleanup,
            derived,
            env,
        } => json!(["finally", val(cleanup), derived, opt_id(*env)]),
        Reaction::Restore {
            derived,
            outcome: o,
        } => json!(["restore", derived, outcome(o)]),
        Reaction::Program => json!(["program"]),
        Reaction::Cross(id) => json!(["cross", id]),
        Reaction::AwaitGen(g) => json!(["awaitgen", g]),
        Reaction::GenReturn(g) => json!(["genreturn", g]),
        Reaction::FromSync { made, done, close } => json!(["fromsync", made, done, opt_id(*close)]),
    }
}

fn bytes_hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

fn hex_bytes(s: &str) -> R<Vec<u8>> {
    if !s.is_ascii() || !s.len().is_multiple_of(2) {
        return Err(invalid("a byte string is not hex."));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| {
            u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| invalid("a byte string is not hex."))
        })
        .collect()
}

/// Each object of a fresh run's base, encoded, to see which ones the run changed.
fn baseline(vm: &Vm, code: &str) -> R<Vec<J>> {
    let mut atoms = crate::strings::Strings::fresh();
    let program = crate::run::compile(code, &mut atoms, code.len())
        .map_err(|e| SnapshotError::new(e.message))?;
    let h = &vm.host;
    let host = host::RunHost::new(
        h.globals.clone(),
        h.effects.clone(),
        h.modules.clone(),
        h.translate,
        h.run.clone(),
        h.continuation_key.clone(),
    );
    let mut fresh = Vm::new(host, *vm.limits, atoms);
    fresh.setup();
    crate::builtins::ensure_program(&mut fresh, &program);
    host::install(&mut fresh, &program.globals);
    let mut enc = Enc {
        vm: &fresh,
        natives: natives(),
        protos: FxHashMap::default(),
    };
    fresh.heap.iter().map(|o| enc.obj(o)).collect()
}

// ---------- host values ----------

fn has_functions(v: &HostValue) -> bool {
    let mut out = Vec::new();
    collect_functions(v, &mut out);
    !out.is_empty()
}

/// The functions of a host value, in the order the VM wraps them when it copies the value in.
fn collect_functions(v: &HostValue, out: &mut Vec<HostFunction>) {
    match v {
        HostValue::Function(f) => {
            out.push(f.clone());
            f.properties
                .iter()
                .for_each(|(_, i)| collect_functions(i, out));
        }
        HostValue::Array(items) => items
            .iter()
            .flatten()
            .for_each(|i| collect_functions(i, out)),
        HostValue::Object(fields) => fields.iter().for_each(|(_, i)| collect_functions(i, out)),
        HostValue::Map(entries) => entries.iter().for_each(|(k, i)| {
            collect_functions(k, out);
            collect_functions(i, out);
        }),
        HostValue::Set(items) => items.iter().for_each(|i| collect_functions(i, out)),
        // An error's own functions are dropped when it crosses; only its cause can hold some.
        HostValue::Error(e) | HostValue::Located(e) => {
            if let Some(c) = &e.cause {
                collect_functions(c, out);
            }
        }
        _ => {}
    }
}

/// Plain data, as `snapshot.encode` must return: JSON values and bytes.
fn plain(v: &HostValue) -> bool {
    match v {
        HostValue::Null
        | HostValue::Bool(_)
        | HostValue::Number(_)
        | HostValue::String(_)
        | HostValue::Bytes(_) => true,
        HostValue::Array(items) => items.iter().all(|i| i.as_ref().is_some_and(plain)),
        HostValue::Object(fields) => fields.iter().all(|(_, i)| plain(i)),
        _ => false,
    }
}

/// A host value as saved: `["hv", node, ...]`, its nodes in preorder, where a container's node says how many children
/// follow (an object's and an error's fields each as its key, then its value). It is one level of JSON however deep the
/// value is, so reading it back neither recurses nor meets the JSON reader's nesting limit (see `host_value_from`), and
/// it is made without recursing, as a call's result is the host's and may nest at any depth until the program takes it.
fn host_value<'v>(v: &'v HostValue) -> J {
    enum Next<'v> {
        Value(&'v HostValue),
        Key(&'v crate::HostString),
        Hole,
    }
    let mut nodes = vec![J::from("hv")];
    let mut next = vec![Next::Value(v)];
    while let Some(n) = next.pop() {
        let v = match n {
            Next::Value(v) => v,
            Next::Key(k) => {
                nodes.push(text(k));
                continue;
            }
            Next::Hole => {
                nodes.push(hole_node());
                continue;
            }
        };
        let first = next.len();
        let fields = |fields: &'v [(crate::HostString, HostValue)]| {
            fields
                .iter()
                .flat_map(|(k, v)| [Next::Key(k), Next::Value(v)])
        };
        match v {
            HostValue::Array(items) => {
                nodes.push(count_node("a", items.len()));
                next.extend(
                    items
                        .iter()
                        .map(|i| i.as_ref().map_or(Next::Hole, Next::Value)),
                );
            }
            HostValue::Object(f) => {
                nodes.push(count_node("o", f.len()));
                next.extend(fields(f));
            }
            HostValue::Map(entries) => {
                nodes.push(count_node("m", entries.len()));
                next.extend(
                    entries
                        .iter()
                        .flat_map(|(k, v)| [Next::Value(k), Next::Value(v)]),
                );
            }
            HostValue::Set(items) => {
                nodes.push(count_node("set", items.len()));
                next.extend(items.iter().map(Next::Value));
            }
            HostValue::Error(e) => {
                nodes.push(error_node(e));
                next.extend(e.cause.as_deref().map(Next::Value));
                next.extend(fields(&e.fields));
            }
            _ => nodes.push(scalar_node(v)),
        }
        next[first..].reverse();
    }
    J::Array(nodes)
}

#[inline(never)]
fn count_node(tag: &str, n: usize) -> J {
    json!([tag, n])
}

#[inline(never)]
fn hole_node() -> J {
    json!(["hole"])
}

#[inline(never)]
fn error_node(e: &HostError) -> J {
    json!([
        "e",
        text(&e.name),
        text(&e.message),
        e.cause.is_some(),
        e.fields.len()
    ])
}

/// The node of a host value that holds no others.
#[inline(never)]
fn scalar_node(v: &HostValue) -> J {
    match v {
        HostValue::Undefined | HostValue::Interrupt => json!(["u"]),
        HostValue::Null => J::Null,
        HostValue::Bool(b) => J::Bool(*b),
        HostValue::Number(n) => json!(["n", num(*n)]),
        HostValue::String(s) => text(s),
        HostValue::Function(f) => json!(["f", f.name(), f.length]),
        HostValue::Durable(_) | HostValue::Namespace(_) => json!(["f", "", 0]),
        HostValue::FunctionMarker => json!(["fm"]),
        HostValue::Failure(f) => json!(["fail", f.kind, text(&f.message), texts(&f.suggestions)]),
        HostValue::Located(e) => json!(["loc", text(&e.name), text(&e.message)]),
        HostValue::Date(t) => json!(["date", num(*t)]),
        HostValue::RegExp { source, flags } => json!(["re", text(source), flags]),
        HostValue::Url(href) => json!(["url", href]),
        HostValue::SearchParams(pairs) => json!(["sp", pairs]),
        HostValue::Headers(entries) => json!(["hd", entries]),
        HostValue::Bytes(b) => json!(["u8", bytes_hex(b)]),
        HostValue::Buffer(b) => json!(["buf", bytes_hex(b)]),
        HostValue::TypedArray(t) => json!(["ta", t.kind.code(), bytes_hex(&t.to_vec())]),
        HostValue::Response(_) => json!(["resp"]),
        HostValue::Array(_)
        | HostValue::Object(_)
        | HostValue::Map(_)
        | HostValue::Set(_)
        | HostValue::Error(_) => J::Null,
    }
}

/// Where a host value holds a live response, named as the reference names what crosses: `label.key` in an object,
/// `label[i]` in an array, `label` in a Map or Set. It looks without recursing, as the host's value may nest at any
/// depth until the program takes it.
fn lost_path(v: &HostValue, label: &str) -> Option<String> {
    enum Step<'v> {
        Index(usize),
        Key(&'v crate::HostString),
        Within,
    }
    // What is left to look in, depth first in order: each value with how deep it is and the step to it.
    let mut next = vec![(v, 0, Step::Within)];
    let mut path = Vec::new();
    while let Some((v, depth, step)) = next.pop() {
        path.truncate(depth);
        path.push(step);
        let first = next.len();
        match v {
            HostValue::Response(_) => {
                let mut named = label.to_owned();
                for step in &path {
                    match step {
                        Step::Index(i) => named.push_str(&format!("[{i}]")),
                        Step::Key(k) => named.push_str(&format!(".{}", k.to_string_lossy())),
                        Step::Within => {}
                    }
                }
                return Some(named);
            }
            HostValue::Array(items) => next.extend(
                items
                    .iter()
                    .enumerate()
                    .filter_map(|(i, item)| Some((item.as_ref()?, depth + 1, Step::Index(i)))),
            ),
            HostValue::Object(fields) => {
                next.extend(fields.iter().map(|(k, v)| (v, depth + 1, Step::Key(k))));
            }
            HostValue::Map(entries) => {
                for (k, v) in entries {
                    next.push((k, depth + 1, Step::Within));
                    next.push((v, depth + 1, Step::Within));
                }
            }
            HostValue::Set(items) => {
                next.extend(items.iter().map(|i| (i, depth + 1, Step::Within)))
            }
            _ => {}
        }
        next[first..].reverse();
    }
    None
}

/// How deep metadata is saved as plain JSON, well within the JSON reader's nesting limit of 128.
const FLAT_METADATA: usize = 64;

/// Whether data has containers with something in them nested more than `n` levels deep, looking no deeper.
fn nested_past(d: &crate::Data, n: usize) -> bool {
    use crate::Data;
    match d {
        Data::Array(items) if !items.is_empty() => {
            n == 0 || items.iter().any(|i| nested_past(i, n - 1))
        }
        Data::Object(fields) if !fields.is_empty() => {
            n == 0 || fields.iter().any(|(_, v)| nested_past(v, n - 1))
        }
        _ => false,
    }
}

/// Data as saved: the nodes `host_value` writes for `d.to_host()`, made without recursing, so data of any depth (a
/// run's metadata, a durable call's data, which the host makes) saves on any stack; `data_from` reads it back.
fn data_value(d: &crate::Data) -> J {
    use crate::Data;
    enum Next<'d> {
        Key(&'d crate::HostString),
        Data(&'d Data),
    }
    let mut nodes = vec![J::from("hv")];
    let mut next = vec![Next::Data(d)];
    while let Some(n) = next.pop() {
        match n {
            Next::Key(k) => nodes.push(text(k)),
            Next::Data(Data::Array(items)) => {
                nodes.push(count_node("a", items.len()));
                next.extend(items.iter().rev().map(Next::Data));
            }
            Next::Data(Data::Object(fields)) => {
                nodes.push(count_node("o", fields.len()));
                for (k, v) in fields.iter().rev() {
                    next.push(Next::Data(v));
                    next.push(Next::Key(k));
                }
            }
            Next::Data(d) => nodes.push(scalar_node(&d.to_host())),
        }
    }
    J::Array(nodes)
}

/// Data back from `data_value`, as `Data::from_host` reads the host value, without recursing or a depth limit.
fn data_from(j: &J) -> R<crate::Data> {
    use crate::Data;
    enum Open {
        Array(Vec<Data>, usize),
        Object(
            Vec<(crate::HostString, Data)>,
            Option<crate::HostString>,
            usize,
        ),
    }
    let malformed = || invalid("a host value is malformed.");
    let mut nodes = match j {
        J::Array(a) if a.first().and_then(J::as_str) == Some("hv") => a[1..].iter(),
        _ => return Err(malformed()),
    };
    let mut open: Vec<Open> = Vec::new();
    loop {
        let node = nodes.next().ok_or_else(malformed)?;
        if let Some(Open::Object(_, key @ None, _)) = open.last_mut() {
            *key = Some(text_from(node)?);
            continue;
        }
        let tag = node.as_array().and_then(|a| a.first()).and_then(J::as_str);
        let mut done = match tag {
            Some("a" | "o") => match uint(at(node, 1)?)? as usize {
                0 if tag == Some("a") => Data::Array(Vec::new()),
                0 => Data::Object(Vec::new()),
                n => {
                    open.push(match tag {
                        Some("a") => Open::Array(Vec::new(), n),
                        _ => Open::Object(Vec::new(), None, n),
                    });
                    continue;
                }
            },
            Some("m" | "set" | "e" | "hole") => return Err(malformed()),
            _ => Data::from_host(&host_scalar(node)?),
        };
        // The data is complete: it goes into what holds it, which may be complete in turn.
        loop {
            let left = match open.last_mut() {
                None if nodes.next().is_none() => return Ok(done),
                None => return Err(malformed()),
                Some(Open::Array(items, n)) => {
                    items.push(done);
                    *n -= 1;
                    *n
                }
                Some(Open::Object(fields, key, n)) => {
                    fields.push((key.take().ok_or_else(malformed)?, done));
                    *n -= 1;
                    *n
                }
            };
            if left > 0 {
                break;
            }
            done = match open.pop() {
                Some(Open::Array(items, _)) => Data::Array(items),
                Some(Open::Object(fields, ..)) => Data::Object(fields),
                None => return Err(malformed()),
            };
        }
    }
}

/// Whether data's strings and keys are all well formed, so plain JSON holds it exactly.
fn well_formed(d: &crate::Data) -> bool {
    use crate::Data;
    match d {
        Data::String(s) => s.is_well_formed(),
        Data::Array(items) => items.iter().all(well_formed),
        Data::Object(fields) => fields
            .iter()
            .all(|(k, v)| k.is_well_formed() && well_formed(v)),
        _ => true,
    }
}

/// A host string as saved: JSON text when well formed, else its UTF-16 code units.
fn text(s: &crate::HostString) -> J {
    match s.as_str() {
        Some(s) => J::from(s),
        None => json!(["s16", s.to_utf16()]),
    }
}

fn texts(list: &[crate::HostString]) -> J {
    J::Array(list.iter().map(text).collect())
}

fn texts_from(j: &J) -> R<Vec<crate::HostString>> {
    j.as_array()
        .ok_or_else(|| invalid("a list of strings is not a list."))?
        .iter()
        .map(text_from)
        .collect()
}

fn text_from(j: &J) -> R<crate::HostString> {
    match j {
        J::String(s) => Ok(s.into()),
        J::Array(a) if a.first().and_then(J::as_str) == Some("s16") => {
            let units = list(a.get(1))?
                .iter()
                .map(|u| u.as_u64().and_then(|u| u16::try_from(u).ok()))
                .collect::<Option<Vec<u16>>>()
                .ok_or_else(|| invalid("a string's code units are malformed."))?;
            Ok(crate::HostString::from_utf16(&units))
        }
        _ => Err(invalid("a string is malformed.")),
    }
}

/// A container `host_value_from` is filling: what it holds so far, and how many children it still takes.
enum Open {
    Array(Vec<Option<HostValue>>, usize),
    /// An object, with the key its next value goes under once read.
    Object(
        Vec<(crate::HostString, HostValue)>,
        Option<crate::HostString>,
        usize,
    ),
    /// A Map, with the key its next value goes under once read.
    Map(Vec<(HostValue, HostValue)>, Option<HostValue>, usize),
    Set(Vec<HostValue>, usize),
    /// An error, whether its cause is still to come (it comes first), and the key of its next field once read.
    Error(Box<HostError>, bool, Option<crate::HostString>, usize),
}

impl Open {
    fn left(&self) -> usize {
        match self {
            Open::Array(_, n) | Open::Object(_, _, n) | Open::Map(_, _, n) | Open::Set(_, n) => *n,
            Open::Error(_, cause, _, n) => *n + usize::from(*cause),
        }
    }

    /// Whether its next node is a key, which is text rather than a value.
    fn wants_key(&self) -> bool {
        matches!(
            self,
            Open::Object(_, None, _) | Open::Error(_, false, None, _)
        )
    }

    fn key(&mut self, k: crate::HostString) {
        if let Open::Object(_, key, _) | Open::Error(_, _, key, _) = self {
            *key = Some(k);
        }
    }

    /// Takes its next child, which only an array's may be a hole (`None`).
    fn take(&mut self, v: Option<HostValue>) -> R<()> {
        let hole = || invalid("a host value has a hole outside an array.");
        match self {
            Open::Array(items, n) => {
                items.push(v);
                *n -= 1;
            }
            Open::Object(fields, key, n) => {
                fields.push((key.take().ok_or_else(hole)?, v.ok_or_else(hole)?));
                *n -= 1;
            }
            Open::Map(entries, key, n) => {
                let v = v.ok_or_else(hole)?;
                match key.take() {
                    None => *key = Some(v),
                    Some(k) => {
                        entries.push((k, v));
                        *n -= 1;
                    }
                }
            }
            Open::Set(items, n) => {
                items.push(v.ok_or_else(hole)?);
                *n -= 1;
            }
            Open::Error(e, cause, key, n) => {
                let v = v.ok_or_else(hole)?;
                if std::mem::take(cause) {
                    e.cause = Some(Box::new(v));
                } else {
                    e.fields.push((key.take().ok_or_else(hole)?, v));
                    *n -= 1;
                }
            }
        }
        Ok(())
    }

    fn close(self) -> HostValue {
        match self {
            Open::Array(items, _) => HostValue::Array(items),
            Open::Object(fields, ..) => HostValue::Object(fields),
            Open::Map(entries, ..) => HostValue::Map(entries),
            Open::Set(items, _) => HostValue::Set(items),
            Open::Error(e, ..) => HostValue::Error(e),
        }
    }
}

/// A saved host value back (see `host_value`), without recursing. One nested deeper than any value a run may cross
/// (`MAX_VALUE_DEPTH_LIMIT`) is refused, as using it would recurse that deep.
fn host_value_from(j: &J) -> R<HostValue> {
    host_value_within(j, crate::MAX_VALUE_DEPTH_LIMIT)
}

/// A saved host value back, refused when nested more than `deepest` levels.
fn host_value_within(j: &J, deepest: usize) -> R<HostValue> {
    let malformed = || invalid("a host value is malformed.");
    let mut nodes = match j {
        J::Array(a) if a.first().and_then(J::as_str) == Some("hv") => a[1..].iter(),
        _ => return Err(malformed()),
    };
    let mut open: Vec<Open> = Vec::new();
    loop {
        let node = nodes.next().ok_or_else(malformed)?;
        if let Some(top) = open.last_mut()
            && top.wants_key()
        {
            top.key(text_from(node)?);
            continue;
        }
        let count = |i: usize| uint(at(node, i)?).map(|n| n as usize);
        let tag = node.as_array().and_then(|a| a.first()).and_then(J::as_str);
        let opened = match tag {
            Some("a") => Some(Open::Array(Vec::new(), count(1)?)),
            Some("o") => Some(Open::Object(Vec::new(), None, count(1)?)),
            Some("m") => Some(Open::Map(Vec::new(), None, count(1)?)),
            Some("set") => Some(Open::Set(Vec::new(), count(1)?)),
            Some("e") => {
                let error = HostError {
                    name: text_from(at(node, 1)?)?,
                    message: text_from(at(node, 2)?)?,
                    cause: None,
                    fields: Vec::new(),
                };
                Some(Open::Error(
                    Box::new(error),
                    boolean(at(node, 3)?)?,
                    None,
                    count(4)?,
                ))
            }
            _ => None,
        };
        let mut done = match opened {
            Some(o) if o.left() > 0 => {
                if open.len() >= deepest {
                    return Err(invalid("a host value is nested too deeply."));
                }
                open.push(o);
                continue;
            }
            Some(o) => Some(o.close()),
            None if tag == Some("hole") => None,
            None => Some(host_scalar(node)?),
        };
        // The value is complete: it goes into what holds it, which may be complete in turn.
        loop {
            let Some(top) = open.last_mut() else {
                return match (done, nodes.next()) {
                    (Some(v), None) => Ok(v),
                    _ => Err(malformed()),
                };
            };
            top.take(done.take())?;
            if top.left() > 0 {
                break;
            }
            done = open.pop().map(Open::close);
        }
    }
}

/// A host value that holds no others, as `host_value` saved it.
fn host_scalar(j: &J) -> R<HostValue> {
    Ok(match j {
        J::Null => HostValue::Null,
        J::Bool(b) => HostValue::Bool(*b),
        J::String(s) => HostValue::String(s.into()),
        J::Array(a) => match a.first().and_then(J::as_str) {
            Some("s16") => HostValue::String(text_from(j)?),
            Some("u") => HostValue::Undefined,
            Some("fm") => HostValue::FunctionMarker,
            Some("n") => HostValue::Number(unnum(a.get(1).unwrap_or(&J::Null))?),
            Some("f") => HostValue::Function(host::lost_function(
                a.get(1).and_then(J::as_str).unwrap_or(""),
            )),
            Some("fail") => HostValue::Failure(
                crate::Failure::new(string(at(j, 1)?)?, text_from(at(j, 2)?)?)
                    .suggestions(texts_from(at(j, 3)?)?),
            ),
            Some("loc") => HostError::located(text_from(at(j, 1)?)?, text_from(at(j, 2)?)?),
            Some("date") => HostValue::Date(unnum(a.get(1).unwrap_or(&J::Null))?),
            Some("re") => HostValue::RegExp {
                source: text_from(at(j, 1)?)?,
                flags: string(at(j, 2)?)?,
            },
            Some("url") => HostValue::Url(string(at(j, 1)?)?),
            Some("sp") => HostValue::SearchParams(pairs(at(j, 1)?)?),
            Some("hd") => HostValue::Headers(pairs(at(j, 1)?)?),
            Some("u8") => HostValue::Bytes(hex_bytes(&string(at(j, 1)?)?)?),
            Some("ta") => {
                let kind = crate::TypedKind::from_code(uint(at(j, 1)?)?)
                    .ok_or_else(|| invalid("a typed array's kind is unknown."))?;
                let bytes = hex_bytes(&string(at(j, 2)?)?)?;
                HostValue::TypedArray(
                    crate::TypedArray::new(kind, bytes)
                        .ok_or_else(|| invalid("a typed array's bytes are not whole elements."))?,
                )
            }
            Some("buf") => HostValue::Buffer(hex_bytes(&string(at(j, 1)?)?)?),
            // A live response has no data form; a settlement holding one is saved as lost (see `lost_path`).
            Some("resp") => HostValue::Undefined,
            _ => return Err(invalid("a host value has an unknown tag.")),
        },
        J::Number(_) | J::Object(_) => return Err(invalid("a host value is malformed.")),
    })
}

// ---------- decoding helpers ----------

fn at(j: &J, i: usize) -> R<&J> {
    j.as_array()
        .and_then(|a| a.get(i))
        .ok_or_else(|| invalid(format!("an entry lacks field {i}.")))
}

fn list(j: Option<&J>) -> R<&Vec<J>> {
    j.and_then(J::as_array)
        .ok_or_else(|| invalid("a list is missing."))
}

fn field<'j>(j: &'j J, name: &str) -> R<&'j J> {
    j.get(name)
        .ok_or_else(|| invalid(format!("the state lacks {name}.")))
}

fn field_list<'j>(j: &'j J, name: &str) -> R<&'j Vec<J>> {
    field(j, name)?
        .as_array()
        .ok_or_else(|| invalid(format!("{name} is not a list.")))
}

fn uint(j: &J) -> R<u64> {
    j.as_u64()
        .ok_or_else(|| invalid("a count is not a number."))
}

fn u32_(j: &J) -> R<u32> {
    u32::try_from(uint(j)?).map_err(|_| invalid("a count is out of range."))
}

fn usize_(j: &J) -> R<usize> {
    usize::try_from(uint(j)?).map_err(|_| invalid("a count is out of range."))
}

fn boolean(j: &J) -> R<bool> {
    j.as_bool()
        .ok_or_else(|| invalid("a flag is not a boolean."))
}

fn string(j: &J) -> R<String> {
    j.as_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid("a text is not a string."))
}

fn unnum(j: &J) -> R<f64> {
    match j {
        J::Number(n) => n.as_f64().ok_or_else(|| invalid("a number is malformed.")),
        J::String(s) => match s.as_str() {
            "NaN" => Ok(f64::NAN),
            "Inf" => Ok(f64::INFINITY),
            "-Inf" => Ok(f64::NEG_INFINITY),
            "-0" => Ok(-0.0),
            _ => Err(invalid("a number is malformed.")),
        },
        _ => Err(invalid("a number is malformed.")),
    }
}

fn opt_u32(j: &J) -> R<Option<u32>> {
    match j {
        J::Null => Ok(None),
        other => u32_(other).map(Some),
    }
}

fn kind_named(name: &str) -> R<DiagnosticKind> {
    Ok(DiagnosticKind::named(name))
}

// ---------- restore ----------

struct Dec<'p> {
    natives: &'static Natives,
    heap_len: usize,
    bufs_len: usize,
    protos: usize,
    sources: Vec<Arc<crate::bytecode::ModuleSource>>,
    _p: std::marker::PhantomData<&'p ()>,
}

impl Dec<'_> {
    fn source_id(&self, j: Option<&J>) -> R<u32> {
        let Some(j) = j else {
            return Ok(0);
        };
        if j.is_null() {
            return Ok(0);
        }
        let id = u32_(j)?;
        if id as usize > self.sources.len() {
            return Err(invalid("a module source index is out of range."));
        }
        Ok(id)
    }

    fn call_site(&self, j: Option<&J>) -> R<Option<crate::bytecode::CallSite>> {
        match j {
            None | Some(J::Null) => Ok(None),
            Some(J::Number(_)) => Ok(Some(crate::bytecode::CallSite::new(u32_(j.unwrap())?, 0))),
            Some(J::Array(_)) => {
                let j = j.unwrap();
                Ok(Some(crate::bytecode::CallSite::new(
                    u32_(at(j, 0)?)?,
                    self.source_id(Some(at(j, 1)?))?,
                )))
            }
            _ => Err(invalid("a call site is malformed.")),
        }
    }

    fn thrown_from(&self, j: Option<&J>) -> R<Option<Box<crate::object::Thrown>>> {
        match j {
            None | Some(J::Null) => Ok(None),
            Some(j) => Ok(Some(Box::new(crate::object::Thrown {
                offset: opt_u32(at(j, 0)?)?,
                source: self.source_id(j.get(2))?,
                trace: trace_from(j.get(1), &self.sources)?,
            }))),
        }
    }
}

impl Dec<'_> {
    fn val(&self, j: &J) -> R<Value> {
        let id = |s: &str| -> R<u32> {
            s[1..]
                .parse::<u32>()
                .map_err(|_| invalid("a value reference is malformed."))
        };
        Ok(match j {
            J::Null => Value::Null,
            J::Bool(b) => Value::Bool(*b),
            J::Number(_) => Value::Num(unnum(j)?),
            J::String(s) => match s.as_str() {
                "u" => Value::Undef,
                "i" => Value::Uninit,
                "NaN" | "Inf" | "-Inf" | "-0" => Value::Num(unnum(j)?),
                t if t.starts_with('s') => {
                    let s = id(t)?;
                    if s as usize >= self.bufs_len {
                        return Err(invalid("a string reference is out of range."));
                    }
                    Value::Str(s)
                }
                t if t.starts_with('o') => {
                    let o = id(t)?;
                    if o as usize >= self.heap_len {
                        return Err(invalid("an object reference is out of range."));
                    }
                    Value::Obj(o)
                }
                t if t.starts_with('b') => {
                    let b = id(t)?;
                    if crate::builtins::bigint::on_heap(b) && b as usize >= self.heap_len {
                        return Err(invalid("a BigInt reference is out of range."));
                    }
                    Value::Big(b)
                }
                t if t.starts_with('y') => {
                    let a = id(t)?;
                    if a > SYM_LAST {
                        return Err(invalid("a symbol is unknown."));
                    }
                    Value::Sym(a)
                }
                _ => return Err(invalid("a value is malformed.")),
            },
            _ => return Err(invalid("a value is malformed.")),
        })
    }

    fn vals(&self, j: &J) -> R<Vec<Value>> {
        j.as_array()
            .ok_or_else(|| invalid("a value list is not a list."))?
            .iter()
            .map(|v| self.val(v))
            .collect()
    }

    fn slot(&self, j: &J) -> R<Slot> {
        Ok(Slot::pack(self.val(j)?))
    }

    fn slots(&self, j: &J) -> R<Vec<Slot>> {
        j.as_array()
            .ok_or_else(|| invalid("a stack is not a list."))?
            .iter()
            .map(|v| self.slot(v))
            .collect()
    }

    fn id(&self, j: &J) -> R<Id> {
        let id = u32_(j)?;
        if id as usize >= self.heap_len {
            return Err(invalid("an object id is out of range."));
        }
        Ok(id)
    }

    fn opt_id(&self, j: &J) -> R<Option<Id>> {
        match j {
            J::Null => Ok(None),
            other => self.id(other).map(Some),
        }
    }

    fn outcome(&self, j: &J) -> R<Result<Value, Value>> {
        let v = self.val(at(j, 1)?)?;
        match at(j, 0)?.as_str() {
            Some("ok") => Ok(Ok(v)),
            Some("err") => Ok(Err(v)),
            _ => Err(invalid("an outcome is malformed.")),
        }
    }

    fn reaction(&self, j: &J) -> R<Reaction> {
        let tag = at(j, 0)?.as_str().unwrap_or("");
        Ok(match tag {
            "then" => Reaction::Then {
                on_ful: self.val(at(j, 1)?)?,
                on_rej: self.val(at(j, 2)?)?,
                derived: self.id(at(j, 3)?)?,
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            "await" => Reaction::Await(u32_(at(j, 1)?)?),
            "resolve" => Reaction::Resolve(self.id(at(j, 1)?)?),
            "comb" => Reaction::Comb {
                comb: self.id(at(j, 1)?)?,
                index: u32_(at(j, 2)?)?,
            },
            "finally" => Reaction::Finally {
                cleanup: self.val(at(j, 1)?)?,
                derived: self.id(at(j, 2)?)?,
                env: match j.get(3) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            "restore" => Reaction::Restore {
                derived: self.id(at(j, 1)?)?,
                outcome: self.outcome(at(j, 2)?)?,
            },
            "program" => Reaction::Program,
            "cross" => Reaction::Cross(self.id(at(j, 1)?)?),
            "awaitgen" => Reaction::AwaitGen(self.id(at(j, 1)?)?),
            "genreturn" => Reaction::GenReturn(self.id(at(j, 1)?)?),
            "fromsync" => Reaction::FromSync {
                made: self.id(at(j, 1)?)?,
                done: boolean(at(j, 2)?)?,
                close: self.opt_id(at(j, 3)?)?,
            },
            _ => return Err(invalid(format!("unknown reaction {tag}."))),
        })
    }

    fn handlers(&self, j: &J) -> R<Vec<Handler>> {
        j.as_array()
            .ok_or_else(|| invalid("handlers are not a list."))?
            .iter()
            .map(|h| {
                Ok(Handler {
                    pc: u32_(at(h, 0)?)?,
                    sp: u32_(at(h, 1)?)?,
                })
            })
            .collect()
    }

    fn frame(&self, vm: &Vm, j: &J) -> R<Box<Frame>> {
        let kind = at(j, 7)?;
        let native = at(kind, 0)?.as_str() == Some("x");
        let proto = usize_(at(j, 0)?)?;
        if !native && proto >= self.protos {
            return Err(invalid("a frame's function is not in the program."));
        }
        let func = match native {
            true => vm.native_proto.clone(),
            false => vm.protos[proto].clone(),
        };
        let pc = usize_(at(j, 1)?)?;
        if pc >= func.code.len() {
            return Err(invalid(format!("a frame's pc {pc} is out of range.")));
        }
        let kind = match at(kind, 0)?.as_str() {
            Some("n") => FrameKind::Normal,
            Some("x") => {
                let code = u32_(at(kind, 1)?)?;
                let op = u16::try_from(code)
                    .ok()
                    .and_then(crate::native::NativeOp::from_code)
                    .ok_or_else(|| invalid("a native frame's step is unknown."))?;
                let sub = match kind.get(2) {
                    Some(s) => u16::try_from(u32_(s)?)
                        .map_err(|_| invalid("a native frame's step is unknown."))?,
                    None => 0,
                };
                FrameKind::Native(op, sub)
            }
            Some("a") => FrameKind::Async(u32_(at(kind, 1)?)?),
            Some("g") => {
                let g = self.id(at(kind, 1)?)?;
                let r = at(kind, 2)?;
                let r = match r {
                    J::String(s) if s == "i" => Resume::Iter,
                    J::String(s) if s == "d" => Resume::Delegate,
                    J::String(s) if s == "r" => Resume::Result,
                    J::String(s) if s == "x" => Resume::Native,
                    J::Array(_) => Resume::Collect(self.id(at(r, 1)?)?),
                    _ => return Err(invalid("a generator frame's resume is unknown.")),
                };
                FrameKind::Generator(g, r)
            }
            _ => return Err(invalid("a frame's mode is unknown.")),
        };
        Ok(Box::new(Frame {
            func,
            pc,
            base: usize_(at(j, 2)?)?,
            upvals: at(j, 3)?
                .as_array()
                .ok_or_else(|| invalid("a frame's upvalues are not a list."))?
                .iter()
                .map(u32_)
                .collect::<R<Vec<u32>>>()?
                .into(),
            hbase: u32_(at(j, 4)?)?,
            extra: self.vals(at(j, 5)?)?.into(),
            argc: u32_(at(j, 6)?)?,
            kind,
            is_base: boolean(at(j, 8)?)?,
            yield_pc: u32_(at(j, 9)?)?,
            depth: 0,
        }))
    }

    fn saved(&self, vm: &Vm, j: &J) -> R<Box<SavedFrame>> {
        let frame = match at(j, 0)? {
            J::Null => None,
            f => Some(self.frame(vm, f)?),
        };
        let above = match j.get(4) {
            Some(J::Array(items)) => items
                .iter()
                .map(|f| self.frame(vm, f))
                .collect::<R<Vec<_>>>()?,
            _ => Vec::new(),
        };
        let splits = match j.get(5) {
            Some(J::Array(items)) => items
                .iter()
                .map(|s| Ok((u32_(at(s, 0)?)?, u32_(at(s, 1)?)?)))
                .collect::<R<Vec<_>>>()?,
            _ => Vec::new(),
        };
        let saved = SavedFrame {
            frame,
            stack: self.slots(at(j, 1)?)?,
            handlers: self.handlers(at(j, 2)?)?,
            started: boolean(at(j, 3)?)?,
            above,
            splits,
        };
        check_splits(&saved)?;
        Ok(Box::new(saved))
    }

    fn gen_state(&self, vm: &Vm, j: &J) -> R<GenState> {
        Ok(match at(j, 0)?.as_str() {
            Some("done") => GenState::Done,
            Some("susp") => GenState::Suspended(self.saved(vm, at(j, 1)?)?),
            Some("run") => GenState::Running(self.saved(vm, at(j, 1)?)?),
            _ => return Err(invalid("a generator's state is unknown.")),
        })
    }

    fn map(&self, vm: &mut Vm, j: &J, weak: bool, unit_val: bool) -> R<Box<OrderedMap>> {
        let mut entries = Vec::new();
        let mut keys = Vec::new();
        let mut seen = weak.then(rustc_hash::FxHashSet::default);
        for e in at(j, 1)?
            .as_array()
            .ok_or_else(|| invalid("a map is not a list."))?
        {
            let k = self.val(at(e, 1)?)?;
            if weak && !matches!(k, Value::Obj(_)) {
                return Err(invalid("a weak collection key is not an object."));
            }
            let v = self.val(at(e, 2)?)?;
            if unit_val && !matches!(v, Value::Undef) {
                return Err(invalid("a weak set entry value is not undefined."));
            }
            let key = vm.map_key(&k);
            if let Some(seen) = &mut seen
                && !seen.insert(key)
            {
                return Err(invalid("a weak collection contains a duplicate key."));
            }
            keys.push(key);
            entries.push((uint(at(e, 0)?)?, vm.map_entry_key(key, k), v));
        }
        OrderedMap::restore(uint(at(j, 0)?)?, entries, keys)
            .map(Box::new)
            .ok_or_else(|| invalid("a map's positions are out of order."))
    }

    fn iter_kind(j: &J) -> R<IterKind> {
        Ok(match uint(j)? {
            0 => IterKind::Keys,
            1 => IterKind::Values,
            2 => IterKind::Entries,
            _ => return Err(invalid("an iterator kind is unknown.")),
        })
    }

    fn obj(&self, vm: &mut Vm, j: &J) -> R<Obj> {
        let proto = self.opt_id(at(j, 0)?)?;
        let flags = u32_(at(j, 1)?)? as u8;
        let mut items = Vec::new();
        for p in at(j, 2)?
            .as_array()
            .ok_or_else(|| invalid("properties are not a list."))?
        {
            items.push(Prop::new(
                u32_(at(p, 0)?)?,
                self.val(at(p, 1)?)?,
                u32_(at(p, 2)?)? as u8,
            ));
        }
        let kind = self.kind(vm, at(j, 3)?)?;
        Ok(Obj {
            proto,
            props: Props::from_items(items),
            kind,
            flags,
            contained: true,
            visit: 0,
        })
    }

    fn cross<'j>(&self, f: impl Fn(usize) -> R<&'j J>) -> R<Kind> {
        use crate::cross::{Cross, Step, Visit, Waiting};
        let stack = f(3)?
            .as_array()
            .ok_or_else(|| invalid("a crossing's visits are not a list."))?
            .iter()
            .map(|v| {
                let s = at(v, 3)?;
                let step = match at(s, 0)?.as_str() {
                    Some("s") => Step::Start,
                    Some("a") => Step::Array {
                        target: self.val(at(s, 1)?)?,
                        out: self.id(at(s, 2)?)?,
                        len: u32_(at(s, 3)?)?,
                        i: u32_(at(s, 4)?)?,
                    },
                    Some("o") => Step::Object {
                        target: self.val(at(s, 1)?)?,
                        out: self.id(at(s, 2)?)?,
                        names: self.vals(at(s, 3)?)?,
                        i: u32_(at(s, 4)?)?,
                    },
                    _ => return Err(invalid("a crossing's visit is unknown.")),
                };
                Ok(Visit {
                    holder: self.val(at(v, 0)?)?,
                    key: self.val(at(v, 1)?)?,
                    depth: u32_(at(v, 2)?)?,
                    step,
                })
            })
            .collect::<R<Vec<_>>>()?;
        // Only the program's result crosses this way.
        if at(f(5)?, 0)?.as_str() != Some("result") {
            return Err(invalid("a crossing's target is unknown."));
        }
        let waiting = match uint(f(6)?)? {
            0 => Waiting::No,
            1 => Waiting::Root,
            3 => Waiting::Getter,
            _ => Waiting::Value,
        };
        Ok(Kind::Cross(Box::new(Cross {
            roots: self.vals(f(1)?)?,
            crossed: self.vals(f(2)?)?,
            stack,
            ancestors: self.vals(f(4)?)?,
            waiting,
            owed: boolean(f(7)?)?,
        })))
    }

    fn kind(&self, vm: &mut Vm, j: &J) -> R<Kind> {
        if j.as_str() == Some("o") {
            return Ok(Kind::Ordinary);
        }
        let tag = at(j, 0)?.as_str().unwrap_or("").to_owned();
        let f = |i: usize| at(j, i);
        Ok(match tag.as_str() {
            "a" => Kind::Array(self.vals(f(1)?)?),
            "g" => Kind::Arguments(self.vals(f(1)?)?),
            "c" => {
                let proto = usize_(f(1)?)?;
                if proto >= self.protos {
                    return Err(invalid("a closure's function is not in the program."));
                }
                let upvals: Vec<u32> = f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("a closure's cells are not a list."))?
                    .iter()
                    .map(u32_)
                    .collect::<R<_>>()?;
                let p = vm.protos[proto].clone();
                if upvals.len() != p.captures.len() {
                    return Err(invalid("a closure's cells do not match its captures."));
                }
                Kind::Closure(Box::new(Closure {
                    proto: p,
                    upvals: upvals.into(),
                    this: self.val(f(3)?)?,
                    home: self.val(f(4)?)?,
                    fields: self.val(f(5)?)?,
                }))
            }
            "n" => {
                let i = usize_(f(1)?)?;
                let Some(native) = self.natives.list.get(i) else {
                    return Err(invalid("a native function is unknown."));
                };
                Kind::Native {
                    f: *native,
                    data: self.val(f(2)?)?,
                    name: u32_(f(3)?)?,
                    length: u32_(f(4)?)? as u8,
                    ctor: boolean(f(5)?)?,
                    fast: crate::builtins::string::fast_math_of(*native),
                }
            }
            "b" => Kind::Bound(Box::new((
                self.val(f(1)?)?,
                self.val(f(2)?)?,
                self.vals(f(3)?)?,
            ))),
            "e" => Kind::Error(match f(1)? {
                J::Null => None,
                e => Some(Box::new(Failure {
                    kind: kind_named(&string(at(e, 0)?)?)?,
                    message: string(at(e, 1)?)?,
                    offset: opt_u32(at(e, 2)?)?,
                    source: self.source_id(e.get(5))?,
                    site: Default::default(),
                    host: e.get(3).is_some_and(|h| h == &J::Bool(true)),
                    trace: trace_from(e.get(4), &self.sources)?,
                })),
            }),
            "p" => {
                let s = f(1)?;
                let state = match at(s, 0)?.as_str() {
                    Some("pending") => PromiseState::Pending,
                    Some("ok") => PromiseState::Fulfilled(self.val(at(s, 1)?)?),
                    Some("err") => PromiseState::Rejected(self.val(at(s, 1)?)?),
                    _ => return Err(invalid("a promise state is unknown.")),
                };
                let reactions = f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("reactions are not a list."))?
                    .iter()
                    .map(|r| {
                        if r.as_array()
                            .and_then(|a| a.first())
                            .is_some_and(J::is_array)
                        {
                            Ok(crate::vm::ScheduledReaction {
                                reaction: self.reaction(at(r, 0)?)?,
                                sched: Some(self.id(at(r, 1)?)?),
                            })
                        } else {
                            Ok(crate::vm::ScheduledReaction {
                                reaction: self.reaction(r)?,
                                sched: None,
                            })
                        }
                    })
                    .collect::<R<_>>()?;
                let site = self.call_site(f(3).ok())?;
                let thrown = self.thrown_from(f(4).ok())?;
                Kind::Promise(Box::new(PromiseData {
                    state,
                    reactions,
                    site,
                    thrown,
                }))
            }
            "m" => Kind::Map(self.map(vm, f(1)?, false, false)?),
            "s" => Kind::Set(self.map(vm, f(1)?, false, false)?),
            "wm" => {
                vm.heap.weak = true;
                Kind::WeakMap(self.map(vm, f(1)?, true, false)?)
            }
            "ws" => {
                vm.heap.weak = true;
                Kind::WeakSet(self.map(vm, f(1)?, true, true)?)
            }
            "gen" => Kind::Generator(self.gen_state(vm, f(1)?)?),
            "ai" | "mi" | "xi" => {
                let target = self.id(f(1)?)?;
                let kind = Self::iter_kind(f(3)?)?;
                match tag.as_str() {
                    "ai" => Kind::ArrayIter {
                        target,
                        pos: u32_(f(2)?)?,
                        kind,
                    },
                    "mi" => Kind::MapIter {
                        target,
                        pos: uint(f(2)?)?,
                        kind,
                    },
                    _ => Kind::ExoticIter {
                        target,
                        pos: u32_(f(2)?)?,
                        kind,
                    },
                }
            }
            "si" => {
                let s = u32_(f(1)?)?;
                if s as usize >= self.bufs_len {
                    return Err(invalid("a string iterator's string is out of range."));
                }
                Kind::StrIter {
                    s,
                    pos: u32_(f(2)?)?,
                }
            }
            "li" => Kind::ListIter {
                items: self.vals(f(1)?)?.into(),
                pos: u32_(f(2)?)?,
            },
            "t" => Kind::Namespace(NsPath {
                parent: match f(1)? {
                    J::Null => NsPath::ROOT,
                    p => self.id(p)?,
                },
                name: u32_(f(2)?)?,
            }),
            "r" => Kind::Resolvers {
                promise: self.id(f(1)?)?,
                done: boolean(f(2)?)?,
            },
            "x" => self.cross(f)?,
            "cb" => Kind::Combinator(Box::new(Combinator {
                kind: match uint(f(1)?)? {
                    0 => CombKind::All,
                    1 => CombKind::AllSettled,
                    _ => CombKind::Any,
                },
                promise: self.id(f(2)?)?,
                values: self.vals(f(3)?)?,
                remaining: usize_(f(4)?)?,
            })),
            "re" => {
                let source = string(f(1)?)?;
                let flags = string(f(2)?)?;
                let (regex, flags) = crate::builtins::regexp::compile(&source, &flags)
                    .map_err(|_| invalid("a regular expression does not compile."))?;
                Kind::RegExp(Box::new(crate::builtins::regexp::RegExpData {
                    source,
                    flags,
                    regex,
                    last_index: unnum(f(3)?)?,
                }))
            }
            "d" => Kind::Date(unnum(f(1)?)?),
            // A view past its storage reads as empty: the element accessors check every range.
            "y" => Kind::Bytes(Box::new(crate::builtins::bytes::Bytes {
                store: self.id(f(1)?)?,
                start: usize_(f(2)?)?,
                len: usize_(f(3)?)?,
                buffer: boolean(f(4)?)?,
                elem: crate::builtins::bytes::Elem::from_code(uint(f(5)?)?)
                    .ok_or_else(|| invalid("a typed array's kind is unknown."))?,
            })),
            "st" => Kind::Storage(hex_bytes(&string(f(1)?)?)?),
            "bi" => {
                let digits = string(f(1)?)?;
                let magnitude = digits.strip_prefix('-').unwrap_or(&digits);
                let n = (magnitude.len() as u64 <= crate::builtins::bigint::MAX_BIGINT_BITS / 4)
                    .then(|| num_bigint::BigInt::parse_bytes(digits.as_bytes(), 16))
                    .flatten()
                    .filter(|_| magnitude.bytes().all(|c| c.is_ascii_hexdigit()));
                // One small enough for an id is never an object: a state that holds one is not one this wrote.
                let n = n.and_then(crate::builtins::bigint::BigNum::heap_form);
                Kind::BigInt(n.ok_or_else(|| invalid("a BigInt is malformed."))?)
            }
            "td" => Kind::TextDecoder(Box::new(crate::builtins::bytes::Decoder {
                fatal: boolean(f(1)?)?,
                ignore_bom: boolean(f(2)?)?,
                queued: hex_bytes(&string(f(3)?)?)?,
                seen: boolean(f(4)?)?,
            })),
            "ih" => {
                use crate::builtins::iterator::{Helper, HelperOp, HelperState};
                let op = f(3)?;
                let op = match at(op, 0)?.as_str() {
                    Some("wrap") => HelperOp::Wrap,
                    Some("map") => HelperOp::Map(self.val(at(op, 1)?)?),
                    Some("filter") => HelperOp::Filter(self.val(at(op, 1)?)?),
                    Some("take") => HelperOp::Take(unnum(at(op, 1)?)?),
                    Some("drop") => HelperOp::Drop(unnum(at(op, 1)?)?),
                    Some("flatmap") => HelperOp::FlatMap(
                        self.val(at(op, 1)?)?,
                        match at(op, 2)? {
                            J::Null => None,
                            p => Some((self.val(at(p, 0)?)?, self.val(at(p, 1)?)?)),
                        },
                    ),
                    _ => return Err(invalid("an iterator helper is unknown.")),
                };
                let state = match uint(f(5)?)? {
                    0 => HelperState::Start,
                    1 => HelperState::Suspended,
                    2 => HelperState::Running,
                    _ => HelperState::Done,
                };
                Kind::IterHelper(Box::new(Helper {
                    iter: self.val(f(1)?)?,
                    next: self.val(f(2)?)?,
                    op,
                    counter: unnum(f(4)?)?,
                    state,
                    site: self.val(f(6)?)?,
                }))
            }
            "url" => {
                let url = url::Url::parse(&string(f(1)?)?)
                    .map_err(|_| invalid("a URL does not parse."))?;
                Kind::Url(Box::new(crate::builtins::web::UrlData {
                    url,
                    params: self.id(f(2)?)?,
                }))
            }
            "sp" => Kind::SearchParams(Box::new(crate::builtins::web::Params {
                list: pairs(f(1)?)?,
                url: self.opt_id(f(2)?)?,
            })),
            "h" => Kind::Headers(Box::new(crate::builtins::web::HeaderList {
                list: pairs(f(1)?)?,
            })),
            "ag" => {
                let phase = match uint(f(2)?)? {
                    0 => AsyncPhase::Start,
                    1 => AsyncPhase::Yield,
                    2 => AsyncPhase::Executing,
                    3 => AsyncPhase::AwaitingReturn,
                    _ => AsyncPhase::Completed,
                };
                let mut queue = VecDeque::new();
                for r in f(3)?
                    .as_array()
                    .ok_or_else(|| invalid("a request queue is not a list."))?
                {
                    queue.push_back(AsyncRequest {
                        kind: u32_(at(r, 0)?)? as u8,
                        value: self.val(at(r, 1)?)?,
                        promise: self.id(at(r, 2)?)?,
                    });
                }
                Kind::AsyncGenerator(Box::new(AsyncGen {
                    state: self.gen_state(vm, f(1)?)?,
                    phase,
                    queue,
                }))
            }
            "acc" => Kind::Accessor(Box::new(Accessor {
                get: self.val(f(1)?)?,
                set: self.val(f(2)?)?,
            })),
            "afs" => Kind::AsyncFromSync {
                sync: self.id(f(1)?)?,
                next: self.val(f(2)?)?,
            },
            "eo" => Kind::EffectOp(Box::new(crate::effects::EffectOp {
                name: u32_(f(1)?)?,
                key: u32_(f(2)?)?,
                named: boolean(f(3)?)?,
            })),
            "en" => Kind::EffectNamespace(Box::new(crate::effects::EffectNamespace {
                name: u32_(f(1)?)?,
                prefix: u32_(f(2)?)?,
                lexical: boolean(f(3)?)?,
            })),
            "sc" => Kind::SharedCell(self.val(f(1)?)?),
            "hs" => {
                let mut clauses = Vec::new();
                for c in f(1)?
                    .as_array()
                    .ok_or_else(|| invalid("a handler's clauses are not a list."))?
                {
                    clauses.push((u32_(at(c, 0)?)?, self.val(at(c, 1)?)?));
                }
                Kind::HandlerSpec(Box::new(crate::effects::HandlerSpec {
                    clauses,
                    wildcard: self.val(f(2)?)?,
                    ret: self.val(f(3)?)?,
                    throw: self.val(f(4)?)?,
                    flags: u32_(f(5)?)? as u8,
                }))
            }
            "hd" => Kind::Handler(Box::new(crate::effects::HandlerData {
                spec: self.id(f(1)?)?,
                world: u32_(f(2)?)?,
                parent: u32_(f(3)?)?,
                saved_delimited: self.opt_id(f(4)?)?,
                async_settling: self.opt_id(f(5)?)?,
                async_inner: self.opt_id(f(6)?)?,
                flags: u32_(f(7)?)? as u8,
            })),
            "he" => Kind::HandlerEnv(Box::new(crate::effects::HandlerEnv {
                spec: self.id(f(1)?)?,
                world: u32_(f(2)?)?,
                parent: self.opt_id(f(3)?)?,
                async_settling: self.opt_id(f(4)?)?,
                async_inner: self.opt_id(f(5)?)?,
                ops_off: f(6).ok().and_then(|v| boolean(v).ok()).unwrap_or(false),
            })),
            "ds" => {
                let queue = f(1)?
                    .as_array()
                    .ok_or_else(|| invalid("a delimited scheduler's queue is not a list."))?
                    .iter()
                    .map(|j| self.job(j))
                    .collect::<R<VecDeque<_>>>()?;
                Kind::DelimitedScheduler(Box::new(crate::effects::DelimitedScheduler {
                    queue,
                    prev: self.opt_id(f(2)?)?,
                    active: boolean(f(3)?)?,
                }))
            }
            "ab" => Kind::Abort(self.val(f(1)?)?),
            "rg" => Kind::ResourceGuard(Box::new(crate::effects::ResourceGuard {
                name: u32_(f(1)?)?,
                flags: u32_(f(2)?)? as u8,
                on_fork: self.val(f(3)?)?,
                on_suspend: self.val(f(4)?)?,
                on_abort: self.val(f(5)?)?,
            })),
            "k" => {
                let saved = match f(1)? {
                    J::Null => None,
                    s => Some(self.saved(vm, s)?),
                };
                let worlds = f(4)?
                    .as_array()
                    .ok_or_else(|| invalid("a continuation's worlds are not a list."))?
                    .iter()
                    .map(u32_)
                    .collect::<R<Vec<u32>>>()?;
                let trail = match f(9)? {
                    J::Null => None,
                    t => {
                        let mut trail = crate::effects::Trail::default();
                        for o in at(t, 0)?
                            .as_array()
                            .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                        {
                            trail.objs.insert(
                                self.id(at(o, 0)?)?,
                                std::sync::Arc::new(self.obj(vm, at(o, 1)?)?),
                            );
                        }
                        for c in at(t, 1)?
                            .as_array()
                            .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                        {
                            trail.cells.insert(u32_(at(c, 0)?)?, self.slot(at(c, 1)?)?);
                        }
                        trail.armed = match t.get(2) {
                            Some(a) => boolean(a)?,
                            None => true,
                        };
                        if let Some(coros) = t.get(3) {
                            for entry in coros.as_array().ok_or_else(|| {
                                invalid("a continuation's trailed coroutines are not a list.")
                            })? {
                                let cid = u32_(at(entry, 0)?)?;
                                let sv = match at(entry, 1)? {
                                    J::Null => None,
                                    s => Some(self.saved(vm, s)?),
                                };
                                let p = self.opt_id(at(entry, 2)?)?;
                                let e = self.opt_id(at(entry, 3)?)?;
                                trail.coroutines.insert(cid, (sv, p, e));
                            }
                        }
                        Some(Box::new(trail))
                    }
                };
                let shot_state = self.id(f(10)?)?;
                let asyncs = match j.get(11) {
                    Some(list) => list
                        .as_array()
                        .ok_or_else(|| invalid("a continuation's coroutines are not a list."))?
                        .iter()
                        .map(|a| Ok((u32_(at(a, 0)?)?, self.id(at(a, 1)?)?)))
                        .collect::<R<Vec<_>>>()?,
                    None => Vec::new(),
                };
                let guards = match j.get(12) {
                    Some(list) => list
                        .as_array()
                        .ok_or_else(|| invalid("a continuation's guards are not a list."))?
                        .iter()
                        .map(|g| Ok((self.id(at(g, 0)?)?, u32_(at(g, 1)?)?)))
                        .collect::<R<Vec<_>>>()?,
                    None => Vec::new(),
                };
                let saved_delimited = match j.get(13) {
                    Some(d) => self.opt_id(d)?,
                    None => None,
                };
                let async_settling = match j.get(14) {
                    Some(p) => self.opt_id(p)?,
                    None => None,
                };
                let async_inner = match j.get(15) {
                    Some(p) => self.opt_id(p)?,
                    None => None,
                };
                Kind::Continuation(Box::new(crate::effects::Cont {
                    saved,
                    handler: self.id(f(2)?)?,
                    world: u32_(f(3)?)?,
                    worlds: worlds.into_boxed_slice(),
                    active: u32_(f(5)?)?,
                    op: u32_(f(6)?)?,
                    used: u32_(f(7)?)?,
                    flags: u32_(f(8)?)? as u8,
                    trail,
                    shot_state,
                    asyncs,
                    guards,
                    saved_delimited,
                    async_settling,
                    async_inner,
                }))
            }
            _ => return Err(invalid(format!("an object kind {tag} is unknown."))),
        })
    }

    fn job(&self, j: &J) -> R<Job> {
        Ok(match at(j, 0)?.as_str() {
            Some("r") => Job::Reaction(
                self.reaction(at(j, 1)?)?,
                self.outcome(at(j, 2)?)?,
                self.thrown_from(j.get(3))?,
            ),
            Some("t") => Job::Thenable {
                promise: self.id(at(j, 1)?)?,
                thenable: self.val(at(j, 2)?)?,
                then: self.val(at(j, 3)?)?,
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            _ => return Err(invalid("a job is unknown.")),
        })
    }
}

fn pairs(j: &J) -> R<Vec<(String, String)>> {
    j.as_array()
        .ok_or_else(|| invalid("a list of pairs is not a list."))?
        .iter()
        .map(|p| Ok((string(at(p, 0)?)?, string(at(p, 1)?)?)))
        .collect()
}

/// A saved state, checked against this runtime and ready to resume.
pub struct Restored {
    pub code: String,
    pub run_id: Option<String>,
    pub metadata: crate::Data,
    /// The shape of the host globals and host effects it was saved with (`hosts_id`).
    pub hosts: String,
    /// The shape of host globals only (without host effects), checked when hot-swapping `HostEffect` handlers.
    pub globals_hosts: String,
    pub limits: Limits,
    pub active: std::time::Duration,
    pub carried: crate::cpu::Carried,
}

/// Reads a state's header, checking it belongs to this build and its source matches its hash; the run's setup then
/// checks its host globals (`hosts_id`).
pub fn header(snapshot: &Snapshot) -> R<Restored> {
    let s = &snapshot.0;
    if s.get("format").and_then(J::as_u64) != Some(FORMAT) {
        return Err(invalid("its format is unknown."));
    }
    let header = field(s, "header")?;
    let build = field(header, "build")?.as_str().unwrap_or("");
    let expected = build_id();
    if build != expected {
        return Err(SnapshotError::new(format!(
            "This state was saved by another forkscript build ({build}); this runtime is {expected}, so it can't resume it."
        )));
    }
    let source = field(header, "source")?;
    let code = string(field(source, "code")?)?;
    if field(source, "hash")?.as_str() != Some(hex(hash(code.as_bytes())).as_str()) {
        return Err(SnapshotError::new("Source main does not match its hash."));
    }
    if field(header, "state")?.as_str() != Some(state_hash(field(s, "state")?).as_str()) {
        return Err(invalid("its state does not match its hash."));
    }
    let limits = field(header, "limits")?;
    let opt = |name: &str| field(limits, name).map(J::as_u64);
    let budget = field(header, "budget")?;
    // Saved only where they apply, and not before this build: none is nothing spent.
    let us = |name: &str| {
        std::time::Duration::from_micros(budget.get(name).and_then(J::as_u64).unwrap_or(0))
    };
    let hosts = string(field(header, "hosts")?)?;
    let globals_hosts = header
        .get("globalsHosts")
        .and_then(J::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| hosts.clone());
    Ok(Restored {
        code,
        run_id: field(header, "runId")?.as_str().map(str::to_owned),
        metadata: match header.get("metadataData") {
            Some(saved) if !saved.is_null() => data_from(saved)?,
            _ => crate::Data::from_json(header.get("metadata").unwrap_or(&J::Null)),
        },
        hosts,
        globals_hosts,
        limits: Limits {
            timeout_ms: opt("timeoutMs")?,
            max_output_bytes: opt("maxOutputBytes")?.map(|n| n as usize),
            max_heap_bytes: limits.get("maxHeapBytes").and_then(J::as_u64),
            slice_ms: limits.get("sliceMs").and_then(J::as_u64),
            clock: match limits.get("clock").and_then(J::as_str) {
                Some("threadCpu") => crate::Clock::ThreadCpu,
                _ => crate::Clock::Wall,
            },
            max_value_depth: match limits.get("maxValueDepth") {
                None => None,
                // Checked as `Runtime::limits` checks it: past the bound, the copies could run out of stack.
                Some(d) => Some(
                    d.as_u64()
                        .map(|d| d as usize)
                        .filter(|d| (1..=crate::MAX_VALUE_DEPTH_LIMIT).contains(d))
                        .ok_or_else(|| invalid("the value depth is out of range."))?,
                ),
            },
            // Not saved: it bounds the source a run starts from, and a state brings its own.
            max_source_bytes: None,
        },
        active: {
            let active_ms = field(budget, "activeMs")?.as_u64().unwrap_or(0);
            match budget.get("activeUs").and_then(J::as_u64) {
                Some(us) => std::time::Duration::from_micros(us),
                None => std::time::Duration::from_millis(active_ms).max(us("stretchUs")),
            }
        },
        carried: crate::cpu::Carried {
            stretch: us("stretchUs"),
            stretch_total: us("stretchTotalUs"),
            total: us("totalUs"),
            waited: us("waitedUs"),
        },
    })
}

/// Fills `vm`, made fresh for the saved program (compiled, set up and loaded with no bindings), with the state.
pub fn restore(vm: &mut Vm, snapshot: &Snapshot, program_hash: &str) -> R<()> {
    let s = &snapshot.0;
    let header = field(s, "header")?;
    let source = field(header, "source")?;
    if field(source, "bytecode")?.as_str() != Some(program_hash) {
        return Err(SnapshotError::new(
            "Source main compiles to other bytecode in this build, so it can't resume.",
        ));
    }
    let base = field(header, "base")?;
    let base = Base {
        heap: usize_(at(base, 0)?)?,
        bufs: usize_(at(base, 1)?)?,
        atoms: usize_(at(base, 2)?)?,
        cells: usize_(at(base, 3)?)?,
        functions: usize_(at(base, 4)?)?,
    };
    if base != vm.snapshot_base {
        return Err(invalid(
            "the state's built-ins do not match this runtime's.",
        ));
    }
    let st = field(s, "state")?;

    // Strings first: values refer to them.
    let mut texts = Vec::new();
    for t in field_list(st, "strings")? {
        let builtin = match t.as_array().and_then(|a| a.get(2)) {
            Some(v) => boolean(v)?,
            None => false,
        };
        texts.push(crate::strings::SavedStr {
            text: string(at(t, 0)?)?,
            builder: boolean(at(t, 1)?)?,
            builtin,
        });
    }
    // A freed atom is saved as null and restored as a free id.
    let atoms: Vec<Option<u32>> = field_list(st, "atoms")?
        .iter()
        .map(|a| {
            if a.is_null() {
                Ok(None)
            } else {
                u32_(a).map(Some)
            }
        })
        .collect::<R<_>>()?;
    vm.atoms.restore(texts, atoms).map_err(invalid)?;

    // Dynamically compiled code (`Array.fromAsync` and named modules), replayed in exact load order.
    let code = st
        .get("code")
        .map(usize_)
        .transpose()?
        .unwrap_or(vm.protos.len());
    let mut restored_sources: Vec<Arc<crate::bytecode::ModuleSource>> = Vec::new();
    let mut pending_bigints: Vec<(usize, num_bigint::BigInt)> = Vec::new();
    if let Some(mods) = st.get("modules") {
        for pair in field_list(mods, "sources")? {
            restored_sources.push(Arc::new(crate::bytecode::ModuleSource {
                name: Arc::from(string(at(pair, 0)?)?),
                code: Arc::from(string(at(pair, 1)?)?),
            }));
        }
        let loads: Vec<Option<u32>> = field_list(mods, "loads")?
            .iter()
            .map(|entry| {
                if entry.is_null() {
                    Ok(None)
                } else {
                    let idx = u32_(entry)?;
                    if idx as usize >= restored_sources.len() {
                        return Err(invalid("a loaded module index is out of range."));
                    }
                    Ok(Some(idx))
                }
            })
            .collect::<R<_>>()?;
        vm.loaded_code = Some(Box::new(crate::vm::LoadedCodeState {
            sources: restored_sources.clone(),
            loads: Vec::with_capacity(loads.len()),
        }));
        for entry in loads {
            match entry {
                None => {
                    if crate::builtins::array::from_async_code(vm, false).is_none() {
                        return Err(invalid("built-in code failed to compile."));
                    }
                }
                Some(idx) => {
                    let src = &restored_sources[idx as usize];
                    let mut mod_atoms = crate::strings::Strings::fresh();
                    let program = crate::run::compile_module_program(
                        &src.code,
                        &mut mod_atoms,
                        src.code.len(),
                    )
                    .map_err(|_| {
                        SnapshotError::new(format!(
                            "Module {} does not compile in this build, so it can't resume.",
                            src.name
                        ))
                    })?;
                    vm.restore_module(idx + 1, &program, &mod_atoms, &mut pending_bigints)
                        .map_err(invalid)?;
                    vm.loaded_code.get_or_insert_default().loads.push(Some(idx));
                }
            }
        }
    } else if code > vm.protos.len() {
        crate::builtins::array::from_async_code(vm, false);
    }
    if code != vm.protos.len() {
        return Err(invalid("the run's code does not match."));
    }
    let rest = field_list(st, "heap")?;
    let changed = field_list(st, "changed")?;
    let dec = Dec {
        natives: natives(),
        heap_len: base.heap + rest.len(),
        bufs_len: vm.atoms.counts().0,
        protos: vm.protos.len(),
        sources: restored_sources,
        _p: std::marker::PhantomData,
    };
    if vm.heap.len() != base.heap {
        return Err(invalid(
            "the state's built-ins do not match this runtime's.",
        ));
    }
    // Placeholders first, so objects can refer forward; then each one decoded in place.
    for _ in 0..rest.len() {
        vm.heap.push(Obj::new(None, Kind::Ordinary));
    }
    for c in changed {
        let id = usize_(at(c, 0)?)?;
        if id >= base.heap {
            return Err(invalid("a changed built-in is out of range."));
        }
        vm.heap[id] = dec.obj(vm, at(c, 1)?)?;
    }
    for (i, o) in rest.iter().enumerate() {
        vm.heap[base.heap + i] = dec.obj(vm, o)?;
    }
    // Every heap object is decoded; verify weak collection keys are not host namespaces (matching `weak_key`).
    for o in vm.heap.iter() {
        if let Kind::WeakMap(m) | Kind::WeakSet(m) = &o.kind {
            for &(k, _) in m.iter() {
                if let Value::Obj(kid) = k
                    && matches!(vm.heap[kid as usize].kind, Kind::Namespace(_))
                {
                    return Err(invalid("a weak collection key cannot be a namespace."));
                }
            }
        }
    }
    // The restored state may hold what this runtime made anew for the run, a host global's value.
    vm.heap.mark_all_contained();

    let cells = field_list(st, "cells")?;
    vm.cells.truncate(base.cells);
    for c in cells {
        vm.cells.push(dec.slot(c)?);
    }
    vm.stack = dec.slots(field(st, "stack")?)?;
    vm.frames = field_list(st, "frames")?
        .iter()
        .map(|f| dec.frame(vm, f))
        .collect::<R<_>>()?;
    vm.recount_frames();
    *vm.handlers_mut() = dec.handlers(field(st, "handlers")?)?;
    vm.globals = dec.vals(field(st, "globals")?)?;
    if vm.globals.len() != vm.global_names.len() {
        return Err(invalid("the program's globals do not match."));
    }
    vm.global_map.clear();
    for g in field_list(st, "globalMap")? {
        vm.global_map.insert(u32_(at(g, 0)?)?, dec.val(at(g, 1)?)?);
    }
    let templates: Vec<Option<Id>> = field_list(st, "templates")?
        .iter()
        .map(|t| dec.opt_id(t))
        .collect::<R<_>>()?;
    if templates.len() != vm.template_objs_ref().len() {
        return Err(invalid("the program's template sites do not match."));
    }
    *vm.template_objs_mut() = templates;
    vm.jobs = field_list(st, "jobs")?
        .iter()
        .map(|j| dec.job(j))
        .collect::<R<_>>()?;
    vm.coroutines = field_list(st, "coroutines")?
        .iter()
        .map(|c| {
            Ok(Coroutine {
                saved: match at(c, 0)? {
                    J::Null => None,
                    sv => Some(dec.saved(vm, sv)?),
                },
                promise: dec.opt_id(at(c, 1)?)?,
                owner: match c.get(2) {
                    Some(o) => dec.opt_id(o)?,
                    None => None,
                },
                handler_env: match c.get(3) {
                    Some(e) => dec.opt_id(e)?,
                    None => None,
                },
            })
        })
        .collect::<R<_>>()?;
    vm.logs = field_list(st, "logs")?
        .iter()
        .map(string)
        .collect::<R<_>>()?;
    vm.console = match st.get("console") {
        None | Some(J::Null) => None,
        Some(c) => {
            let pairs = |key: &str| -> R<Vec<(String, f64)>> {
                field_list(c, key)?
                    .iter()
                    .map(|p| {
                        let n = at(p, 1)?.as_f64();
                        Ok((
                            string(at(p, 0)?)?,
                            n.ok_or_else(|| invalid("a console count is malformed."))?,
                        ))
                    })
                    .collect()
            };
            Some(Box::new(crate::builtins::object::ConsoleState {
                counts: pairs("counts")?,
                timers: pairs("timers")?,
                indent: string(field(c, "indent")?)?,
            }))
        }
    };
    vm.session = match st.get("session") {
        None => None,
        Some(s) => Some(Box::new(crate::session::SessionState {
            exports: match field(s, "exports")? {
                J::Null => None,
                j => Some(dec.val(j)?),
            },
        })),
    };
    vm.rng = field(st, "rng")?
        .as_str()
        .and_then(|r| r.parse().ok())
        .ok_or_else(|| invalid("the random state is malformed."))?;
    vm.arrays_walked = field(st, "arraysWalked")?
        .as_bool()
        .ok_or_else(|| invalid("the array-iteration protector is malformed."))?;
    vm.lazy_builtins = match st.get("lazyBuiltins") {
        Some(ids) => ids
            .as_array()
            .ok_or_else(|| invalid("the lazy built-ins are malformed."))?
            .iter()
            .map(u32_)
            .collect::<R<_>>()?,
        None => Vec::new(),
    };
    let std = field_list(st, "std")?;
    let id = |i: usize| -> R<Id> {
        u32_(
            std.get(i)
                .ok_or_else(|| invalid("built-in prototypes are missing."))?,
        )
    };
    let realm = &mut vm.realm.std;
    realm.regexp = id(0)?;
    realm.date = id(1)?;
    realm.uint8 = id(2)?;
    realm.buffer = id(3)?;
    realm.text_encoder = id(4)?;
    realm.text_decoder = id(5)?;
    realm.weak_map = id(6)?;
    realm.weak_set = id(7)?;
    realm.iterator_helper = id(8)?;
    realm.uri_error = id(9)?;
    realm.url = id(10)?;
    realm.params = id(11)?;
    realm.headers = id(12)?;
    realm.loaded = id(13)? as u16;
    realm.array_buffer = id(14)?;
    let typed = std
        .get(15)
        .and_then(J::as_array)
        .ok_or_else(|| invalid("built-in prototypes are missing."))?;
    for (i, t) in typed.iter().enumerate().take(realm.typed.len()) {
        realm.typed[i] = u32_(t)?;
    }
    realm.bigint = id(16)?;
    realm.data_view = id(17)?;
    realm.crypto = id(18)?;
    let heap_len = vm.heap.len();
    let opt = |i: usize| -> R<Id> {
        let id = std.get(i).map_or(Ok(0), u32_)?;
        if id != 0 && (id as usize) >= heap_len {
            return Err(invalid("a built-in prototype id is out of range."));
        }
        Ok(id)
    };
    realm.effect_op = opt(EFFECT_STD)?;
    realm.continuation = opt(EFFECT_STD + 1)?;
    realm.shared_cell = opt(EFFECT_STD + 2)?;
    realm.resource_guard = opt(EFFECT_STD + 3)?;
    realm.delimited_scheduler = opt(EFFECT_STD + 4)?;
    realm.schedule_op = opt(EFFECT_STD + 5)?;
    vm.delimited = match st.get("delimited") {
        Some(d) => dec.opt_id(d)?,
        None => None,
    };
    if !vm.intern_restored(base.heap) {
        return Err(invalid("a BigInt is saved twice."));
    }
    for (const_idx, n) in pending_bigints {
        vm.consts[const_idx] = vm.big_val(n);
    }

    restore_host(vm, &dec, field(st, "host")?, base)?;
    let inbox = field_list(st, "inbox")?;
    for i in inbox {
        let entry = restore_settlement(vm, &dec, i)?;
        vm.inbox.push_back(entry);
    }
    // Last: everything restore itself allocates (interned BigInts, module constants, host wrappers) is the run's,
    // world 0, and only then does the run's own allocation world come back.
    restore_worlds(vm, st)?;
    vm.recount_active_handlers();
    Ok(())
}

/// Algebraic effects' world tables (see `worlds.rs`): each world's parent, and the objects and cells tagged with one,
/// as `[id, world]` pairs.
fn worlds_json(vm: &Vm) -> J {
    let Some(w) = vm.heap.worlds.as_deref() else {
        return J::Null;
    };
    // Only live ids: a trimmed heap's or arena's tail (`drop_free_tail`) may leave stale zeros past the end.
    let tagged = |tags: &[u32], len: usize| -> Vec<J> {
        tags.iter()
            .take(len)
            .enumerate()
            .filter(|(_, t)| **t != 0)
            .map(|(i, t)| json!([i, t]))
            .collect()
    };
    let mut guards: Vec<(&u32, &Vec<Id>)> = w.guards.iter().collect();
    guards.sort_by_key(|(wid, _)| **wid);
    let guards: Vec<J> = guards
        .into_iter()
        .map(|(wid, list)| json!([wid, list]))
        .collect();
    json!({
        "parent": w.parent,
        "obj": tagged(&w.obj, vm.heap.len()),
        "cell": tagged(&w.cell, vm.cells.len()),
        "guards": guards,
    })
}

/// Where a saved frame's stack splits between generators (see `Vm::park_split`): at generator frames it has, in
/// order, and at places in its stack, in order, below the frames of each region.
fn check_splits(s: &SavedFrame) -> R<()> {
    let bad = || invalid("a saved frame's splits are malformed.");
    let mut splits = s.splits.as_slice();
    if let Some(&(first, at)) = splits.first()
        && first == crate::vm::GENERATOR_FIRST
    {
        if at != 0
            || !s
                .frame
                .as_deref()
                .is_some_and(|f| matches!(f.kind, FrameKind::Generator(..)))
        {
            return Err(bad());
        }
        splits = &splits[1..];
    }
    let mut last: Option<u32> = None;
    let mut start = 0;
    for &(j, at) in splits {
        if j as usize >= s.above.len()
            || !matches!(s.above[j as usize].kind, FrameKind::Generator(..))
            || last.is_some_and(|l| j <= l)
            || at < start
            || at as usize > s.stack.len()
        {
            return Err(bad());
        }
        last = Some(j);
        start = at;
    }
    let mut region = 0;
    for (j, f) in s.above.iter().enumerate() {
        if region < splits.len() && splits[region].0 as usize == j {
            region += 1;
        }
        if region > 0 && f.base + 2 < splits[region - 1].1 as usize {
            return Err(bad());
        }
    }
    Ok(())
}

/// Which objects the restored run can reach (from its roots and the fresh runtime's objects), as marking would find
/// them: the checks of what a record's ids name apply to these, since garbage the sweep had not reached yet when the
/// run was saved may name slots freed or reused since.
fn reachable(vm: &Vm) -> Vec<bool> {
    struct Walk<'v> {
        vm: &'v Vm,
        seen: Vec<bool>,
        cells: Vec<bool>,
        work: Vec<Id>,
    }
    impl Walk<'_> {
        fn see(&mut self, r: crate::reach::Ref) {
            use crate::reach::Ref;
            match r {
                Ref::Obj(id) => {
                    if let Some(s) = self.seen.get_mut(id as usize)
                        && !*s
                    {
                        *s = true;
                        self.work.push(id);
                    }
                }
                Ref::Cell(c) => {
                    if let Some(s) = self.cells.get_mut(c as usize)
                        && !*s
                    {
                        *s = true;
                        match self.vm.cells[c as usize].get() {
                            Value::Obj(id) => self.see(Ref::Obj(id)),
                            Value::Big(id) if crate::builtins::bigint::on_heap(id) => {
                                self.see(Ref::Obj(id))
                            }
                            _ => {}
                        }
                    }
                }
                Ref::Str(_) | Ref::Atom(_) => {}
            }
        }
    }
    let mut w = Walk {
        vm,
        seen: vec![false; vm.heap.len()],
        cells: vec![false; vm.cells.len()],
        work: Vec::new(),
    };
    for id in 0..vm.snapshot_base.heap.min(vm.heap.len()) {
        w.see(crate::reach::Ref::Obj(id as Id));
    }
    crate::reach::roots(vm, &mut |r| w.see(r));
    // Conservative: a `WeakMap` value counts as reached whether or not its key is. Judging a continuation held only
    // as a weak value unreachable would leave its trail disarmed while a live branch can still resume it.
    while let Some(id) = w.work.pop() {
        let o = &vm.heap[id as usize];
        crate::reach::head(o, &mut |r| w.see(r));
        crate::reach::bulk_of::<false>(o, 0, usize::MAX, &mut |r| w.see(r));
    }
    w.seen
}

/// Algebraic effects' records against each other and the arenas, before any is used: worlds that exist, ids in range,
/// a trail only on a multi-shot continuation and over cells that exist, splits that fit; and, for what the run can
/// still reach (including before-images embedded in reachable trails), a handler where a marker or a continuation
/// names one, a one-shot continuation's token, and the coroutine records and promises its async frames name.
fn check_effects(vm: &Vm) -> R<Option<Vec<bool>>> {
    // A world id the tables have. Garbage the sweep has not reached yet may name one reclaimed since, which is no
    // harm: only the range is checked.
    let worlds = vm.heap.worlds.as_deref();
    let live = |x: u32| x == 0 || worlds.is_some_and(|w| (x as usize) < w.parent.len());
    let nonzero_live = |x: u32| x != 0 && live(x);
    let kind = |id: Id| vm.heap.get(id as usize).map(|o| &o.kind);
    let handler = |id: Id| matches!(kind(id), Some(Kind::Handler(_)));
    let is_marker = |f: &Frame| {
        f.kind == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
            && f.yield_pc != crate::vm::NO_YIELD
    };
    // A marker names its handler (`reached`), or at least an object.
    let markers_ok = |s: &SavedFrame, reached: bool| {
        s.frame.iter().chain(s.above.iter()).all(|f| {
            !is_marker(f)
                || if reached {
                    handler(f.yield_pc)
                } else {
                    (f.yield_pc as usize) < vm.heap.len()
                }
        })
    };
    let async_ids_in_bounds = |s: &SavedFrame| {
        s.frame.iter().chain(s.above.iter()).all(|f| match f.kind {
            FrameKind::Async(cid) => (cid as usize) < vm.coroutines.len(),
            _ => true,
        })
    };
    let saved_asyncs_in_list = |s: &SavedFrame, asyncs: &[(u32, Id)]| {
        s.frame.iter().chain(s.above.iter()).all(|f| match f.kind {
            FrameKind::Async(cid) => asyncs.iter().any(|(r, _)| *r == cid),
            _ => true,
        })
    };
    let reaction_ok = |r: &Reaction| -> bool {
        match r {
            Reaction::Await(cid) => (*cid as usize) < vm.coroutines.len(),
            Reaction::Then { env, .. } | Reaction::Finally { env, .. } => {
                env.is_none_or(|e| matches!(kind(e), Some(Kind::HandlerEnv(_))))
            }
            _ => true,
        }
    };
    let job_ok = |j: &Job| -> bool {
        match j {
            Job::Thenable { env, .. } => {
                env.is_none_or(|e| matches!(kind(e), Some(Kind::HandlerEnv(_))))
            }
            Job::Reaction(r, _, _) => reaction_ok(r),
        }
    };
    let bad = |what: &str| invalid(format!("{what} is malformed."));
    if !live(vm.heap.world) {
        return Err(bad("the run's world"));
    }
    if vm
        .delimited
        .is_some_and(|d| !matches!(kind(d), Some(Kind::DelimitedScheduler(_))))
    {
        return Err(bad("the active delimited scheduler"));
    }
    if !vm.jobs.iter().all(&job_ok) {
        return Err(bad("a queued job"));
    }
    if !vm
        .frames
        .iter()
        .all(|f| !is_marker(f) || handler(f.yield_pc))
        || !vm
            .coroutines
            .iter()
            .filter(|c| c.owner.is_none())
            .all(|c| c.saved.as_deref().is_none_or(|s| markers_ok(s, true)))
    {
        return Err(bad("a handler's marker"));
    }
    if !vm.frames.iter().all(|f| match f.kind {
        FrameKind::Async(cid) => {
            (cid as usize) < vm.coroutines.len() && vm.coroutines[cid as usize].owner.is_none()
        }
        _ => true,
    }) || !vm
        .coroutines
        .iter()
        .filter(|c| c.owner.is_none())
        .all(|c| c.saved.as_deref().is_none_or(async_ids_in_bounds))
    {
        return Err(bad("an async frame's coroutine"));
    }
    if vm.coroutines.iter().any(|c| {
        c.owner
            .is_some_and(|k| !matches!(kind(k), Some(Kind::Continuation(_))))
            || c.handler_env
                .is_some_and(|e| !matches!(kind(e), Some(Kind::HandlerEnv(_))))
    }) {
        return Err(bad("a coroutine's owner or handler environment"));
    }
    let mut reached: Option<Vec<bool>> = None;
    let mut embedded: Vec<&Obj> = Vec::new();
    for (id, o) in vm.heap.iter().enumerate() {
        match &o.kind {
            Kind::Promise(p) => {
                if !p.reactions.is_empty()
                    && reached.get_or_insert_with(|| reachable(vm))[id]
                    && !p.reactions.iter().all(|sr| {
                        sr.sched
                            .is_none_or(|s| matches!(kind(s), Some(Kind::DelimitedScheduler(_))))
                            && reaction_ok(&sr.reaction)
                    })
                {
                    return Err(bad("a promise's reactions"));
                }
            }
            Kind::Handler(h) => {
                if !live(h.world) || !live(h.parent) {
                    return Err(bad("a handler's world"));
                }
                if reached.get_or_insert_with(|| reachable(vm))[id]
                    && (!matches!(kind(h.spec), Some(Kind::HandlerSpec(_)))
                        || h.saved_delimited
                            .is_some_and(|d| !matches!(kind(d), Some(Kind::DelimitedScheduler(_))))
                        || h.async_settling
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                        || h.async_inner
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_)))))
                {
                    return Err(bad("a handler's spec or async state"));
                }
            }
            Kind::HandlerEnv(e) => {
                if !live(e.world) {
                    return Err(bad("a handler environment's world"));
                }
                if reached.get_or_insert_with(|| reachable(vm))[id]
                    && (!matches!(kind(e.spec), Some(Kind::HandlerSpec(_)))
                        || e.parent
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::HandlerEnv(_))))
                        || e.async_settling
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                        || e.async_inner
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_)))))
                {
                    return Err(bad("a handler environment"));
                }
            }
            Kind::DelimitedScheduler(d) => {
                if reached.get_or_insert_with(|| reachable(vm))[id]
                    && (d
                        .prev
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::DelimitedScheduler(_))))
                        || !d.queue.iter().all(&job_ok))
                {
                    return Err(bad("a delimited scheduler"));
                }
            }
            Kind::Generator(GenState::Suspended(s) | GenState::Running(s)) => {
                let needs_check = s
                    .frame
                    .iter()
                    .chain(s.above.iter())
                    .any(|f| is_marker(f) || matches!(f.kind, FrameKind::Async(_)));
                if needs_check && reached.get_or_insert_with(|| reachable(vm))[id] {
                    if !markers_ok(s, true) {
                        return Err(bad("a handler's marker"));
                    }
                    if !async_ids_in_bounds(s) {
                        return Err(bad("an async frame's coroutine"));
                    }
                }
            }
            Kind::AsyncGenerator(a) => {
                if let GenState::Suspended(s) | GenState::Running(s) = &a.state {
                    let needs_check = s
                        .frame
                        .iter()
                        .chain(s.above.iter())
                        .any(|f| is_marker(f) || matches!(f.kind, FrameKind::Async(_)));
                    if needs_check && reached.get_or_insert_with(|| reachable(vm))[id] {
                        if !markers_ok(s, true) {
                            return Err(bad("a handler's marker"));
                        }
                        if !async_ids_in_bounds(s) {
                            return Err(bad("an async frame's coroutine"));
                        }
                    }
                }
            }
            Kind::Continuation(c) => {
                let one_shot = c.flags & crate::effects::ONE_SHOT != 0;
                let aborted = c.aborted();
                if !nonzero_live(c.world)
                    || !live(c.active)
                    || !c.worlds.iter().all(|x| nonzero_live(*x))
                    || !c.worlds.windows(2).all(|p| p[0] < p[1])
                    || c.worlds.binary_search(&c.world).is_err()
                {
                    return Err(bad("a continuation's worlds"));
                }
                if c.asyncs
                    .iter()
                    .any(|(r, _)| *r as usize >= vm.coroutines.len())
                {
                    return Err(bad("a continuation's coroutines"));
                }
                if (c.trail.is_some() && one_shot)
                    || (c.trail.is_none() && !one_shot && !aborted)
                    || c.guards.iter().any(|(_, w)| !live(*w))
                    || c.trail.as_ref().is_some_and(|t| {
                        t.cells.keys().any(|cell| *cell as usize >= vm.cells.len())
                            || t.coroutines
                                .keys()
                                .any(|cid| *cid as usize >= vm.coroutines.len())
                    })
                {
                    return Err(bad("a continuation's trail or guards"));
                }
                let is_reached = reached.get_or_insert_with(|| reachable(vm))[id];
                if !c.saved.as_deref().is_none_or(|s| markers_ok(s, is_reached)) {
                    return Err(bad("a handler's marker"));
                }
                if is_reached {
                    if !handler(c.handler)
                        || !matches!(kind(c.shot_state), Some(Kind::SharedCell(_)))
                        || (!one_shot && !aborted && !c.trail.as_ref().is_some_and(|t| t.armed))
                        || c.saved_delimited
                            .is_some_and(|d| !matches!(kind(d), Some(Kind::DelimitedScheduler(_))))
                        || c.async_settling
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                        || c.async_inner
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                        || c.guards
                            .iter()
                            .any(|(g, _)| !matches!(kind(*g), Some(Kind::ResourceGuard(_))))
                        || c.asyncs.iter().any(|(r, p)| {
                            !matches!(kind(*p), Some(Kind::Promise(_)))
                                || vm.coroutines[*r as usize].owner != Some(id as Id)
                                || vm.coroutines[*r as usize].promise != Some(*p)
                        })
                        || !c
                            .saved
                            .as_deref()
                            .is_none_or(|s| saved_asyncs_in_list(s, &c.asyncs))
                        || c.trail.as_deref().is_some_and(|t| {
                            t.coroutines.values().any(|(sv, p, e)| {
                                !sv.as_deref()
                                    .is_none_or(|s| markers_ok(s, true) && async_ids_in_bounds(s))
                                    || p.is_some_and(|pid| {
                                        !matches!(kind(pid), Some(Kind::Promise(_)))
                                    })
                                    || e.is_some_and(|eid| {
                                        !matches!(kind(eid), Some(Kind::HandlerEnv(_)))
                                    })
                            })
                        })
                    {
                        return Err(bad(
                            "a continuation's handler, shot state, guards or coroutines",
                        ));
                    }
                    if let Some(t) = c.trail.as_deref() {
                        embedded.extend(t.objs.values().map(|o| &**o));
                    }
                }
            }
            _ => {}
        }
    }
    // Validate before-images embedded in reachable trails iteratively (a trail can hold nested continuations,
    // handlers or generators that a multi-shot fork will relocate and later execute).
    while let Some(o) = embedded.pop() {
        match &o.kind {
            Kind::Promise(p) => {
                if !p.reactions.iter().all(|sr| {
                    sr.sched
                        .is_none_or(|s| matches!(kind(s), Some(Kind::DelimitedScheduler(_))))
                        && reaction_ok(&sr.reaction)
                }) {
                    return Err(bad("a trailed promise's reactions"));
                }
            }
            Kind::Handler(h) => {
                if !live(h.world)
                    || !live(h.parent)
                    || !matches!(kind(h.spec), Some(Kind::HandlerSpec(_)))
                    || h.saved_delimited
                        .is_some_and(|d| !matches!(kind(d), Some(Kind::DelimitedScheduler(_))))
                    || h.async_settling
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                    || h.async_inner
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                {
                    return Err(bad("a trailed handler"));
                }
            }
            Kind::HandlerEnv(e) => {
                if !live(e.world)
                    || !matches!(kind(e.spec), Some(Kind::HandlerSpec(_)))
                    || e.parent
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::HandlerEnv(_))))
                    || e.async_settling
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                    || e.async_inner
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                {
                    return Err(bad("a trailed handler environment"));
                }
            }
            Kind::DelimitedScheduler(d) => {
                if d.prev
                    .is_some_and(|p| !matches!(kind(p), Some(Kind::DelimitedScheduler(_))))
                    || !d.queue.iter().all(&job_ok)
                {
                    return Err(bad("a trailed delimited scheduler"));
                }
            }
            Kind::Generator(GenState::Suspended(s) | GenState::Running(s)) => {
                if !markers_ok(s, true) || !async_ids_in_bounds(s) {
                    return Err(bad("a trailed generator's frames"));
                }
            }
            Kind::AsyncGenerator(a) => {
                if let GenState::Suspended(s) | GenState::Running(s) = &a.state
                    && (!markers_ok(s, true) || !async_ids_in_bounds(s))
                {
                    return Err(bad("a trailed generator's frames"));
                }
            }
            Kind::Continuation(c) => {
                let one_shot = c.flags & crate::effects::ONE_SHOT != 0;
                let aborted = c.aborted();
                if !nonzero_live(c.world)
                    || !live(c.active)
                    || !c.worlds.iter().all(|x| nonzero_live(*x))
                    || !c.worlds.windows(2).all(|p| p[0] < p[1])
                    || c.worlds.binary_search(&c.world).is_err()
                {
                    return Err(bad("a trailed continuation's worlds"));
                }
                if c.asyncs
                    .iter()
                    .any(|(r, _)| *r as usize >= vm.coroutines.len())
                {
                    return Err(bad("a trailed continuation's coroutines"));
                }
                if (c.trail.is_some() && one_shot)
                    || (c.trail.is_none() && !one_shot && !aborted)
                    || c.guards.iter().any(|(_, w)| !live(*w))
                    || c.trail.as_ref().is_some_and(|t| {
                        t.cells.keys().any(|cell| *cell as usize >= vm.cells.len())
                            || t.coroutines
                                .keys()
                                .any(|cid| *cid as usize >= vm.coroutines.len())
                    })
                {
                    return Err(bad("a trailed continuation's trail or guards"));
                }
                if !handler(c.handler)
                    || !matches!(kind(c.shot_state), Some(Kind::SharedCell(_)))
                    || c.saved_delimited
                        .is_some_and(|d| !matches!(kind(d), Some(Kind::DelimitedScheduler(_))))
                    || c.async_settling
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                    || c.async_inner
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::Promise(_))))
                    || c.guards
                        .iter()
                        .any(|(g, _)| !matches!(kind(*g), Some(Kind::ResourceGuard(_))))
                    || !c.saved.as_deref().is_none_or(|s| markers_ok(s, true))
                    || c.asyncs
                        .iter()
                        .any(|(_, p)| !matches!(kind(*p), Some(Kind::Promise(_))))
                    || !c
                        .saved
                        .as_deref()
                        .is_none_or(|s| saved_asyncs_in_list(s, &c.asyncs))
                    || c.trail.as_deref().is_some_and(|t| {
                        t.coroutines.values().any(|(sv, p, e)| {
                            !sv.as_deref()
                                .is_none_or(|s| markers_ok(s, true) && async_ids_in_bounds(s))
                                || p.is_some_and(|pid| !matches!(kind(pid), Some(Kind::Promise(_))))
                                || e.is_some_and(|eid| {
                                    !matches!(kind(eid), Some(Kind::HandlerEnv(_)))
                                })
                        })
                    })
                {
                    return Err(bad(
                        "a trailed continuation's handler, shot state, guards or coroutines",
                    ));
                }
                if let Some(t) = c.trail.as_deref() {
                    embedded.extend(t.objs.values().map(|o| &**o));
                }
            }
            _ => {}
        }
    }
    Ok(reached)
}

/// Restores the world tables and re-arms the trails of the reachable continuations that kept an armed one, once every
/// effect record checks out against them.
fn restore_worlds(vm: &mut Vm, st: &J) -> R<()> {
    vm.heap.world = match st.get("world") {
        Some(w) => u32_(w)?,
        None => 0,
    };
    let Some(j) = st.get("worlds").filter(|j| !j.is_null()) else {
        if vm.heap.world != 0 {
            return Err(invalid("the run's world is unknown."));
        }
        check_effects(vm)?;
        return Ok(());
    };
    let mut w = crate::worlds::Worlds::new();
    w.parent = field_list(j, "parent")?
        .iter()
        .map(u32_)
        .collect::<R<Vec<u32>>>()?;
    let n = w.parent.len();
    if n == 0 || vm.heap.world as usize >= n {
        return Err(invalid("the run's worlds are malformed."));
    }
    w.kids = vec![Vec::new(); n];
    w.slot = vec![0; n];
    for x in 1..n {
        let p = w.parent[x];
        if p == crate::worlds::FREE_WORLD {
            w.free.push(x as u32);
        } else if (p as usize) < n {
            w.link(x as u32, p);
        } else {
            return Err(invalid("a world's parent is out of range."));
        }
    }
    // Every live world must reach the root: a cycle would send the walks down the tree around it forever.
    let mut seen = vec![false; n];
    seen[0] = true;
    let mut path = Vec::new();
    for x in 1..n {
        if w.parent[x] == crate::worlds::FREE_WORLD {
            continue;
        }
        let mut at = x;
        while !seen[at] {
            if path.len() >= n {
                return Err(invalid("the run's worlds form a cycle."));
            }
            path.push(at);
            at = w.parent[at] as usize;
            if at >= n {
                return Err(invalid("a world's parent is out of range."));
            }
        }
        for p in path.drain(..) {
            seen[p] = true;
        }
    }
    for (key, cells) in [("obj", false), ("cell", true)] {
        for pair in field_list(j, key)? {
            let (i, t) = (u32_(at(pair, 0)?)?, u32_(at(pair, 1)?)?);
            if t as usize >= n {
                return Err(invalid("an object's world is out of range."));
            }
            let len = if cells { vm.cells.len() } else { vm.heap.len() };
            if i as usize >= len {
                return Err(invalid("a world's object or cell is out of range."));
            }
            // The fresh runtime's objects and cells are the run's, shared by every world: never a branch's.
            let floor = if cells {
                vm.snapshot_base.cells
            } else {
                vm.snapshot_base.heap
            };
            if t != 0 && (i as usize) < floor {
                return Err(invalid("a built-in is tagged with a world."));
            }
            if cells {
                w.set_cell(i, t);
            } else {
                w.set_obj(i, t);
            }
        }
    }
    if let Some(guards) = j.get("guards").and_then(J::as_array) {
        for entry in guards {
            let wid = u32_(at(entry, 0)?)?;
            if wid as usize >= n
                || (wid != 0 && w.parent[wid as usize] == crate::worlds::FREE_WORLD)
            {
                return Err(invalid("a guard's world is out of range."));
            }
            let list = at(entry, 1)?
                .as_array()
                .ok_or_else(|| invalid("a world's guards are not a list."))?;
            let mut ids = Vec::with_capacity(list.len());
            for g in list {
                let gid = u32_(g)?;
                if !matches!(
                    vm.heap.get(gid as usize).map(|o| &o.kind),
                    Some(Kind::ResourceGuard(_))
                ) {
                    return Err(invalid("a world's guard id is malformed."));
                }
                ids.push(gid);
            }
            if !ids.is_empty() {
                w.guards.insert(wid, ids);
            }
        }
    }
    vm.heap.worlds = Some(Box::new(w));
    vm.unbuild_all();
    let reached = match check_effects(vm) {
        Ok(r) => r,
        Err(e) => {
            vm.heap.worlds = None;
            return Err(e);
        }
    };
    let mut to_arm = Vec::new();
    for id in 0..vm.heap.len() {
        if let Kind::Continuation(c) = &mut vm.heap.raw_mut(id).kind
            && let Some(t) = c.trail.as_deref_mut()
        {
            let was_armed = std::mem::replace(&mut t.armed, false);
            if was_armed && reached.as_ref().is_some_and(|r| r[id]) {
                to_arm.push(id as Id);
            }
        }
    }
    for k in to_arm {
        vm.arm_trail(k);
    }
    Ok(())
}

fn restore_settlement(vm: &mut Vm, dec: &Dec, j: &J) -> R<(Id, Settlement)> {
    let p = dec.id(at(j, 0)?)?;
    let s = match at(j, 1)?.as_str() {
        Some("undef") => Settlement::Undefined,
        Some("fail") => Settlement::Failure(host::Failed::from_parts(
            kind_named(&string(at(j, 2)?)?)?,
            text_from(at(j, 3)?)?,
            texts_from(at(j, 4)?)?,
        )),
        Some("host") => {
            let ok = boolean(at(j, 2)?)?;
            let label = string(at(j, 3)?)?;
            let owner = opt_string(at(j, 4)?)?;
            let hooked = boolean(at(j, 5)?)?;
            let saved = at(j, 6)?;
            let site = dec.call_site(j.get(7))?;
            // What a call returned is the host's until the program takes it, and may nest at any depth: the program
            // meets `max_value_depth` when it takes it, as it would have without a suspend.
            let mut v = host_value_within(saved, usize::MAX)?;
            if hooked && let Some(owner) = &owner {
                v = decode(vm, owner, v)?;
            }
            Settlement::host(if ok { Ok(v) } else { Err(v) }, label, owner, site)
        }
        Some("lost") => Settlement::Lost(string(at(j, 2)?)?, dec.call_site(j.get(3))?),
        Some("interrupted") => Settlement::Interrupted,
        _ => return Err(invalid("a settlement is unknown.")),
    };
    Ok((p, s))
}

fn opt_string(j: &J) -> R<Option<String>> {
    match j {
        J::Null => Ok(None),
        other => string(other).map(Some),
    }
}

fn opt_path(j: &J) -> R<Option<Vec<crate::HostString>>> {
    match j {
        J::Null => Ok(None),
        other => texts_from(other).map(Some),
    }
}

/// A value its owner's `snapshot` hooks bring back from their data.
fn decode(vm: &Vm, owner: &str, data: HostValue) -> R<HostValue> {
    let hooks = vm.host.hooks(owner).ok_or_else(|| {
        SnapshotError::new(format!("The host function {owner} has no snapshot hooks."))
    })?;
    Ok((hooks.decode)(data))
}

fn restore_host(vm: &mut Vm, dec: &Dec, j: &J, base: Base) -> R<()> {
    vm.host.next_call = uint(field(j, "nextCall")?)?;
    // Results their owners' hooks saved: decoded once each, their functions taken in order.
    let mut restored: Vec<(usize, Vec<HostFunction>)> = Vec::new();
    for r in field_list(j, "results")? {
        let owner = string(at(r, 0)?)?;
        let value = decode(vm, &owner, host_value_from(at(r, 1)?)?)?;
        let mut fns = Vec::new();
        collect_functions(&value, &mut fns);
        let start = usize_(at(r, 2)?)?;
        let end = usize_(at(r, 3)?)?;
        if fns.len() != end.saturating_sub(start) {
            return Err(SnapshotError::new(format!(
                "The host function {owner} restored a value of another shape, so this state can't resume."
            )));
        }
        restored.push((start, fns));
        vm.host.results.push(ResultRoot {
            owner,
            value,
            functions: start..end,
        });
    }
    vm.host.functions.truncate(base.functions);
    for (i, f) in field_list(j, "functions")?.iter().enumerate() {
        let index = base.functions + i;
        let label = string(at(f, 0)?)?;
        let path = opt_path(at(f, 1)?)?;
        let owner = opt_string(at(f, 2)?)?;
        let installed = boolean(at(f, 3)?)?;
        let name = string(at(f, 4)?)?;
        let from_root = restored
            .iter()
            .find_map(|(start, fns)| index.checked_sub(*start).and_then(|k| fns.get(k)).cloned());
        // A function among the globals is found again at its path; one inside a result through its owner's hooks.
        let found = match &path {
            Some(path) => vm.host.resolve(path),
            None => from_root.map(Callee::Fn),
        };
        vm.host.functions.push(FnEntry {
            f: found.unwrap_or_else(|| Callee::Fn(host::lost_function(&name))),
            label,
            path,
            owner,
            installed,
            reclaimable: false,
            copies: 0,
        });
    }
    vm.host.suggestions.clear();
    for s in field_list(j, "suggestions")? {
        vm.host
            .suggestions
            .insert(dec.id(at(s, 0)?)?, texts_from(at(s, 1)?)?);
    }
    vm.host.promise_like = dec.opt_id(field(j, "promiseLike")?)?;
    vm.host.unhandled = field_list(j, "unhandled")?
        .iter()
        .map(|u| Ok((dec.id(at(u, 0)?)?, dec.val(at(u, 1)?)?)))
        .collect::<R<_>>()?;
    vm.host.modules_loaded.clear();
    for m in field_list(j, "modules")? {
        vm.host
            .modules_loaded
            .insert(string(at(m, 0)?)?, dec.val(at(m, 1)?)?);
    }
    vm.host.namespaces.clear();
    for m in field_list(j, "namespaces")? {
        vm.host
            .namespaces
            .insert(string(at(m, 0)?)?, dec.val(at(m, 1)?)?);
    }
    // Calls in flight start again: an idempotent one reruns with its key, a started durable one waits on its data.
    for c in field_list(j, "calls")? {
        let start = at(c, 0)?;
        let label = string(at(c, 3)?)?;
        let path = opt_path(at(c, 4)?)?;
        let start = match at(start, 0)?.as_str() {
            Some("again") => host::Start::Again,
            Some("wait") => {
                let durable = path
                    .as_deref()
                    .and_then(|path| vm.host.resolve(path))
                    .is_some_and(|f| matches!(f, Callee::Durable(_)));
                let call = uint(at(c, 2)?)?;
                if !durable {
                    return Err(SnapshotError::new(format!(
                        "The pending durable call {} ({label}) cannot resume because that function is no longer a durable function in this runtime.",
                        vm.host.key(call)
                    )));
                }
                host::Start::Wait(crate::data::Kept(data_from(at(start, 1)?)?))
            }
            _ => return Err(invalid("a call in flight is unknown.")),
        };
        let restart = host::Restart {
            promise: dec.id(at(c, 1)?)?,
            call: uint(at(c, 2)?)?,
            label,
            path,
            args: at(c, 5)?
                .as_array()
                .ok_or_else(|| invalid("a call's arguments are not a list."))?
                .iter()
                .map(host_value_from)
                .collect::<R<_>>()?,
            owner: opt_string(at(c, 6)?)?,
            site: dec.call_site(c.get(7))?,
            start,
            raw: c.get(8).map(texts_from).transpose()?,
        };
        vm.host.restarts.push(restart);
    }
    Ok(())
}

/// The calls a resumed run restarts, in the order they were in flight, so their futures start on the run's executor.
pub fn restart_calls(vm: &mut Vm) {
    if vm.host.restarts.is_empty() {
        return;
    }
    let span = vm.host_span();
    for r in std::mem::take(&mut vm.host.restarts) {
        host::restart(vm, r);
    }
    vm.end_host_span(span);
}

// ---------- portable guest continuations (`k.toBytes()` / `Continuation.fromBytes()`) ----------

const MAX_CONTINUATION_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONTINUATION_RECORDS: usize = 200_000;
const MAX_CONTINUATION_AUX: usize = 200_000;
const MAX_CONTINUATION_COROS: usize = 50_000;
const MAX_CONTINUATION_WORLDS: usize = 50_000;
const STD_SLOT_COUNT: usize = 34;

/// The version of a guest continuation's payload (`k.toBytes()`), inside its `FRKSEAL1` envelope. 2: upstream 0.2.1's
/// state (inline BigInts, error sources and traces, promise sites, `std` slots for every typed array, `DataView` and
/// `crypto`). It is in the build id too, so a build only ever reads its own.
pub(crate) const CONTINUATION_VERSION: u64 = 2;

/// Error returned by [`serialize_continuation`]: distinguishes `TypeError` from `RangeError`.
pub(crate) enum ContSerErr {
    Type(String),
    Range(String),
}

/// Cryptographic SHA-256 digest binding a guest continuation to the exact program source and template table
/// (so same-width literal substitutions or reordered globals can never cross-restore).
/// The run's loaded module sources, in load order (`source_id - 1`).
fn loaded_sources(vm: &Vm) -> Vec<Arc<crate::bytecode::ModuleSource>> {
    vm.loaded_code
        .as_deref()
        .map(|l| l.sources.clone())
        .unwrap_or_default()
}

fn vm_program_digest(vm: &Vm) -> String {
    let code_bytes = vm.code.as_bytes();
    let code_len = (code_bytes.len() as u64).to_le_bytes();
    let tmpl_len = (vm.template_objs_ref().len() as u64).to_le_bytes();
    let Some(loaded) = vm.loaded_code.as_deref().filter(|l| !l.loads.is_empty()) else {
        return bytes_hex(&crate::seal::sha256(&[&code_len, code_bytes, &tmpl_len]));
    };
    // Named modules (#159) append code a parked frame names by proto index: the digest covers each source and the
    // order they were loaded in, so a continuation never binds to another module layout under a valid seal.
    let mut parts: Vec<Vec<u8>> = vec![code_len.to_vec(), code_bytes.to_vec(), tmpl_len.to_vec()];
    parts.push((loaded.sources.len() as u64).to_le_bytes().to_vec());
    for src in &loaded.sources {
        for text in [src.name.as_bytes(), src.code.as_bytes()] {
            parts.push((text.len() as u64).to_le_bytes().to_vec());
            parts.push(text.to_vec());
        }
    }
    parts.push((loaded.loads.len() as u64).to_le_bytes().to_vec());
    for load in &loaded.loads {
        parts.push(load.map_or(u64::MAX, u64::from).to_le_bytes().to_vec());
    }
    let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
    bytes_hex(&crate::seal::sha256(&refs))
}

fn has_from_async_compiled(vm: &Vm) -> bool {
    if vm.realm.std.loaded & crate::builtins::LAZY_FROM_ASYNC == 0 {
        return false;
    }
    let (ap, ck) = (vm.realm.array_proto, vm.names.constructor);
    let Some(Value::Obj(array)) = vm.heap[ap as usize].props.get(ck) else {
        return false;
    };
    let Some(fk) = vm.atoms.lookup("fromAsync") else {
        return false;
    };
    let Some(Value::Obj(callee)) = vm.heap[array as usize].props.get(fk) else {
        return false;
    };
    matches!(vm.native_data(callee), Value::Num(_))
}

/// The built-in prototypes a continuation names by slot rather than copying: every lazy group's, so a continuation that
/// touches one never duplicates it on restore. Upstream's typed arrays (all eleven), `DataView` and `crypto` are here
/// as well as the effects group's.
fn std_slots(vm: &Vm) -> [Id; STD_SLOT_COUNT] {
    let s = &vm.realm.std;
    [
        s.regexp,
        s.date,
        s.uint8,
        s.buffer,
        s.text_encoder,
        s.text_decoder,
        s.weak_map,
        s.weak_set,
        s.iterator_helper,
        s.uri_error,
        s.url,
        s.params,
        s.headers,
        s.array_buffer,
        s.typed[0],
        s.typed[1],
        s.typed[2],
        s.typed[3],
        s.typed[4],
        s.typed[5],
        s.typed[6],
        s.typed[7],
        s.typed[8],
        s.typed[9],
        s.typed[10],
        s.bigint,
        s.effect_op,
        s.continuation,
        s.shared_cell,
        s.resource_guard,
        s.delimited_scheduler,
        s.schedule_op,
        s.data_view,
        s.crypto,
    ]
}

fn std_slot_of(vm: &Vm, id: Id) -> Option<usize> {
    if id == 0 {
        return None;
    }
    std_slots(vm).iter().position(|&x| x == id)
}

fn std_slot_get(vm: &Vm, slot: usize) -> Id {
    std_slots(vm).get(slot).copied().unwrap_or(0)
}

/// The lazy group that makes each slot of `std_slots`.
fn std_slot_lazy_bit(slot: usize) -> u16 {
    use crate::builtins::*;
    match slot {
        0 => LAZY_REGEXP,
        1 => LAZY_DATE,
        2..=5 => LAZY_BYTES,
        6..=8 => LAZY_COLLECTIONS,
        9 => 16,
        10..=12 => LAZY_WEB,
        13..=24 => LAZY_TYPED,
        25 => LAZY_BIGINT,
        26..=31 => LAZY_EFFECTS,
        32 => LAZY_TYPED,
        33 => LAZY_WEB,
        _ => 0,
    }
}

fn is_handle_marker(f: &Frame) -> bool {
    f.kind == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
        && f.yield_pc != crate::vm::NO_YIELD
}

fn is_forbidden_portable_frame(kind: FrameKind) -> bool {
    kind == FrameKind::Native(
        crate::native::NativeOp::Effects,
        crate::effects::HOST_EFFECT_WAIT,
    )
}

struct ContEnc<'v> {
    vm: &'v Vm,
    natives: &'static Natives,
    protos: FxHashMap<usize, usize>,
    root_k: Id,
    root_trail: Option<&'v crate::effects::Trail>,
    /// Outer settling promises belonging to `root_k` / its root handler; encoded as clean pending placeholders so
    /// outer caller reactions (`Reaction::Program`, `Reaction::Await(main_coro)`) are never dragged into bytes.
    root_settlings: [Option<Id>; 2],
    op_name: String,
    str_map: FxHashMap<u32, usize>,
    strings: Vec<String>,
    atom_map: FxHashMap<Atom, u32>,
    atoms: Vec<String>,
    big_map: FxHashMap<Id, usize>,
    bigints: Vec<String>,
    obj_map: FxHashMap<Id, usize>,
    objs: Vec<J>,
    obj_worlds: Vec<u32>,
    work_objs: Vec<(usize, Id)>,
    trail_imgs: Vec<J>,
    work_trail_imgs: Vec<(usize, &'v Obj)>,
    cell_map: FxHashMap<u32, usize>,
    cells: Vec<J>,
    cell_worlds: Vec<u32>,
    work_cells: Vec<(usize, u32)>,
    coro_map: FxHashMap<u32, usize>,
    coros: Vec<J>,
    work_coros: Vec<(usize, u32)>,
    /// Coroutine ownership derived from serialized `Cont::asyncs` (avoiding live `vm.coroutines` races).
    coro_owners: FxHashMap<u32, Id>,
    owned_worlds: rustc_hash::FxHashSet<u32>,
}

impl<'v> ContEnc<'v> {
    fn refuse(&self, msg: impl fmt::Display) -> ContSerErr {
        ContSerErr::Type(format!(
            "Continuation for '{}' cannot be serialized: {msg}",
            self.op_name
        ))
    }

    fn range(&self, msg: impl fmt::Display) -> ContSerErr {
        ContSerErr::Range(format!(
            "Continuation for '{}' cannot be serialized: {msg}",
            self.op_name
        ))
    }

    fn is_root_settling(&self, id: Id) -> bool {
        self.root_settlings.contains(&Some(id))
    }

    fn str_ref(&mut self, s: u32) -> Result<usize, ContSerErr> {
        if let Some(&i) = self.str_map.get(&s) {
            return Ok(i);
        }
        if self.strings.len() >= MAX_CONTINUATION_AUX {
            return Err(self.range("too many strings in continuation payload."));
        }
        let i = self.strings.len();
        self.strings.push(self.vm.atoms.get(s).to_owned());
        self.str_map.insert(s, i);
        Ok(i)
    }

    fn atom_ref(&mut self, a: Atom) -> Result<u32, ContSerErr> {
        if a <= SYM_LAST {
            return Ok(a);
        }
        if let Some(&code) = self.atom_map.get(&a) {
            return Ok(code);
        }
        if self.atoms.len() >= MAX_CONTINUATION_AUX {
            return Err(self.range("too many property keys in continuation payload."));
        }
        let code = SYM_LAST + 1 + self.atoms.len() as u32;
        self.atoms.push(self.vm.atoms.text(a).to_owned());
        self.atom_map.insert(a, code);
        Ok(code)
    }

    fn big_ref(&mut self, id: Id) -> Result<usize, ContSerErr> {
        if let Some(&i) = self.big_map.get(&id) {
            return Ok(i);
        }
        if self.bigints.len() >= MAX_CONTINUATION_AUX {
            return Err(self.range("too many BigInts in continuation payload."));
        }
        // An inline BigInt (`bigint::INLINE`) is no heap id: its value is in the id itself.
        if crate::builtins::bigint::on_heap(id)
            && !matches!(
                self.vm.heap.get(id as usize).map(|o| &o.kind),
                Some(Kind::BigInt(_))
            )
        {
            return Err(self.refuse("invalid BigInt reference."));
        }
        let i = self.bigints.len();
        self.bigints.push(self.vm.big(id).to_str_radix(16));
        self.big_map.insert(id, i);
        Ok(i)
    }

    fn obj_slot(&mut self, id: Id) -> Result<ObjRefCode, ContSerErr> {
        if id != self.root_k {
            if (id as usize) < self.natives.core_heap {
                return Ok(ObjRefCode::Base(id));
            }
            if let Some(slot) = std_slot_of(self.vm, id) {
                return Ok(ObjRefCode::Std(slot));
            }
        }
        if let Some(&idx) = self.obj_map.get(&id) {
            return Ok(ObjRefCode::Local(idx));
        }
        if self.objs.len() + self.trail_imgs.len() >= MAX_CONTINUATION_RECORDS {
            return Err(self.range(format!(
                "holds more than {MAX_CONTINUATION_RECORDS} objects."
            )));
        }
        let idx = self.objs.len();
        self.objs.push(J::Null);
        self.obj_worlds.push(self.vm.obj_world(id));
        self.obj_map.insert(id, idx);
        self.work_objs.push((idx, id));
        Ok(ObjRefCode::Local(idx))
    }

    fn push_trail_img(&mut self, o: &'v Obj) -> Result<usize, ContSerErr> {
        if self.objs.len() + self.trail_imgs.len() >= MAX_CONTINUATION_RECORDS {
            return Err(self.range(format!(
                "holds more than {MAX_CONTINUATION_RECORDS} objects."
            )));
        }
        let idx = self.trail_imgs.len();
        self.trail_imgs.push(J::Null);
        self.work_trail_imgs.push((idx, o));
        Ok(idx)
    }

    fn id_ref(&mut self, id: Id) -> Result<J, ContSerErr> {
        Ok(match self.obj_slot(id)? {
            ObjRefCode::Base(b) => json!(["b", b]),
            ObjRefCode::Std(s) => json!(["s", s]),
            ObjRefCode::Local(i) => json!(i),
        })
    }

    fn opt_id_ref(&mut self, id: Option<Id>) -> Result<J, ContSerErr> {
        match id {
            None => Ok(J::Null),
            Some(id) => self.id_ref(id),
        }
    }

    fn val_ref(&mut self, v: &Value) -> Result<J, ContSerErr> {
        Ok(match *v {
            Value::Undef => J::from("u"),
            Value::Null => J::Null,
            Value::Bool(b) => J::Bool(b),
            Value::Num(n) => num(n),
            Value::Uninit => J::from("i"),
            Value::Sym(s) => J::from(format!("y{s}")),
            Value::Str(s) => J::from(format!("s{}", self.str_ref(s)?)),
            Value::Big(b) => J::from(format!("n{}", self.big_ref(b)?)),
            Value::Obj(id) => match self.obj_slot(id)? {
                ObjRefCode::Base(b) => J::from(format!("B{b}")),
                ObjRefCode::Std(s) => J::from(format!("S{s}")),
                ObjRefCode::Local(i) => J::from(format!("o{i}")),
            },
        })
    }

    fn vals_ref(&mut self, items: &[Value]) -> Result<J, ContSerErr> {
        let mut out = Vec::with_capacity(items.len());
        for v in items {
            out.push(self.val_ref(v)?);
        }
        Ok(J::Array(out))
    }

    fn slot_ref(&mut self, s: &Slot) -> Result<J, ContSerErr> {
        self.val_ref(&s.get())
    }

    fn cell_ref(&mut self, c: u32) -> Result<usize, ContSerErr> {
        if let Some(&idx) = self.cell_map.get(&c) {
            return Ok(idx);
        }
        if self.cells.len() >= MAX_CONTINUATION_AUX {
            return Err(self.range("too many closure cells in continuation payload."));
        }
        let idx = self.cells.len();
        self.cells.push(J::Null);
        self.cell_worlds.push(self.vm.cell_world(c));
        self.cell_map.insert(c, idx);
        self.work_cells.push((idx, c));
        Ok(idx)
    }

    fn coro_ref(&mut self, cid: u32) -> Result<u32, ContSerErr> {
        if let Some(&idx) = self.coro_map.get(&cid) {
            return Ok(idx as u32);
        }
        if self.coros.len() >= MAX_CONTINUATION_COROS {
            return Err(self.range("too many async coroutines in continuation payload."));
        }
        let idx = self.coros.len();
        self.coros.push(J::Null);
        self.coro_map.insert(cid, idx);
        self.work_coros.push((idx, cid));
        Ok(idx as u32)
    }

    fn proto_ref(&self, p: &Arc<crate::bytecode::FuncProto>) -> Result<usize, ContSerErr> {
        self.protos
            .get(&(Arc::as_ptr(p) as usize))
            .copied()
            .ok_or_else(|| self.refuse("a function is not from this run's program."))
    }

    fn outcome_ref(&mut self, o: &Result<Value, Value>) -> Result<J, ContSerErr> {
        Ok(match o {
            Ok(v) => json!(["ok", self.val_ref(v)?]),
            Err(e) => json!(["err", self.val_ref(e)?]),
        })
    }

    fn reaction_ref(&mut self, r: &Reaction) -> Result<J, ContSerErr> {
        Ok(match r {
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
                env,
            } => json!([
                "then",
                self.val_ref(on_ful)?,
                self.val_ref(on_rej)?,
                self.id_ref(*derived)?,
                self.opt_id_ref(*env)?
            ]),
            Reaction::Await(c) => json!(["await", self.coro_ref(*c)?]),
            Reaction::Resolve(t) => json!(["resolve", self.id_ref(*t)?]),
            Reaction::Comb { comb, index } => json!(["comb", self.id_ref(*comb)?, index]),
            Reaction::Finally {
                cleanup,
                derived,
                env,
            } => json!([
                "finally",
                self.val_ref(cleanup)?,
                self.id_ref(*derived)?,
                self.opt_id_ref(*env)?
            ]),
            Reaction::Restore {
                derived,
                outcome: o,
            } => json!(["restore", self.id_ref(*derived)?, self.outcome_ref(o)?]),
            Reaction::Program => {
                return Err(self.refuse("contains a live program-level promise reaction."));
            }
            Reaction::Cross(_) => {
                return Err(self.refuse("contains a live host-crossing promise reaction."));
            }
            Reaction::AwaitGen(g) => json!(["awaitgen", self.id_ref(*g)?]),
            Reaction::GenReturn(g) => json!(["genreturn", self.id_ref(*g)?]),
            Reaction::FromSync { made, done, close } => {
                json!([
                    "fromsync",
                    self.id_ref(*made)?,
                    done,
                    self.opt_id_ref(*close)?
                ])
            }
        })
    }

    fn job_ref(&mut self, j: &Job) -> Result<J, ContSerErr> {
        Ok(match j {
            Job::Reaction(r, o, t) => {
                json!(["r", self.reaction_ref(r)?, self.outcome_ref(o)?, thrown(t)])
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => json!([
                "t",
                self.id_ref(*promise)?,
                self.val_ref(thenable)?,
                self.val_ref(then)?,
                self.opt_id_ref(*env)?
            ]),
        })
    }

    fn map_ref(&mut self, m: &OrderedMap) -> Result<J, ContSerErr> {
        let mut entries = Vec::new();
        for (p, k, v) in m.positioned() {
            entries.push(json!([p, self.val_ref(&k)?, self.val_ref(&v)?]));
        }
        Ok(json!([m.end(), entries]))
    }

    fn frame_ref(&mut self, f: &Frame) -> Result<J, ContSerErr> {
        if is_forbidden_portable_frame(f.kind) {
            return Err(self.refuse("holds a host-effect wait frame."));
        }
        let kind = match f.kind {
            FrameKind::Normal => json!(["n"]),
            FrameKind::Native(op, sub) => json!(["x", op.code(), sub]),
            FrameKind::Async(c) => json!(["a", self.coro_ref(c)?]),
            FrameKind::Generator(g, r) => {
                let r = match r {
                    Resume::Iter => json!("i"),
                    Resume::Delegate => json!("d"),
                    Resume::Collect(a) => json!(["c", self.id_ref(a)?]),
                    Resume::Result => json!("r"),
                    Resume::Native => json!("x"),
                };
                json!(["g", self.id_ref(g)?, r])
            }
        };
        let proto = match f.kind {
            FrameKind::Native(..) => 0,
            _ => self.proto_ref(&f.func)?,
        };
        let mut upvals = Vec::with_capacity(f.upvals.len());
        for &c in f.upvals.iter() {
            upvals.push(self.cell_ref(c)?);
        }
        let yield_pc = if is_handle_marker(f) {
            self.id_ref(f.yield_pc)?
        } else {
            json!(f.yield_pc)
        };
        Ok(json!([
            proto,
            f.pc,
            f.base,
            upvals,
            f.hbase,
            self.vals_ref(&f.extra)?,
            f.argc,
            kind,
            f.is_base,
            yield_pc
        ]))
    }

    fn saved_ref(&mut self, s: &SavedFrame, is_gen: bool) -> Result<J, ContSerErr> {
        let mut cell_at = vec![false; s.stack.len()];
        let mark = |f: &Frame, start: usize, cell_at: &mut [bool]| {
            if matches!(f.kind, FrameKind::Native(..)) {
                return;
            }
            for &c in f.func.cell_slots.iter() {
                if let Some(b) = cell_at.get_mut(start + c as usize) {
                    *b = true;
                }
            }
        };
        if let Some(f) = s.frame.as_deref() {
            let start = if is_gen { f.base } else { 2 };
            mark(f, start, &mut cell_at);
        }
        for f in &s.above {
            mark(f, f.base + 2, &mut cell_at);
        }
        let frame = match &s.frame {
            Some(f) => self.frame_ref(f)?,
            None => J::Null,
        };
        let cells_len = self.vm.cells.len() as u64;
        let mut stack = Vec::with_capacity(s.stack.len());
        for (i, sl) in s.stack.iter().enumerate() {
            if cell_at[i] && sl.0 < cells_len {
                stack.push(J::from(format!("C{}", self.cell_ref(sl.0 as u32)?)));
            } else {
                stack.push(self.slot_ref(sl)?);
            }
        }
        let handlers: Vec<J> = s.handlers.iter().map(handler).collect();
        let mut out = json!([frame, stack, handlers, s.started]);
        if !s.above.is_empty()
            && let J::Array(items) = &mut out
        {
            let mut above = Vec::with_capacity(s.above.len());
            for f in &s.above {
                above.push(self.frame_ref(f)?);
            }
            items.push(J::Array(above));
            if !s.splits.is_empty() {
                items.push(json!(s.splits));
            }
        }
        Ok(out)
    }

    fn gen_state_ref(&mut self, g: &GenState) -> Result<J, ContSerErr> {
        Ok(match g {
            GenState::Done => json!(["done"]),
            GenState::Suspended(s) => json!(["susp", self.saved_ref(s, true)?]),
            GenState::Running(s) => json!(["run", self.saved_ref(s, true)?]),
        })
    }

    fn encode_obj(&mut self, o: &'v Obj, obj_id: Option<Id>) -> Result<J, ContSerErr> {
        let is_root = obj_id == Some(self.root_k);
        if let Some(id) = obj_id
            && self.is_root_settling(id)
            && matches!(o.kind, Kind::Promise(_))
        {
            // Strip outer caller reactions (e.g. `Reaction::Program` or `Reaction::Await(main_coro)`) from the
            // root async handler's settling promise; `relocate::shot` / `in_place` replaces it per shot on resume.
            let proto = self.opt_id_ref(o.proto)?;
            return Ok(json!([proto, o.flags, [], ["p", ["pending"], []]]));
        }
        let mut props = Vec::with_capacity(o.props.items.len());
        for p in &o.props.items {
            props.push(json!([
                self.atom_ref(p.key)?,
                self.val_ref(&p.value())?,
                p.flags
            ]));
        }
        let proto = self.opt_id_ref(o.proto)?;
        let kind = self.encode_kind(&o.kind, obj_id, is_root)?;
        Ok(json!([proto, o.flags, props, kind]))
    }

    fn encode_kind(
        &mut self,
        k: &'v Kind,
        obj_id: Option<Id>,
        is_root: bool,
    ) -> Result<J, ContSerErr> {
        Ok(match k {
            Kind::Ordinary => J::from("o"),
            Kind::Array(items) => json!(["a", self.vals_ref(items)?]),
            Kind::Arguments(items) => json!(["g", self.vals_ref(items)?]),
            Kind::Closure(c) => {
                let proto = self.proto_ref(&c.proto)?;
                let mut upvals = Vec::with_capacity(c.upvals.len());
                for &cell in c.upvals.iter() {
                    upvals.push(self.cell_ref(cell)?);
                }
                json!([
                    "c",
                    proto,
                    upvals,
                    self.val_ref(&c.this)?,
                    self.val_ref(&c.home)?,
                    self.val_ref(&c.fields)?
                ])
            }
            Kind::Native {
                f,
                data,
                name,
                length,
                ctor,
                ..
            } => {
                let ptr = *f as usize;
                if self.natives.host_natives.contains(&ptr) {
                    return Err(self.refuse("holds a host function, which cannot be serialized."));
                }
                let Some(&i) = self.natives.index.get(&ptr) else {
                    return Err(self.refuse("holds an unknown native function."));
                };
                json!([
                    "n",
                    i,
                    self.val_ref(data)?,
                    self.atom_ref(*name)?,
                    length,
                    ctor
                ])
            }
            Kind::Bound(b) => {
                json!([
                    "b",
                    self.val_ref(&b.0)?,
                    self.val_ref(&b.1)?,
                    self.vals_ref(&b.2)?
                ])
            }
            Kind::Error(f) => match f {
                None => json!(["e", J::Null]),
                Some(f) => json!([
                    "e",
                    [
                        f.kind.name(),
                        f.message,
                        f.offset,
                        f.host,
                        f.trace,
                        f.source
                    ]
                ]),
            },
            Kind::Promise(d) => {
                let state = match &d.state {
                    PromiseState::Pending => json!(["pending"]),
                    PromiseState::Fulfilled(v) => json!(["ok", self.val_ref(v)?]),
                    PromiseState::Rejected(e) => json!(["err", self.val_ref(e)?]),
                };
                let mut reactions = Vec::with_capacity(d.reactions.len());
                for sr in &d.reactions {
                    let rj = self.reaction_ref(&sr.reaction)?;
                    match sr.sched {
                        Some(s) => reactions.push(json!([rj, self.id_ref(s)?])),
                        None => reactions.push(rj),
                    }
                }
                json!(["p", state, reactions, call_site(&d.site), thrown(&d.thrown)])
            }
            Kind::Map(m) => json!(["m", self.map_ref(m)?]),
            Kind::Set(m) => json!(["s", self.map_ref(m)?]),
            Kind::WeakMap(m) => json!(["wm", self.map_ref(m)?]),
            Kind::WeakSet(m) => json!(["ws", self.map_ref(m)?]),
            Kind::Generator(g) => json!(["gen", self.gen_state_ref(g)?]),
            Kind::ArrayIter { target, pos, kind } => {
                json!(["ai", self.id_ref(*target)?, pos, iter_kind(*kind)])
            }
            Kind::MapIter { target, pos, kind } => {
                json!(["mi", self.id_ref(*target)?, pos, iter_kind(*kind)])
            }
            Kind::ExoticIter { target, pos, kind } => {
                json!(["xi", self.id_ref(*target)?, pos, iter_kind(*kind)])
            }
            Kind::StrIter { s, pos } => json!(["si", self.str_ref(*s)?, pos]),
            Kind::Cross(_) => {
                return Err(self.refuse("holds an active host crossing."));
            }
            Kind::ListIter { items, pos } => json!(["li", self.vals_ref(items)?, pos]),
            Kind::Namespace(_) => {
                return Err(self.refuse("holds a host namespace."));
            }
            Kind::Resolvers { promise, done } => json!(["r", self.id_ref(*promise)?, done]),
            Kind::Combinator(c) => {
                let kind = match c.kind {
                    CombKind::All => 0,
                    CombKind::AllSettled => 1,
                    CombKind::Any => 2,
                };
                json!([
                    "cb",
                    kind,
                    self.id_ref(c.promise)?,
                    self.vals_ref(&c.values)?,
                    c.remaining
                ])
            }
            Kind::RegExp(r) => json!(["re", r.source, r.flags, num(r.last_index)]),
            Kind::Date(t) => json!(["d", num(*t)]),
            Kind::Bytes(b) => json!([
                "y",
                self.id_ref(b.store)?,
                b.start,
                b.len,
                b.buffer,
                b.elem.code()
            ]),
            Kind::Storage(data) => json!(["st", bytes_hex(data)]),
            Kind::BigInt(_) => {
                return Err(self.refuse("direct BigInt object reference is not portable."));
            }
            Kind::TextDecoder(d) => {
                json!(["td", d.fatal, d.ignore_bom, bytes_hex(&d.queued), d.seen])
            }
            Kind::IterHelper(h) => {
                use crate::builtins::iterator::{HelperOp, HelperState};
                let op = match &h.op {
                    HelperOp::Wrap => json!(["wrap"]),
                    HelperOp::Map(f) => json!(["map", self.val_ref(f)?]),
                    HelperOp::Filter(f) => json!(["filter", self.val_ref(f)?]),
                    HelperOp::Take(n) => json!(["take", num(*n)]),
                    HelperOp::Drop(n) => json!(["drop", num(*n)]),
                    HelperOp::FlatMap(f, inner) => json!([
                        "flatmap",
                        self.val_ref(f)?,
                        match inner {
                            None => J::Null,
                            Some((a, b)) => json!([self.val_ref(a)?, self.val_ref(b)?]),
                        }
                    ]),
                };
                let state = match h.state {
                    HelperState::Start => 0,
                    HelperState::Suspended => 1,
                    HelperState::Running => 2,
                    HelperState::Done => 3,
                };
                json!([
                    "ih",
                    self.val_ref(&h.iter)?,
                    self.val_ref(&h.next)?,
                    op,
                    num(h.counter),
                    state,
                    self.val_ref(&h.site)?
                ])
            }
            Kind::Url(u) => json!(["url", u.url.as_str(), self.id_ref(u.params)?]),
            Kind::SearchParams(p) => json!(["sp", p.list, self.opt_id_ref(p.url)?]),
            Kind::Headers(h) => json!(["h", h.list]),
            Kind::AsyncGenerator(a) => {
                let phase = match a.phase {
                    AsyncPhase::Start => 0,
                    AsyncPhase::Yield => 1,
                    AsyncPhase::Executing => 2,
                    AsyncPhase::AwaitingReturn => 3,
                    AsyncPhase::Completed => 4,
                };
                let mut queue = Vec::with_capacity(a.queue.len());
                for r in &a.queue {
                    queue.push(json!([
                        r.kind,
                        self.val_ref(&r.value)?,
                        self.id_ref(r.promise)?
                    ]));
                }
                json!(["ag", self.gen_state_ref(&a.state)?, phase, queue])
            }
            Kind::AsyncFromSync { sync, next } => {
                json!(["afs", self.id_ref(*sync)?, self.val_ref(next)?])
            }
            Kind::Accessor(a) => json!(["acc", self.val_ref(&a.get)?, self.val_ref(&a.set)?]),
            Kind::EffectOp(op) => json!([
                "eo",
                self.atom_ref(op.name)?,
                self.atom_ref(op.key)?,
                op.named
            ]),
            Kind::EffectNamespace(ns) => json!([
                "en",
                self.atom_ref(ns.name)?,
                self.atom_ref(ns.prefix)?,
                ns.lexical
            ]),
            Kind::SharedCell(v) => json!(["sc", self.val_ref(v)?]),
            Kind::HandlerSpec(s) => {
                let mut clauses = Vec::with_capacity(s.clauses.len());
                for &(key, f) in &s.clauses {
                    clauses.push(json!([self.atom_ref(key)?, self.val_ref(&f)?]));
                }
                json!([
                    "hs",
                    clauses,
                    self.val_ref(&s.wildcard)?,
                    self.val_ref(&s.ret)?,
                    self.val_ref(&s.throw)?,
                    s.flags
                ])
            }
            Kind::Handler(h) => {
                if h.world != 0 {
                    self.owned_worlds.insert(h.world);
                }
                json!([
                    "hd",
                    self.id_ref(h.spec)?,
                    h.world,
                    h.parent,
                    self.opt_id_ref(h.saved_delimited)?,
                    self.opt_id_ref(h.async_settling)?,
                    self.opt_id_ref(h.async_inner)?,
                    h.flags
                ])
            }
            Kind::HandlerEnv(e) => {
                if e.world != 0 {
                    self.owned_worlds.insert(e.world);
                }
                json!([
                    "he",
                    self.id_ref(e.spec)?,
                    e.world,
                    self.opt_id_ref(e.parent)?,
                    self.opt_id_ref(e.async_settling)?,
                    self.opt_id_ref(e.async_inner)?,
                    e.ops_off
                ])
            }
            Kind::DelimitedScheduler(d) => {
                let mut queue = Vec::with_capacity(d.queue.len());
                for j in &d.queue {
                    queue.push(self.job_ref(j)?);
                }
                json!(["ds", queue, self.opt_id_ref(d.prev)?, d.active])
            }
            Kind::Abort(v) => json!(["ab", self.val_ref(v)?]),
            Kind::ResourceGuard(g) => json!([
                "rg",
                self.atom_ref(g.name)?,
                g.flags,
                self.val_ref(&g.on_fork)?,
                self.val_ref(&g.on_suspend)?,
                self.val_ref(&g.on_abort)?
            ]),
            Kind::Continuation(c) => {
                if c.world != 0 {
                    self.owned_worlds.insert(c.world);
                }
                if c.active != 0 {
                    self.owned_worlds.insert(c.active);
                }
                for &w in c.worlds.iter() {
                    if w != 0 {
                        self.owned_worlds.insert(w);
                    }
                }
                for &(_, w) in &c.guards {
                    if w != 0 {
                        self.owned_worlds.insert(w);
                    }
                }
                let saved = match &c.saved {
                    Some(s) => self.saved_ref(s, false)?,
                    None => J::Null,
                };
                // For the root continuation, capture-time before-images in `root_trail` are already baked into the
                // serialized objects, cells, and coroutines; preserve `used` and `shot_state` so resource-fork
                // limits and clone sharing remain intact across `toBytes()` / `fromBytes()`.
                let trail = if is_root {
                    J::Null
                } else {
                    match &c.trail {
                        None => J::Null,
                        Some(t) => {
                            let mut objs_t: Vec<(&Id, &'v Obj)> =
                                t.objs.iter().map(|(id, o)| (id, &**o)).collect();
                            objs_t.sort_by_key(|(id, _)| **id);
                            let mut images = Vec::with_capacity(objs_t.len());
                            for (id, o) in objs_t {
                                let img_idx = self.push_trail_img(o)?;
                                images.push(json!([self.id_ref(*id)?, img_idx]));
                            }
                            let mut cells_t: Vec<(&u32, &Slot)> = t.cells.iter().collect();
                            cells_t.sort_by_key(|(cid, _)| **cid);
                            let mut cell_imgs = Vec::with_capacity(cells_t.len());
                            for (cid, sl) in cells_t {
                                cell_imgs.push(json!([self.cell_ref(*cid)?, self.slot_ref(sl)?]));
                            }
                            let mut coros_t: Vec<(&u32, _)> = t.coroutines.iter().collect();
                            coros_t.sort_by_key(|(cid, _)| **cid);
                            let mut coro_imgs = Vec::with_capacity(coros_t.len());
                            for (cid, (sv, p, e)) in coros_t {
                                let svj = match sv {
                                    Some(s) => self.saved_ref(s, false)?,
                                    None => J::Null,
                                };
                                coro_imgs.push(json!([
                                    self.coro_ref(*cid)?,
                                    svj,
                                    self.opt_id_ref(*p)?,
                                    self.opt_id_ref(*e)?
                                ]));
                            }
                            json!([images, cell_imgs, t.armed, coro_imgs])
                        }
                    }
                };
                let shot_state = self.id_ref(c.shot_state)?;
                let mut asyncs = Vec::with_capacity(c.asyncs.len());
                for &(cid, pid) in &c.asyncs {
                    if let Some(owner_id) = obj_id {
                        self.coro_owners.entry(cid).or_insert(owner_id);
                    }
                    asyncs.push(json!([self.coro_ref(cid)?, self.id_ref(pid)?]));
                }
                let mut guards = Vec::with_capacity(c.guards.len());
                for &(gid, w) in &c.guards {
                    guards.push(json!([self.id_ref(gid)?, w]));
                }
                json!([
                    "k",
                    saved,
                    self.id_ref(c.handler)?,
                    c.world,
                    c.worlds.to_vec(),
                    c.active,
                    self.atom_ref(c.op)?,
                    c.used,
                    c.flags,
                    trail,
                    shot_state,
                    asyncs,
                    guards,
                    self.opt_id_ref(c.saved_delimited)?,
                    self.opt_id_ref(c.async_settling)?,
                    self.opt_id_ref(c.async_inner)?
                ])
            }
        })
    }
}

enum ObjRefCode {
    Base(Id),
    Std(usize),
    Local(usize),
}

/// Serializes guest continuation `root_k` (including its capture-time trail view, worlds, closures, async coroutines,
/// and guards) into an authenticated, encrypted continuation envelope sealed with `vm.host.continuation_key`.
pub(crate) fn serialize_continuation(vm: &Vm, root_k: Id) -> Result<Vec<u8>, ContSerErr> {
    let (op_name, root_trail, root_settlings) = match vm.heap.get(root_k as usize).map(|o| &o.kind)
    {
        Some(Kind::Continuation(c)) => {
            let op_name = vm.atoms.text(c.op).to_owned();
            let Some(saved) = c.saved.as_deref() else {
                return Err(ContSerErr::Type(format!(
                    "Cannot serialize consumed continuation for '{op_name}'."
                )));
            };
            let frames = saved.frame.iter().count() + saved.above.len();
            if frames == 0 || frames > 3 * crate::vm::MAX_DEPTH {
                return Err(ContSerErr::Range(format!(
                    "Continuation for '{op_name}' has {frames} frames, which cannot be restored."
                )));
            }
            let h_settling = c
                .trail
                .as_deref()
                .and_then(|t| t.objs.get(&c.handler).map(|o| &**o))
                .or_else(|| vm.heap.get(c.handler as usize))
                .and_then(|o| match &o.kind {
                    Kind::Handler(h) => h.async_settling,
                    _ => None,
                });
            (op_name, c.trail.as_deref(), [c.async_settling, h_settling])
        }
        _ => {
            return Err(ContSerErr::Type(
                "Fx.serialize expects a Continuation.".into(),
            ));
        }
    };

    let mut enc = ContEnc {
        vm,
        natives: natives(),
        protos: vm
            .protos
            .iter()
            .enumerate()
            .map(|(i, p)| (Arc::as_ptr(p) as usize, i))
            .collect(),
        root_k,
        root_trail,
        root_settlings,
        op_name,
        str_map: FxHashMap::default(),
        strings: Vec::new(),
        atom_map: FxHashMap::default(),
        atoms: Vec::new(),
        big_map: FxHashMap::default(),
        bigints: Vec::new(),
        obj_map: FxHashMap::default(),
        objs: Vec::new(),
        obj_worlds: Vec::new(),
        work_objs: Vec::new(),
        trail_imgs: Vec::new(),
        work_trail_imgs: Vec::new(),
        cell_map: FxHashMap::default(),
        cells: Vec::new(),
        cell_worlds: Vec::new(),
        work_cells: Vec::new(),
        coro_map: FxHashMap::default(),
        coros: Vec::new(),
        work_coros: Vec::new(),
        coro_owners: FxHashMap::default(),
        owned_worlds: rustc_hash::FxHashSet::default(),
    };

    let root_idx = match enc.obj_slot(root_k)? {
        ObjRefCode::Local(i) => i,
        _ => return Err(enc.refuse("root is not a continuation object.")),
    };

    let mut coro_cids: Vec<(usize, u32)> = Vec::new();
    while !enc.work_objs.is_empty()
        || !enc.work_trail_imgs.is_empty()
        || !enc.work_cells.is_empty()
        || !enc.work_coros.is_empty()
    {
        while let Some((idx, id)) = enc.work_objs.pop() {
            let is_root = id == root_k;
            let obj = if is_root {
                &vm.heap[id as usize]
            } else {
                enc.root_trail
                    .and_then(|t| t.objs.get(&id).map(|o| &**o))
                    .unwrap_or(&vm.heap[id as usize])
            };
            enc.objs[idx] = enc.encode_obj(obj, Some(id))?;
        }
        while let Some((idx, o)) = enc.work_trail_imgs.pop() {
            enc.trail_imgs[idx] = enc.encode_obj(o, None)?;
        }
        while let Some((idx, cell_id)) = enc.work_cells.pop() {
            let sl = enc
                .root_trail
                .and_then(|t| t.cells.get(&cell_id))
                .copied()
                .unwrap_or(vm.cells[cell_id as usize]);
            enc.cells[idx] = enc.slot_ref(&sl)?;
        }
        while let Some((idx, cid)) = enc.work_coros.pop() {
            coro_cids.push((idx, cid));
            let co = &vm.coroutines[cid as usize];
            let (sv_ref, prom, env) = match enc.root_trail.and_then(|t| t.coroutines.get(&cid)) {
                Some((sv, p, e)) => (sv.as_deref(), *p, *e),
                None => (co.saved.as_deref(), co.promise, co.handler_env),
            };
            let sv_json = match sv_ref {
                Some(s) => enc.saved_ref(s, false)?,
                None => J::Null,
            };
            enc.coros[idx] = json!([
                sv_json,
                enc.opt_id_ref(prom)?,
                J::Null,
                enc.opt_id_ref(env)?
            ]);
        }
    }

    // Resolve coroutine owners deterministically after the entire object graph is known (from serialized `Cont::asyncs`).
    for (idx, cid) in coro_cids {
        if let Some(&owner_id) = enc.coro_owners.get(&cid)
            && let Some(owner_j) = enc.obj_map.get(&owner_id).map(|&oi| json!(oi))
            && let J::Array(items) = &mut enc.coros[idx]
        {
            items[2] = owner_j;
        }
    }

    if enc.owned_worlds.len() > MAX_CONTINUATION_WORLDS {
        return Err(enc.range(format!("holds more than {MAX_CONTINUATION_WORLDS} worlds.")));
    }

    // Build topologically sorted world table for `owned_worlds` (parents before children; outside parents become 0).
    let mut world_entries: Vec<[u32; 2]> = Vec::new();
    let mut visited = rustc_hash::FxHashSet::default();
    let mut sorted_owned: Vec<u32> = enc.owned_worlds.iter().copied().collect();
    sorted_owned.sort_unstable();
    let parent_of = |w: u32| -> u32 {
        vm.heap
            .worlds
            .as_deref()
            .and_then(|wt| wt.parent.get(w as usize).copied())
            .filter(|&p| p != crate::worlds::FREE_WORLD && enc.owned_worlds.contains(&p))
            .unwrap_or(0)
    };
    for &start in &sorted_owned {
        if visited.contains(&start) {
            continue;
        }
        let mut chain = Vec::new();
        let mut cur = start;
        let mut guard = 0usize;
        while cur != 0 && !visited.contains(&cur) {
            guard += 1;
            if guard > MAX_CONTINUATION_WORLDS {
                return Err(enc.refuse("world ancestry has a cycle."));
            }
            chain.push(cur);
            cur = parent_of(cur);
        }
        for &w in chain.iter().rev() {
            if visited.insert(w) {
                world_entries.push([w, parent_of(w)]);
            }
        }
    }

    let tagged_objs: Vec<J> = enc
        .objs
        .into_iter()
        .zip(enc.obj_worlds)
        .map(|(o, w)| json!([if enc.owned_worlds.contains(&w) { w } else { 0 }, o]))
        .collect();
    let tagged_cells: Vec<J> = enc
        .cells
        .into_iter()
        .zip(enc.cell_worlds)
        .map(|(c, w)| json!([if enc.owned_worlds.contains(&w) { w } else { 0 }, c]))
        .collect();

    let payload = json!({
        "format": crate::seal::GUEST_CONTINUATION_DOMAIN,
        "version": CONTINUATION_VERSION,
        "build": build_id(),
        "program": vm_program_digest(vm),
        "code": vm.protos.len(),
        "hasFromAsync": has_from_async_compiled(vm),
        "loaded": vm.realm.std.loaded,
        "strings": enc.strings,
        "atoms": enc.atoms,
        "bigints": enc.bigints,
        "worlds": world_entries,
        "cells": tagged_cells,
        "coroutines": enc.coros,
        "objs": tagged_objs,
        "trailImgs": enc.trail_imgs,
        "root": root_idx,
    });
    let json_bytes = serde_json::to_vec(&payload)
        .map_err(|e| ContSerErr::Type(format!("Continuation encoding failed: {e}")))?;
    if json_bytes.len() > MAX_CONTINUATION_BYTES {
        return Err(ContSerErr::Range(format!(
            "Continuation for '{}' serializes to {} bytes; at most {MAX_CONTINUATION_BYTES} can be restored.",
            enc.op_name,
            json_bytes.len()
        )));
    }
    crate::seal::seal(
        &vm.host.continuation_key,
        crate::seal::GUEST_CONTINUATION_DOMAIN,
        &json_bytes,
    )
    .map_err(|e| ContSerErr::Type(format!("Continuation sealing failed: {e}")))
}

/// Maps local references in a decoded continuation payload into receiver VM arena indices.
struct ContDec<'a> {
    natives: &'static Natives,
    protos: &'a [Arc<crate::bytecode::FuncProto>],
    /// Extra `(code_len, captures_len)` metadata for `Array.fromAsync` protos during Phase 1 staging before commit.
    extra_protos: &'a [(usize, usize)],
    native_proto: &'a Arc<crate::bytecode::FuncProto>,
    str_ids: &'a [u32],
    atom_ids: &'a [Atom],
    big_vals: &'a [Value],
    obj_ids: &'a [Id],
    trail_img_jsons: &'a [J],
    cell_ids: &'a [u32],
    coro_ids: &'a [u32],
    world_map: &'a FxHashMap<u32, u32>,
    caller_world: u32,
    std_ids: [Id; STD_SLOT_COUNT],
    used_std_bits: std::cell::Cell<u16>,
    /// The resuming run's loaded module sources: what a saved error, call site or trace may name.
    sources: Vec<Arc<crate::bytecode::ModuleSource>>,
}

impl ContDec<'_> {
    fn source_id(&self, j: Option<&J>) -> R<u32> {
        match j {
            None | Some(J::Null) => Ok(0),
            Some(j) => {
                let id = u32_(j)?;
                if id as usize > self.sources.len() {
                    return Err(invalid("a module source index is out of range."));
                }
                Ok(id)
            }
        }
    }

    fn call_site(&self, j: Option<&J>) -> R<Option<crate::bytecode::CallSite>> {
        match j {
            None | Some(J::Null) => Ok(None),
            Some(j @ J::Number(_)) => Ok(Some(crate::bytecode::CallSite::new(u32_(j)?, 0))),
            Some(j @ J::Array(_)) => Ok(Some(crate::bytecode::CallSite::new(
                u32_(at(j, 0)?)?,
                self.source_id(Some(at(j, 1)?))?,
            ))),
            _ => Err(invalid("a call site is malformed.")),
        }
    }

    fn thrown_from(&self, j: Option<&J>) -> R<Option<Box<crate::object::Thrown>>> {
        match j {
            None | Some(J::Null) => Ok(None),
            Some(j) => Ok(Some(Box::new(crate::object::Thrown {
                offset: opt_u32(at(j, 0)?)?,
                source: self.source_id(j.get(2))?,
                trace: trace_from(j.get(1), &self.sources)?,
            }))),
        }
    }

    fn proto_meta(&self, idx: usize) -> R<(usize, usize)> {
        if let Some(p) = self.protos.get(idx) {
            return Ok((p.code.len(), p.captures.len()));
        }
        let extra = idx.saturating_sub(self.protos.len());
        self.extra_protos
            .get(extra)
            .copied()
            .ok_or_else(|| invalid("a function is not in the program."))
    }

    fn proto_arc(&self, idx: usize) -> Arc<crate::bytecode::FuncProto> {
        self.protos
            .get(idx)
            .cloned()
            .unwrap_or_else(|| self.native_proto.clone())
    }

    fn id(&self, j: &J) -> R<Id> {
        match j {
            J::Number(_) => {
                let idx = usize_(j)?;
                self.obj_ids
                    .get(idx)
                    .copied()
                    .ok_or_else(|| invalid("a continuation object id is out of range."))
            }
            J::Array(a) => match a.first().and_then(J::as_str) {
                Some("b") => {
                    let b = u32_(at(j, 1)?)?;
                    if (b as usize) >= self.natives.core_heap {
                        return Err(invalid("a core built-in id is out of range."));
                    }
                    Ok(b)
                }
                Some("s") => {
                    let slot = usize_(at(j, 1)?)?;
                    let id = self
                        .std_ids
                        .get(slot)
                        .copied()
                        .ok_or_else(|| invalid("a built-in prototype slot is out of range."))?;
                    if id == 0 {
                        return Err(invalid("a built-in prototype slot is unavailable."));
                    }
                    self.used_std_bits
                        .set(self.used_std_bits.get() | std_slot_lazy_bit(slot));
                    Ok(id)
                }
                _ => Err(invalid("a continuation object reference is malformed.")),
            },
            _ => Err(invalid("a continuation object reference is malformed.")),
        }
    }

    fn opt_id(&self, j: &J) -> R<Option<Id>> {
        match j {
            J::Null => Ok(None),
            other => self.id(other).map(Some),
        }
    }

    fn atom(&self, j: &J) -> R<Atom> {
        let code = u32_(j)?;
        if code <= SYM_LAST {
            return Ok(code);
        }
        let idx = (code - SYM_LAST - 1) as usize;
        self.atom_ids
            .get(idx)
            .copied()
            .ok_or_else(|| invalid("a continuation atom reference is out of range."))
    }

    fn str_id(&self, j: &J) -> R<u32> {
        let idx = usize_(j)?;
        self.str_ids
            .get(idx)
            .copied()
            .ok_or_else(|| invalid("a continuation string reference is out of range."))
    }

    fn cell_id(&self, j: &J) -> R<u32> {
        let idx = usize_(j)?;
        self.cell_ids
            .get(idx)
            .copied()
            .ok_or_else(|| invalid("a continuation cell reference is out of range."))
    }

    fn coro_id(&self, j: &J) -> R<u32> {
        let idx = usize_(j)?;
        self.coro_ids
            .get(idx)
            .copied()
            .ok_or_else(|| invalid("a continuation coroutine reference is out of range."))
    }

    fn val(&self, j: &J) -> R<Value> {
        let parse_u32 = |s: &str| -> R<u32> {
            s[1..]
                .parse::<u32>()
                .map_err(|_| invalid("a continuation value reference is malformed."))
        };
        Ok(match j {
            J::Null => Value::Null,
            J::Bool(b) => Value::Bool(*b),
            J::Number(_) => Value::Num(unnum(j)?),
            J::String(s) => match s.as_str() {
                "u" => Value::Undef,
                "i" => Value::Uninit,
                "NaN" | "Inf" | "-Inf" | "-0" => Value::Num(unnum(j)?),
                t if t.starts_with('s') => {
                    let i = parse_u32(t)? as usize;
                    let sid = *self.str_ids.get(i).ok_or_else(|| {
                        invalid("a continuation string reference is out of range.")
                    })?;
                    Value::Str(sid)
                }
                t if t.starts_with('o') => {
                    let i = parse_u32(t)? as usize;
                    let oid = *self.obj_ids.get(i).ok_or_else(|| {
                        invalid("a continuation object reference is out of range.")
                    })?;
                    Value::Obj(oid)
                }
                t if t.starts_with('B') => {
                    let b = parse_u32(t)?;
                    if (b as usize) >= self.natives.core_heap {
                        return Err(invalid("a core built-in reference is out of range."));
                    }
                    Value::Obj(b)
                }
                t if t.starts_with('S') => {
                    let slot = parse_u32(t)? as usize;
                    let id = self
                        .std_ids
                        .get(slot)
                        .copied()
                        .ok_or_else(|| invalid("a built-in prototype slot is out of range."))?;
                    if id == 0 {
                        return Err(invalid("a built-in prototype slot is unavailable."));
                    }
                    self.used_std_bits
                        .set(self.used_std_bits.get() | std_slot_lazy_bit(slot));
                    Value::Obj(id)
                }
                t if t.starts_with('n') => {
                    let i = parse_u32(t)? as usize;
                    *self.big_vals.get(i).ok_or_else(|| {
                        invalid("a continuation BigInt reference is out of range.")
                    })?
                }
                t if t.starts_with('y') => {
                    let a = parse_u32(t)?;
                    if a > SYM_LAST {
                        return Err(invalid("a symbol is unknown."));
                    }
                    Value::Sym(a)
                }
                _ => return Err(invalid("a continuation value is malformed.")),
            },
            _ => return Err(invalid("a continuation value is malformed.")),
        })
    }

    fn vals(&self, j: &J) -> R<Vec<Value>> {
        j.as_array()
            .ok_or_else(|| invalid("a value list is not a list."))?
            .iter()
            .map(|v| self.val(v))
            .collect()
    }

    fn slot(&self, j: &J) -> R<Slot> {
        if let Some(rest) = j.as_str().and_then(|s| s.strip_prefix('C')) {
            let idx = rest
                .parse::<usize>()
                .map_err(|_| invalid("a continuation cell slot reference is malformed."))?;
            let cid = *self
                .cell_ids
                .get(idx)
                .ok_or_else(|| invalid("a continuation cell slot reference is out of range."))?;
            return Ok(Slot(cid as u64));
        }
        Ok(Slot::pack(self.val(j)?))
    }

    fn slots(&self, j: &J) -> R<Vec<Slot>> {
        j.as_array()
            .ok_or_else(|| invalid("a stack is not a list."))?
            .iter()
            .map(|v| self.slot(v))
            .collect()
    }

    fn outcome(&self, j: &J) -> R<Result<Value, Value>> {
        let v = self.val(at(j, 1)?)?;
        match at(j, 0)?.as_str() {
            Some("ok") => Ok(Ok(v)),
            Some("err") => Ok(Err(v)),
            _ => Err(invalid("an outcome is malformed.")),
        }
    }

    fn reaction(&self, j: &J) -> R<Reaction> {
        let tag = at(j, 0)?.as_str().unwrap_or("");
        Ok(match tag {
            "then" => Reaction::Then {
                on_ful: self.val(at(j, 1)?)?,
                on_rej: self.val(at(j, 2)?)?,
                derived: self.id(at(j, 3)?)?,
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            "await" => Reaction::Await(self.coro_id(at(j, 1)?)?),
            "resolve" => Reaction::Resolve(self.id(at(j, 1)?)?),
            "comb" => Reaction::Comb {
                comb: self.id(at(j, 1)?)?,
                index: u32_(at(j, 2)?)?,
            },
            "finally" => Reaction::Finally {
                cleanup: self.val(at(j, 1)?)?,
                derived: self.id(at(j, 2)?)?,
                env: match j.get(3) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            "restore" => Reaction::Restore {
                derived: self.id(at(j, 1)?)?,
                outcome: self.outcome(at(j, 2)?)?,
            },
            "awaitgen" => Reaction::AwaitGen(self.id(at(j, 1)?)?),
            "genreturn" => Reaction::GenReturn(self.id(at(j, 1)?)?),
            "fromsync" => Reaction::FromSync {
                made: self.id(at(j, 1)?)?,
                done: boolean(at(j, 2)?)?,
                close: self.opt_id(at(j, 3)?)?,
            },
            _ => return Err(invalid(format!("forbidden or unknown reaction {tag}."))),
        })
    }

    fn job(&self, j: &J) -> R<Job> {
        Ok(match at(j, 0)?.as_str() {
            Some("r") => Job::Reaction(
                self.reaction(at(j, 1)?)?,
                self.outcome(at(j, 2)?)?,
                self.thrown_from(j.get(3))?,
            ),
            Some("t") => Job::Thenable {
                promise: self.id(at(j, 1)?)?,
                thenable: self.val(at(j, 2)?)?,
                then: self.val(at(j, 3)?)?,
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            _ => return Err(invalid("a job is unknown.")),
        })
    }

    fn map(&self, vm: Option<&mut Vm>, j: &J) -> R<OrderedMap> {
        let end = uint(at(j, 0)?)?;
        let raw = at(j, 1)?
            .as_array()
            .ok_or_else(|| invalid("map entries are not a list."))?;
        match vm {
            None => {
                let mut last: Option<u64> = None;
                for e in raw {
                    let pos = uint(at(e, 0)?)?;
                    if pos >= end || last.is_some_and(|l| pos <= l) {
                        return Err(invalid("map positions are malformed."));
                    }
                    last = Some(pos);
                    let _ = self.val(at(e, 1)?)?;
                    let _ = self.val(at(e, 2)?)?;
                }
                Ok(OrderedMap::default())
            }
            Some(vm) => {
                let mut entries = Vec::with_capacity(raw.len());
                let mut keys = Vec::with_capacity(raw.len());
                for e in raw {
                    let k = self.val(at(e, 1)?)?;
                    let v = self.val(at(e, 2)?)?;
                    let key = vm.map_key(&k);
                    keys.push(key);
                    entries.push((uint(at(e, 0)?)?, vm.map_entry_key(key, k), v));
                }
                OrderedMap::restore(end, entries, keys)
                    .ok_or_else(|| invalid("map positions are malformed."))
            }
        }
    }

    fn frame(&self, j: &J) -> R<Box<Frame>> {
        let kind_j = at(j, 7)?;
        let native = at(kind_j, 0)?.as_str() == Some("x");
        let proto = usize_(at(j, 0)?)?;
        let (code_len, captures_len) = if native {
            (self.native_proto.code.len(), 0)
        } else {
            self.proto_meta(proto)?
        };
        let func = if native {
            self.native_proto.clone()
        } else {
            self.proto_arc(proto)
        };
        let pc = usize_(at(j, 1)?)?;
        if pc >= code_len {
            return Err(invalid(format!("a frame's pc {pc} is out of range.")));
        }
        let kind = match at(kind_j, 0)?.as_str() {
            Some("n") => FrameKind::Normal,
            Some("x") => {
                let code = u32_(at(kind_j, 1)?)?;
                let op = u16::try_from(code)
                    .ok()
                    .and_then(crate::native::NativeOp::from_code)
                    .ok_or_else(|| invalid("a native frame's step is unknown."))?;
                let sub = match kind_j.get(2) {
                    Some(s) => u16::try_from(u32_(s)?)
                        .map_err(|_| invalid("a native frame's step is unknown."))?,
                    None => 0,
                };
                let fk = FrameKind::Native(op, sub);
                if is_forbidden_portable_frame(fk) {
                    return Err(invalid(
                        "a host-effect wait frame is forbidden in a continuation.",
                    ));
                }
                fk
            }
            Some("a") => FrameKind::Async(self.coro_id(at(kind_j, 1)?)?),
            Some("g") => {
                let g = self.id(at(kind_j, 1)?)?;
                let r = at(kind_j, 2)?;
                let r = match r {
                    J::String(s) if s == "i" => Resume::Iter,
                    J::String(s) if s == "d" => Resume::Delegate,
                    J::String(s) if s == "r" => Resume::Result,
                    J::String(s) if s == "x" => Resume::Native,
                    J::Array(_) => Resume::Collect(self.id(at(r, 1)?)?),
                    _ => return Err(invalid("a generator frame's resume is unknown.")),
                };
                FrameKind::Generator(g, r)
            }
            _ => return Err(invalid("a frame's mode is unknown.")),
        };
        let upvals: Vec<u32> = at(j, 3)?
            .as_array()
            .ok_or_else(|| invalid("a frame's upvalues are not a list."))?
            .iter()
            .map(|c| self.cell_id(c))
            .collect::<R<_>>()?;
        if !native && upvals.len() != captures_len {
            return Err(invalid(
                "a frame's upvalues do not match its function's captures.",
            ));
        }
        let yield_pc_j = at(j, 9)?;
        let yield_pc = if kind
            == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
            && yield_pc_j.as_u64() != Some(crate::vm::NO_YIELD as u64)
        {
            self.id(yield_pc_j)?
        } else {
            u32_(yield_pc_j)?
        };
        Ok(Box::new(Frame {
            func,
            pc,
            base: usize_(at(j, 2)?)?,
            upvals: upvals.into(),
            hbase: u32_(at(j, 4)?)?,
            extra: self.vals(at(j, 5)?)?.into(),
            argc: u32_(at(j, 6)?)?,
            kind,
            is_base: boolean(at(j, 8)?)?,
            yield_pc,
            depth: 0,
        }))
    }

    fn saved(&self, j: &J) -> R<Box<SavedFrame>> {
        let frame = match at(j, 0)? {
            J::Null => None,
            f => Some(self.frame(f)?),
        };
        let above = match j.get(4) {
            Some(list) => list
                .as_array()
                .ok_or_else(|| invalid("saved frames are not a list."))?
                .iter()
                .map(|f| self.frame(f))
                .collect::<R<Vec<Box<Frame>>>>()?,
            None => Vec::new(),
        };
        let splits = match j.get(5) {
            Some(list) => list
                .as_array()
                .ok_or_else(|| invalid("saved frame splits are not a list."))?
                .iter()
                .map(|p| Ok((u32_(at(p, 0)?)?, u32_(at(p, 1)?)?)))
                .collect::<R<Vec<(u32, u32)>>>()?,
            None => Vec::new(),
        };
        let handlers = at(j, 2)?
            .as_array()
            .ok_or_else(|| invalid("handlers are not a list."))?
            .iter()
            .map(|h| {
                Ok(Handler {
                    pc: u32_(at(h, 0)?)?,
                    sp: u32_(at(h, 1)?)?,
                })
            })
            .collect::<R<Vec<Handler>>>()?;
        let stack = self.slots(at(j, 1)?)?;
        for f in &above {
            if f.base > stack.len() || f.hbase as usize > handlers.len() {
                return Err(invalid(
                    "a saved frame's stack or handler base is out of range.",
                ));
            }
        }
        let saved = Box::new(SavedFrame {
            frame,
            stack,
            handlers,
            started: boolean(at(j, 3)?)?,
            above,
            splits,
        });
        check_splits(&saved)?;
        Ok(saved)
    }

    fn gen_state(&self, j: &J) -> R<GenState> {
        Ok(match at(j, 0)?.as_str() {
            Some("done") => GenState::Done,
            Some("susp") => GenState::Suspended(self.saved(at(j, 1)?)?),
            Some("run") => GenState::Running(self.saved(at(j, 1)?)?),
            _ => return Err(invalid("a generator state is unknown.")),
        })
    }

    fn map_world(&self, w: u32) -> R<u32> {
        if w == 0 {
            return Ok(0);
        }
        self.world_map
            .get(&w)
            .copied()
            .ok_or_else(|| invalid("a continuation world id is unknown."))
    }

    fn obj(
        &self,
        vm: Option<&mut Vm>,
        j: &J,
        is_root: bool,
        decoded_imgs: Option<&[Obj]>,
    ) -> R<Obj> {
        let proto = self.opt_id(at(j, 0)?)?;
        let flags = u32_(at(j, 1)?)? as u8;
        let mut items = Vec::new();
        for p in at(j, 2)?
            .as_array()
            .ok_or_else(|| invalid("object properties are not a list."))?
        {
            items.push(Prop::new(
                self.atom(at(p, 0)?)?,
                self.val(at(p, 1)?)?,
                u32_(at(p, 2)?)? as u8,
            ));
        }
        let kind = self.kind(vm, at(j, 3)?, is_root, decoded_imgs)?;
        Ok(Obj {
            props: Props::from_items(items),
            proto,
            kind,
            flags,
            // Not on the wire: a decoded object may be in any container (#209), so it is walked.
            contained: true,
            visit: 0,
        })
    }

    fn kind(
        &self,
        vm: Option<&mut Vm>,
        j: &J,
        is_root: bool,
        decoded_imgs: Option<&[Obj]>,
    ) -> R<Kind> {
        if j.as_str() == Some("o") {
            return Ok(Kind::Ordinary);
        }
        let f = |i: usize| at(j, i);
        let tag = f(0)?.as_str().unwrap_or("");
        Ok(match tag {
            "a" => Kind::Array(self.vals(f(1)?)?),
            "g" => Kind::Arguments(self.vals(f(1)?)?),
            "c" => {
                let p = usize_(f(1)?)?;
                let (_, captures_len) = self.proto_meta(p)?;
                let upvals: Vec<u32> = f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("upvalues are not a list."))?
                    .iter()
                    .map(|c| self.cell_id(c))
                    .collect::<R<_>>()?;
                if upvals.len() != captures_len {
                    return Err(invalid("a closure's cells do not match its captures."));
                }
                Kind::Closure(Box::new(Closure {
                    proto: self.proto_arc(p),
                    upvals: upvals.into(),
                    this: self.val(f(3)?)?,
                    home: self.val(f(4)?)?,
                    fields: self.val(f(5)?)?,
                }))
            }
            "n" => {
                let i = usize_(f(1)?)?;
                let native = *self
                    .natives
                    .list
                    .get(i)
                    .ok_or_else(|| invalid("a native function is not in this build."))?;
                if self.natives.host_natives.contains(&(native as usize)) {
                    return Err(invalid(
                        "a host native function is forbidden in a continuation.",
                    ));
                }
                Kind::Native {
                    f: native,
                    data: self.val(f(2)?)?,
                    name: self.atom(f(3)?)?,
                    length: u32_(f(4)?)? as u8,
                    ctor: boolean(f(5)?)?,
                    fast: crate::builtins::string::fast_math_of(native),
                }
            }
            "b" => Kind::Bound(Box::new((
                self.val(f(1)?)?,
                self.val(f(2)?)?,
                self.vals(f(3)?)?,
            ))),
            "e" => Kind::Error(match f(1)? {
                J::Null => None,
                e => Some(Box::new(crate::object::Failure {
                    kind: kind_named(&string(at(e, 0)?)?)?,
                    message: string(at(e, 1)?)?,
                    offset: opt_u32(at(e, 2)?)?,
                    source: self.source_id(e.get(5))?,
                    site: Default::default(),
                    host: e.get(3).and_then(J::as_bool).unwrap_or(false),
                    trace: trace_from(e.get(4), &self.sources)?,
                })),
            }),
            "p" => {
                let st = f(1)?;
                let state = match at(st, 0)?.as_str() {
                    Some("pending") => PromiseState::Pending,
                    Some("ok") => PromiseState::Fulfilled(self.val(at(st, 1)?)?),
                    Some("err") => PromiseState::Rejected(self.val(at(st, 1)?)?),
                    _ => return Err(invalid("a promise's state is unknown.")),
                };
                let mut reactions = Vec::new();
                for r in f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("promise reactions are not a list."))?
                {
                    let sr = if r
                        .as_array()
                        .and_then(|a| a.first())
                        .is_some_and(J::is_array)
                    {
                        crate::vm::ScheduledReaction {
                            reaction: self.reaction(at(r, 0)?)?,
                            sched: Some(self.id(at(r, 1)?)?),
                        }
                    } else {
                        crate::vm::ScheduledReaction {
                            reaction: self.reaction(r)?,
                            sched: None,
                        }
                    };
                    reactions.push(sr);
                }
                Kind::Promise(Box::new(PromiseData {
                    state,
                    reactions,
                    site: self.call_site(f(3).ok())?,
                    thrown: self.thrown_from(f(4).ok())?,
                }))
            }
            "m" => Kind::Map(Box::new(self.map(vm, f(1)?)?)),
            "s" => Kind::Set(Box::new(self.map(vm, f(1)?)?)),
            "wm" => Kind::WeakMap(Box::new(self.map(vm, f(1)?)?)),
            "ws" => Kind::WeakSet(Box::new(self.map(vm, f(1)?)?)),
            "gen" => Kind::Generator(self.gen_state(f(1)?)?),
            "ai" => Kind::ArrayIter {
                target: self.id(f(1)?)?,
                pos: u32_(f(2)?)?,
                kind: Dec::iter_kind(f(3)?)?,
            },
            "mi" => Kind::MapIter {
                target: self.id(f(1)?)?,
                pos: uint(f(2)?)?,
                kind: Dec::iter_kind(f(3)?)?,
            },
            "xi" => Kind::ExoticIter {
                target: self.id(f(1)?)?,
                pos: u32_(f(2)?)?,
                kind: Dec::iter_kind(f(3)?)?,
            },
            "si" => Kind::StrIter {
                s: self.str_id(f(1)?)?,
                pos: u32_(f(2)?)?,
            },
            "li" => Kind::ListIter {
                items: self.vals(f(1)?)?.into(),
                pos: u32_(f(2)?)?,
            },
            "r" => Kind::Resolvers {
                promise: self.id(f(1)?)?,
                done: boolean(f(2)?)?,
            },
            "cb" => Kind::Combinator(Box::new(Combinator {
                kind: match uint(f(1)?)? {
                    0 => CombKind::All,
                    1 => CombKind::AllSettled,
                    _ => CombKind::Any,
                },
                promise: self.id(f(2)?)?,
                values: self.vals(f(3)?)?,
                remaining: usize_(f(4)?)?,
            })),
            "re" => {
                let source = string(f(1)?)?;
                let flags = string(f(2)?)?;
                let (regex, flags) = crate::builtins::regexp::compile(&source, &flags)
                    .map_err(|_| invalid("a regular expression does not compile."))?;
                Kind::RegExp(Box::new(crate::builtins::regexp::RegExpData {
                    source,
                    flags,
                    regex,
                    last_index: unnum(f(3)?)?,
                }))
            }
            "d" => Kind::Date(unnum(f(1)?)?),
            "y" => Kind::Bytes(Box::new(crate::builtins::bytes::Bytes {
                store: self.id(f(1)?)?,
                start: usize_(f(2)?)?,
                len: usize_(f(3)?)?,
                buffer: boolean(f(4)?)?,
                elem: crate::builtins::bytes::Elem::from_code(uint(f(5)?)?)
                    .ok_or_else(|| invalid("a typed array's kind is unknown."))?,
            })),
            "st" => Kind::Storage(hex_bytes(&string(f(1)?)?)?),
            "td" => Kind::TextDecoder(Box::new(crate::builtins::bytes::Decoder {
                fatal: boolean(f(1)?)?,
                ignore_bom: boolean(f(2)?)?,
                queued: hex_bytes(&string(f(3)?)?)?,
                seen: boolean(f(4)?)?,
            })),
            "ih" => {
                use crate::builtins::iterator::{Helper, HelperOp, HelperState};
                let op = f(3)?;
                let op = match at(op, 0)?.as_str() {
                    Some("wrap") => HelperOp::Wrap,
                    Some("map") => HelperOp::Map(self.val(at(op, 1)?)?),
                    Some("filter") => HelperOp::Filter(self.val(at(op, 1)?)?),
                    Some("take") => HelperOp::Take(unnum(at(op, 1)?)?),
                    Some("drop") => HelperOp::Drop(unnum(at(op, 1)?)?),
                    Some("flatmap") => HelperOp::FlatMap(
                        self.val(at(op, 1)?)?,
                        match at(op, 2)? {
                            J::Null => None,
                            p => Some((self.val(at(p, 0)?)?, self.val(at(p, 1)?)?)),
                        },
                    ),
                    _ => return Err(invalid("an iterator helper is unknown.")),
                };
                let state = match uint(f(5)?)? {
                    0 => HelperState::Start,
                    1 => HelperState::Suspended,
                    2 => HelperState::Running,
                    _ => HelperState::Done,
                };
                Kind::IterHelper(Box::new(Helper {
                    iter: self.val(f(1)?)?,
                    next: self.val(f(2)?)?,
                    op,
                    counter: unnum(f(4)?)?,
                    state,
                    site: self.val(f(6)?)?,
                }))
            }
            "url" => {
                let url = url::Url::parse(&string(f(1)?)?)
                    .map_err(|_| invalid("a URL does not parse."))?;
                Kind::Url(Box::new(crate::builtins::web::UrlData {
                    url,
                    params: self.id(f(2)?)?,
                }))
            }
            "sp" => Kind::SearchParams(Box::new(crate::builtins::web::Params {
                list: pairs(f(1)?)?,
                url: self.opt_id(f(2)?)?,
            })),
            "h" => Kind::Headers(Box::new(crate::builtins::web::HeaderList {
                list: pairs(f(1)?)?,
            })),
            "ag" => {
                let phase = match uint(f(2)?)? {
                    0 => AsyncPhase::Start,
                    1 => AsyncPhase::Yield,
                    2 => AsyncPhase::Executing,
                    3 => AsyncPhase::AwaitingReturn,
                    _ => AsyncPhase::Completed,
                };
                let mut queue = VecDeque::new();
                for r in f(3)?
                    .as_array()
                    .ok_or_else(|| invalid("a request queue is not a list."))?
                {
                    queue.push_back(AsyncRequest {
                        kind: u32_(at(r, 0)?)? as u8,
                        value: self.val(at(r, 1)?)?,
                        promise: self.id(at(r, 2)?)?,
                    });
                }
                Kind::AsyncGenerator(Box::new(AsyncGen {
                    state: self.gen_state(f(1)?)?,
                    phase,
                    queue,
                }))
            }
            "acc" => Kind::Accessor(Box::new(Accessor {
                get: self.val(f(1)?)?,
                set: self.val(f(2)?)?,
            })),
            "afs" => Kind::AsyncFromSync {
                sync: self.id(f(1)?)?,
                next: self.val(f(2)?)?,
            },
            "eo" => Kind::EffectOp(Box::new(crate::effects::EffectOp {
                name: self.atom(f(1)?)?,
                key: self.atom(f(2)?)?,
                named: boolean(f(3)?)?,
            })),
            "en" => Kind::EffectNamespace(Box::new(crate::effects::EffectNamespace {
                name: self.atom(f(1)?)?,
                prefix: self.atom(f(2)?)?,
                lexical: boolean(f(3)?)?,
            })),
            "sc" => Kind::SharedCell(self.val(f(1)?)?),
            "hs" => {
                let mut clauses = Vec::new();
                for c in f(1)?
                    .as_array()
                    .ok_or_else(|| invalid("a handler's clauses are not a list."))?
                {
                    clauses.push((self.atom(at(c, 0)?)?, self.val(at(c, 1)?)?));
                }
                Kind::HandlerSpec(Box::new(crate::effects::HandlerSpec {
                    clauses,
                    wildcard: self.val(f(2)?)?,
                    ret: self.val(f(3)?)?,
                    throw: self.val(f(4)?)?,
                    flags: u32_(f(5)?)? as u8,
                }))
            }
            "hd" => {
                let raw_w = u32_(f(2)?)?;
                let raw_p = u32_(f(3)?)?;
                Kind::Handler(Box::new(crate::effects::HandlerData {
                    spec: self.id(f(1)?)?,
                    world: self
                        .world_map
                        .get(&raw_w)
                        .copied()
                        .unwrap_or(self.caller_world),
                    parent: self
                        .world_map
                        .get(&raw_p)
                        .copied()
                        .unwrap_or(self.caller_world),
                    saved_delimited: self.opt_id(f(4)?)?,
                    async_settling: self.opt_id(f(5)?)?,
                    async_inner: self.opt_id(f(6)?)?,
                    flags: u32_(f(7)?)? as u8,
                }))
            }
            "he" => {
                let raw_w = u32_(f(2)?)?;
                Kind::HandlerEnv(Box::new(crate::effects::HandlerEnv {
                    spec: self.id(f(1)?)?,
                    world: self.world_map.get(&raw_w).copied().unwrap_or(0),
                    parent: self.opt_id(f(3)?)?,
                    async_settling: self.opt_id(f(4)?)?,
                    async_inner: self.opt_id(f(5)?)?,
                    ops_off: boolean(f(6)?)?,
                }))
            }
            "ds" => {
                let queue = f(1)?
                    .as_array()
                    .ok_or_else(|| invalid("a delimited scheduler's queue is not a list."))?
                    .iter()
                    .map(|j| self.job(j))
                    .collect::<R<VecDeque<_>>>()?;
                Kind::DelimitedScheduler(Box::new(crate::effects::DelimitedScheduler {
                    queue,
                    prev: self.opt_id(f(2)?)?,
                    active: boolean(f(3)?)?,
                }))
            }
            "ab" => Kind::Abort(self.val(f(1)?)?),
            "rg" => Kind::ResourceGuard(Box::new(crate::effects::ResourceGuard {
                name: self.atom(f(1)?)?,
                flags: u32_(f(2)?)? as u8,
                on_fork: self.val(f(3)?)?,
                on_suspend: self.val(f(4)?)?,
                on_abort: self.val(f(5)?)?,
            })),
            "k" => {
                let saved = match f(1)? {
                    J::Null => None,
                    s => Some(self.saved(s)?),
                };
                let handler = self.id(f(2)?)?;
                let world = self.map_world(u32_(f(3)?)?)?;
                let mut worlds: Vec<u32> = f(4)?
                    .as_array()
                    .ok_or_else(|| invalid("a continuation's worlds are not a list."))?
                    .iter()
                    .map(|w| self.map_world(u32_(w)?))
                    .collect::<R<Vec<u32>>>()?;
                worlds.sort_unstable();
                worlds.dedup();
                let active = self.map_world(u32_(f(5)?)?)?;
                let op = self.atom(f(6)?)?;
                let used = u32_(f(7)?)?;
                let flags = u32_(f(8)?)? as u8;
                let one_shot = flags & crate::effects::ONE_SHOT != 0;
                // Always construct decoded trails with `armed = false`; Phase 2 arms every live multi-shot trail
                // through `vm.heap.arm(oid)` so `worlds.cover` and `worlds.armed` stay exact.
                let trail =
                    if is_root {
                        if one_shot {
                            None
                        } else {
                            Some(Box::new(crate::effects::Trail::default()))
                        }
                    } else {
                        match f(9)? {
                            J::Null => None,
                            t => {
                                let mut trail = crate::effects::Trail::default();
                                for o in at(t, 0)?.as_array().ok_or_else(|| {
                                    invalid("a continuation's trail is not a list.")
                                })? {
                                    let target_id = self.id(at(o, 0)?)?;
                                    let img_idx = usize_(at(o, 1)?)?;
                                    if img_idx >= self.trail_img_jsons.len() {
                                        return Err(invalid(
                                            "a continuation trail image index is out of range.",
                                        ));
                                    }
                                    if let Some(imgs) = decoded_imgs {
                                        trail.objs.insert(
                                            target_id,
                                            std::sync::Arc::new(imgs[img_idx].clone()),
                                        );
                                    }
                                }
                                for c in at(t, 1)?.as_array().ok_or_else(|| {
                                    invalid("a continuation's trail is not a list.")
                                })? {
                                    trail
                                        .cells
                                        .insert(self.cell_id(at(c, 0)?)?, self.slot(at(c, 1)?)?);
                                }
                                let _ = boolean(at(t, 2)?)?;
                                trail.armed = false;
                                for entry in at(t, 3)?.as_array().ok_or_else(|| {
                                    invalid("a continuation's trailed coroutines are not a list.")
                                })? {
                                    let cid = self.coro_id(at(entry, 0)?)?;
                                    let sv = match at(entry, 1)? {
                                        J::Null => None,
                                        s => Some(self.saved(s)?),
                                    };
                                    let p = self.opt_id(at(entry, 2)?)?;
                                    let e = self.opt_id(at(entry, 3)?)?;
                                    trail.coroutines.insert(cid, (sv, p, e));
                                }
                                Some(Box::new(trail))
                            }
                        }
                    };
                let shot_state = self.id(f(10)?)?;
                let asyncs: Vec<(u32, Id)> = f(11)?
                    .as_array()
                    .ok_or_else(|| invalid("a continuation's coroutines are not a list."))?
                    .iter()
                    .map(|a| Ok((self.coro_id(at(a, 0)?)?, self.id(at(a, 1)?)?)))
                    .collect::<R<_>>()?;
                let guards: Vec<(Id, u32)> = f(12)?
                    .as_array()
                    .ok_or_else(|| invalid("a continuation's guards are not a list."))?
                    .iter()
                    .map(|g| Ok((self.id(at(g, 0)?)?, self.map_world(u32_(at(g, 1)?)?)?)))
                    .collect::<R<_>>()?;
                let saved_delimited = self.opt_id(f(13)?)?;
                let async_settling = self.opt_id(f(14)?)?;
                let async_inner = self.opt_id(f(15)?)?;
                Kind::Continuation(Box::new(crate::effects::Cont {
                    saved,
                    handler,
                    world,
                    worlds: worlds.into_boxed_slice(),
                    active,
                    op,
                    used,
                    flags,
                    trail,
                    shot_state,
                    asyncs,
                    guards,
                    saved_delimited,
                    async_settling,
                    async_inner,
                }))
            }
            _ => return Err(invalid(format!("forbidden or unknown object kind {tag}."))),
        })
    }
}

fn validate_effect_op_obj(o: &Obj, atoms_text: &[String]) -> Result<(), &'static str> {
    if let Kind::EffectNamespace(ns) = &o.kind {
        return validate_effect_namespace(ns, atoms_text);
    }
    let Kind::EffectOp(op) = &o.kind else {
        return Ok(());
    };
    if op.name <= SYM_LAST || op.key <= SYM_LAST {
        return Err("effect op atom is not a string key.");
    }
    let name_txt = atoms_text
        .get((op.name - SYM_LAST - 1) as usize)
        .map(String::as_str)
        .unwrap_or("");
    let key_txt = atoms_text
        .get((op.key - SYM_LAST - 1) as usize)
        .map(String::as_str)
        .unwrap_or("");
    if op.named {
        if name_txt.is_empty()
            || name_txt != key_txt
            || name_txt.starts_with(crate::effects::LEXICAL_PREFIX)
        {
            return Err("named effect op is malformed.");
        }
    } else if !key_txt.starts_with(crate::effects::LEXICAL_PREFIX) {
        return Err("lexical effect op is missing capability prefix.");
    }
    Ok(())
}

/// A decoded `Fx.define` namespace: a named one's prefix is its name; a lexical one's is a capability.
fn validate_effect_namespace(
    ns: &crate::effects::EffectNamespace,
    atoms_text: &[String],
) -> Result<(), &'static str> {
    if ns.name <= SYM_LAST || ns.prefix <= SYM_LAST {
        return Err("effect namespace atom is not a string key.");
    }
    let text = |a: Atom| {
        atoms_text
            .get((a - SYM_LAST - 1) as usize)
            .map(String::as_str)
            .unwrap_or("")
    };
    let (name, prefix) = (text(ns.name), text(ns.prefix));
    if name.is_empty() {
        return Err("effect namespace is malformed.");
    }
    let consistent = if ns.lexical {
        prefix.starts_with(crate::effects::LEXICAL_PREFIX)
    } else {
        prefix == name
    };
    if !consistent {
        return Err("effect namespace is inconsistent.");
    }
    Ok(())
}

fn validate_saved_markers(s: &SavedFrame, staged_objs: &[Obj]) -> Result<(), &'static str> {
    for f in s.frame.iter().chain(s.above.iter()) {
        if is_handle_marker(f)
            && !matches!(
                staged_objs.get(f.yield_pc as usize).map(|o| &o.kind),
                Some(Kind::Handler(_))
            )
        {
            return Err("a handler marker frame does not name a Handler.");
        }
    }
    Ok(())
}

fn validate_cont_record(
    c: &crate::effects::Cont,
    is_root: bool,
    staged_objs: &[Obj],
    coros_len: usize,
) -> Result<(), &'static str> {
    if is_root {
        if c.aborted() {
            return Err("an aborted continuation cannot be restored.");
        }
        let Some(root_saved) = c.saved.as_deref() else {
            return Err("continuation has no saved frames.");
        };
        if root_saved.frame.is_none() {
            return Err("continuation frame stack is empty.");
        }
    }
    if let Some(saved) = c.saved.as_deref() {
        let frame_count = saved.frame.iter().count() + saved.above.len();
        if frame_count > 3 * crate::vm::MAX_DEPTH {
            return Err("continuation frame stack exceeds maximum depth.");
        }
        validate_saved_markers(saved, staged_objs)?;
        for f in saved.frame.iter().chain(saved.above.iter()) {
            if let FrameKind::Async(cid) = f.kind
                && !c.asyncs.iter().any(|(r, _)| *r == cid)
            {
                return Err("continuation async frame is missing from asyncs table.");
            }
        }
    }
    if c.world == 0 {
        return Err("continuation world is invalid.");
    }
    match staged_objs.get(c.handler as usize).map(|o| &o.kind) {
        Some(Kind::Handler(h)) => {
            if !matches!(
                staged_objs.get(h.spec as usize).map(|o| &o.kind),
                Some(Kind::HandlerSpec(_))
            ) {
                return Err("continuation handler spec is invalid.");
            }
        }
        _ => return Err("continuation handler is invalid."),
    }
    match staged_objs.get(c.shot_state as usize).map(|o| &o.kind) {
        Some(Kind::SharedCell(Value::Num(n))) if n.is_finite() && *n >= 0.0 => {}
        _ => return Err("continuation shot_state is invalid."),
    }
    for &(cid, pid) in &c.asyncs {
        if (cid as usize) >= coros_len
            || !matches!(
                staged_objs.get(pid as usize).map(|o| &o.kind),
                Some(Kind::Promise(_))
            )
        {
            return Err("continuation async coroutine entry is invalid.");
        }
    }
    for &(gid, _) in &c.guards {
        if !matches!(
            staged_objs.get(gid as usize).map(|o| &o.kind),
            Some(Kind::ResourceGuard(_))
        ) {
            return Err("continuation resource guard is invalid.");
        }
    }
    if let Some(d) = c.saved_delimited
        && !matches!(
            staged_objs.get(d as usize).map(|o| &o.kind),
            Some(Kind::DelimitedScheduler(_))
        )
    {
        return Err("continuation delimited scheduler is invalid.");
    }
    if let Some(p) = c.async_settling
        && !matches!(
            staged_objs.get(p as usize).map(|o| &o.kind),
            Some(Kind::Promise(_))
        )
    {
        return Err("continuation settling promise is invalid.");
    }
    if let Some(p) = c.async_inner
        && !matches!(
            staged_objs.get(p as usize).map(|o| &o.kind),
            Some(Kind::Promise(_))
        )
    {
        return Err("continuation inner promise is invalid.");
    }
    Ok(())
}

/// Authenticates, validates, and atomically restores a sealed guest continuation (`k.toBytes()`) into `vm`.
pub(crate) fn deserialize_continuation(vm: &mut Vm, sealed: &[u8]) -> Result<Id, String> {
    fn fail(msg: impl fmt::Display) -> String {
        format!("Invalid continuation: {msg}")
    }
    if sealed.len() > MAX_CONTINUATION_BYTES + crate::seal::HEADER_BYTES {
        return Err(fail("payload exceeds maximum size limit."));
    }
    let plain = crate::seal::open_sealed(
        &vm.host.continuation_key,
        crate::seal::GUEST_CONTINUATION_DOMAIN,
        sealed,
    )
    .map_err(fail)?;
    let parsed: J =
        serde_json::from_slice(&plain).map_err(|e| fail(format!("not valid UTF-8 JSON ({e}).")))?;
    if parsed.get("format").and_then(J::as_str) != Some(crate::seal::GUEST_CONTINUATION_DOMAIN)
        || parsed.get("version").and_then(J::as_u64) != Some(CONTINUATION_VERSION)
    {
        return Err(fail("unsupported or malformed continuation format."));
    }
    let build = parsed.get("build").and_then(J::as_str).unwrap_or("");
    let expected_build = build_id();
    if build != expected_build {
        return Err(fail(format!(
            "saved by another build ({build}); this runtime is {expected_build}."
        )));
    }
    let prog = parsed.get("program").and_then(J::as_str).unwrap_or("");
    if prog != vm_program_digest(vm) {
        return Err(fail("continuation belongs to a different program."));
    }
    let loaded = parsed
        .get("loaded")
        .and_then(J::as_u64)
        .and_then(|n| u16::try_from(n).ok())
        .ok_or_else(|| fail("missing lazy built-in flags."))?;
    let code_len = parsed
        .get("code")
        .and_then(J::as_u64)
        .map(|n| n as usize)
        .ok_or_else(|| fail("missing code table size."))?;
    let payload_from_async = parsed
        .get("hasFromAsync")
        .and_then(J::as_bool)
        .unwrap_or(false);
    let receiver_from_async = has_from_async_compiled(vm);
    let need_compile_from_async = payload_from_async && !receiver_from_async;
    let extra_protos: &[(usize, usize)] = if need_compile_from_async {
        crate::builtins::array::from_async_meta()
    } else {
        &[]
    };
    let expected_code_len = vm.protos.len() + extra_protos.len();
    if code_len != expected_code_len
        && !(receiver_from_async
            && !payload_from_async
            && code_len + crate::builtins::array::from_async_meta().len() == vm.protos.len())
    {
        return Err(fail("continuation code table does not match this program."));
    }

    // Phase 1: parse & validate EVERYTHING into staged structures before mutating `vm`!
    let strings_j = field_list(&parsed, "strings").map_err(|e| fail(e.message))?;
    let atoms_j = field_list(&parsed, "atoms").map_err(|e| fail(e.message))?;
    let bigints_j = field_list(&parsed, "bigints").map_err(|e| fail(e.message))?;
    let worlds_j = field_list(&parsed, "worlds").map_err(|e| fail(e.message))?;
    let cells_j = field_list(&parsed, "cells").map_err(|e| fail(e.message))?;
    let coros_j = field_list(&parsed, "coroutines").map_err(|e| fail(e.message))?;
    let objs_j = field_list(&parsed, "objs").map_err(|e| fail(e.message))?;
    let trail_imgs_j = field_list(&parsed, "trailImgs").map_err(|e| fail(e.message))?;
    let root_idx = field(&parsed, "root")
        .and_then(usize_)
        .map_err(|e| fail(e.message))?;

    if strings_j.len() > MAX_CONTINUATION_AUX
        || atoms_j.len() > MAX_CONTINUATION_AUX
        || bigints_j.len() > MAX_CONTINUATION_AUX
        || worlds_j.len() > MAX_CONTINUATION_WORLDS
        || cells_j.len() > MAX_CONTINUATION_AUX
        || coros_j.len() > MAX_CONTINUATION_COROS
        || objs_j.len() + trail_imgs_j.len() > MAX_CONTINUATION_RECORDS
        || root_idx >= objs_j.len()
    {
        return Err(fail(
            "continuation payload exceeds bounds or root is out of range.",
        ));
    }

    let strings: Vec<String> = strings_j
        .iter()
        .map(string)
        .collect::<R<_>>()
        .map_err(|e| fail(e.message))?;
    let atoms_text: Vec<String> = atoms_j
        .iter()
        .map(string)
        .collect::<R<_>>()
        .map_err(|e| fail(e.message))?;
    let mut bigints_parsed = Vec::with_capacity(bigints_j.len());
    for bj in bigints_j {
        let digits = string(bj).map_err(|e| fail(e.message))?;
        let magnitude = digits.strip_prefix('-').unwrap_or(&digits);
        let n = (magnitude.len() as u64 <= crate::builtins::bigint::MAX_BIGINT_BITS / 4)
            .then(|| num_bigint::BigInt::parse_bytes(digits.as_bytes(), 16))
            .flatten()
            .filter(|_| magnitude.bytes().all(|c| c.is_ascii_hexdigit()))
            .ok_or_else(|| fail("a BigInt is malformed."))?;
        bigints_parsed.push(n);
    }

    // Validate worlds list is strictly topological (parents BEFORE children, zero self-parents/cycles, no 0/dups).
    let mut world_pairs: Vec<(u32, u32)> = Vec::with_capacity(worlds_j.len());
    let mut seen_worlds = rustc_hash::FxHashSet::default();
    for wj in worlds_j {
        let old_w = at(wj, 0).and_then(u32_).map_err(|e| fail(e.message))?;
        let old_p = at(wj, 1).and_then(u32_).map_err(|e| fail(e.message))?;
        if old_w == 0 || seen_worlds.contains(&old_w) {
            return Err(fail(
                "continuation world ancestry has invalid or duplicate world id.",
            ));
        }
        if old_p != 0 && !seen_worlds.contains(&old_p) {
            return Err(fail(
                "continuation world ancestry is not acyclic topological order.",
            ));
        }
        seen_worlds.insert(old_w);
        world_pairs.push((old_w, old_p));
    }

    let mut obj_world_tags = Vec::with_capacity(objs_j.len());
    let mut obj_bodies = Vec::with_capacity(objs_j.len());
    let mut nested_armed_flags: Vec<bool> = Vec::with_capacity(objs_j.len());
    for (i, oj) in objs_j.iter().enumerate() {
        let w = at(oj, 0).and_then(u32_).map_err(|e| fail(e.message))?;
        if w != 0 && !seen_worlds.contains(&w) {
            return Err(fail("an object names an unknown continuation world."));
        }
        let body = at(oj, 1).map_err(|e| fail(e.message))?;
        let was_armed = if i != root_idx
            && let Some(kind_j) = body.get(3)
            && kind_j.get(0).and_then(J::as_str) == Some("k")
            && let Some(trail_j) = kind_j.get(9)
            && !trail_j.is_null()
        {
            trail_j.get(2).and_then(J::as_bool).unwrap_or(false)
        } else {
            false
        };
        obj_world_tags.push(w);
        obj_bodies.push(body);
        nested_armed_flags.push(was_armed);
    }
    let mut cell_world_tags = Vec::with_capacity(cells_j.len());
    let mut cell_vals = Vec::with_capacity(cells_j.len());
    for cj in cells_j {
        let w = at(cj, 0).and_then(u32_).map_err(|e| fail(e.message))?;
        if w != 0 && !seen_worlds.contains(&w) {
            return Err(fail("a cell names an unknown continuation world."));
        }
        cell_world_tags.push(w);
        cell_vals.push(at(cj, 1).map_err(|e| fail(e.message))?);
    }

    // Stage-decode against synthetic local IDs to validate EVERY record, reference, EffectOp, and frame BEFORE mutating `vm`!
    let synthetic_strs: Vec<u32> = (0..strings.len() as u32).collect();
    let synthetic_atoms: Vec<Atom> = (0..atoms_text.len() as u32)
        .map(|i| SYM_LAST + 1 + i)
        .collect();
    let synthetic_bigs: Vec<Value> = (0..bigints_parsed.len() as u32).map(Value::Big).collect();
    let synthetic_objs: Vec<Id> = (0..objs_j.len() as Id).collect();
    let synthetic_cells: Vec<u32> = (0..cells_j.len() as u32).collect();
    let synthetic_coros: Vec<u32> = (0..coros_j.len() as u32).collect();
    let mut synthetic_worlds = FxHashMap::default();
    for (i, &(old_w, _)) in world_pairs.iter().enumerate() {
        synthetic_worlds.insert(old_w, (i + 1) as u32);
    }
    let synthetic_std: [Id; STD_SLOT_COUNT] = std::array::from_fn(|i| (i + 1) as Id);

    let stage_dec = ContDec {
        natives: natives(),
        protos: &vm.protos,
        extra_protos,
        native_proto: &vm.native_proto,
        str_ids: &synthetic_strs,
        atom_ids: &synthetic_atoms,
        big_vals: &synthetic_bigs,
        obj_ids: &synthetic_objs,
        trail_img_jsons: trail_imgs_j,
        cell_ids: &synthetic_cells,
        coro_ids: &synthetic_coros,
        world_map: &synthetic_worlds,
        caller_world: 0,
        std_ids: synthetic_std,
        used_std_bits: std::cell::Cell::new(0),
        sources: loaded_sources(vm),
    };

    let mut staged_trail_imgs = Vec::with_capacity(trail_imgs_j.len());
    for tj in trail_imgs_j {
        let o = stage_dec
            .obj(None, tj, false, None)
            .map_err(|e| fail(e.message))?;
        validate_effect_op_obj(&o, &atoms_text).map_err(fail)?;
        staged_trail_imgs.push(o);
    }
    let mut staged_objs = Vec::with_capacity(obj_bodies.len());
    for (i, body) in obj_bodies.iter().enumerate() {
        let o = stage_dec
            .obj(None, body, i == root_idx, None)
            .map_err(|e| fail(e.message))?;
        validate_effect_op_obj(&o, &atoms_text).map_err(fail)?;
        staged_objs.push(o);
    }
    for cv in &cell_vals {
        stage_dec.slot(cv).map_err(|e| fail(e.message))?;
    }
    for coj in coros_j {
        let sv_j = at(coj, 0).map_err(|e| fail(e.message))?;
        if !sv_j.is_null() {
            let sv = stage_dec.saved(sv_j).map_err(|e| fail(e.message))?;
            validate_saved_markers(&sv, &staged_objs).map_err(fail)?;
        }
        let prom = at(coj, 1)
            .and_then(|v| stage_dec.opt_id(v))
            .map_err(|e| fail(e.message))?;
        if let Some(pid) = prom
            && !matches!(
                staged_objs.get(pid as usize).map(|o| &o.kind),
                Some(Kind::Promise(_))
            )
        {
            return Err(fail("a coroutine's promise is not a Promise."));
        }
        let owner = at(coj, 2)
            .and_then(|v| stage_dec.opt_id(v))
            .map_err(|e| fail(e.message))?;
        if let Some(oid) = owner
            && !matches!(
                staged_objs.get(oid as usize).map(|o| &o.kind),
                Some(Kind::Continuation(_))
            )
        {
            return Err(fail("a coroutine's owner is not a Continuation."));
        }
        let env = at(coj, 3)
            .and_then(|v| stage_dec.opt_id(v))
            .map_err(|e| fail(e.message))?;
        if let Some(eid) = env
            && !matches!(
                staged_objs.get(eid as usize).map(|o| &o.kind),
                Some(Kind::HandlerEnv(_))
            )
        {
            return Err(fail("a coroutine's handler env is not a HandlerEnv."));
        }
    }

    // Validate root AND every nested Continuation (plus Generators/AsyncGenerators) in `staged_objs` & `staged_trail_imgs`.
    if !matches!(staged_objs[root_idx].kind, Kind::Continuation(_)) {
        return Err(fail("root value is not a Continuation."));
    }
    for (i, o) in staged_objs.iter().enumerate() {
        match &o.kind {
            Kind::Continuation(c) => {
                validate_cont_record(c, i == root_idx, &staged_objs, coros_j.len())
                    .map_err(fail)?;
            }
            Kind::Generator(GenState::Suspended(s) | GenState::Running(s)) => {
                validate_saved_markers(s, &staged_objs).map_err(fail)?;
            }
            Kind::AsyncGenerator(ag) => {
                if let GenState::Suspended(s) | GenState::Running(s) = &ag.state {
                    validate_saved_markers(s, &staged_objs).map_err(fail)?;
                }
            }
            _ => {}
        }
    }
    for o in &staged_trail_imgs {
        if let Kind::Continuation(c) = &o.kind {
            validate_cont_record(c, false, &staged_objs, coros_j.len()).map_err(fail)?;
        }
    }

    // Fold every Std(slot) bit actually referenced during Phase 1 into `need_lazy` so Phase 2 is infallible.
    let need_lazy = loaded | stage_dec.used_std_bits.get() | crate::builtins::LAZY_EFFECTS;

    // Phase 2: atomic commit into `vm` (all structural & program validation has already succeeded!).
    for bit in 0..16 {
        let mask = 1u16 << bit;
        if need_lazy & mask != 0 {
            crate::builtins::ensure(vm, mask);
        }
    }
    if need_compile_from_async && !crate::builtins::array::ensure_from_async_live(vm) {
        return Err(fail(
            "Array.fromAsync built-in code could not be initialized.",
        ));
    }
    let std_ids: [Id; STD_SLOT_COUNT] = std::array::from_fn(|slot| std_slot_get(vm, slot));

    let caller_world = vm.heap.world;
    let mut world_map: FxHashMap<u32, u32> = FxHashMap::default();
    for &(old_w, old_p) in &world_pairs {
        let mapped_parent = if old_p == 0 {
            caller_world
        } else {
            world_map[&old_p]
        };
        let new_w = vm.alloc_world(mapped_parent);
        world_map.insert(old_w, new_w);
    }

    let str_ids: Vec<u32> = strings.into_iter().map(|s| vm.atoms.alloc(s)).collect();
    let atom_ids: Vec<Atom> = atoms_text.iter().map(|s| vm.atoms.intern(s)).collect();
    let big_vals: Vec<Value> = bigints_parsed.into_iter().map(|n| vm.big_val(n)).collect();

    let mut cell_ids = Vec::with_capacity(cell_vals.len());
    for &w in &cell_world_tags {
        let cid = vm.new_cell() as u32;
        let target_w = if w != 0 { world_map[&w] } else { caller_world };
        if target_w != 0 {
            vm.tag_cell(cid, target_w);
        }
        cell_ids.push(cid);
    }

    let mut coro_ids = Vec::with_capacity(coros_j.len());
    for _ in 0..coros_j.len() {
        let cid = vm.coroutines.len() as u32;
        vm.coroutines.push(Coroutine {
            saved: None,
            promise: None,
            owner: None,
            handler_env: None,
        });
        coro_ids.push(cid);
    }

    let mut obj_ids = Vec::with_capacity(obj_bodies.len());
    let saved_world = std::mem::take(&mut vm.heap.world);
    for (i, &w) in obj_world_tags.iter().enumerate() {
        let oid = vm.alloc(Obj::new(None, Kind::Ordinary));
        let is_shared = matches!(staged_objs[i].kind, Kind::SharedCell(_));
        let target_w = if is_shared {
            0
        } else if w != 0 {
            world_map[&w]
        } else {
            caller_world
        };
        if target_w != 0 {
            vm.tag_obj(oid, target_w);
        }
        obj_ids.push(oid);
    }
    vm.heap.world = saved_world;

    let protos_snap = vm.protos.clone();
    let native_proto_snap = vm.native_proto.clone();
    let real_dec = ContDec {
        natives: natives(),
        protos: &protos_snap,
        extra_protos: &[],
        native_proto: &native_proto_snap,
        str_ids: &str_ids,
        atom_ids: &atom_ids,
        big_vals: &big_vals,
        obj_ids: &obj_ids,
        trail_img_jsons: trail_imgs_j,
        cell_ids: &cell_ids,
        coro_ids: &coro_ids,
        world_map: &world_map,
        caller_world,
        std_ids,
        used_std_bits: std::cell::Cell::new(0),
        sources: loaded_sources(vm),
    };

    let mut decoded_trail_imgs = Vec::with_capacity(trail_imgs_j.len());
    for tj in trail_imgs_j {
        decoded_trail_imgs.push(
            real_dec
                .obj(Some(vm), tj, false, None)
                .map_err(|e| fail(e.message))?,
        );
    }
    let mut decoded_objs = Vec::with_capacity(obj_bodies.len());
    for (i, body) in obj_bodies.iter().enumerate() {
        decoded_objs.push(
            real_dec
                .obj(Some(vm), body, i == root_idx, Some(&decoded_trail_imgs))
                .map_err(|e| fail(e.message))?,
        );
    }
    let mut decoded_cells = Vec::with_capacity(cell_vals.len());
    for cv in &cell_vals {
        decoded_cells.push(real_dec.slot(cv).map_err(|e| fail(e.message))?);
    }
    let mut decoded_coros = Vec::with_capacity(coros_j.len());
    for coj in coros_j {
        let sv = match at(coj, 0).map_err(|e| fail(e.message))? {
            J::Null => None,
            s => Some(real_dec.saved(s).map_err(|e| fail(e.message))?),
        };
        let promise = real_dec
            .opt_id(at(coj, 1).map_err(|e| fail(e.message))?)
            .map_err(|e| fail(e.message))?;
        let owner = real_dec
            .opt_id(at(coj, 2).map_err(|e| fail(e.message))?)
            .map_err(|e| fail(e.message))?;
        let handler_env = real_dec
            .opt_id(at(coj, 3).map_err(|e| fail(e.message))?)
            .map_err(|e| fail(e.message))?;
        decoded_coros.push(Coroutine {
            saved: sv,
            promise,
            owner,
            handler_env,
        });
    }

    for (cid, sl) in cell_ids.iter().zip(decoded_cells) {
        vm.cells[*cid as usize] = sl;
    }
    for (cid, co) in coro_ids.iter().zip(decoded_coros) {
        vm.coroutines[*cid as usize] = co;
    }
    // Account for restored trail images, cells, and coroutines against `max_heap_bytes`.
    let extra_bytes = (decoded_trail_imgs.len() as u64) * crate::heap::OBJECT_BYTES
        + (cell_ids.len() as u64) * crate::heap::ELEMENT_BYTES
        + (coro_ids.len() as u64) * crate::heap::OBJECT_BYTES;
    if extra_bytes > 0 {
        vm.charge_heap(extra_bytes);
    }

    let mut conts_to_arm = Vec::new();
    for (i, (&oid, obj)) in obj_ids.iter().zip(decoded_objs).enumerate() {
        let is_cont = matches!(obj.kind, Kind::Continuation(_));
        let weak = matches!(obj.kind, Kind::WeakMap(_) | Kind::WeakSet(_));
        let should_arm = match &obj.kind {
            Kind::Continuation(c) if c.trail.is_some() && !c.aborted() => {
                i == root_idx || nested_armed_flags[i]
            }
            _ => false,
        };
        vm.heap[oid as usize] = obj;
        // A decoded weak table is one marking must scan and the weak sweep sweep, like any made since it began.
        if weak {
            vm.gc_new_weak(oid);
        }
        if is_cont {
            vm.own_coroutines(oid);
        }
        if should_arm {
            conts_to_arm.push(oid);
        }
    }
    for oid in conts_to_arm {
        vm.arm_trail(oid);
    }

    Ok(obj_ids[root_idx])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A run saved while it waits on the host, holding a multi-shot continuation whose trail kept an object and a cell
    /// written since, and a one-shot one over an async body (with its token and its coroutine record): the runtime
    /// that resumes it, and the state.
    fn effect_state() -> (crate::Runtime, Snapshot) {
        use crate::{HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime};
        let code = r#"
          const Ask = Fx.op("Ask")
          let leak, bump
          const multi = Fx.handle(() => {
            const box = { n: 1 }
            leak = box
            let c = 10
            bump = () => { c += 1 }
            return Fx.perform(Ask, 0) + box.n + c
          }, { [Ask](_q, k) { return k } })
          const once = Fx.handle(async () => Fx.perform(Ask, 0) + 1, { [Ask](_q, k) { return k } }, { oneShot: true })
          leak.n = 5
          bump()
          await wait()
          return [multi.resume(100), await once.resume(2), multi.resume(200)]
        "#;
        let pending = Runtime::make().globals(|_| {
            [(
                "wait",
                HostValue::from(
                    HostFunction::new_async(|_, _| std::future::pending()).idempotent(),
                ),
            )]
        });
        let program = pending.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let state = std::thread::scope(|s| {
            let running = s.spawn(move || program.run_resumable().unwrap());
            let state = loop {
                match suspender.suspend(None) {
                    Ok(RunOutcome::Suspended(s)) => break s.state,
                    Ok(RunOutcome::Done(o)) => panic!("the run ended: {:?}", o.result),
                    Err(_) => std::thread::sleep(std::time::Duration::from_millis(5)),
                }
            };
            running.join().unwrap();
            state
        });
        let resumed = Runtime::make().globals(|_| {
            [(
                "wait",
                HostValue::from(
                    HostFunction::new_async(|_, _| async { Ok(HostValue::Number(7.0)) })
                        .idempotent(),
                ),
            )]
        });
        (resumed, state)
    }

    /// `state` with `edit` made to its saved state, hashed again as if it had been saved so.
    fn tampered(state: &Snapshot, edit: impl FnOnce(&mut J, usize)) -> Snapshot {
        let mut s = state.clone();
        let base = s.0["header"]["base"][0].as_u64().unwrap() as usize;
        edit(&mut s.0["state"], base);
        let h = state_hash(&s.0["state"]);
        s.0["header"]["state"] = json!(h);
        s
    }

    /// The saved continuations: each one's id and its kind record (`["k", saved, handler, ...]`).
    fn conts(st: &mut J, base: usize) -> Vec<(usize, &mut J)> {
        st["heap"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
            .filter(|(_, o)| o[3][0] == "k")
            .map(|(i, o)| (base + i, &mut o[3]))
            .collect()
    }

    /// A malformed effect record (a world, a continuation's worlds, handler, token, coroutines or trail, a saved
    /// frame's splits) is refused with a snapshot error before anything uses it, instead of a panic or a table sized by
    /// a bad index.
    #[test]
    fn malformed_effect_records_are_refused_on_restore() {
        let (rt, state) = effect_state();
        // Untouched but hashed again, the state resumes.
        let same = tampered(&state, |_, _| {});
        let o = rt.resume(&same).unwrap().run().unwrap();
        assert_eq!(o.json().unwrap(), json!([111, 3, 211]));

        let trail = |k: &J| !k[9].is_null();
        type Edit = Box<dyn Fn(&mut J, usize)>;
        let cases: Vec<(&str, Edit)> = vec![
            (
                "an object tagged far past the heap",
                Box::new(|st, _| {
                    st["worlds"]["obj"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!([4_000_000_000u32, 1]))
                }),
            ),
            (
                "a cell tagged past the cells",
                Box::new(|st, _| {
                    let n = st["cells"].as_array().unwrap().len() + 5;
                    st["worlds"]["cell"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!([n, 1]));
                }),
            ),
            (
                "a world no table has",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        k[4] = json!([999_999]);
                    }
                }),
            ),
            (
                "a continuation whose worlds are out of order",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        let w = k[3].clone();
                        k[4] = json!([w, w]);
                    }
                }),
            ),
            (
                "a handler that is not one",
                Box::new(move |st, base| {
                    for (id, k) in conts(st, base) {
                        k[2] = json!(id);
                    }
                }),
            ),
            (
                "a token that is not a shared cell",
                Box::new(move |st, base| {
                    for (id, k) in conts(st, base) {
                        if !k[10].is_null() {
                            k[10] = json!(id);
                        }
                    }
                }),
            ),
            (
                "a coroutine record that does not exist",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if let Some(first) = k[11].as_array_mut().and_then(|a| a.first_mut()) {
                            first[0] = json!(999_999);
                        }
                    }
                }),
            ),
            (
                "a coroutine owned by something other than a continuation",
                Box::new(move |st, base| {
                    let handler = conts(st, base)[0].1[2].clone();
                    for c in st["coroutines"].as_array_mut().unwrap() {
                        if !c[2].is_null() {
                            c[2] = handler.clone();
                        }
                    }
                }),
            ),
            (
                "a trail over a cell that does not exist",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if k[9].is_null() {
                            continue;
                        }
                        if let Some(first) = k[9][1].as_array_mut().and_then(|a| a.first_mut()) {
                            first[0] = json!(999_999_999u32);
                        }
                    }
                }),
            ),
            (
                "a trail over an object that does not exist",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if k[9].is_null() {
                            continue;
                        }
                        if let Some(first) = k[9][0].as_array_mut().and_then(|a| a.first_mut()) {
                            first[0] = json!(999_999_999u32);
                        }
                    }
                }),
            ),
            (
                "a one-shot continuation with a trail",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if trail(k) {
                            k[8] = json!(k[8].as_u64().unwrap() | 4);
                        }
                    }
                }),
            ),
            (
                "a multi-shot continuation without one",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        k[9] = J::Null;
                    }
                }),
            ),
            (
                "splits past the saved frames",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        let saved = k[1].as_array_mut().unwrap();
                        saved.truncate(4);
                        saved.push(json!([]));
                        saved.push(json!([[0, 99_999]]));
                    }
                }),
            ),
            (
                "a GENERATOR_FIRST split on a non-generator frame",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        let saved = k[1].as_array_mut().unwrap();
                        while saved.len() < 6 {
                            saved.push(json!([]));
                        }
                        saved[5] = json!([[crate::vm::GENERATOR_FIRST, 0]]);
                    }
                }),
            ),
            (
                "a one-shot continuation missing its token",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if k[8].as_u64().unwrap() & 4 != 0 {
                            k[10] = J::Null;
                        }
                    }
                }),
            ),
            (
                "a reachable multi-shot continuation with an unarmed trail",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if trail(k) {
                            k[9][2] = json!(false);
                        }
                    }
                }),
            ),
            (
                "a saved async frame naming an out-of-range coroutine",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if let Some(frame) = k[1].get_mut(0)
                            && frame[7][0] == "a"
                        {
                            frame[7][1] = json!(999_999);
                        }
                    }
                }),
            ),
            (
                "a saved async frame whose coroutine is missing from c.asyncs",
                Box::new(move |st, base| {
                    for (_, k) in conts(st, base) {
                        if !k[11].as_array().unwrap().is_empty() {
                            k[11] = json!([]);
                        }
                    }
                }),
            ),
            (
                "a continuation coroutine whose owner mismatches",
                Box::new(move |st, _base| {
                    for c in st["coroutines"].as_array_mut().unwrap() {
                        if !c[2].is_null() {
                            c[2] = J::Null;
                        }
                    }
                }),
            ),
            (
                "a continuation coroutine whose promise mismatches",
                Box::new(move |st, base| {
                    let handler = conts(st, base)[0].1[2].clone();
                    for c in st["coroutines"].as_array_mut().unwrap() {
                        if !c[2].is_null() {
                            c[1] = handler.clone();
                        }
                    }
                }),
            ),
            (
                "an embedded trailed continuation missing its token",
                Box::new(move |st, base| {
                    let mut one_shot_obj = None;
                    for o in st["heap"].as_array().unwrap() {
                        if o[3][0] == "k" && o[3][8].as_u64().unwrap() & 4 != 0 {
                            let mut copy = o.clone();
                            copy[3][10] = J::Null;
                            one_shot_obj = Some(copy);
                            break;
                        }
                    }
                    let bad_img = one_shot_obj.expect("one-shot continuation");
                    for (id, k) in conts(st, base) {
                        if trail(k) {
                            k[9][0]
                                .as_array_mut()
                                .unwrap()
                                .push(json!([id, bad_img.clone()]));
                        }
                    }
                }),
            ),
            (
                "a delimited scheduler queue naming an out-of-range await coroutine",
                Box::new(move |st, base| {
                    let new_id = base + st["heap"].as_array().unwrap().len();
                    let bad_ds = json!([
                        null,
                        [],
                        true,
                        ["ds", [["r", ["await", 999_999], ["ok", null]]], null, true]
                    ]);
                    st["heap"].as_array_mut().unwrap().push(bad_ds);
                    st["delimited"] = json!(new_id);
                }),
            ),
        ];
        for (what, edit) in cases {
            let bad = tampered(&state, edit);
            match rt.resume(&bad) {
                Ok(_) => panic!("{what}: the state was taken"),
                Err(e) => assert!(
                    e.message.starts_with("Invalid snapshot"),
                    "{what}: {}",
                    e.message
                ),
            }
        }
    }

    #[test]
    fn unreachable_disarmed_continuation_is_not_rearmed_on_restore() {
        let (rt, state) = effect_state();
        // Append an unreachable multi-shot continuation whose trail is disarmed (`armed: false`), as a mid-sweep
        // snapshot or failed fork can leave behind: restore must accept it and never re-arm it.
        let with_dead = tampered(&state, |st, base| {
            let dead = st["heap"]
                .as_array()
                .unwrap()
                .iter()
                .find(|o| o[3][0] == "k" && !o[3][9].is_null())
                .unwrap()
                .clone();
            let mut dead = dead;
            dead[3][9][2] = json!(false);
            let _ = base;
            st["heap"].as_array_mut().unwrap().push(dead);
        });
        let o = rt.resume(&with_dead).unwrap().run().unwrap();
        assert_eq!(o.json().unwrap(), json!([111, 3, 211]));
    }

    #[test]
    fn a_located_error_keeps_its_class_and_message_when_saved() {
        let saved = host_value(&HostError::located("RangeError", "too big"));
        let HostValue::Located(e) = host_value_from(&saved).unwrap() else {
            panic!("expected a located error back");
        };
        assert_eq!(
            (e.name.as_str(), e.message.as_str()),
            (Some("RangeError"), Some("too big"))
        );
    }

    #[test]
    fn data_of_any_depth_saves_and_reads_back_without_recursing() {
        use crate::Data;
        // How deep the data is, taking it apart without recursing, as dropping it would.
        fn depth_of(mut d: Data) -> (usize, Data) {
            let mut n = 0;
            while let Data::Array(mut items) = d {
                d = items.pop().unwrap();
                assert_eq!(items, [Data::Null]);
                n += 1;
            }
            (n, d)
        }
        let leaf = || Data::Object(vec![("k".into(), Data::Bool(true))]);
        let depth = 1_000_000;
        let read = std::thread::Builder::new()
            .stack_size(64 << 10)
            .spawn(move || {
                let mut d = leaf();
                for _ in 0..depth {
                    d = Data::Array(vec![Data::Null, d]);
                }
                let saved = data_value(&d);
                assert_eq!(depth_of(d), (depth, leaf()));
                depth_of(data_from(&saved).unwrap())
            })
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(read, (depth, leaf()));
    }

    #[test]
    fn weak_collection_with_namespace_key_is_refused_on_restore() {
        use std::sync::mpsc;

        use crate::{Namespace, ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            [
                (
                    "ns",
                    HostValue::Namespace(Namespace::new(
                        |_| Ok(Vec::new()),
                        |_| -> crate::Resolved { crate::Failure::missing("none").into() },
                    )),
                ),
                (
                    "pause",
                    HostValue::Function(
                        HostFunction::new_async(move |_, _| {
                            let tx = tx.clone();
                            async move {
                                let _ = tx.send(());
                                std::future::pending::<()>().await;
                                Ok(HostValue::Undefined)
                            }
                        })
                        .idempotent(),
                    ),
                ),
            ]
        });
        let code = r#"
            const wm = new WeakMap([[{}, 1]])
            const ws = new WeakSet([{}])
            const sub = ns.child
            await pause()
            return [wm.has(sub), ws.has(sub)]
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let outcome = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                suspender.suspend(None).unwrap();
            });
            let out = program.run_resumable().unwrap();
            h.join().unwrap();
            out
        });
        let RunOutcome::Suspended(saved) = outcome else {
            panic!("expected suspend");
        };
        let base_heap = saved.state.0["header"]["base"][0].as_u64().unwrap();
        let heap = saved.state.0["state"]["heap"].as_array().unwrap();
        let ns_id = heap
            .iter()
            .enumerate()
            .find_map(|(i, o)| (o[3][0].as_str() == Some("t")).then_some(base_heap + i as u64))
            .expect("namespace object in snapshot");
        for tag in ["wm", "ws"] {
            let mut tampered = saved.state.clone();
            let rest = tampered.0["state"]["heap"].as_array_mut().unwrap();
            let obj = rest
                .iter_mut()
                .find(|o| o[3][0].as_str() == Some(tag))
                .expect("weak collection in snapshot");
            // Replace the key of entry 0 with the namespace object id.
            obj[3][1][1][0][1] = val(&Value::Obj(ns_id as Id));
            tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
            let err = rt
                .resume(&tampered)
                .err()
                .expect("namespace key must be rejected");
            assert!(
                err.message.contains("cannot be a namespace"),
                "{tag}: unexpected error: {}",
                err.message
            );
        }
    }

    /// The shape `natives` keeps, of a fresh image `change` was applied to.
    fn shape_of(change: impl FnOnce(&mut Vm)) -> u64 {
        shape_with(change, natives())
    }

    fn shape_with(change: impl FnOnce(&mut Vm), natives: &Natives) -> u64 {
        let (mut vm, base) = image();
        change(&mut vm);
        let names: Vec<_> = named_natives().map(|(name, _)| name).collect();
        shape(&mut vm, base, natives, &names)
    }

    fn id_of(shape: u64) -> String {
        format!("{}+{shape:016x}", env!("CARGO_PKG_VERSION"))
    }

    /// `Boolean.prototype.toString` and `valueOf` made the other way around: each at the other's id.
    fn swap_boolean_methods(vm: &mut Vm) {
        let proto = vm.realm.boolean_proto as usize;
        let keys = [vm.atoms.lookup("toString"), vm.atoms.lookup("valueOf")].map(Option::unwrap);
        let at = keys.map(|k| vm.heap[proto].props.find(k).unwrap());
        let ids = at.map(|i| match vm.heap[proto].props.items[i].value() {
            Value::Obj(id) => id,
            _ => unreachable!(),
        });
        vm.heap[proto].props.items[at[0]].set_value(Value::Obj(ids[1]));
        vm.heap[proto].props.items[at[1]].set_value(Value::Obj(ids[0]));
        let first = std::mem::replace(
            &mut vm.heap[ids[0] as usize],
            Obj::new(None, Kind::Ordinary),
        );
        let second = std::mem::replace(&mut vm.heap[ids[1] as usize], first);
        vm.heap[ids[0] as usize] = second;
    }

    #[test]
    fn a_state_from_a_build_that_made_its_built_ins_in_another_order_is_refused() {
        assert_eq!(id_of(shape_of(|_| {})), build_id());
        let swapped = id_of(shape_of(swap_boolean_methods));
        assert_ne!(swapped, build_id());
        let state = Snapshot(json!({ "format": FORMAT, "header": { "build": swapped } }));
        let message = header(&state).err().unwrap().message;
        assert_eq!(
            message,
            format!(
                "This state was saved by another forkscript build ({swapped}); this runtime is {}, so it can't resume it.",
                build_id()
            )
        );
    }

    #[test]
    fn the_build_id_holds_no_addresses() {
        // Addresses change with the platform and the build profile, and an optimized build may fold natives with the
        // same code into one: two images, at other addresses, hash the same, and so does one whose natives' addresses
        // are all unknown.
        let shape = shape_of(|_| {});
        assert_eq!(shape, shape_of(|_| {}));
        let unknown = Natives {
            list: natives().list.clone(),
            index: FxHashMap::default(),
            core_heap: natives().core_heap,
            host_natives: natives().host_natives.clone(),
            shape: 0,
        };
        assert_eq!(shape, shape_with(|_| {}, &unknown));
    }
}
