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
//!   saved is refused whole; restoring checks table bounds and frame, stack and handler ranges, but still trusts each
//!   frame's pc and operand stack to fit its bytecode.

use std::collections::VecDeque;
use std::fmt;
use std::sync::Arc;
use std::sync::OnceLock;

use rustc_hash::FxHashMap;
use serde_json::{Value as J, json};

use crate::bytecode::Op;
use crate::effects::work::Pending;
use crate::host::{self, CallKind, Callee, FnEntry, ResultRoot, Settled, Settlement};
use crate::host_function::{HostError, HostFunction, HostValue};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{
    Coroutine, Frame, FrameKind, GENERATOR_FIRST, Handler, Job, NO_YIELD, NativeFn, Reaction,
    Resume, SavedFrame, Vm,
};
use crate::{DiagnosticKind, Json, Limits};

/// A partially enumerated promise combination keeps its result and first decision.
/// Each layout reserves its +4 variant for shared rejection markers.
pub const FORMAT: u64 = 38;
const DETERMINISTIC_FORMAT: u64 = 39;
#[cfg(feature = "labels")]
pub const LABELED_FORMAT: u64 = 40;
#[cfg(feature = "labels")]
const LABELED_DETERMINISTIC_FORMAT: u64 = 41;

fn snapshot_format(state: &J) -> Option<u64> {
    let base = match (
        state.get("labels").is_some(),
        state.get("mathState").is_some(),
    ) {
        (false, false) => Some(FORMAT),
        (false, true) => Some(DETERMINISTIC_FORMAT),
        #[cfg(feature = "labels")]
        (true, false) => Some(LABELED_FORMAT),
        #[cfg(feature = "labels")]
        (true, true) => Some(LABELED_DETERMINISTIC_FORMAT),
        #[cfg(not(feature = "labels"))]
        (true, _) => None,
    }?;
    // The +4 formats extend their respective base only while a published
    // rejection carries a shared marker. Older readers would lose that identity.
    let marked = state["host"]["unhandled"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|row| row.get(2).is_some()));
    Some(if marked { base + 4 } else { base })
}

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
        if crate::builtins::lazy_mask() & (1 << bit) != 0 {
            crate::builtins::ensure(&mut vm, 1 << bit);
        }
    }
    (vm, base)
}

/// Whether a restored run holds what only a run with labels makes: a labeled value, an iterator or a reaction that
/// labels what it gives, or a native frame running in label mode.
#[cfg(feature = "labels")]
fn holds_labels(vm: &Vm, dec: &Dec<'_>) -> bool {
    use crate::builtins::iterator::HelperOp;
    let relabels = |r: &Reaction| matches!(r.inner(), Reaction::Relabel { .. });
    let labeled_frame = |k: &FrameKind| match k {
        FrameKind::Native(crate::native::NativeOp::Labeled, _) => true,
        FrameKind::Native(crate::native::NativeOp::Collections, sub) => {
            *sub == crate::builtins::sets::FROM_ASYNC
        }
        _ => false,
    };
    let saved_labeled = |s: &SavedFrame| {
        !s.label_frames.is_empty()
            || s.frame
                .iter()
                .chain(s.above.iter())
                .any(|f| labeled_frame(&f.kind))
    };
    dec.objects(vm).any(|o| match &o.kind {
        Kind::Labeled { .. } | Kind::LabeledText(_) | Kind::LabeledFrom(_) => true,
        Kind::IterHelper(h) => {
            matches!(h.op, HelperOp::Label(_) | HelperOp::ArrayLike(_))
        }
        Kind::Promise(p) => p.reactions.iter().any(relabels),
        Kind::Continuation(c) => {
            c.saved.as_deref().is_some_and(saved_labeled)
                || c.trail.as_ref().is_some_and(|t| {
                    t.coroutines
                        .values()
                        .any(|(s, _, _)| s.as_deref().is_some_and(saved_labeled))
                })
        }
        Kind::DelimitedScheduler(d) => d
            .queue
            .iter()
            .any(|j| matches!(j, Job::Reaction { reaction, .. } if relabels(reaction))),
        Kind::Generator(
            crate::object::GenState::Suspended(s) | crate::object::GenState::Running(s),
        ) => saved_labeled(s),
        Kind::AsyncGenerator(g) => matches!(
            &g.state,
            crate::object::GenState::Suspended(s) | crate::object::GenState::Running(s)
                if saved_labeled(s)
        ),
        _ => false,
    }) || vm
        .jobs
        .iter()
        .any(|j| matches!(j, Job::Reaction { reaction, .. } if relabels(reaction)))
        || vm.frames.iter().any(|f| labeled_frame(&f.kind))
        || vm
            .coroutines
            .iter()
            .filter_map(|c| c.saved.as_deref())
            .any(saved_labeled)
}

/// The natives made outside the image, with their names.
fn named_natives() -> impl Iterator<Item = (&'static str, NativeFn)> {
    host::snapshot_natives()
        .into_iter()
        .chain(crate::builtins::array::snapshot_natives())
        .chain(crate::promise::snapshot_natives())
        .chain(crate::effects::snapshot_natives())
}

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
    // Bump this semantic ABI when compiler or interpreter behavior changes without
    // changing the positional tables. Precompiled modules need the same value on
    // both sides of the compiler feature boundary.
    h.text("forkscript/compiler-v5/effects-worlds-v1");
    h.n(STD_SLOT_COUNT as u64);
    for (i, id) in std_slots(vm).into_iter().enumerate() {
        h.n(u64::from(id));
        h.n(u64::from(std_slot_lazy_bit(i)));
    }
    // Writing to it can't fail. A labeled frame's step is the labels feature's, which doesn't make another build.
    for op in (0..).map_while(crate::native::NativeOp::from_code) {
        #[cfg(feature = "labels")]
        if matches!(op, crate::native::NativeOp::Labeled) {
            continue;
        }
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
        has_token: std::cell::Cell::new(false),
        scrub_dead: std::cell::Cell::new(false),
        image_ids: FxHashMap::default(),
        image_queue: Vec::new(),
    };
    for o in vm.heap.iter() {
        h.n(o.proto().map_or(u64::MAX, u64::from));
        h.n(o.flags as u64);
        h.n(o.props.len(&vm.heap.shapes) as u64);
        for p in o.props.iter(&vm.heap.shapes) {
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
                h.val(&data.get());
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
        .chain(vm.consts.iter().map(|s| s.get()))
    {
        h.val(&v);
    }
    for p in &vm.protos {
        let _ = write!(h, "{:?}|{};", LogicalCode(&p.code), p.nlocals);
    }
    h.0
}

/// Bytecode has the same ABI on a producer with the compiler and a reader without it.
pub(crate) fn module_build_id() -> String {
    format!("{}+{:016x}", env!("CARGO_PKG_VERSION"), natives().shape)
}

/// Snapshots replay source and hash JSON in the writer's object order. Measure the
/// latter directly because Cargo can unify serde_json's features across packages.
fn snapshot_id(shape: u64) -> String {
    let mut h = Fnv(shape);
    h.n(u64::from(cfg!(feature = "compiler")));
    let _ = serde_json::to_writer(&mut h, &json!({"z":0, "a":1}));
    format!("{}+{:016x}", env!("CARGO_PKG_VERSION"), h.0)
}

pub fn build_id() -> String {
    snapshot_id(natives().shape)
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
            #[cfg(feature = "labels")]
            Value::Lbl(l) => (10, l as u64),
            Value::Token(t) => (11, t),
        };
        self.n(tag);
        self.n(n);
    }
}

fn hex(h: u64) -> String {
    format!("{h:016x}")
}

/// The shape of a run's host globals: their names, the functions among them by label (with whether they have
/// `snapshot` hooks or are durable), and their namespaces, the reference's `hosts` shape, optionally folding in
/// capability scope digests and a boot-modules digest. When `scopes` is empty and `boot_digest` is `None`, the
/// hashed string and digest are identical to the plain globals shape.
pub(crate) fn hosts_id_with(
    globals: &[(String, HostValue)],
    effects: &[(String, crate::HostEffect)],
    modules: &[(String, String)],
    scopes: &[String],
    boot_digest: Option<&str>,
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
            // A labeled global is the value it holds.
            #[cfg(feature = "labels")]
            HostValue::Labeled(l) => shape(l.value(), label, text),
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
    if !modules.is_empty() {
        text.push_str("\0modules:");
        for (alias, name) in modules {
            text.push_str(&format!("{}:{alias}{}:{name}", alias.len(), name.len()));
        }
    }
    if !scopes.is_empty() {
        text.push_str("\0scope:");
        for scope in scopes {
            text.push_str(&format!("{}:{scope};", scope.len()));
        }
    }
    if let Some(boot) = boot_digest {
        text.push_str("\0boot:");
        text.push_str(boot);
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

/// Formats an instruction identically to its logical wire form (omitting ephemeral dense IC slot
/// operands) so `build_id()` and `bytecode_hash()` remain stable across IC compaction.
struct LogicalOp(crate::bytecode::Op);

impl fmt::Debug for LogicalOp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        use crate::bytecode::Op;
        match self.0 {
            Op::GetProp(a, _) => f.debug_tuple("GetProp").field(&a).finish(),
            Op::SetProp(a, _) => f.debug_tuple("SetProp").field(&a).finish(),
            Op::GetMethod(a, _) => f.debug_tuple("GetMethod").field(&a).finish(),
            Op::GetPropLocal(packed, a) => f
                .debug_tuple("GetPropLocal")
                .field(&(packed & 0xffff))
                .field(&a)
                .finish(),
            other => fmt::Debug::fmt(&other, f),
        }
    }
}

struct LogicalCode<'a>(&'a [crate::bytecode::Op]);

impl fmt::Debug for LogicalCode<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list()
            .entries(self.0.iter().copied().map(LogicalOp))
            .finish()
    }
}

/// The bytecode of a compiled program, for checking a restore compiles the same instructions.
pub fn bytecode_hash(program: &crate::bytecode::Program) -> String {
    let mut text = String::new();
    for p in &program.protos {
        text.push_str(&format!(
            "{:?}|{:?}|{}\n",
            LogicalCode(&p.code),
            p.meta.pos,
            p.nlocals
        ));
    }
    text.push_str(&format!("{}", program.consts.len()));
    hex(hash(text.as_bytes()))
}

/// Full content hash of a source-stripped compiled module: bytecode, positions, prototype metadata,
/// constant values (including resolved string texts and BigInts), globals, template strings, and
/// delta string/atom tables. Used by `extension::boot_modules_digest` when source text is absent so
/// stripped boot modules differing only in constants or string literals never collide.
pub(crate) fn stripped_module_hash(
    program: &crate::bytecode::Program,
    atoms: &crate::strings::ModuleStrings,
) -> String {
    use std::io::Write;

    let mut h = Fnv(0xcbf2_9ce4_8422_2325);
    h.n(u64::from(program.names_constructor));

    // Delta string & atom tables (binds every StrId/Atom operand in `code` to its exact text).
    h.text(atoms.delta_text());
    let delta_ends = atoms.delta_ends();
    h.n(delta_ends.len() as u64);
    for &end in delta_ends {
        h.n(u64::from(end));
    }
    let delta_atoms = atoms.delta_atom_str();
    h.n(delta_atoms.len() as u64);
    for &id in delta_atoms {
        h.n(u64::from(id));
    }

    // Constant pool values (with string text resolved so `"red"` vs `"tan"` never collide).
    h.n(program.consts.len() as u64);
    for s in &program.consts {
        let v = s.get();
        h.val(&v);
        if let Value::Str(id) = v {
            h.text(atoms.get(id));
        }
    }

    // BigInt constants.
    h.n(program.bigints.len() as u64);
    for (idx, n) in &program.bigints {
        h.n(u64::from(*idx));
        let (sign, mag) = n.to_bytes_le();
        h.n(match sign {
            num_bigint::Sign::NoSign => 0,
            num_bigint::Sign::Plus => 1,
            num_bigint::Sign::Minus => 2,
        });
        h.n(mag.len() as u64);
        h.0 = fnv(h.0, &mag);
    }

    // Referenced globals by name.
    h.n(program.globals.len() as u64);
    for &a in &program.globals {
        h.text(atoms.text(a));
    }

    // Tagged template sites.
    h.n(program.templates.len() as u64);
    for site in &program.templates {
        h.n(site.cooked.len() as u64);
        for item in &site.cooked {
            match item {
                None => h.n(0),
                Some(Value::Str(id)) => {
                    h.n(1);
                    h.text(atoms.get(*id));
                }
                Some(v) => {
                    h.n(2);
                    h.val(v);
                }
            }
        }
        h.n(site.raw.len() as u64);
        for v in &site.raw {
            h.val(v);
            if let Value::Str(id) = *v {
                h.text(atoms.get(id));
            }
        }
    }

    // Prototypes: metadata, captures, logical opcodes, positions, callees, and member sites.
    h.n(program.protos.len() as u64);
    for p in &program.protos {
        h.text(atoms.text(p.name));
        h.n(u64::from(p.nparams));
        h.n(u64::from(p.meta.length));
        h.n(u64::from(p.nlocals));
        let flags: u8 = u8::from(p.is_async)
            | (u8::from(p.is_generator) << 1)
            | (u8::from(p.is_arrow) << 2)
            | (u8::from(p.is_program) << 3)
            | (u8::from(p.meta.is_module_entry) << 4)
            | (u8::from(p.home) << 5)
            | (u8::from(p.needs_extra) << 6)
            | (u8::from(p.meta.implicit) << 7);
        h.n(u64::from(flags));
        h.n(u64::from(p.class));
        h.n(p.meta.captures.len() as u64);
        for cap in &p.meta.captures {
            match *cap {
                crate::bytecode::Capture::Cell(i) => {
                    h.n(0);
                    h.n(u64::from(i));
                }
                crate::bytecode::Capture::Upval(i) => {
                    h.n(1);
                    h.n(u64::from(i));
                }
            }
        }
        let _ = write!(h, "{:?}|{:?};", LogicalCode(&p.code), p.meta.pos);
        h.n(p.meta.callees.len() as u64);
        for (pc, name) in &p.meta.callees {
            h.n(u64::from(*pc));
            h.text(name);
        }
        h.n(p.meta.sites.len() as u64);
        for &(pc, [obj_off, key_off]) in &p.meta.sites {
            h.n(u64::from(pc));
            h.n(u64::from(obj_off));
            h.n(u64::from(key_off));
        }
    }

    hex(h.0)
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
        Value::Token(_) => J::from("tok"),
        Value::Uninit => J::from("i"),
        #[cfg(feature = "labels")]
        Value::Lbl(l) => J::from(format!("l{l}")),
    }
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

fn opt_id(id: Option<Id>) -> J {
    id.map_or(J::Null, J::from)
}

// ---------- capture ----------

/// What a capture needs to know beyond the VM.
pub struct Capture<'c> {
    pub code: &'c str,
    /// Whether the program was compiled in erasable TypeScript mode.
    pub typescript: bool,
    pub active: std::time::Duration,
    pub carried: crate::cpu::Carried,
}

struct Enc<'v> {
    vm: &'v Vm,
    natives: &'v Natives,
    protos: FxHashMap<usize, usize>,
    has_token: std::cell::Cell<bool>,
    scrub_dead: std::cell::Cell<bool>,
    // Arc identity never leaves the writer. The wire contains only table indices.
    image_ids: FxHashMap<(usize, bool), usize>,
    image_queue: Vec<(Arc<Obj>, bool)>,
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
        has_token: std::cell::Cell::new(false),
        scrub_dead: std::cell::Cell::new(false),
        image_ids: FxHashMap::default(),
        image_queue: Vec::new(),
    };
    let state = enc.state(c).map_err(|e| Refusal::Other(e.message))?;
    let base = vm.snapshot_base;
    // The run accepted its source when it started: it compiles again whatever its size.
    let fresh = &mut crate::strings::Strings::fresh();
    let program = crate::run::compile(c.code, c.typescript, fresh, c.code.len())
        .map_err(|e| Refusal::Other(e.message))?;
    let limits = *vm.limits;
    // Deep metadata is saved flat: as plain JSON, it would pass the nesting limit of the JSON reader in `from_bytes`.
    let (metadata, metadata_data) = vm.host.run.update_metadata(|m| {
        let deep = nested_past(m, FLAT_METADATA);
        let json = if deep { J::Null } else { m.to_json() };
        (json, (deep || !well_formed(m)).then(|| data_value(m)))
    });
    let mut header = json!({
        "build": build_id(),
        "hosts": hosts_id_with(
            &vm.host.globals,
            &vm.host.effects,
            &vm.host.modules,
            vm.host.scope_ids(),
            vm.host.boot_digest(),
        ),
        "globalsHosts": hosts_id_with(&vm.host.globals, &[], &vm.host.modules, vm.host.scope_ids(), vm.host.boot_digest()),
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
    // Omitted in plain JavaScript mode, so JavaScript snapshots stay byte-for-byte as they were.
    if c.typescript {
        header["source"]["typescript"] = json!(true);
    }
    // Omitted for a source with no wrapper lines, so ordinary snapshots stay byte-for-byte as they were.
    if vm.source.line_offset > 0 {
        header["source"]["lineOffset"] = json!(vm.source.line_offset);
    }
    // Likewise omitted for a source that wasn't lowered with a position map.
    if let Some(positions) = &vm.source.positions {
        header["source"]["positions"] = json!(positions.to_parts());
    }
    if let Some(n) = limits.max_heap_bytes {
        header["limits"]["maxHeapBytes"] = json!(n);
    }
    // Omitted when unset, so other snapshots stay byte-for-byte as they were.
    if let Some(n) = limits.max_result_bytes {
        header["limits"]["maxResultBytes"] = json!(n);
    }
    // Each omitted when unset, so a snapshot of a run with the default caps stays byte-for-byte as it was.
    for (key, set) in [
        ("maxObjects", limits.max_objects),
        ("maxStrings", limits.max_strings),
        ("maxArrayLength", limits.max_array_length),
    ] {
        if let Some(n) = set {
            header["limits"][key] = json!(n);
        }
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
    // A run with a step budget goes on from the steps it took: saved with it, so a resume doesn't hand it a fresh one.
    // Without the limit nothing is written, so an ordinary state is byte for byte what it always was.
    if let Some(n) = limits.max_steps {
        header["limits"]["maxSteps"] = json!(n);
        header["budget"]["stepsUsed"] = json!(vm.steps_used());
    }
    let format = snapshot_format(&state).expect("the current build can save its own state");
    Ok(Snapshot(
        json!({ "format": format, "header": header, "state": state }),
    ))
}

impl Enc<'_> {
    fn val(&self, v: &Value) -> J {
        if matches!(v, Value::Token(_)) {
            if self.scrub_dead.get() {
                return val(&Value::Undef);
            }
            self.has_token.set(true);
        }
        #[cfg(feature = "labels")]
        if let Value::Lbl(id) = *v {
            let labeled = (id as usize) < self.vm.heap.len()
                && matches!(
                    &self.vm.heap[id as usize].kind,
                    Kind::Labeled { .. } | Kind::LabeledText(_) | Kind::LabeledFrom(_)
                );
            if self.scrub_dead.get() || self.vm.gc_is_doomed(Value::Lbl(id)) || !labeled {
                return val(&Value::Undef);
            }
        }
        val(v)
    }

    fn cell_slot(&self, ci: usize, s: &Slot, live: Option<&(Vec<bool>, Vec<bool>)>) -> J {
        let dead = live.is_some_and(|(_, cells)| !cells.get(ci).copied().unwrap_or(false));
        let prev = self.scrub_dead.replace(dead);
        let j = self.slot(s);
        self.scrub_dead.set(prev);
        j
    }

    fn heap_obj(&mut self, id: usize, o: &Obj, live: Option<&(Vec<bool>, Vec<bool>)>) -> R<J> {
        // A doomed mid-sweep object can hold stale atom/combinator/reused-labeled ids; save what the sweep leaves.
        if self.vm.gc_is_doomed(Value::Obj(id as Id)) {
            return Ok(json!([J::Null, 0, [], "o"]));
        }
        let dead = live.is_some_and(|(objs, _)| !objs.get(id).copied().unwrap_or(false));
        let prev = self.scrub_dead.replace(dead);
        let r = self.obj(o);
        self.scrub_dead.set(prev);
        r
    }

    fn slot(&self, s: &Slot) -> J {
        self.val(&s.get())
    }

    fn slots(&self, items: &[Slot]) -> J {
        J::Array(items.iter().map(|s| self.slot(s)).collect())
    }

    fn vals(&self, items: &[Value]) -> J {
        J::Array(items.iter().map(|v| self.val(v)).collect())
    }

    fn outcome(&self, o: &Result<Value, Value>) -> J {
        match o {
            Ok(v) => json!(["ok", self.val(v)]),
            Err(e) => json!(["err", self.val(e)]),
        }
    }

    /// A crossing to the host in progress (`cross::Cross`).
    fn cross(&self, c: &crate::cross::Cross) -> J {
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
                    } => json!(["a", self.val(target), out, len, i]),
                    Step::Object {
                        target,
                        out,
                        names,
                        i,
                    } => json!(["o", self.val(target), out, self.vals(names), i]),
                };
                json!([self.val(&v.holder), self.val(&v.key), v.depth, step])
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
            self.vals(&c.roots),
            self.vals(&c.crossed),
            stack,
            self.vals(&c.ancestors),
            json!(["result"]),
            waiting,
            c.owed
        ])
    }

    /// The live entries with their logical positions, which iterators and native frames hold.
    fn map(&self, m: &OrderedMap) -> J {
        let entries: Vec<J> = m
            .positioned()
            .map(|(p, k, v)| json!([p, self.val(&k), self.val(&v)]))
            .collect();
        json!([m.end(), entries])
    }

    /// The live set items with their logical positions (same wire shape as `map`, with `undefined` values).
    fn set(&self, s: &OrderedSet) -> J {
        let undef = self.val(&Value::Undef);
        let entries: Vec<J> = s
            .positioned()
            .map(|(p, k)| json!([p, self.val(&k), undef]))
            .collect();
        json!([s.end(), entries])
    }

    fn reaction(&self, r: &Reaction) -> J {
        let mut record = match r.inner() {
            Reaction::Context(_) => unreachable!("a reaction has only one context"),
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
            } => json!([
                "then",
                self.val(&on_ful.get()),
                self.val(&on_rej.get()),
                derived
            ]),
            Reaction::Await(c) => json!(["await", c]),
            Reaction::Resolve(t) => json!(["resolve", t]),
            Reaction::Host(t, i) => json!(["host", t, i]),
            Reaction::Comb { comb, index } => json!(["comb", comb, index]),
            Reaction::Finally { cleanup, derived } => {
                json!(["finally", self.val(&cleanup.get()), derived])
            }
            Reaction::Restore { derived, value, ok } => {
                let o = if *ok {
                    Ok(value.get())
                } else {
                    Err(value.get())
                };
                json!(["restore", derived, self.outcome(&o)])
            }
            Reaction::Program => json!(["program"]),
            Reaction::Cross(id) => json!(["cross", id]),
            Reaction::AwaitGen(g) => json!(["awaitgen", g]),
            Reaction::GenReturn(g) => json!(["genreturn", g]),
            Reaction::FromSync { made, done, close } => {
                json!(["fromsync", made, done, opt_id(*close)])
            }
            #[cfg(feature = "labels")]
            Reaction::Relabel { target, set } => json!(["relabel", target, set]),
        };
        if let Some(env) = r.environment()
            && let J::Array(fields) = &mut record
        {
            fields.push(json!(env));
        }
        record
    }

    fn host_value(&self, v: &HostValue) -> J {
        host_value_checked(v, Some(&self.has_token))
    }

    fn state(&mut self, c: &Capture) -> R<J> {
        let state = self.state_inner(c, None)?;
        if !self.has_token.get() {
            return Ok(state);
        }
        // Slow path: a token appeared somewhere in the VM; check reachability so discarded
        // temporary tokens in uncollected garbage do not block `Session::save`.
        let masks = reachable_masks(self.vm);
        self.has_token.set(false);
        self.image_ids.clear();
        self.image_queue.clear();
        let state = self.state_inner(c, Some(&masks))?;
        if self.has_token.get() {
            return Err(SnapshotError::new(
                "opaque host tokens cannot be saved in a snapshot.",
            ));
        }
        Ok(state)
    }

    fn state_inner(&mut self, c: &Capture, live: Option<&(Vec<bool>, Vec<bool>)>) -> R<J> {
        let vm = self.vm;
        let base = vm.snapshot_base;
        let (texts, atoms) = vm.atoms.save_from(base.bufs, base.atoms);
        let baseline = baseline(vm, c.code, c.typescript)?;
        let mut changed = Vec::new();
        for (id, o) in vm.heap.iter().enumerate().take(base.heap) {
            let now = self.heap_obj(id, o, live)?;
            let fresh = baseline.get(id);
            if fresh != Some(&now) {
                changed.push(json!([id, now]));
            }
        }
        let mut rest = Vec::new();
        for (offset, o) in vm.heap.iter().skip(base.heap).enumerate() {
            rest.push(self.heap_obj(base.heap + offset, o, live)?);
        }
        // A before-image may itself contain a continuation. Keep the graph flat,
        // even for a long chain or many trails sharing one storage allocation.
        let mut images = Vec::with_capacity(self.image_queue.len());
        while let Some((image, dead)) = self.image_queue.get(images.len()).cloned() {
            self.scrub_dead.set(dead);
            images.push(self.obj(&image)?);
        }
        self.scrub_dead.set(false);
        let mut global_map: Vec<(&u32, &Value)> = vm.global_map.iter().collect();
        global_map.sort_by_key(|(a, _)| **a);
        let host = self.host(c)?;
        let cells_from = base.cells.min(vm.cells.len());
        let mut state = json!({
            "strings": texts
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    if vm.atoms.string_slot_free((base.bufs + i) as u32) {
                        J::Null
                    } else if s.builtin {
                        json!([s.text, s.builder, true])
                    } else {
                        json!([s.text, s.builder])
                    }
                })
                .collect::<Vec<_>>(),
            "atoms": atoms,
            "cells": vm.cells[cells_from..]
                .iter()
                .enumerate()
                .map(|(i, s)| self.cell_slot(cells_from + i, s, live))
                .collect::<Vec<_>>(),
            "changed": changed,
            "heap": rest,
            "stack": vm.stack.iter().map(|s| self.slot(s)).collect::<Vec<_>>(),
            "frames": vm.frames.iter().map(|f| self.frame(f)).collect::<R<Vec<_>>>()?,
            "handlers": vm.handlers_ref().iter().map(handler).collect::<Vec<_>>(),
            "globals": self.vals(&vm.globals),
            "code": vm.protos.len(),
            "globalMap": global_map
                .iter()
                .map(|(a, v)| json!([a, self.val(v)]))
                .collect::<Vec<_>>(),
            "templates": vm.template_objs_ref().iter().map(|t| opt_id(*t)).collect::<Vec<_>>(),
            "jobs": vm.jobs.iter().map(|j| self.job(j)).collect::<Vec<_>>(),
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
            "std": std_slots(vm).as_slice(),
            "loaded": vm.realm.std.loaded,
            "host": host,
        });
        if let Some(cursor) = vm.host.providers.as_ref().and_then(|p| p.math_state) {
            state["mathState"] = cursor.to_string().into();
        }
        // A missing inbox means no host deliveries are queued.
        if !vm.inbox.is_empty() {
            state["inbox"] = J::Array(
                vm.inbox
                    .iter()
                    .map(|(p, s)| self.settlement(*p, s))
                    .collect::<R<_>>()?,
            );
        }
        // Absent fields already denote the root world and an idle scheduler.
        // Ordinary programs need none of the effect tables.
        if vm.heap.world != 0 {
            state["world"] = vm.heap.world.into();
        }
        if let Some(worlds) = vm.heap.worlds.as_deref() {
            state["worlds"] = worlds_json(vm, worlds);
        }
        if let Some(delimited) = vm.delimited {
            state["delimited"] = delimited.into();
        }
        if !images.is_empty() {
            state["trailImgs"] = J::Array(images);
        }
        // Only a session's state has one (`session.rs`).
        if let Some(s) = &vm.session {
            state["session"] = json!({ "exports": s.exports.as_ref().map(|v| self.val(v)) });
        }
        // The boot image's own cells, which a boot run's base covers and a resumed run rebuilds from the image.
        if base.cells > 0 {
            state["bootCells"] = json!(
                vm.cells[..cells_from]
                    .iter()
                    .enumerate()
                    .map(|(i, s)| self.cell_slot(i, s, live))
                    .collect::<Vec<_>>()
            );
        }
        // Only runs that loaded named modules emit `modules`, keeping single-file snapshots unchanged. A boot run's
        // loaded sources start with the boot image's, which a resumed run rebuilds rather than saves.
        let boot_sources = vm.host.boot().map_or(0, |boot| boot.loaded_sources.len());
        if let Some(loaded) = vm.loaded_code.as_deref()
            && (loaded.sources.len() > boot_sources
                || (boot_sources > 0 && !loaded.loads.is_empty()))
        {
            let stripped = loaded.sources[boot_sources..]
                .iter()
                .find(|s| s.source_stripped)
                .or_else(|| {
                    loaded.loads.iter().flatten().find_map(|&idx| {
                        loaded
                            .sources
                            .get(idx as usize)
                            .filter(|s| s.source_stripped)
                    })
                });
            if let Some(stripped) = stripped {
                return Err(SnapshotError::new(format!(
                    "The run can't be saved because module {} was loaded without source text.",
                    stripped.name
                )));
            }
            state["modules"] = json!({
                "sources": loaded.sources[boot_sources..]
                    .iter()
                    .map(|s| {
                        if let Some(positions) = &s.source.positions {
                            json!([
                                &*s.name,
                                &*s.source.text,
                                s.typescript,
                                s.source.line_offset,
                                positions.to_parts()
                            ])
                        } else if s.source.line_offset > 0 {
                            json!([&*s.name, &*s.source.text, s.typescript, s.source.line_offset])
                        } else if s.typescript {
                            json!([&*s.name, &*s.source.text, true])
                        } else {
                            json!([&*s.name, &*s.source.text])
                        }
                    })
                    .collect::<Vec<_>>(),
                "loads": loaded.loads,
            });
        }
        // Only a run with labels on has them (`label_vm.rs`): its interned label sets, its built-ins' frames in label
        // mode, and the labels its result held.
        #[cfg(feature = "labels")]
        // A run that never held a labeled value saves what a run with labels off does (`LabelState::live`).
        if let Some(l) = vm.labels.as_deref()
            && l.live.get()
        {
            state["labels"] = json!({
                "sets": l
                    .saved_sets()
                    .iter()
                    .map(|s| match s {
                        Ok(labels) => labels_json(labels),
                        Err((a, b)) => json!([a, b]),
                    })
                    .collect::<Vec<_>>(),
                "frames": l
                    .frames
                    .borrow()
                    .iter()
                    .map(|w| {
                        w.map_or(J::Null, |w| {
                            let mut f = json!([
                                w.op.code(),
                                w.sub,
                                w.set,
                                w.carry,
                                w.native,
                                w.store,
                                w.allowed
                            ]);
                            // `new` of the built-in, only when it is: a frame of a call reads as before.
                            if w.constructed
                                && let J::Array(f) = &mut f
                            {
                                f.push(J::Bool(true));
                            }
                            f
                        })
                    })
                    .collect::<Vec<_>>(),
                "crossed": l.crossed.get(),
                "classes": vm
                    .label_classes()
                    .iter()
                    .map(|(f, c, name)| match name {
                        Some(name) => json!([f, c, &**name]),
                        None => json!([f, c]),
                    })
                    .collect::<Vec<_>>(),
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
                self.host_value(&data),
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
            let args = J::Array(call.args.iter().map(|v| self.host_value(v)).collect());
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
            "unhandled": h
                .unhandled
                .iter()
                .map(|(p, v, marker)| match marker {
                    Some(id) => json!([p, self.val(v), id]),
                    None => json!([p, self.val(v)]),
                })
                .collect::<Vec<_>>(),
            "modules": modules
                .iter()
                .map(|(k, v)| json!([k, self.val(v)]))
                .collect::<Vec<_>>(),
            "namespaces": namespaces
                .iter()
                .map(|(k, v)| json!([k, self.val(v)]))
                .collect::<Vec<_>>(),
            "calls": calls,
        }))
    }

    fn obj(&mut self, o: &Obj) -> R<J> {
        let props: Vec<J> = o
            .props
            .iter(&self.vm.heap.shapes)
            .map(|p| json!([p.key, self.val(&p.value()), p.flags]))
            .collect();
        Ok(json!([
            opt_id(o.proto()),
            o.flags,
            props,
            self.kind(&o.kind)?
        ]))
    }

    fn kind(&mut self, k: &Kind) -> R<J> {
        Ok(match k {
            Kind::Ordinary => J::from("o"),
            Kind::Array(items) => json!(["a", self.slots(items)]),
            Kind::Arguments(items) => json!(["g", self.slots(items)]),
            Kind::Closure(c) => {
                let proto = self.proto(&c.proto)?;
                json!([
                    "c",
                    proto,
                    c.upvals.to_vec(),
                    self.slot(&c.this),
                    self.slot(&c.home),
                    self.slot(&c.fields)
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
                json!(["n", i, self.slot(data), name, length, ctor])
            }
            Kind::Bound(b) => json!(["b", self.val(&b.0), self.val(&b.1), self.vals(&b.2)]),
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
                let state = match &d.reactions {
                    PromiseState::PendingNone
                    | PromiseState::PendingOne(_)
                    | PromiseState::PendingMany(_) => json!(["pending"]),
                    PromiseState::Fulfilled(v) => json!(["ok", self.val(&v.get())]),
                    PromiseState::Rejected(e) => json!(["err", self.val(&e.get())]),
                };
                let reactions: Vec<J> = d
                    .reactions
                    .iter()
                    .map(|r| {
                        let encoded = self.reaction(r);
                        match r.scheduler() {
                            Some(s) => json!([encoded, s]),
                            None => encoded,
                        }
                    })
                    .collect();
                json!(["p", state, reactions, call_site(&d.site), thrown(&d.thrown)])
            }
            Kind::Map(m) => json!(["m", self.map(m)]),
            Kind::Set(s) => json!(["s", self.set(s)]),
            Kind::WeakMap(m) => json!(["wm", self.map(m)]),
            Kind::WeakSet(s) => json!(["ws", self.set(s)]),
            Kind::Generator(g) => json!(["gen", self.gen_state(g)?]),
            Kind::ArrayIter { target, pos, kind } => json!(["ai", target, pos, iter_kind(*kind)]),
            Kind::MapIter { target, pos, kind } => json!(["mi", target, pos, iter_kind(*kind)]),
            Kind::ExoticIter { target, pos, kind } => {
                json!(["xi", target, pos, iter_kind(*kind)])
            }
            Kind::StrIter { s, pos } => json!(["si", s, pos]),
            Kind::Cross(c) => self.cross(c),
            Kind::ListIter { items, pos } => json!(["li", self.vals(items), pos]),
            Kind::Namespace(ns) => json!(["t", (!ns.is_root()).then_some(ns.parent), ns.name]),
            Kind::HostItems(hooks) => match hooks[2] {
                Value::Undef => json!(["hi", self.val(&hooks[0]), self.val(&hooks[1])]),
                del => json!([
                    "hi",
                    self.val(&hooks[0]),
                    self.val(&hooks[1]),
                    self.val(&del)
                ]),
            },
            Kind::Resolvers { promise, done } => json!(["r", promise, done]),
            Kind::Combinator(c) => {
                let kind = match c.kind {
                    CombKind::All => 0,
                    CombKind::AllSettled => 1,
                    CombKind::Any => 2,
                    CombKind::Race => 3,
                };
                json!([
                    "cb",
                    kind,
                    c.promise,
                    self.vals(&c.values),
                    c.remaining,
                    c.decided
                ])
            }
            Kind::RegExp(r) => json!(["re", r.source(), r.flags(), num(r.last_index)]),
            Kind::Date(t) => json!(["d", num(*t)]),
            Kind::Bytes(b) => json!(["y", b.store, b.start, b.len, b.buffer, b.elem.code()]),
            Kind::Storage(data) => json!(["st", bytes_hex(data)]),
            // Hexadecimal converts in linear time either way; decimal is quadratic for large values.
            Kind::BigInt(n) => json!(["bi", n.to_big().to_str_radix(16)]),
            #[cfg(feature = "labels")]
            Kind::Labeled { value, set } => json!(["lb", self.val(value), set]),
            #[cfg(feature = "labels")]
            Kind::LabeledText(t) => {
                let parts: Vec<J> = t
                    .parts
                    .iter()
                    .map(|p| json!([p.start, p.end, p.set]))
                    .collect();
                json!(["lt", self.val(&t.value), t.set, parts])
            }
            #[cfg(feature = "labels")]
            Kind::LabeledFrom(f) => {
                let inputs: Vec<J> = f
                    .inputs
                    .iter()
                    .map(|(v, set)| json!([self.val(v), set]))
                    .collect();
                json!(["lf", self.val(&f.value), f.set, &*f.op, inputs])
            }
            Kind::TextDecoder(d) => {
                json!(["td", d.fatal, d.ignore_bom, bytes_hex(&d.queued), d.seen])
            }
            Kind::IterHelper(h) => {
                use crate::builtins::iterator::{HelperOp, HelperState};
                let op = match &h.op {
                    HelperOp::Wrap => json!(["wrap"]),
                    HelperOp::Map(f) => json!(["map", self.val(f)]),
                    HelperOp::Filter(f) => json!(["filter", self.val(f)]),
                    HelperOp::Take(n) => json!(["take", num(*n)]),
                    HelperOp::Drop(n) => json!(["drop", num(*n)]),
                    HelperOp::FlatMap(f, inner) => json!([
                        "flatmap",
                        self.val(f),
                        inner.map_or(J::Null, |(a, b)| json!([self.val(&a), self.val(&b)]))
                    ]),
                    #[cfg(feature = "labels")]
                    HelperOp::Label(set) => json!(["label", set]),
                    #[cfg(feature = "labels")]
                    HelperOp::ArrayLike(set) => json!(["arraylike", set]),
                };
                let state = match h.state {
                    HelperState::Start => 0,
                    HelperState::Suspended => 1,
                    HelperState::Running => 2,
                    HelperState::Done => 3,
                };
                json!([
                    "ih",
                    self.val(&h.iter),
                    self.val(&h.next),
                    op,
                    num(h.counter),
                    state,
                    self.val(&h.site)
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
                    .map(|r| json!([r.kind, self.val(&r.value), r.promise, r.ticket]))
                    .collect();
                json!([
                    "ag",
                    self.gen_state(&a.state)?,
                    phase,
                    queue,
                    opt_id(a.shared)
                ])
            }
            Kind::AsyncFromSync { sync, next } => json!(["afs", sync, self.slot(next)]),
            Kind::Accessor(a) => {
                json!(["acc", self.val(&a.get.get()), self.val(&a.set.get())])
            }
            Kind::EffectOp(op) => json!(["eo", op.name, op.key, op.named]),
            Kind::EffectNamespace(ns) => json!(["en", ns.name, ns.prefix, ns.lexical]),
            Kind::SharedCell(v) => json!(["sc", self.val(v)]),
            Kind::HandlerSpec(s) => json!([
                "hs",
                s.clauses
                    .iter()
                    .map(|(k, f)| json!([k, self.val(f)]))
                    .collect::<Vec<_>>(),
                self.val(&s.wildcard),
                self.val(&s.ret),
                self.val(&s.throw),
                s.flags
            ]),
            Kind::Handler(h) => json!([
                "hd",
                h.spec,
                h.world,
                h.parent,
                opt_id(h.saved_delimited),
                opt_id(h.async_settling),
                opt_id(h.work),
                opt_id(h.aliases),
                h.flags
            ]),
            Kind::HandlerEnv(e) => json!([
                "he",
                e.handler,
                e.world,
                opt_id(e.parent),
                match e.pending.as_deref() {
                    None => J::Null,
                    Some(Pending::Waiting(r)) =>
                        json!(["wait", self.reaction(r), opt_id(r.scheduler())]),
                    Some(Pending::Ready(s, pos, j)) =>
                        json!(["ready", opt_id(*s), pos, self.job(j)]),
                    Some(Pending::Task(d, t)) => json!(["task", *d, *t]),
                },
                match &e.parked {
                    Some(s) => self.saved(s)?,
                    None => J::Null,
                }
            ]),
            Kind::DelimitedScheduler(d) => json!([
                "ds",
                d.queue.iter().map(|j| self.job(j)).collect::<Vec<_>>(),
                opt_id(d.prev),
                d.active
            ]),
            Kind::Abort(v) => json!(["ab", self.val(v)]),
            Kind::ResourceGuard(g) => json!([
                "rg",
                g.name,
                g.flags,
                self.val(&g.on_fork),
                self.val(&g.on_suspend),
                self.val(&g.on_abort)
            ]),
            Kind::Continuation(c) => {
                let saved = match &c.saved {
                    Some(s) => self.saved(s)?,
                    None => J::Null,
                };
                let trail = match &c.trail {
                    None => J::Null,
                    Some(t) => {
                        let mut objs: Vec<_> = t.objs.iter().collect();
                        objs.sort_by_key(|(id, _)| **id);
                        let mut images = Vec::with_capacity(objs.len());
                        for (id, o) in objs {
                            let dead = self.scrub_dead.get();
                            let key = (Arc::as_ptr(o) as usize, dead);
                            let index = self.image_ids.entry(key).or_insert_with(|| {
                                let index = self.image_queue.len();
                                self.image_queue.push((o.clone(), dead));
                                index
                            });
                            images.push(json!([id, *index]));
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
                                .map(|(c, s)| json!([c, self.slot(s)]))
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
                    opt_id(c.async_settling)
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
            s.stack
                .iter()
                .map(|slot| self.slot(slot))
                .collect::<Vec<_>>(),
            s.handlers.iter().map(handler).collect::<Vec<_>>(),
            s.started
        ]);
        // A generator alone has a GENERATOR_FIRST split and no child frames.
        // It still needs to switch stacks when its caller resumes it.
        if (!s.above.is_empty() || !s.splits.is_empty())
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
        #[cfg(feature = "labels")]
        if !s.label_frames.is_empty()
            && let J::Array(items) = &mut out
        {
            items.resize_with(6, || json!([]));
            items.push(J::Array(
                s.label_frames
                    .iter()
                    .map(|(i, w)| {
                        json!([
                            i,
                            w.set,
                            w.carry,
                            w.native,
                            w.store,
                            w.allowed,
                            w.constructed
                        ])
                    })
                    .collect(),
            ));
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
            self.vals(&f.extra),
            f.argc,
            kind,
            f.is_base,
            f.yield_pc
        ]))
    }

    fn coroutine(&self, c: &Coroutine) -> R<J> {
        // The sweep releases a captured coroutine with its owner. Keep
        // its index stable but omit the owner's stale frame and references.
        if c.owner
            .is_some_and(|id| self.vm.gc_is_doomed(Value::Obj(id)))
        {
            return Ok(json!([null, null, null, null]));
        }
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
            Job::Reaction {
                reaction,
                value,
                thrown: t,
                ok,
            } => {
                let o = if *ok {
                    Ok(value.get())
                } else {
                    Err(value.get())
                };
                json!(["r", self.reaction(reaction), self.outcome(&o), thrown(t)])
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => json!([
                "t",
                promise,
                self.val(&thenable.get()),
                self.val(&then.get()),
                opt_id(*env)
            ]),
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
                    self.host_value(data),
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
        && !host_has_token(v)
}

/// Iteratively checks whether `root` or any nested value (including `HostValue::Located`
/// cause/fields) holds a [`HostValue::Token`].
fn host_has_token(root: &HostValue) -> bool {
    let mut stack = vec![root];
    while let Some(v) = stack.pop() {
        match v {
            HostValue::Token(_) => return true,
            HostValue::Array(items) => stack.extend(items.iter().flatten()),
            HostValue::Object(fields) => stack.extend(fields.iter().map(|(_, v)| v)),
            HostValue::Map(entries) => {
                for (k, v) in entries {
                    stack.push(k);
                    stack.push(v);
                }
            }
            HostValue::Set(items) => stack.extend(items.iter()),
            HostValue::Error(e) | HostValue::Located(e) => {
                if let Some(c) = e.cause.as_deref() {
                    stack.push(c);
                }
                stack.extend(e.fields.iter().map(|(_, v)| v));
            }
            HostValue::Function(f) => stack.extend(f.properties.iter().map(|(_, v)| v)),
            HostValue::Durable(f) => stack.extend(f.properties.iter().map(|(_, v)| v)),
            #[cfg(feature = "labels")]
            HostValue::Labeled(l) => stack.push(l.value()),
            _ => {}
        }
    }
    false
}

/// Computes `(live_objs, live_cells)` reachable from `vm`'s roots so unreachable dead heap/cell
/// slots holding discarded temporary tokens do not falsely block snapshotting.
fn reachable_masks(vm: &Vm) -> (Vec<bool>, Vec<bool>) {
    use crate::reach::Ref;
    let mut objects = vec![false; vm.heap.len()];
    let mut cells = vec![false; vm.cells.len()];
    let mut work: Vec<Id> = Vec::new();
    let mut see = |r: Ref, work: &mut Vec<Id>| match r {
        Ref::Obj(id) => {
            if let Some(seen) = objects.get_mut(id as usize)
                && !*seen
            {
                *seen = true;
                work.push(id);
            }
        }
        Ref::Cell(c) => {
            if let Some(seen) = cells.get_mut(c as usize)
                && !*seen
            {
                *seen = true;
                let obj = match vm.cells[c as usize].get() {
                    Value::Obj(id) => Some(id),
                    Value::Big(id) if crate::builtins::bigint::on_heap(id) => Some(id),
                    #[cfg(feature = "labels")]
                    Value::Lbl(id) => Some(id),
                    _ => None,
                };
                if let Some(id) = obj
                    && let Some(seen) = objects.get_mut(id as usize)
                    && !*seen
                {
                    *seen = true;
                    work.push(id);
                }
            }
        }
        Ref::Str(_) | Ref::Atom(_) | Ref::Shape(_) => {}
    };
    crate::reach::roots(vm, &mut |r| see(r, &mut work));
    while let Some(id) = work.pop() {
        let o = &vm.heap[id as usize];
        let mut found = Vec::new();
        crate::reach::head(o, &mut |r| found.push(r));
        crate::reach::bulk_of::<false>(o, &vm.heap.shapes, 0, usize::MAX, &mut |r| found.push(r));
        for r in found {
            see(r, &mut work);
        }
    }
    (objects, cells)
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
fn baseline(vm: &Vm, code: &str, typescript: bool) -> R<Vec<J>> {
    let mut atoms = crate::strings::Strings::fresh();
    let program = crate::run::compile(code, typescript, &mut atoms, code.len())
        .map_err(|e| SnapshotError::new(e.message))?;
    let h = &vm.host;
    let mut host = host::RunHost::new(
        h.globals.clone(),
        h.effects.clone(),
        h.modules.clone(),
        h.translate,
        h.run.clone(),
        h.continuation_key.clone(),
    );
    host.extra = h.extra.clone();
    #[cfg(feature = "labels")]
    host.set_labels(h.label_hook(), h.derivations());
    // A boot run's base starts from the boot image, as the run did.
    if let Some(boot) = vm.host.boot() {
        let (fresh, _, _) = crate::run::init_boot_vm(host, *vm.limits, boot, &program, &atoms)
            .map_err(SnapshotError::new)?;
        let mut enc = Enc {
            protos: fresh
                .protos
                .iter()
                .enumerate()
                .map(|(i, p)| (Arc::as_ptr(p) as usize, i))
                .collect(),
            vm: &fresh,
            natives: natives(),
            has_token: std::cell::Cell::new(false),
            scrub_dead: std::cell::Cell::new(false),
            image_ids: FxHashMap::default(),
            image_queue: Vec::new(),
        };
        return fresh.heap.iter().map(|o| enc.obj(o)).collect::<R<Vec<_>>>();
    }
    let mut fresh = Vm::new(host, *vm.limits, atoms);
    fresh.setup();
    crate::builtins::ensure_program(&mut fresh, &program);
    host::install(&mut fresh, &program.globals);
    let mut enc = Enc {
        vm: &fresh,
        natives: natives(),
        protos: FxHashMap::default(),
        has_token: std::cell::Cell::new(false),
        scrub_dead: std::cell::Cell::new(false),
        image_ids: FxHashMap::default(),
        image_queue: Vec::new(),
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
        #[cfg(feature = "labels")]
        HostValue::Labeled(l) => collect_functions(l.value(), out),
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
#[cfg(test)]
fn host_value(v: &HostValue) -> J {
    host_value_checked(v, None)
}

fn host_value_checked<'v>(v: &'v HostValue, has_token: Option<&std::cell::Cell<bool>>) -> J {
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
            HostValue::Located(e) => {
                if let Some(flag) = has_token
                    && (e.cause.as_deref().is_some_and(host_has_token)
                        || e.fields.iter().any(|(_, fv)| host_has_token(fv)))
                {
                    flag.set(true);
                }
                nodes.push(scalar_node(v));
            }
            #[cfg(feature = "labels")]
            HostValue::Labeled(l) => {
                nodes.push(labels_node(l.labels(), l.parts()));
                next.push(Next::Value(l.value()));
            }
            _ => {
                if matches!(v, HostValue::Token(_))
                    && let Some(flag) = has_token
                {
                    flag.set(true);
                }
                nodes.push(scalar_node(v));
            }
        }
        next[first..].reverse();
    }
    J::Array(nodes)
}

#[inline(never)]
fn count_node(tag: &str, n: usize) -> J {
    json!([tag, n])
}

/// A saved labeled host value's parts (`labels_node`): in order and apart, each with labels, all of them `labels`'
/// and together all of them, no more than a run makes.
#[cfg(feature = "labels")]
fn host_parts_from(node: &J, labels: &crate::Labels) -> R<Vec<crate::LabeledPart>> {
    let out_of_place = || invalid("a labeled part of text is out of place.");
    let Some(list) = node.get(2) else {
        return Ok(Vec::new());
    };
    let list = list
        .as_array()
        .ok_or_else(|| invalid("labeled parts are not a list."))?;
    if list.len() > crate::label_vm::MAX_TEXT_PARTS {
        return Err(invalid("labeled text has more parts than a run makes."));
    }
    let mut parts: Vec<crate::LabeledPart> = Vec::with_capacity(list.len());
    let mut all = crate::Labels::default();
    for p in list {
        let part = crate::LabeledPart {
            start: usize_(at(p, 0)?)?,
            end: usize_(at(p, 1)?)?,
            labels: labels_from(at(p, 2)?)?,
        };
        if part.end < part.start || parts.last().is_some_and(|q| part.start < q.end) {
            return Err(out_of_place());
        }
        if part.labels.is_empty() || part.labels.iter().any(|l| !labels.contains(l.as_str())) {
            return Err(invalid("a labeled part's labels aren't its text's."));
        }
        all = all.union(&part.labels);
        parts.push(part);
    }
    if !parts.is_empty() && all.len() != labels.len() {
        return Err(invalid("labeled text's parts don't carry its labels."));
    }
    Ok(parts)
}

/// A labeled host value's labels, before its value.
#[cfg(feature = "labels")]
#[inline(never)]
fn labels_node(labels: &crate::Labels, parts: &[crate::LabeledPart]) -> J {
    if parts.is_empty() {
        return json!(["lab", labels_json(labels)]);
    }
    let parts: Vec<J> = parts
        .iter()
        .map(|p| json!([p.start, p.end, labels_json(&p.labels)]))
        .collect();
    json!(["lab", labels_json(labels), parts])
}

#[cfg(feature = "labels")]
pub(crate) fn labels_json(labels: &crate::Labels) -> J {
    J::Array(labels.iter().map(|l| J::from(l.as_str())).collect())
}

#[cfg(feature = "labels")]
pub(crate) fn labels_from(j: &J) -> R<crate::Labels> {
    let items = j
        .as_array()
        .ok_or_else(|| invalid("a label set is not a list."))?;
    let mut out = Vec::with_capacity(items.len());
    for l in items {
        out.push(crate::Label::new(string(l)?));
    }
    Ok(crate::Labels::new(out))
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
        HostValue::Token(_) => json!(["tok"]),
        HostValue::Array(_)
        | HostValue::Object(_)
        | HostValue::Map(_)
        | HostValue::Set(_)
        | HostValue::Error(_) => J::Null,
        #[cfg(feature = "labels")]
        HostValue::Labeled(_) => J::Null,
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
    /// A labeled value's labels, where its parts are, and its value once read.
    #[cfg(feature = "labels")]
    Labeled(crate::Labels, Vec<crate::LabeledPart>, Option<HostValue>),
}

impl Open {
    fn left(&self) -> usize {
        match self {
            Open::Array(_, n) | Open::Object(_, _, n) | Open::Map(_, _, n) | Open::Set(_, n) => *n,
            Open::Error(_, cause, _, n) => *n + usize::from(*cause),
            #[cfg(feature = "labels")]
            Open::Labeled(_, _, v) => usize::from(v.is_none()),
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
            #[cfg(feature = "labels")]
            Open::Labeled(_, _, inner) => *inner = Some(v.ok_or_else(hole)?),
        }
        Ok(())
    }

    fn close(self) -> R<HostValue> {
        Ok(match self {
            Open::Array(items, _) => HostValue::Array(items),
            Open::Object(fields, ..) => HostValue::Object(fields),
            Open::Map(entries, ..) => HostValue::Map(entries),
            Open::Set(items, _) => HostValue::Set(items),
            Open::Error(e, ..) => HostValue::Error(e),
            #[cfg(feature = "labels")]
            Open::Labeled(labels, parts, v) => {
                let v = v.unwrap_or_default();
                // Parts are of text, and inside it.
                if let Some(last) = parts.last() {
                    let HostValue::String(s) = &v else {
                        return Err(invalid("labeled parts are on a value that isn't text."));
                    };
                    if last.end > s.to_utf16().len() {
                        return Err(invalid("a labeled part of text is out of place."));
                    }
                }
                v.labeled(labels).with_parts(parts)
            }
        })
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
            #[cfg(feature = "labels")]
            Some("lab") => {
                let labels = labels_from(at(node, 1)?)?;
                Some(Open::Labeled(
                    labels.clone(),
                    host_parts_from(node, &labels)?,
                    None,
                ))
            }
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
            Some(o) => Some(o.close()?),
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
            done = open.pop().map(Open::close).transpose()?;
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

fn u8_(j: &J) -> R<u8> {
    u8::try_from(uint(j)?).map_err(|_| invalid("a byte is out of range."))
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

/// Dependencies first. No order is implied by the indices: two parents can
/// discover the same child independently. A cycle cannot have been made by
/// retaining immutable before-images and must be refused before constructing Arcs.
fn image_order(images: &[J]) -> R<Vec<usize>> {
    let mut state = vec![0u8; images.len()];
    let mut order = Vec::with_capacity(images.len());
    let mut work = Vec::new();
    for start in 0..images.len() {
        work.push((start, false));
        while let Some((i, done)) = work.pop() {
            if done {
                state[i] = 2;
                order.push(i);
                continue;
            }
            match state.get(i) {
                Some(2) => continue,
                Some(1) => return Err(invalid("the trail images form a cycle.")),
                None => return Err(invalid("a trail image index is out of range.")),
                _ => {}
            }
            state[i] = 1;
            work.push((i, true));
            let kind = at(&images[i], 3)?;
            if kind.get(0).and_then(J::as_str) == Some("k") && !at(kind, 9)?.is_null() {
                for pair in at(at(kind, 9)?, 0)?
                    .as_array()
                    .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                {
                    work.push((usize_(at(pair, 1)?)?, false));
                }
            }
        }
    }
    Ok(order)
}

type Images = Vec<Option<Arc<Obj>>>;

fn restore_image(images: &Images, pair: &J) -> R<Arc<Obj>> {
    images
        .get(usize_(at(pair, 1)?)?)
        .and_then(Option::as_ref)
        .cloned()
        .ok_or_else(|| invalid("a trail image index is out of range."))
}

struct Dec<'p> {
    images: Images,
    natives: &'static Natives,
    heap_len: usize,
    bufs_len: usize,
    /// Whether each atom id is live (not a freed `NO_ATOM` slot).
    atoms_live: Vec<bool>,
    cells_len: usize,
    coros_len: usize,
    protos: usize,
    sources: Vec<Arc<crate::bytecode::ModuleSource>>,
    /// The label sets restored for this state.
    #[cfg(feature = "labels")]
    label_sets: usize,
    /// The objects that are labeled values: only `"l"` refers to one, and `"l"` to nothing else.
    #[cfg(feature = "labels")]
    labeled: rustc_hash::FxHashSet<u32>,
    free_strings: &'p [u32],
    /// Whether the state was saved in the labeled format, and the op each saved label frame wrapped.
    has_labels: bool,
    max_array_len: usize,
    #[cfg(feature = "labels")]
    label_ops: &'p [Option<u16>],
    _p: std::marker::PhantomData<&'p ()>,
}

impl Dec<'_> {
    fn objects<'a>(&'a self, vm: &'a Vm) -> impl Iterator<Item = &'a Obj> {
        vm.heap
            .iter()
            .chain(self.images.iter().flatten().map(Arc::as_ref))
    }

    fn has_string(&self, id: u32) -> bool {
        (id as usize) < self.bufs_len && self.free_strings.binary_search(&id).is_err()
    }

    fn sort_check(&self) -> SortCheck<'_> {
        SortCheck {
            has_labels: self.has_labels,
            max_array_len: self.max_array_len,
            #[cfg(feature = "labels")]
            label_ops: self.label_ops,
            _p: std::marker::PhantomData,
        }
    }
}

impl Dec<'_> {
    fn atom_id(&self, j: &J) -> R<u32> {
        let atom = u32_(j)?;
        match self.atoms_live.get(atom as usize) {
            Some(true) => Ok(atom),
            Some(false) => Err(invalid("an atom id names a freed atom.")),
            None => Err(invalid("an atom id is out of range.")),
        }
    }

    fn cell_id(&self, j: &J) -> R<u32> {
        let cell = u32_(j)?;
        if cell as usize >= self.cells_len {
            return Err(invalid("a cell id is out of range."));
        }
        Ok(cell)
    }

    fn coro_id(&self, j: &J) -> R<u32> {
        let coro = u32_(j)?;
        if coro as usize >= self.coros_len {
            return Err(invalid("a coroutine is out of range."));
        }
        Ok(coro)
    }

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
                    if !self.has_string(s) {
                        return Err(invalid("a string reference is out of range."));
                    }
                    Value::Str(s)
                }
                t if t.starts_with('o') => {
                    let o = id(t)?;
                    if o as usize >= self.heap_len {
                        return Err(invalid("an object reference is out of range."));
                    }
                    #[cfg(feature = "labels")]
                    if self.labeled.contains(&o) {
                        return Err(invalid("an object reference names a labeled value."));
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
                #[cfg(feature = "labels")]
                t if t.starts_with('l') => {
                    let l = id(t)?;
                    if !self.labeled.contains(&l) {
                        return Err(invalid("a labeled value reference names no labeled value."));
                    }
                    Value::Lbl(l)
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

    fn slot_vals(&self, j: &J) -> R<Vec<Slot>> {
        j.as_array()
            .ok_or_else(|| invalid("a value list is not a list."))?
            .iter()
            .map(|v| self.slot(v))
            .collect()
    }

    fn id(&self, j: &J) -> R<Id> {
        let id = u32_(j)?;
        if id as usize >= self.heap_len {
            return Err(invalid("an object id is out of range."));
        }
        #[cfg(feature = "labels")]
        if self.labeled.contains(&id) {
            return Err(invalid("an object id names a labeled value."));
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
        let (j, sched) = if at(j, 0)?.is_array() {
            (at(j, 0)?, Some(self.id(at(j, 1)?)?))
        } else {
            (j, None)
        };
        let tag = at(j, 0)?.as_str().unwrap_or("");
        let env_index = match tag {
            "then" | "fromsync" => 4,
            "finally" | "comb" | "restore" | "relabel" | "host" => 3,
            "program" => 1,
            _ => 2,
        };
        let env = j.get(env_index).map(|v| self.id(v)).transpose()?;
        let reaction = match tag {
            "then" => Reaction::Then {
                on_ful: Slot::pack(self.val(at(j, 1)?)?),
                on_rej: Slot::pack(self.val(at(j, 2)?)?),
                derived: self.id(at(j, 3)?)?,
            },
            "await" => Reaction::Await(self.coro_id(at(j, 1)?)?),
            "resolve" => Reaction::Resolve(self.id(at(j, 1)?)?),
            "host" => Reaction::Host(self.id(at(j, 1)?)?, boolean(at(j, 2)?)?),
            "comb" => Reaction::Comb {
                comb: self.id(at(j, 1)?)?,
                index: u32_(at(j, 2)?)?,
            },
            "finally" => Reaction::Finally {
                cleanup: Slot::pack(self.val(at(j, 1)?)?),
                derived: self.id(at(j, 2)?)?,
            },
            "restore" => {
                let derived = self.id(at(j, 1)?)?;
                let (ok, value) = match self.outcome(at(j, 2)?)? {
                    Ok(v) => (true, Slot::pack(v)),
                    Err(e) => (false, Slot::pack(e)),
                };
                Reaction::Restore { derived, value, ok }
            }
            "program" => Reaction::Program,
            "cross" => Reaction::Cross(self.id(at(j, 1)?)?),
            "awaitgen" => Reaction::AwaitGen(self.id(at(j, 1)?)?),
            "genreturn" => Reaction::GenReturn(self.id(at(j, 1)?)?),
            "fromsync" => Reaction::FromSync {
                made: self.id(at(j, 1)?)?,
                done: boolean(at(j, 2)?)?,
                close: self.opt_id(at(j, 3)?)?,
            },
            #[cfg(feature = "labels")]
            "relabel" => Reaction::Relabel {
                target: self.id(at(j, 1)?)?,
                set: u32_(at(j, 2)?)?,
            },
            _ => return Err(invalid(format!("unknown reaction {tag}."))),
        };
        Ok(reaction.with_context(sched, env))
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
                #[cfg(not(feature = "labels"))]
                if op == crate::native::NativeOp::Collections
                    && sub == crate::builtins::sets::FROM_ASYNC
                {
                    return Err(invalid("a fromAsync frame requires labels."));
                }
                FrameKind::Native(op, sub)
            }
            Some("a") => FrameKind::Async(self.coro_id(at(kind, 1)?)?),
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
        let upvals: Vec<u32> = at(j, 3)?
            .as_array()
            .ok_or_else(|| invalid("a frame's upvalues are not a list."))?
            .iter()
            .map(|v| self.cell_id(v))
            .collect::<R<_>>()?;
        if upvals.len() != func.meta.captures.len() {
            return Err(invalid("a frame's upvalues do not match its captures."));
        }
        let upvals = if upvals.is_empty() {
            vm.no_upvals.clone()
        } else {
            upvals.into()
        };
        let yield_pc = u32_(at(j, 9)?)?;
        // The handler marker stores a heap id in the otherwise unused native yield slot.
        if yield_pc != NO_YIELD
            && kind == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
        {
            self.id(at(j, 9)?)?;
        } else if yield_pc != NO_YIELD {
            validate_yield(&func, yield_pc)?;
        }
        Ok(Box::new(Frame {
            func,
            pc,
            base: usize_(at(j, 2)?)?,
            upvals,
            hbase: u32_(at(j, 4)?)?,
            extra: self.vals(at(j, 5)?)?.into(),
            argc: u32_(at(j, 6)?)?,
            kind,
            is_base: boolean(at(j, 8)?)?,
            yield_pc,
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
            Some(_) => return Err(invalid("saved frames are not a list.")),
            None => Vec::new(),
        };
        let splits = match j.get(5) {
            Some(J::Array(items)) => items
                .iter()
                .map(|s| Ok((u32_(at(s, 0)?)?, u32_(at(s, 1)?)?)))
                .collect::<R<Vec<_>>>()?,
            Some(_) => return Err(invalid("saved frame splits are not a list.")),
            None => Vec::new(),
        };
        #[cfg(feature = "labels")]
        if frame.iter().chain(&above).any(|f| {
            matches!(
                f.kind,
                FrameKind::Native(crate::native::NativeOp::Labeled, _)
            )
        }) {
            return Err(invalid("a parked frame cannot refer to live labels."));
        }
        #[cfg(not(feature = "labels"))]
        if j.get(6).is_some() {
            return Err(invalid("parked frames require labels."));
        }
        #[cfg(feature = "labels")]
        let label_frames = {
            use crate::native::NativeOp;
            let mut owned = Vec::new();
            if let Some(records) = j.get(6) {
                for r in records
                    .as_array()
                    .ok_or_else(|| invalid("parked labels are not a list."))?
                {
                    let i = u32_(at(r, 0)?)?;
                    let f = if i == 0 {
                        frame.as_ref()
                    } else {
                        above.get(i as usize - 1)
                    };
                    let Some(FrameKind::Native(op, sub)) = f.map(|f| f.kind) else {
                        return Err(invalid("a parked label has no native frame."));
                    };
                    let (set, carry, allowed) =
                        (u32_(at(r, 1)?)?, u32_(at(r, 2)?)?, u32_(at(r, 5)?)?);
                    if matches!(
                        op,
                        NativeOp::Labeled | NativeOp::Effects | NativeOp::EntryPause
                    ) || owned.last().is_some_and(|(previous, _)| *previous >= i)
                        || [set, carry, allowed]
                            .iter()
                            .any(|s| *s as usize >= self.label_sets)
                    {
                        return Err(invalid("a parked frame's labels are invalid."));
                    }
                    let w = crate::label_vm::Wrapped::restored(
                        op,
                        sub,
                        set,
                        carry,
                        self.id(at(r, 3)?)?,
                        boolean(at(r, 4)?)?,
                        allowed,
                        boolean(at(r, 6)?)?,
                    );
                    owned.push((i, w));
                }
            }
            owned.into_boxed_slice()
        };
        let saved = SavedFrame {
            #[cfg(feature = "labels")]
            label_frames,
            frame,
            stack: self.slots(at(j, 1)?)?,
            handlers: self.handlers(at(j, 2)?)?,
            started: boolean(at(j, 3)?)?,
            above,
            splits,
        };
        Ok(Box::new(saved))
    }

    fn gen_state(&self, vm: &Vm, j: &J) -> R<GenState> {
        Ok(match at(j, 0)?.as_str() {
            Some("done") => GenState::Done,
            Some("susp") => {
                let saved = self.saved(vm, at(j, 1)?)?;
                GenState::Suspended(saved)
            }
            Some("run") => {
                let saved = self.saved(vm, at(j, 1)?)?;
                GenState::Running(saved)
            }
            _ => return Err(invalid("a generator's state is unknown.")),
        })
    }

    fn map(&self, vm: &mut Vm, j: &J, weak: bool) -> R<Box<OrderedMap>> {
        let mut entries = Vec::new();
        let mut keys = Vec::new();
        for e in at(j, 1)?
            .as_array()
            .ok_or_else(|| invalid("a map is not a list."))?
        {
            let k = self.val(at(e, 1)?)?;
            if weak && !matches!(k, Value::Obj(_)) {
                return Err(invalid("a weak collection key is not an object."));
            }
            let v = self.val(at(e, 2)?)?;
            keys.push(k);
            entries.push((uint(at(e, 0)?)?, k, v));
        }
        let (keys, entry_keys) = restore_collection_keys(vm, keys)?;
        let mut collection = OrderedMap::restore(uint(at(j, 0)?)?, entries, Vec::new())
            .ok_or_else(|| invalid("a map's positions are out of order."))?;
        collection.restore_keys(keys, entry_keys);
        Ok(Box::new(collection))
    }

    fn set(&self, vm: &mut Vm, j: &J, weak: bool) -> R<Box<OrderedSet>> {
        let mut entries = Vec::new();
        let mut keys = Vec::new();
        for e in at(j, 1)?
            .as_array()
            .ok_or_else(|| invalid("a set is not a list."))?
        {
            let k = self.val(at(e, 1)?)?;
            if weak && !matches!(k, Value::Obj(_)) {
                return Err(invalid("a weak collection key is not an object."));
            }
            let v = self.val(at(e, 2)?)?;
            if weak && !matches!(v, Value::Undef) {
                return Err(invalid("a weak set entry value is not undefined."));
            }
            keys.push(k);
            entries.push((uint(at(e, 0)?)?, k));
        }
        let (keys, entry_keys) = restore_collection_keys(vm, keys)?;
        let mut collection = OrderedSet::restore(uint(at(j, 0)?)?, entries, Vec::new())
            .ok_or_else(|| invalid("a set's positions are out of order."))?;
        collection.restore_keys(keys, entry_keys);
        Ok(Box::new(collection))
    }

    fn iter_kind(j: &J) -> R<IterKind> {
        Ok(match uint(j)? {
            0 => IterKind::Keys,
            1 => IterKind::Values,
            2 => IterKind::Entries,
            _ => return Err(invalid("an iterator kind is unknown.")),
        })
    }

    fn obj(&self, vm: &mut Vm, j: &J, image: bool) -> R<Obj> {
        let proto = self.opt_id(at(j, 0)?)?;
        let flags = u8_(at(j, 1)?)?;
        let mut items = Vec::new();
        for p in at(j, 2)?
            .as_array()
            .ok_or_else(|| invalid("properties are not a list."))?
        {
            items.push(Prop::new(
                self.atom_id(at(p, 0)?)?,
                self.val(at(p, 1)?)?,
                u8_(at(p, 2)?)?,
            ));
        }
        let kind = self.kind(vm, at(j, 3)?)?;
        Ok(Obj::from_snapshot(
            proto,
            if image {
                Props::image_props(items).ok_or_else(|| invalid("duplicate image property."))?
            } else {
                Props::from_items(items, &mut vm.heap.shapes)
            },
            kind,
            flags,
        ))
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
            "a" => Kind::Array(self.slot_vals(f(1)?)?),
            "g" => Kind::Arguments(self.slot_vals(f(1)?)?),
            "c" => {
                let proto = usize_(f(1)?)?;
                if proto >= self.protos {
                    return Err(invalid("a closure's function is not in the program."));
                }
                let upvals: Vec<u32> = f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("a closure's cells are not a list."))?
                    .iter()
                    .map(|v| self.cell_id(v))
                    .collect::<R<_>>()?;
                let p = vm.protos[proto].clone();
                if upvals.len() != p.meta.captures.len() {
                    return Err(invalid("a closure's cells do not match its captures."));
                }
                let upvals = if upvals.is_empty() {
                    vm.no_upvals.clone()
                } else {
                    upvals.into()
                };
                Kind::Closure(Box::new(Closure {
                    proto: p,
                    upvals,
                    this: self.slot(f(3)?)?,
                    home: self.slot(f(4)?)?,
                    fields: self.slot(f(5)?)?,
                }))
            }
            "n" => {
                let i = usize_(f(1)?)?;
                let Some(native) = self.natives.list.get(i) else {
                    return Err(invalid("a native function is unknown."));
                };
                Kind::Native {
                    f: *native,
                    data: self.slot(f(2)?)?,
                    name: self.atom_id(f(3)?)?,
                    length: u8_(f(4)?)?,
                    ctor: boolean(f(5)?)?,
                    fast: crate::builtins::fast_math_of(*native),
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
                let mut reactions = match at(s, 0)?.as_str() {
                    Some("pending") => PromiseState::PendingNone,
                    Some("ok") => PromiseState::Fulfilled(Slot::pack(self.val(at(s, 1)?)?)),
                    Some("err") => PromiseState::Rejected(Slot::pack(self.val(at(s, 1)?)?)),
                    _ => return Err(invalid("a promise state is unknown.")),
                };
                for r in f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("reactions are not a list."))?
                {
                    if !reactions.is_pending() {
                        return Err(invalid("a settled promise has pending reactions."));
                    }
                    reactions.push(self.reaction(r)?);
                }
                Kind::Promise(Box::new(PromiseData {
                    reactions,
                    site: self.call_site(f(3).ok())?,
                    thrown: self.thrown_from(f(4).ok())?,
                }))
            }
            "m" => Kind::Map(self.map(vm, f(1)?, false)?),
            "s" => Kind::Set(self.set(vm, f(1)?, false)?),
            "wm" => {
                vm.heap.weak = true;
                Kind::WeakMap(self.map(vm, f(1)?, true)?)
            }
            "ws" => {
                vm.heap.weak = true;
                Kind::WeakSet(self.set(vm, f(1)?, true)?)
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
                if !self.has_string(s) {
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
            "hi" => {
                let del = match j.as_array().and_then(|a| a.get(3)) {
                    Some(v) => self.val(v)?,
                    None => Value::Undef,
                };
                Kind::HostItems(Box::new([self.val(f(1)?)?, self.val(f(2)?)?, del]))
            }
            "t" => Kind::Namespace(NsPath {
                parent: match f(1)? {
                    J::Null => NsPath::ROOT,
                    p => self.id(p)?,
                },
                name: self.atom_id(f(2)?)?,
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
                    2 => CombKind::Any,
                    3 => CombKind::Race,
                    _ => return Err(invalid("unknown promise combinator.")),
                },
                promise: self.id(f(2)?)?,
                values: self.vals(f(3)?)?,
                remaining: usize_(f(4)?)?,
                decided: boolean(f(5)?)?,
            })),
            "re" => {
                let source = string(f(1)?)?;
                let flags = string(f(2)?)?;
                let compiled =
                    crate::builtins::regexp::compile_cached_restored(vm, &source, &flags)
                        .map_err(|_| invalid("a regular expression does not compile."))?;
                Kind::RegExp(Box::new(crate::builtins::regexp::RegExpData {
                    compiled,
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
            // A labeled value holds a value that isn't one: never another labeled value, nor itself.
            #[cfg(feature = "labels")]
            "lb" => match self.val(f(1)?)? {
                Value::Lbl(_) => return Err(invalid("a labeled value holds a labeled value.")),
                value => Kind::Labeled {
                    value,
                    set: u32_(f(2)?)?,
                },
            },
            // Text with its labeled parts: a string, its parts in order, apart and inside it.
            #[cfg(feature = "labels")]
            "lt" => {
                let Value::Str(s) = self.val(f(1)?)? else {
                    return Err(invalid("labeled text holds no text."));
                };
                let len = vm.atoms.sref(s).len16() as u64;
                let mut parts = Vec::new();
                let mut from = 0;
                for p in list(f(3).ok())? {
                    let part = crate::object::TextPart {
                        start: u32_(at(p, 0)?)?,
                        end: u32_(at(p, 1)?)?,
                        set: u32_(at(p, 2)?)?,
                    };
                    if part.start < from || part.end < part.start || part.end as u64 > len {
                        return Err(invalid("a labeled part of text is out of place."));
                    }
                    from = part.end;
                    parts.push(part);
                }
                if parts.len() > crate::label_vm::MAX_TEXT_PARTS {
                    return Err(invalid("labeled text has more parts than a run makes."));
                }
                let Some(parts) = crate::object::TextParts::of(parts) else {
                    return Err(invalid("labeled text has no labeled part."));
                };
                Kind::LabeledText(Box::new(crate::object::LabeledText {
                    value: Value::Str(s),
                    set: u32_(f(2)?)?,
                    parts,
                }))
            }
            // A derived value with what made it: neither it nor what it took is a labeled value.
            #[cfg(feature = "labels")]
            "lf" => {
                let unlabeled = |v: Value| match v {
                    Value::Lbl(_) => Err(invalid("a labeled value holds a labeled value.")),
                    v => Ok(v),
                };
                let mut inputs = Vec::new();
                for i in list(f(4).ok())? {
                    inputs.push((unlabeled(self.val(at(i, 0)?)?)?, u32_(at(i, 1)?)?));
                }
                Kind::LabeledFrom(Box::new(crate::object::LabeledFrom {
                    value: unlabeled(self.val(f(1)?)?)?,
                    set: u32_(f(2)?)?,
                    op: string(f(3)?)?.into(),
                    inputs: crate::object::FromInputs::of(inputs.into_iter()),
                }))
            }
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
                    #[cfg(feature = "labels")]
                    Some("label") => HelperOp::Label(u32_(at(op, 1)?)?),
                    #[cfg(feature = "labels")]
                    Some("arraylike") => HelperOp::ArrayLike(u32_(at(op, 1)?)?),
                    _ => return Err(invalid("an iterator helper is unknown.")),
                };
                let iter = self.val(f(1)?)?;
                let next = self.val(f(2)?)?;
                let counter = unnum(f(4)?)?;
                #[cfg(feature = "labels")]
                if let HelperOp::ArrayLike(set) = &op {
                    let length_ok = matches!(
                        next,
                        Value::Num(n)
                            if n.is_finite()
                                && n >= 0.0
                                && n.fract() == 0.0
                                && n <= 9_007_199_254_740_991.0
                    );
                    if *set == 0
                        || *set as usize >= self.label_sets
                        || !matches!(iter, Value::Obj(_))
                        || !length_ok
                        || !(counter.is_finite() && counter >= 0.0 && counter.fract() == 0.0)
                    {
                        return Err(invalid("an array-like iterator helper is malformed."));
                    }
                }
                let state = match uint(f(5)?)? {
                    0 => HelperState::Start,
                    1 => HelperState::Suspended,
                    2 => HelperState::Running,
                    _ => HelperState::Done,
                };
                Kind::IterHelper(Box::new(Helper {
                    iter,
                    next,
                    op,
                    counter,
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
                        ticket: self.id(at(r, 3)?)?,
                        kind: u8_(at(r, 0)?)?,
                        value: self.val(at(r, 1)?)?,
                        promise: self.id(at(r, 2)?)?,
                    });
                }
                Kind::AsyncGenerator(Box::new(AsyncGen {
                    shared: self.opt_id(f(4)?)?,
                    state: self.gen_state(vm, f(1)?)?,
                    phase,
                    queue,
                }))
            }
            "acc" => Kind::Accessor(AccessorSlots {
                get: Slot::pack(self.val(f(1)?)?),
                set: Slot::pack(self.val(f(2)?)?),
            }),
            "afs" => Kind::AsyncFromSync {
                sync: self.id(f(1)?)?,
                next: self.slot(f(2)?)?,
            },
            "eo" => Kind::EffectOp(Box::new(crate::effects::EffectOp {
                name: self.atom_id(f(1)?)?,
                key: self.atom_id(f(2)?)?,
                named: boolean(f(3)?)?,
            })),
            "en" => Kind::EffectNamespace(Box::new(crate::effects::EffectNamespace {
                name: self.atom_id(f(1)?)?,
                prefix: self.atom_id(f(2)?)?,
                lexical: boolean(f(3)?)?,
            })),
            "sc" => Kind::SharedCell(self.val(f(1)?)?),
            "hs" => {
                let mut clauses = Vec::new();
                for c in f(1)?
                    .as_array()
                    .ok_or_else(|| invalid("a handler's clauses are not a list."))?
                {
                    clauses.push((self.atom_id(at(c, 0)?)?, self.val(at(c, 1)?)?));
                }
                Kind::HandlerSpec(Box::new(crate::effects::HandlerSpec {
                    clauses,
                    wildcard: self.val(f(2)?)?,
                    ret: self.val(f(3)?)?,
                    throw: self.val(f(4)?)?,
                    flags: u8_(f(5)?)?,
                }))
            }
            "hd" => Kind::Handler(Box::new(crate::effects::HandlerData {
                spec: self.id(f(1)?)?,
                world: u32_(f(2)?)?,
                parent: u32_(f(3)?)?,
                saved_delimited: self.opt_id(f(4)?)?,
                async_settling: self.opt_id(f(5)?)?,
                work: self.opt_id(f(6)?)?,
                aliases: self.opt_id(f(7)?)?,
                flags: u8_(f(8)?)?,
            })),
            "he" => Kind::HandlerEnv(Box::new(crate::effects::HandlerEnv {
                handler: self.id(f(1)?)?,
                world: u32_(f(2)?)?,
                parent: self.opt_id(f(3)?)?,
                pending: match f(4)? {
                    J::Null => None,
                    record => Some(Box::new(match at(record, 0)?.as_str() {
                        Some("wait") => {
                            let r = self.reaction(at(record, 1)?)?.split_context();
                            Pending::Waiting(
                                r.reaction.with_context(self.opt_id(at(record, 2)?)?, r.env),
                            )
                        }
                        Some("ready") => Pending::Ready(
                            self.opt_id(at(record, 1)?)?,
                            usize_(at(record, 2)?)?,
                            self.job(at(record, 3)?)?,
                        ),
                        Some("task") => {
                            Pending::Task(self.id(at(record, 1)?)?, self.id(at(record, 2)?)?)
                        }
                        _ => return Err(invalid("unknown paused registration.")),
                    })),
                },
                parked: match f(5)? {
                    J::Null => None,
                    s => Some(self.saved(vm, s)?),
                },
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
                name: self.atom_id(f(1)?)?,
                flags: u8_(f(2)?)?,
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
                            let id = self.id(at(o, 0)?)?;
                            if trail.objs.contains_key(&id) {
                                return Err(invalid("an object appears twice in a trail."));
                            }
                            trail.objs.insert(id, restore_image(&self.images, o)?);
                        }
                        for c in at(t, 1)?
                            .as_array()
                            .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                        {
                            let id = self.cell_id(at(c, 0)?)?;
                            if trail.cells.contains_key(&id) {
                                return Err(invalid("a cell appears twice in a trail."));
                            }
                            trail.cells.insert(id, self.slot(at(c, 1)?)?);
                        }
                        trail.armed = match t.get(2) {
                            Some(a) => boolean(a)?,
                            None => true,
                        };
                        if let Some(coros) = t.get(3) {
                            for entry in coros.as_array().ok_or_else(|| {
                                invalid("a continuation's trailed coroutines are not a list.")
                            })? {
                                let cid = self.coro_id(at(entry, 0)?)?;
                                if trail.coroutines.contains_key(&cid) {
                                    return Err(invalid("a coroutine appears twice in a trail."));
                                }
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
                        .map(|a| Ok((self.coro_id(at(a, 0)?)?, self.id(at(a, 1)?)?)))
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
                Kind::Continuation(Box::new(crate::effects::Cont {
                    saved,
                    handler: self.id(f(2)?)?,
                    world: u32_(f(3)?)?,
                    worlds: worlds.into_boxed_slice(),
                    active: u32_(f(5)?)?,
                    op: self.atom_id(f(6)?)?,
                    used: u32_(f(7)?)?,
                    flags: u8_(f(8)?)?,
                    trail,
                    shot_state,
                    asyncs,
                    guards,
                    saved_delimited,
                    async_settling,
                }))
            }
            _ => return Err(invalid(format!("an object kind {tag} is unknown."))),
        })
    }

    fn job(&self, j: &J) -> R<Job> {
        Ok(match at(j, 0)?.as_str() {
            Some("r") => {
                let reaction = self.reaction(at(j, 1)?)?;
                let (ok, value) = match self.outcome(at(j, 2)?)? {
                    Ok(v) => (true, Slot::pack(v)),
                    Err(e) => (false, Slot::pack(e)),
                };
                Job::Reaction {
                    reaction,
                    value,
                    thrown: self.thrown_from(j.get(3))?,
                    ok,
                }
            }
            Some("t") => Job::Thenable {
                promise: self.id(at(j, 1)?)?,
                thenable: Slot::pack(self.val(at(j, 2)?)?),
                then: Slot::pack(self.val(at(j, 3)?)?),
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            _ => return Err(invalid("a job is unknown.")),
        })
    }
}

fn validate_yield(func: &crate::bytecode::FuncProto, yield_pc: u32) -> R<()> {
    let at = yield_pc as usize;
    let valid = match func.code.get(at) {
        Some(Op::Yield(_) | Op::YieldDrop(_)) => {
            at.checked_add(1).is_some_and(|next| next < func.code.len())
        }
        Some(Op::YieldStar(_)) => at.checked_add(2).is_some_and(|next| next < func.code.len()),
        _ => false,
    };
    if !valid {
        return Err(invalid("a frame's yield point is out of range."));
    }
    Ok(())
}

fn frame_slots(vm: &Vm, frame: &Frame) -> usize {
    if is_from_async_frame(vm, frame) {
        return 7;
    }
    match frame.kind {
        FrameKind::Native(..) => 0,
        _ => frame.func.nlocals as usize,
    }
}

/// What checking a `SortWith` frame needs: whether the state was saved with labels, and the op each
/// `NativeOp::Labeled` wrapper ran (`sub` into the saved label-frame table).
#[derive(Clone, Copy)]
struct SortCheck<'a> {
    has_labels: bool,
    max_array_len: usize,
    #[cfg(feature = "labels")]
    label_ops: &'a [Option<u16>],
    _p: std::marker::PhantomData<&'a ()>,
}

/// An integer index stored in a sort frame, bounded by `max` (which fits losslessly in `f64`).
fn sort_index(slot: Slot, max: usize) -> R<usize> {
    match slot.get() {
        Value::Num(n) if n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= max as f64 => {
            Ok(n as usize)
        }
        _ => Err(invalid("a sort frame's length is out of range.")),
    }
}

/// Check the slots of effect frames and the complete layout of a `SortWith` frame
/// (direct or wrapped by `NativeOp::Labeled`). Its header,
/// cursors, merge plan, output length (`n + undefs + holes`), and optional labeled `undefined` tail are all
/// in bounds, so a restored frame cannot read past its slots or request an unbounded allocation.
#[allow(clippy::too_many_arguments)]
fn validate_native_frame(
    vm: &Vm,
    frame: &Frame,
    stack: &[Slot],
    base: usize,
    end: usize,
    has_child: bool,
    check: SortCheck<'_>,
) -> R<()> {
    use crate::builtins::array::{
        SORT_BYTES, SORT_CONV, SORT_HIGH, SORT_HOLES, SORT_LEFT, SORT_LOW, SORT_M, SORT_MIDDLE,
        SORT_N, SORT_RIGHT, SORT_TARGET, SORT_UNDEFS, SORT_WORK,
    };
    let sort = match frame.kind {
        FrameKind::Native(crate::native::NativeOp::SortWith, _) => true,
        #[cfg(feature = "labels")]
        FrameKind::Native(crate::native::NativeOp::Labeled, sub) => {
            check.label_ops.get(sub as usize).copied().flatten()
                == Some(crate::native::NativeOp::SortWith.code())
        }
        _ => false,
    };
    if let FrameKind::Native(crate::native::NativeOp::Effects, sub) = frame.kind {
        let slots = stack
            .get(base..end)
            .ok_or_else(|| invalid("an effect frame is out of range."))?;
        if !crate::effects::valid_frame(sub, slots, frame.yield_pc, vm) {
            return Err(invalid("an effect frame is malformed."));
        }
    }
    if !sort {
        return Ok(());
    }
    let end = end.min(stack.len());
    let Some(seg_len) = end.checked_sub(base) else {
        return Err(invalid("a sort frame's stack is out of range."));
    };
    if seg_len < SORT_WORK {
        return Err(invalid("a sort frame's stack is out of range."));
    }
    let n = sort_index(stack[base + SORT_N], seg_len)?;
    let max_total = check.max_array_len.max(n);
    let undefs = sort_index(stack[base + SORT_UNDEFS], max_total)?;
    let holes = sort_index(stack[base + SORT_HOLES], max_total)?;
    if n.checked_add(undefs)
        .and_then(|v| v.checked_add(holes))
        .is_none_or(|total| total > max_total)
    {
        return Err(invalid("a sort frame's length is out of range."));
    }
    let merges = n.saturating_sub(1);
    let undef_at = n
        .checked_mul(2)
        .and_then(|v| v.checked_add(merges.checked_mul(3)?))
        .and_then(|v| SORT_WORK.checked_add(v))
        .ok_or_else(|| invalid("a sort frame's stack is out of range."))?;
    let padded = check.has_labels && undefs > 0 && undef_at.checked_add(undefs) == Some(seg_len);
    if seg_len != undef_at && !padded {
        return Err(invalid("a sort frame's stack is out of range."));
    }
    let target = sort_index(stack[base + SORT_TARGET], 2)
        .map_err(|_| invalid("a sort frame's target is out of range."))?;
    sort_index(stack[base + SORT_CONV], 1)
        .map_err(|_| invalid("a sort frame's convert flag is out of range."))?;
    if target == SORT_BYTES {
        if holes != 0 || undefs != 0 {
            return Err(invalid(
                "a sort frame's undefined or hole count is invalid.",
            ));
        }
        let this = stack
            .get(
                base.checked_sub(1)
                    .ok_or_else(|| invalid("a sort frame's stack is out of range."))?,
            )
            .copied()
            .ok_or_else(|| invalid("a sort frame's stack is out of range."))?;
        let Value::Obj(id) = this.get() else {
            return Err(invalid("a sort frame's bytes target is not a typed array."));
        };
        if !matches!(heap_kind(vm, id), Some(Kind::Bytes(b)) if b.elem.has_elements()) {
            return Err(invalid("a sort frame's bytes target is not a typed array."));
        }
    }
    let m = sort_index(stack[base + SORT_M], merges)?;
    if n >= 2 && m >= merges {
        return Err(invalid("a sort frame's merge index is out of range."));
    }
    let low = sort_index(stack[base + SORT_LOW], n)?;
    let middle = sort_index(stack[base + SORT_MIDDLE], n)?;
    let high = sort_index(stack[base + SORT_HIGH], n)?;
    let left = sort_index(stack[base + SORT_LEFT], n)?;
    let right = sort_index(stack[base + SORT_RIGHT], n)?;
    if !(low <= left && left <= middle && middle <= right && right <= high && high <= n) {
        return Err(invalid("a sort frame's merge bounds are out of range."));
    }
    if frame.pc != crate::native::START && !has_child {
        return Err(invalid("a sort frame waiting on a child has no child."));
    }
    if has_child && !(n >= 2 && left < middle && right < high) {
        return Err(invalid("a sort frame's merge bounds are out of range."));
    }
    let plan_start = base + SORT_WORK + 2 * n;
    for i in 0..merges {
        let p = plan_start + 3 * i;
        let tl = sort_index(stack[p], n)?;
        let tm = sort_index(stack[p + 1], n)?;
        let th = sort_index(stack[p + 2], n)?;
        if !(tl <= tm && tm <= th && th <= n) {
            return Err(invalid("a sort frame's merge plan is out of range."));
        }
    }
    if padded {
        let tail_start = base + undef_at;
        for &slot in &stack[tail_start..tail_start + undefs] {
            if !slot.is_undef() && !slot.is_lbl() {
                return Err(invalid("a sort frame's undefined slot is invalid."));
            }
            #[cfg(feature = "labels")]
            if slot.is_lbl() && !matches!(vm.see_through(slot.get()), Value::Undef) {
                return Err(invalid("a sort frame's undefined slot is invalid."));
            }
        }
    }
    Ok(())
}

/// Checks a frame's `base` fits `stack_len` slots, with at least the callee and receiver below it and its locals
/// within the stack.
fn validate_frame_base(frame: &Frame, base: usize, stack_len: usize) -> R<()> {
    let fits = match frame.kind {
        FrameKind::Native(..) => base <= stack_len,
        _ => base
            .checked_add(frame.func.nlocals as usize)
            .is_some_and(|end| end <= stack_len),
    };
    if base < 2 || !fits {
        return Err(invalid("a frame's stack slot is out of range."));
    }
    Ok(())
}

fn validate_handlers(
    handlers: &[Handler],
    range: std::ops::Range<usize>,
    frame: &Frame,
    base: usize,
    stack_len: usize,
) -> R<()> {
    for h in &handlers[range] {
        if h.pc as usize >= frame.func.code.len()
            || (!matches!(frame.kind, FrameKind::Native(..))
                && h.sp_offset() < frame.func.nlocals as usize)
            || base
                .checked_add(h.sp_offset())
                .is_none_or(|end| end > stack_len)
        {
            return Err(invalid("a handler is out of range."));
        }
    }
    Ok(())
}

/// Checks a saved frame's stack segment, its parked frames and its handlers fit the slots they carry, with the
/// first frame's base at `first_base` slots into the segment.
fn validate_saved_at(
    vm: &Vm,
    saved: &SavedFrame,
    first_base: usize,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    let Some(first) = saved.frame.as_deref() else {
        if !saved.handlers.is_empty() || !saved.above.is_empty() || !saved.splits.is_empty() {
            return Err(invalid(
                "a saved frame without a frame holds handlers or frames.",
            ));
        }
        return Ok(());
    };
    let stack_len = saved.stack.len();
    let mut split = saved.splits.as_slice();
    if let Some(s) = split.first()
        && s.0 == GENERATOR_FIRST
    {
        if !matches!(first.kind, FrameKind::Generator(..)) {
            return Err(invalid("a saved frame's splits don't match its frames."));
        }
        if s.1 != 0 {
            return Err(invalid("a generator's split is out of range."));
        }
        split = &split[1..];
    }
    let mut prev_j: Option<usize> = None;
    let mut prev_start = 0usize;
    for (j, start) in split {
        let (j, start) = (*j as usize, *start as usize);
        if j >= saved.above.len()
            || prev_j.is_some_and(|prev| j <= prev)
            || start < prev_start
            || start > stack_len
        {
            return Err(invalid("a generator's split is out of range."));
        }
        if !matches!(saved.above[j].kind, FrameKind::Generator(..)) {
            return Err(invalid("a generator's split names another frame."));
        }
        prev_j = Some(j);
        prev_start = start;
    }

    if split.len()
        != saved
            .above
            .iter()
            .filter(|f| matches!(f.kind, FrameKind::Generator(..)))
            .count()
    {
        return Err(invalid("a generator frame has no split."));
    }
    let mut layout: Vec<(&Frame, usize, usize, usize, usize)> =
        Vec::with_capacity(saved.above.len() + 1);
    let mut region_len = split.first().map_or(stack_len, |s| s.1 as usize);
    validate_frame_base(first, first_base, region_len)?;
    validate_from_async_frame(
        vm,
        first,
        &saved.stack[..region_len],
        first_base,
        label_sets,
    )?;
    layout.push((first, first_base, region_len, 0, 0));
    let mut region = 0usize;
    let mut region_start = 0usize;
    let mut prev: Option<(usize, usize)> = Some((first_base, frame_slots(vm, first)));
    for (i, frame) in saved.above.iter().enumerate() {
        if region < split.len() && split[region].0 as usize == i {
            region += 1;
            region_start = split[region - 1].1 as usize;
            let end = split.get(region).map_or(stack_len, |s| s.1 as usize);
            region_len = end - region_start;
            prev = None;
        }
        let stored = frame.base;
        let base_off = if region == 0 {
            stored.checked_add(first_base)
        } else {
            stored
                .checked_add(2)
                .and_then(|v| v.checked_sub(region_start))
        }
        .ok_or_else(|| invalid("a frame's stack slot is out of range."))?;
        validate_frame_base(frame, base_off, region_len)?;
        validate_from_async_frame(
            vm,
            frame,
            &saved.stack[region_start..region_start + region_len],
            base_off,
            label_sets,
        )?;
        if let Some((prev_base, prev_slots)) = prev
            && base_off < prev_base.saturating_add(prev_slots).saturating_add(2)
        {
            return Err(invalid("a frame's stack slot is out of range."));
        }
        prev = Some((base_off, frame_slots(vm, frame)));
        layout.push((frame, base_off, region_len, region_start, region));
    }
    for (i, &(frame, base_off, region_len, region_start, region_id)) in layout.iter().enumerate() {
        let end_off = match layout.get(i + 1) {
            Some(&(_, next_base, _, _, next_region)) if next_region == region_id => {
                next_base.saturating_sub(2)
            }
            _ => region_len,
        };
        let segment = saved
            .stack
            .get(region_start..region_start.saturating_add(region_len))
            .ok_or_else(|| invalid("a frame's stack slot is out of range."))?;
        let has_child = i + 1 < layout.len();
        validate_native_frame(vm, frame, segment, base_off, end_off, has_child, sort)?;
    }

    let handlers = &saved.handlers;
    let mut hbases = Vec::with_capacity(saved.above.len());
    for frame in &saved.above {
        let hbase = frame.hbase as usize;
        if hbase > handlers.len() || hbases.last().is_some_and(|&prev| hbase < prev) {
            return Err(invalid("a frame's handler base is out of range."));
        }
        hbases.push(hbase);
    }
    for (i, (frame, base_off, stack_len, _, _)) in layout.iter().enumerate() {
        let start = if i == 0 { 0 } else { hbases[i - 1] };
        let end = hbases.get(i).copied().unwrap_or(handlers.len());
        validate_handlers(handlers, start..end, frame, *base_off, *stack_len)?;
    }
    Ok(())
}

fn heap_kind(vm: &Vm, id: Id) -> Option<&Kind> {
    ((id as usize) < vm.heap.len()).then(|| &vm.heap[id as usize].kind)
}

/// Checks that `g` is a running generator (or async generator when `allow_async`) and that no other parked
/// position names it.
fn validate_running_generator_ref(
    vm: &Vm,
    g: Id,
    allow_async: bool,
    running: &mut rustc_hash::FxHashSet<Id>,
) -> R<()> {
    let fits = match heap_kind(vm, g) {
        Some(Kind::Generator(GenState::Running(_))) => true,
        Some(Kind::AsyncGenerator(a)) if allow_async => matches!(a.state, GenState::Running(_)),
        _ => false,
    };
    if !fits {
        return Err(invalid("a generator frame's generator is not running."));
    }
    if !running.insert(g) {
        return Err(invalid("a generator is running twice."));
    }
    Ok(())
}

/// Whether a saved frame still holds parked frames or slots, as an active coroutine's empty saved frame does not.
fn saved_frame_is_parked(saved: &SavedFrame) -> bool {
    saved.frame.is_some()
        || !saved.stack.is_empty()
        || !saved.handlers.is_empty()
        || !saved.above.is_empty()
        || !saved.splits.is_empty()
}

/// Checks a coroutine's saved frame: restoring rewrites its base to just above the resumer's stack, splits name
/// running generators one to one, and every generator frame is accounted for.
fn validate_saved_coroutine(
    vm: &Vm,
    coro: u32,
    saved: &SavedFrame,
    running: &mut rustc_hash::FxHashSet<Id>,
    active_coros: &rustc_hash::FxHashSet<u32>,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    validate_saved_at(vm, saved, 2, sort, label_sets)?;
    let Some(first) = saved.frame.as_deref() else {
        if !saved.stack.is_empty() {
            return Err(invalid("a saved frame without a frame holds a stack."));
        }
        return Ok(());
    };
    if let FrameKind::Async(c2) = first.kind {
        if c2 != coro {
            return Err(invalid("a parked coroutine names another coroutine."));
        }
        if active_coros.contains(&c2) {
            return Err(invalid("a coroutine is both running and parked."));
        }
    }
    let first_generator = matches!(first.kind, FrameKind::Generator(..));
    let has_generator_first = saved.splits.first().is_some_and(|s| s.0 == GENERATOR_FIRST);
    if first_generator != has_generator_first {
        return Err(invalid("a saved frame's splits don't match its frames."));
    }
    if first_generator && let FrameKind::Generator(g, _) = first.kind {
        validate_running_generator_ref(vm, g, true, running)?;
    }
    let splits = if has_generator_first {
        &saved.splits[1..]
    } else {
        saved.splits.as_slice()
    };
    let mut next = 0usize;
    for (i, frame) in saved.above.iter().enumerate() {
        if matches!(frame.kind, FrameKind::Async(_)) {
            return Err(invalid("a parked frame holds an async coroutine."));
        }
        if let FrameKind::Generator(g, _) = frame.kind {
            if splits.get(next).is_none_or(|s| s.0 as usize != i) {
                return Err(invalid("a generator frame has no split."));
            }
            validate_running_generator_ref(vm, g, false, running)?;
            next += 1;
        }
    }
    if next != splits.len() {
        return Err(invalid("a generator's split names another frame."));
    }
    Ok(())
}

/// Checks a running generator's kept resumer state: it has no frame of its own and holds nothing a resume would
/// install on another frame.
fn validate_running_generator(
    vm: &Vm,
    saved: &SavedFrame,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    validate_saved_at(vm, saved, 2, sort, label_sets)?;
    if saved.frame.is_some() {
        return Err(invalid("a running generator holds a frame."));
    }
    Ok(())
}

/// Checks every generator's and async generator's saved frame once the heap is decoded, so a sort frame can check
/// its receiver's kind.
// Pending jobs and generator requests are detached from the live queues.
// Validate their links in both whole-program and portable restores.
fn valid_pending_work(vm: &Vm, kind: &Kind) -> bool {
    let promise = |id| matches!(heap_kind(vm, id), Some(Kind::Promise(_)));
    match kind {
        Kind::HandlerEnv(e) => {
            let Some(pending) = e.pending.as_deref() else {
                // An abort step can hold a single cleanup without a wait.
                return e.parked.as_deref().is_none_or(|s| s.above.is_empty()
                    && s.frame.as_ref().is_some_and(|f| f.kind == FrameKind::Normal));
            };
            match pending.reaction().map(Reaction::inner) {
                Some(Reaction::Await(c)) => e.parked.as_deref().is_some_and(|s|
                    s.frame.as_ref().is_some_and(|f| f.kind == FrameKind::Async(*c)) || crate::effects::abort::is_parked(s)),
                Some(Reaction::AwaitGen(g) | Reaction::GenReturn(g)) =>
                    e.parked.is_none() && matches!(heap_kind(vm, *g), Some(Kind::AsyncGenerator(_))),
                Some(Reaction::Host(p, _)) => e.parked.is_none() && promise(*p),
                _ => e.parked.is_none(),
            }
        }
        Kind::AsyncGenerator(a) => a.shared.is_none_or(|id|
            matches!(heap_kind(vm, id), Some(Kind::AsyncGenerator(live)) if live.shared.is_none()))
            && a.queue.iter().all(|r| promise(r.promise) && promise(r.ticket)),
        _ => true,
    }
}

fn validate_saved_objects<'a>(
    vm: &Vm,
    objects: impl Iterator<Item = &'a Obj>,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    for o in objects {
        match &o.kind {
            Kind::Generator(GenState::Suspended(saved)) => {
                validate_suspended_generator(vm, saved, sort, label_sets)?;
            }
            Kind::Generator(GenState::Running(saved)) => {
                validate_running_generator(vm, saved, sort, label_sets)?;
            }
            Kind::AsyncGenerator(a) => match &a.state {
                GenState::Suspended(saved) => {
                    validate_suspended_generator(vm, saved, sort, label_sets)?
                }
                GenState::Running(saved) => {
                    validate_running_generator(vm, saved, sort, label_sets)?
                }
                GenState::Done => {}
            },
            Kind::HandlerEnv(e) => {
                if let Some(saved) = &e.parked {
                    validate_saved_at(vm, saved, 2, sort, label_sets)?;
                }
            }
            Kind::Continuation(c) => {
                // The first base is rebased by restore_frame_as. Each shot owns
                // its own generator and coroutine identities, including its trail.
                if let Some(saved) = &c.saved {
                    validate_saved_at(vm, saved, 2, sort, label_sets)?;
                    if saved
                        .frame
                        .as_ref()
                        .is_some_and(|f| matches!(f.kind, FrameKind::Generator(..)))
                        && !saved.splits.first().is_some_and(|s| s.0 == GENERATOR_FIRST)
                    {
                        return Err(invalid("a generator frame has no split."));
                    }
                    if saved.frame.is_none() || saved.above.len() >= 3 * crate::vm::MAX_DEPTH {
                        return Err(invalid("a continuation has an invalid frame count."));
                    }
                    let mut running = rustc_hash::FxHashSet::default();
                    let mut asyncs = rustc_hash::FxHashSet::default();
                    for frame in saved.frame.iter().chain(&saved.above) {
                        match frame.kind {
                            FrameKind::Generator(g, _) => {
                                let kind = c
                                    .trail
                                    .as_ref()
                                    .and_then(|t| t.objs.get(&g))
                                    .map(|o| &o.kind)
                                    .or_else(|| heap_kind(vm, g));
                                // take_over_generators reinstalls this body on each shot.
                                // A previous shot may have left a shared generator suspended or done.
                                if !running.insert(g)
                                    || !matches!(
                                        kind,
                                        Some(Kind::Generator(_) | Kind::AsyncGenerator(_))
                                    )
                                {
                                    return Err(invalid(
                                        "a continuation's generator is missing or repeated.",
                                    ));
                                }
                            }
                            FrameKind::Async(cid) if !asyncs.insert(cid) => {
                                return Err(invalid(
                                    "a continuation's coroutine is running twice.",
                                ));
                            }
                            _ => {}
                        }
                    }
                }
                if let Some(t) = &c.trail {
                    validate_chains(vm, t.objs.keys().copied(), Some(t))?;
                    // A promise in a before-image can still be waiting after the
                    // live combinator settled and handed off its result list.
                    validate_comb_reactions(
                        vm,
                        t.objs.values().map(Arc::as_ref),
                        label_sets,
                        &[],
                        Some(t),
                    )?;
                    for (&id, (saved, _, _)) in t.coroutines.iter() {
                        if let Some(s) = saved {
                            validate_saved_at(vm, s, 2, sort, label_sets)?;
                            if s.frame.as_ref().is_some_and(
                                |f| matches!(f.kind,FrameKind::Async(cid) if cid != id),
                            ) {
                                return Err(invalid(
                                    "a trailed coroutine names another coroutine.",
                                ));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Checks a suspended generator's saved frame: resuming keeps its stored base in its own stack, with no parked
/// frames of its own.
fn validate_suspended_generator(
    vm: &Vm,
    saved: &SavedFrame,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    let first_base = saved.frame.as_deref().map_or(2, |frame| frame.base);
    validate_saved_at(vm, saved, first_base, sort, label_sets)?;
    if saved.frame.is_none() {
        return Err(invalid("a suspended generator has no frame."));
    }
    if !saved.above.is_empty() || !saved.splits.is_empty() {
        return Err(invalid("a suspended generator holds parked frames."));
    }
    Ok(())
}

/// Checks the active frames' bases, handlers and parked stacks fit the slots each stack holds, records each
/// running generator so parked coroutines cannot name the same one, and records each running coroutine.
fn validate_active_frames(
    vm: &Vm,
    running: &mut rustc_hash::FxHashSet<Id>,
    active_coros: &mut rustc_hash::FxHashSet<u32>,
    sort: SortCheck<'_>,
    label_sets: usize,
) -> R<()> {
    let frames = &vm.frames;
    let handlers = vm.handlers_ref();
    let mut prev_hbase = 0usize;
    for (i, frame) in frames.iter().enumerate() {
        if frame.is_base != (i == 0) {
            return Err(invalid("a frame's base flag is invalid."));
        }
        if let FrameKind::Async(c) = frame.kind {
            if !active_coros.insert(c) {
                return Err(invalid("a coroutine is running twice."));
            }
            if vm
                .coroutines
                .get(c as usize)
                .and_then(|co| co.saved.as_deref())
                .is_some_and(saved_frame_is_parked)
            {
                return Err(invalid("a coroutine is both running and parked."));
            }
        }
        let hbase = frame.hbase as usize;
        if hbase > handlers.len() || (i == 0 && hbase != 0) || (i > 0 && hbase < prev_hbase) {
            return Err(invalid("a frame's handler base is out of range."));
        }
        prev_hbase = hbase;
    }
    let mut segment_lens = vec![0usize; frames.len()];
    let mut end = frames.len();
    let mut region_stack: &[Slot] = &vm.stack;
    let mut seg_len = vm.stack.len();
    while end > 0 {
        let start = frames[..end]
            .iter()
            .rposition(|frame| matches!(frame.kind, FrameKind::Generator(..)))
            .unwrap_or(0);
        let mut prev: Option<(usize, usize)> = None;
        for (offset, frame) in frames[start..end].iter().enumerate() {
            validate_frame_base(frame, frame.base, seg_len)?;
            validate_from_async_frame(vm, frame, region_stack, frame.base, label_sets)?;
            if let Some((prev_base, prev_slots)) = prev
                && frame.base < prev_base.saturating_add(prev_slots).saturating_add(2)
            {
                return Err(invalid("a frame's stack slot is out of range."));
            }
            prev = Some((frame.base, frame_slots(vm, frame)));
            segment_lens[start + offset] = seg_len;
            let i = start + offset;
            let frame_end = if i + 1 < end {
                frames[i + 1].base.saturating_sub(2)
            } else {
                seg_len
            };
            validate_native_frame(
                vm,
                frame,
                region_stack,
                frame.base,
                frame_end,
                i + 1 < frames.len(),
                sort,
            )?;
        }
        if start == 0 {
            if let Some(frame) = frames.first()
                && let FrameKind::Generator(g, _) = frame.kind
            {
                validate_running_generator_ref(vm, g, true, running)?;
            }
            break;
        }
        let g = if let FrameKind::Generator(g, _) = frames[start].kind {
            g
        } else {
            return Err(invalid("a generator frame's generator is not running."));
        };
        let (stack_len, next_stack) = match heap_kind(vm, g) {
            Some(Kind::Generator(GenState::Running(s))) => (s.stack.len(), s.stack.as_slice()),
            // Under a guest handler the async producer runs directly above
            // its caller, keeping the resumer's stack just like a sync generator.
            Some(Kind::AsyncGenerator(a))
                if frames[start].func.is_async
                    && frames[start].func.is_generator
                    && frames[start].kind == FrameKind::Generator(g, Resume::Iter)
                    && a.phase == AsyncPhase::Executing
                    && !a.queue.is_empty()
                    && let GenState::Running(s) = &a.state =>
            {
                (s.stack.len(), s.stack.as_slice())
            }
            Some(Kind::AsyncGenerator(_)) => {
                return Err(invalid(
                    "a generator frame above the base is not a sync generator or an active async request.",
                ));
            }
            _ => return Err(invalid("a generator frame's generator is not running.")),
        };
        if !running.insert(g) {
            return Err(invalid("a generator is running twice."));
        }
        seg_len = stack_len;
        region_stack = next_stack;
        end = start;
    }
    for (i, frame) in frames.iter().enumerate() {
        let start = frame.hbase as usize;
        let end = if i + 1 < frames.len() {
            frames[i + 1].hbase as usize
        } else {
            handlers.len()
        };
        validate_handlers(handlers, start..end, frame, frame.base, segment_lens[i])?;
    }
    Ok(())
}

fn validate_weak_keys<'a>(vm: &Vm, objects: impl Iterator<Item = &'a Obj>) -> R<()> {
    // Verify weak collection keys are not host namespaces (matching `weak_key`).
    for o in objects {
        match &o.kind {
            Kind::WeakMap(m) => {
                for (k, _) in m.iter() {
                    if let Value::Obj(kid) = k
                        && matches!(vm.heap[kid as usize].kind, Kind::Namespace(_))
                    {
                        return Err(invalid("a weak collection key cannot be a namespace."));
                    }
                }
            }
            Kind::WeakSet(s) => {
                for k in s.iter() {
                    if let Value::Obj(kid) = k
                        && matches!(vm.heap[kid as usize].kind, Kind::Namespace(_))
                    {
                        return Err(invalid("a weak collection key cannot be a namespace."));
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Check every chain the VM follows without advancing its instruction budget.
/// A shot sees its before-images overlaid on the heap. Only chains through an
/// overlaid id can introduce a new cycle. Keep the walk iterative and memoize
/// finished paths, including the parts outside the overlay.
fn validate_chains(
    vm: &Vm,
    starts: impl Iterator<Item = Id> + Clone,
    trail: Option<&crate::effects::Trail>,
) -> R<()> {
    let object = |id: Id| {
        trail
            .and_then(|t| t.objs.get(&id))
            .map(Arc::as_ref)
            .or_else(|| vm.heap.get(id as usize))
            .ok_or_else(|| invalid("an object id is out of range."))
    };
    // Mark a node with the start of its walk. Meeting the same mark means a
    // cycle, any earlier mark means we already proved this suffix terminates.
    // A full restore traverses the whole heap. Small imports and before-images
    // need space only for the paths they touch.
    let mut dense = if starts.size_hint().0 == vm.heap.len() {
        vec![Id::MAX; vm.heap.len()]
    } else {
        Vec::new()
    };
    let mut sparse = rustc_hash::FxHashMap::default();
    let mut walk = |next: fn(&Obj) -> Option<Id>, message: &str| -> R<()> {
        dense.fill(Id::MAX);
        sparse.clear();
        for start in starts.clone() {
            let mut at = start;
            while let Some(id) = next(object(at)?) {
                let mark = if let Some(slot) = dense.get_mut(at as usize) {
                    std::mem::replace(slot, start)
                } else {
                    sparse.insert(at, start).unwrap_or(Id::MAX)
                };
                if mark == start {
                    return Err(invalid(message));
                }
                if mark != Id::MAX {
                    break;
                }
                at = id;
            }
        }
        Ok(())
    };
    walk(Obj::proto, "a restored object's prototype forms a cycle.")?;
    walk(
        |o| match &o.kind {
            Kind::Namespace(ns) if !ns.is_root() => Some(ns.parent),
            _ => None,
        },
        "a namespace path forms a cycle.",
    )?;
    walk(
        |o| {
            let target = match &o.kind {
                Kind::Bound(b) => b.0,
                #[cfg(feature = "labels")]
                Kind::Labeled { value, .. } => *value,
                #[cfg(feature = "labels")]
                Kind::LabeledFrom(d) => d.value,
                _ => return None,
            };
            match target {
                Value::Obj(id) => Some(id),
                #[cfg(feature = "labels")]
                Value::Lbl(id) => Some(id),
                _ => None,
            }
        },
        "a bound function forms a cycle.",
    )?;
    walk(
        |o| match &o.kind {
            Kind::HandlerEnv(e) => e.parent,
            Kind::DelimitedScheduler(d) => d.prev,
            _ => None,
        },
        "a handler environment or delimited scheduler forms a cycle.",
    )
}

/// Whether `frame` runs `Array.fromAsync` (`NativeOp::Collections`, `FROM_ASYNC`), directly or through the
/// label wrapper its call made.
fn is_from_async_frame(vm: &Vm, frame: &Frame) -> bool {
    let _ = vm;
    match frame.kind {
        FrameKind::Native(crate::native::NativeOp::Collections, sub) => {
            sub == crate::builtins::sets::FROM_ASYNC
        }
        #[cfg(feature = "labels")]
        FrameKind::Native(crate::native::NativeOp::Labeled, sub) => vm
            .labels
            .as_deref()
            .and_then(|l| l.frames.borrow().get(sub as usize).copied().flatten())
            .is_some_and(|w| {
                w.op == crate::native::NativeOp::Collections
                    && w.sub == crate::builtins::sets::FROM_ASYNC
            }),
        _ => false,
    }
}

/// Checks an `Array.fromAsync` frame's slots in its stack segment: a nonzero source label set in the restored
/// table, an argument count of 1..=3, and the three argument slots it keeps.
fn validate_from_async_frame(
    vm: &Vm,
    frame: &Frame,
    stack: &[Slot],
    base: usize,
    label_sets: usize,
) -> R<()> {
    if !is_from_async_frame(vm, frame) {
        return Ok(());
    }
    if label_sets == 0 {
        return Err(invalid(
            "a state without labels cannot hold a fromAsync frame.",
        ));
    }
    let Some(slots) = stack.get(base..base.saturating_add(7)) else {
        return Err(invalid("a fromAsync frame's stack slot is out of range."));
    };
    match slots[2].get() {
        Value::Num(n)
            if n.is_finite() && n >= 1.0 && n.fract() == 0.0 && (n as usize) < label_sets => {}
        _ => return Err(invalid("a fromAsync frame's label set is out of range.")),
    }
    let argc = match slots[3].get() {
        Value::Num(n) if n.is_finite() && n.fract() == 0.0 && (1.0..=3.0).contains(&n) => {
            n as usize
        }
        _ => {
            return Err(invalid(
                "a fromAsync frame's argument count is out of range.",
            ));
        }
    };
    if 4 + argc > stack.len().saturating_sub(base) {
        return Err(invalid(
            "a fromAsync frame's argument count is out of range.",
        ));
    }
    Ok(())
}

/// Checks that every restored promise-combinator reaction names an existing combinator and an index and outstanding
/// count that fit its result list.
fn validate_comb_reactions<'a>(
    vm: &Vm,
    objects: impl Iterator<Item = &'a Obj>,
    _label_sets: usize,
    jobs: impl IntoIterator<Item = &'a Job>,
    trail: Option<&crate::effects::Trail>,
) -> R<()> {
    let check = |r: &Reaction| -> R<()> {
        #[cfg(feature = "labels")]
        if let Reaction::Relabel { set, .. } = r.inner()
            && *set as usize >= _label_sets
        {
            if _label_sets == 0 {
                return Err(invalid("a relabel reaction requires labels."));
            }
            return Err(invalid("a label set is out of range."));
        }
        if let Reaction::Comb { comb, index } = *r.inner() {
            let valid = matches!(
                trail
                    .and_then(|t| t.objs.get(&comb))
                    .map(|o| &o.kind)
                    .or_else(|| heap_kind(vm, comb)),
                Some(Kind::Combinator(c)) if c.valid_reaction(index as usize)
            );
            if !valid {
                return Err(invalid("a promise combinator index is out of range."));
            }
        }
        Ok(())
    };
    let check_job = |job: &Job| match job {
        Job::Reaction { reaction, .. } => check(reaction),
        _ => Ok(()),
    };
    for o in objects {
        match &o.kind {
            Kind::Promise(p) => {
                for r in p.reactions.iter() {
                    check(r)?;
                }
            }
            Kind::HandlerEnv(e) => {
                if let Some(r) = e.pending.as_deref().and_then(Pending::reaction) {
                    check(r)?;
                }
            }
            Kind::DelimitedScheduler(d) => {
                for job in &d.queue {
                    check_job(job)?;
                }
            }
            _ => {}
        }
    }
    for job in jobs {
        check_job(job)?;
    }
    Ok(())
}

fn pairs(j: &J) -> R<Vec<(String, String)>> {
    j.as_array()
        .ok_or_else(|| invalid("a list of pairs is not a list."))?
        .iter()
        .map(|p| Ok((string(at(p, 0)?)?, string(at(p, 1)?)?)))
        .collect()
}

/// A saved position map: `[shifts, anchors]`, a list of `[start, end, endLine, delta]` and one of `[start, end, to]`.
fn position_map(v: &J, source_len: usize) -> R<Arc<crate::PositionMap>> {
    fn entries<const N: usize>(v: &J) -> Option<Vec<[i64; N]>> {
        v.as_array()?
            .iter()
            .map(|p| {
                let p = p.as_array().filter(|p| p.len() == N)?;
                let mut entry = [0; N];
                for (slot, n) in entry.iter_mut().zip(p) {
                    *slot = n.as_i64()?;
                }
                Some(entry)
            })
            .collect()
    }
    let (shifts, anchors) = v
        .as_array()
        .filter(|parts| parts.len() == 2)
        .and_then(|parts| Some((entries::<4>(&parts[0])?, entries::<3>(&parts[1])?)))
        .ok_or_else(|| invalid("a position map is not two lists of integers."))?;
    crate::PositionMap::from_parts(&shifts, &anchors)
        .filter(|m| m.fits_source(source_len))
        .map(Arc::new)
        .ok_or_else(|| invalid("a position map is out of order or out of range."))
}

/// A saved state, checked against this runtime and ready to resume.
pub struct Restored {
    pub code: String,
    pub typescript: bool,
    /// Wrapper lines prepended before the body, subtracted when reporting a position.
    pub line_offset: u32,
    /// The source's positions as written, when it was lowered.
    pub positions: Option<Arc<crate::PositionMap>>,
    pub run_id: Option<String>,
    pub metadata: crate::Data,
    /// The shape of the host globals and host effects it was saved with (`hosts_id`).
    pub hosts: String,
    /// The shape of host globals only (without host effects), checked when hot-swapping `HostEffect` handlers.
    pub globals_hosts: String,
    pub limits: Limits,
    /// Steps the run had spent against `Limits::max_steps`, 0 when it has none.
    pub steps: u64,
    pub active: std::time::Duration,
    pub carried: crate::cpu::Carried,
}

/// Reads a state's header, checking it belongs to this build and its source matches its hash; the run's setup then
/// checks its host globals (`hosts_id`).
pub fn header(snapshot: &Snapshot) -> R<Restored> {
    let s = &snapshot.0;
    let expected_format = snapshot_format(&s["state"]);
    if s["state"].get("labels").is_some() && s.get("format").and_then(J::as_u64) != expected_format
    {
        return Err(invalid("a state with labels requires its labeled format."));
    }
    if expected_format.is_none() || s.get("format").and_then(J::as_u64) != expected_format {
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
    let typescript = match source.get("typescript") {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("the source's typescript flag is invalid."))?,
    };
    if typescript {
        return Err(invalid(
            "TypeScript program state is not supported by the Rust runtime.",
        ));
    }
    let line_offset = match source.get("lineOffset") {
        None | Some(J::Null) => 0,
        Some(v) => u32_(v)?,
    };
    let positions = source
        .get("positions")
        .map(|v| position_map(v, code.len()))
        .transpose()?;
    if field(header, "state")?.as_str() != Some(state_hash(field(s, "state")?).as_str()) {
        return Err(invalid("its state does not match its hash."));
    }
    let limits = field(header, "limits")?;
    let opt = |name: &str| field(limits, name).map(J::as_u64);
    let cap = |name: &str, what: &str| -> R<Option<usize>> {
        match limits.get(name) {
            None => Ok(None),
            Some(v) => v
                .as_u64()
                .filter(|&n| (1..=crate::LIMIT_CEILING as u64).contains(&n))
                .map(|n| Some(n as usize))
                .ok_or_else(|| invalid(format!("{what} is out of range."))),
        }
    };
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
        typescript,
        line_offset,
        positions,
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
            max_result_bytes: match limits.get("maxResultBytes") {
                None => None,
                Some(v) => Some(
                    v.as_u64()
                        .filter(|&n| n > 0)
                        .and_then(|n| usize::try_from(n).ok())
                        .ok_or_else(|| invalid("the result limit is out of range."))?,
                ),
            },
            max_heap_bytes: limits.get("maxHeapBytes").and_then(J::as_u64),
            max_objects: cap("maxObjects", "the live object limit")?,
            max_strings: cap("maxStrings", "the live string limit")?,
            max_array_length: cap("maxArrayLength", "the array length limit")?,
            // Host configuration, never saved: the runtime that resumes the run gives its own.
            names: crate::LimitNames::default(),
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
            max_steps: limits.get("maxSteps").and_then(J::as_u64),
        },
        steps: budget.get("stepsUsed").and_then(J::as_u64).unwrap_or(0),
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

/// The keys of a restored collection, read-only (never `label_seen`), rejecting duplicate keys after labels
/// are read through, for strong and weak collections alike. Also gives each entry's canonical stored key, so a
/// string entry always holds its atom's own string and keeps that string alive across GC.
fn restore_collection_keys(vm: &mut Vm, keys: Vec<Value>) -> R<(Vec<MapKey>, Vec<Value>)> {
    let mut out = Vec::with_capacity(keys.len());
    let mut entry_keys = Vec::with_capacity(keys.len());
    let mut seen = rustc_hash::FxHashSet::default();
    for k in keys {
        let mk = restore_map_key(vm, &k);
        if !seen.insert(mk) {
            return Err(invalid("a collection contains a duplicate key."));
        }
        out.push(mk);
        entry_keys.push(canonical_entry_key(vm, mk, k));
    }
    Ok((out, entry_keys))
}

/// A restored collection entry's stored key: a string as its atom's own string, keeping the key's labels when it
/// had them, as `Vm::map_entry_key` stores a key.
fn canonical_entry_key(vm: &mut Vm, key: MapKey, k: Value) -> Value {
    match key {
        MapKey::Str(a) => {
            let canon = vm.atom_val(a);
            #[cfg(feature = "labels")]
            if k.is_lbl() {
                if matches!(
                    (vm.see_through(k), canon),
                    (Value::Str(s1), Value::Str(s2)) if s1 == s2
                ) {
                    return k;
                }
                return vm.relabel(canon, vm.set_of(&k));
            }
            canon
        }
        _ => k,
    }
}

/// A key of a restored Map or Set: a labeled key's value, read without touching the label state.
fn restore_map_key(vm: &mut Vm, k: &Value) -> MapKey {
    #[cfg(feature = "labels")]
    if let Value::Lbl(id) = *k {
        let inner = vm.lbl(id).0;
        if inner.is_lbl() {
            return MapKey::Undef;
        }
        return vm.map_key(&inner);
    }
    vm.map_key(k)
}

/// Restores the label sets, running frames and crossed labels a state's `labels` block carries, before its frames
/// and objects are validated, and gives how many label sets it has. A state without the block, or a runtime without
/// labels, leaves the label state as it was and gives 0.
#[cfg(feature = "labels")]
fn restore_label_table(vm: &mut Vm, st: &J) -> R<usize> {
    let Some(j) = st.get("labels") else {
        return Ok(0);
    };
    let Some(l) = vm.labels.as_deref() else {
        return Ok(0);
    };
    // A set is its labels, or (two numbers) the union of two sets before it.
    let mut sets = Vec::new();
    for s in field_list(j, "sets")? {
        let pair = s
            .as_array()
            .filter(|p| p.len() == 2 && p.iter().all(J::is_number));
        sets.push(match pair {
            Some(p) => Err((u32_(&p[0])?, u32_(&p[1])?)),
            None => Ok(labels_from(s)?),
        });
    }
    if !matches!(sets.first(), Some(Ok(s)) if s.is_empty()) {
        return Err(invalid("the label sets don't start with the empty one."));
    }
    let count = sets.len();
    if !l.restore_sets(sets) {
        return Err(invalid("a label set is out of range."));
    }
    let mut frames = Vec::new();
    for f in field_list(j, "frames")? {
        frames.push(match f {
            J::Null => None,
            f => {
                let op = u16::try_from(uint(at(f, 0)?)?)
                    .ok()
                    .and_then(crate::native::NativeOp::from_code)
                    .ok_or_else(|| invalid("a labeled frame's step is unknown."))?;
                use crate::native::NativeOp;
                if matches!(
                    op,
                    NativeOp::Labeled | NativeOp::Effects | NativeOp::EntryPause
                ) {
                    return Err(invalid("a labeled frame wraps an invalid step."));
                }
                let sub = u16::try_from(uint(at(f, 1)?)?)
                    .map_err(|_| invalid("a labeled frame's step is unknown."))?;
                let set = u32_(at(f, 2)?)?;
                let carry = u32_(at(f, 3)?)?;
                let native = u32_(at(f, 4)?)?;
                let store = at(f, 5)?
                    .as_bool()
                    .ok_or_else(|| invalid("a labeled frame is malformed."))?;
                let allowed = u32_(at(f, 6)?)?;
                let constructed = match f.get(7) {
                    None => false,
                    Some(c) => c
                        .as_bool()
                        .ok_or_else(|| invalid("a labeled frame is malformed."))?,
                };
                if [set, carry, allowed].iter().any(|s| *s as usize >= count) {
                    return Err(invalid("a label set is out of range."));
                }
                Some(crate::label_vm::Wrapped::restored(
                    op,
                    sub,
                    set,
                    carry,
                    native,
                    store,
                    allowed,
                    constructed,
                ))
            }
        });
    }
    *l.frames.borrow_mut() = frames;
    let crossed = u32_(field(j, "crossed")?)?;
    if crossed as usize >= count {
        return Err(invalid("a label set is out of range."));
    }
    l.crossed.set(crossed);
    Ok(count)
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
    // The label sets and running frames are restored before the frames and objects that may name them.
    #[cfg(feature = "labels")]
    let label_sets = restore_label_table(vm, st)?;
    #[cfg(not(feature = "labels"))]
    let label_sets = 0usize;

    // A free string is null, distinct from a live empty string. Reserve
    // its ID until all references into the saved table have been checked.
    let mut free_strings = Vec::new();
    let mut texts = Vec::new();
    for t in field_list(st, "strings")? {
        if t.is_null() {
            let id = u32::try_from(base.bufs + texts.len())
                .map_err(|_| invalid("too many string slots."))?;
            free_strings.push(id);
            texts.push(crate::strings::SavedStr {
                text: String::new(),
                builder: false,
                builtin: false,
            });
            continue;
        }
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
                let id = u32_(a)?;
                if free_strings.binary_search(&id).is_ok() {
                    return Err(invalid("an atom refers to a free string."));
                }
                Ok(Some(id))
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
    // A boot run's VM starts with the boot image's own sources, which the saved sources follow.
    let mut restored_sources: Vec<Arc<crate::bytecode::ModuleSource>> =
        vm.module_sources().to_vec();
    let mut pending_bigints: Vec<(usize, num_bigint::BigInt)> = Vec::new();
    if let Some(mods) = st.get("modules") {
        for pair in field_list(mods, "sources")? {
            let arr = pair
                .as_array()
                .ok_or_else(|| invalid("a module source is not a list."))?;
            if !(2..=5).contains(&arr.len()) {
                return Err(invalid(
                    "a module source is not a list of two to five items.",
                ));
            }
            let name = string(at(pair, 0)?)?;
            let code = string(at(pair, 1)?)?;
            let flag = || {
                arr[2]
                    .as_bool()
                    .ok_or_else(|| invalid("a module source's typescript flag is invalid."))
            };
            let (typescript, line_offset, positions) = match arr.len() {
                2 => (false, 0, None),
                3 => (flag()?, 0, None),
                4 => (flag()?, u32_(at(pair, 3)?)?, None),
                5 => (
                    flag()?,
                    u32_(at(pair, 3)?)?,
                    Some(position_map(at(pair, 4)?, code.len())?),
                ),
                _ => unreachable!(),
            };
            if typescript {
                return Err(invalid(
                    "TypeScript module state is not supported by the Rust runtime.",
                ));
            }
            restored_sources.push(Arc::new(crate::bytecode::ModuleSource {
                name: Arc::from(name),
                source: crate::bytecode::SourceCode::new(code, line_offset, positions),
                typescript,
                source_stripped: false,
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
                        &src.source.text,
                        src.typescript,
                        &mut mod_atoms,
                        src.source.text.len(),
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
    // Which objects are labeled values, read ahead so a reference to one is checked as it is decoded.
    #[cfg(feature = "labels")]
    let labeled = {
        let tagged = |o: &J| {
            at(o, 3)
                .ok()
                .and_then(|k| at(k, 0).ok())
                .and_then(J::as_str)
                .is_some_and(|tag| tag == "lb" || tag == "lt" || tag == "lf")
        };
        let mut labeled = rustc_hash::FxHashSet::default();
        for c in changed {
            if tagged(at(c, 1)?) {
                labeled.insert(u32_(at(c, 0)?)?);
            }
        }
        for (i, o) in rest.iter().enumerate() {
            if tagged(o) {
                labeled.insert((base.heap + i) as u32);
            }
        }
        labeled
    };
    #[cfg(feature = "labels")]
    let has_labels = st.get("labels").is_some();
    #[cfg(not(feature = "labels"))]
    let has_labels = false;
    #[cfg(feature = "labels")]
    let label_ops: Vec<Option<u16>> = st
        .get("labels")
        .and_then(|j| j.get("frames"))
        .and_then(J::as_array)
        .map(|frames| {
            frames
                .iter()
                .map(|f| {
                    f.get(0)
                        .and_then(J::as_u64)
                        .and_then(|c| u16::try_from(c).ok())
                })
                .collect()
        })
        .unwrap_or_default();
    let (bufs_len, atoms_len) = vm.atoms.counts();
    let atoms_live: Vec<bool> = (0..atoms_len)
        .map(|a| {
            vm.atoms
                .atom_str_get(a as u32)
                .is_some_and(|s| s != crate::strings::NO_ATOM)
        })
        .collect();
    let images = match st.get("trailImgs") {
        Some(list) => list
            .as_array()
            .ok_or_else(|| invalid("trail images are not a list."))?
            .as_slice(),
        None => &[],
    };
    let mut dec = Dec {
        images: vec![None; images.len()],
        natives: natives(),
        heap_len: base.heap + rest.len(),
        bufs_len,
        atoms_live,
        cells_len: base.cells + field_list(st, "cells")?.len(),
        coros_len: field_list(st, "coroutines")?.len(),
        protos: vm.protos.len(),
        sources: restored_sources,
        #[cfg(feature = "labels")]
        label_sets,
        #[cfg(feature = "labels")]
        labeled,
        free_strings: &free_strings,
        has_labels,
        max_array_len: vm.gc.max_array_len as usize,
        #[cfg(feature = "labels")]
        label_ops: &label_ops,
        _p: std::marker::PhantomData,
    };
    #[cfg(feature = "labels")]
    if let Some(labels) = st.get("labels") {
        for wrapper in field_list(labels, "frames")?
            .iter()
            .filter(|f| !f.is_null())
        {
            dec.id(at(wrapper, 4)?)?;
        }
    }
    if vm.heap.len() != base.heap {
        return Err(invalid(
            "the state's built-ins do not match this runtime's.",
        ));
    }
    // Placeholders first, so objects can refer forward; then each one decoded in place.
    for _ in 0..rest.len() {
        vm.heap.push(Obj::new(None, Kind::Ordinary));
    }
    let mut decoded = rustc_hash::FxHashSet::default();
    let mut replacements = Vec::with_capacity(changed.len());
    for c in changed {
        let id = usize_(at(c, 0)?)?;
        if id >= base.heap {
            return Err(invalid("a changed built-in is out of range."));
        }
        // Each once: a second one would replace what the first said, a labeled value included.
        replacements.push((id, at(c, 1)?));
        if !decoded.insert(id) {
            return Err(invalid("a changed built-in is saved twice."));
        }
    }
    // Decode label wrappers first. Collection indexes in both the live heap and
    // immutable trail images need the underlying keys, even for forward references.
    let objects = replacements
        .iter()
        .copied()
        .chain(rest.iter().enumerate().map(|(i, o)| (base.heap + i, o)));
    #[cfg(feature = "labels")]
    for (id, o) in objects
        .clone()
        .filter(|(id, _)| dec.labeled.contains(&(*id as Id)))
    {
        vm.heap[id] = dec.obj(vm, o, false)?;
    }
    for i in image_order(images)? {
        dec.images[i] = Some(Arc::new(dec.obj(vm, &images[i], true)?));
    }
    for (id, o) in objects {
        #[cfg(feature = "labels")]
        if dec.labeled.contains(&(id as Id)) {
            continue;
        }
        vm.heap[id] = dec.obj(vm, o, false)?;
    }
    // What `l<id>` references name is a labeled value, as decoded.
    #[cfg(feature = "labels")]
    if dec.labeled.iter().any(|l| {
        !matches!(
            vm.heap[*l as usize].kind,
            Kind::Labeled { .. } | Kind::LabeledText(_) | Kind::LabeledFrom(_)
        )
    }) {
        return Err(invalid("a labeled value reference names no labeled value."));
    }
    // The host receiving a saved continuation can have a tighter array cap.
    // Before-images may restore a larger array than its current live value.
    if vm.limits.max_array_length.is_some() {
        for obj in dec.objects(vm) {
            import::check_size(
                obj,
                vm.gc.max_array_len as usize,
                Some(vm.names.length),
                &vm.heap.shapes,
                |id| match &vm.heap.get(id as usize)?.kind {
                    Kind::Storage(bytes) => Some(bytes.len()),
                    _ => None,
                },
            )
            .map_err(invalid)?;
        }
    }
    // Every heap object is decoded; prototype, namespace and bound-function chains must end.
    validate_chains(vm, 0..vm.heap.len() as Id, None)?;
    validate_weak_keys(vm, dec.objects(vm))?;
    // The restored state may hold what this runtime made anew for the run, a host global's value.
    vm.heap.mark_all_contained();
    if_labels! {
        vm.flag_natives();
    }

    // A boot run's cells start from the boot image's, saved as they are now rather than rebuilt from the image.
    if base.cells > 0 {
        let boot_cells = field_list(st, "bootCells")?;
        if boot_cells.len() != base.cells || vm.cells.len() < base.cells {
            return Err(invalid("boot cells do not match."));
        }
        for (i, c) in boot_cells.iter().enumerate() {
            vm.cells[i] = dec.slot(c)?;
        }
    }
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
    let coroutines = field_list(st, "coroutines")?
        .iter()
        .map(|c| {
            Ok(Coroutine {
                saved: match at(c, 0)? {
                    J::Null => None,
                    sv => Some(dec.saved(vm, sv)?),
                },
                promise: dec.opt_id(at(c, 1)?)?,
                owner: c.get(2).map(|o| dec.opt_id(o)).transpose()?.flatten(),
                handler_env: c.get(3).map(|e| dec.opt_id(e)).transpose()?.flatten(),
            })
        })
        .collect::<R<Vec<_>>>()?;
    vm.coroutines = coroutines;
    let mut running_generators = rustc_hash::FxHashSet::default();
    let mut active_coros = rustc_hash::FxHashSet::default();
    let sort = dec.sort_check();
    validate_saved_objects(vm, dec.objects(vm), sort, label_sets)?;
    validate_active_frames(
        vm,
        &mut running_generators,
        &mut active_coros,
        sort,
        label_sets,
    )?;
    vm.globals = dec.vals(field(st, "globals")?)?;
    if vm.globals.len() != vm.global_names.len() {
        return Err(invalid("the program's globals do not match."));
    }
    vm.global_map.clear();
    for g in field_list(st, "globalMap")? {
        vm.global_map
            .insert(dec.atom_id(at(g, 0)?)?, dec.val(at(g, 1)?)?);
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
    validate_comb_reactions(vm, vm.heap.iter(), label_sets, &vm.jobs, None)?;
    for (coro, co) in vm.coroutines.iter().enumerate() {
        if let Some(saved) = co.saved.as_deref() {
            validate_saved_coroutine(
                vm,
                coro as u32,
                saved,
                &mut running_generators,
                &active_coros,
                sort,
                label_sets,
            )?;
        }
    }
    vm.logs = field_list(st, "logs")?
        .iter()
        .map(string)
        .collect::<R<_>>()?;
    vm.recount_logs();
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
    #[cfg(feature = "labels")]
    let labeled = vm.labels.as_deref();
    #[cfg(not(feature = "labels"))]
    let labeled: Option<&()> = None;
    match (st.get("labels"), labeled) {
        #[cfg(feature = "labels")]
        (Some(j), Some(l)) => {
            let count = label_sets;
            let relabels = |r: &Reaction| match r.inner() {
                Reaction::Relabel { set, .. } => *set,
                _ => 0,
            };
            for o in dec.objects(vm) {
                let set = match &o.kind {
                    Kind::Labeled { set, .. } => *set,
                    Kind::LabeledText(t) => t.parts.iter().map(|p| p.set).fold(t.set, u32::max),
                    Kind::LabeledFrom(f) => f.inputs.iter().map(|i| i.1).fold(f.set, u32::max),
                    Kind::IterHelper(h) => match h.op {
                        crate::builtins::iterator::HelperOp::Label(set)
                        | crate::builtins::iterator::HelperOp::ArrayLike(set) => set,
                        _ => 0,
                    },
                    Kind::Promise(p) => p.reactions.iter().map(relabels).max().unwrap_or(0),
                    _ => 0,
                };
                if set as usize >= count {
                    return Err(invalid("a label set is out of range."));
                }
                // Labeled text's parts carry every label of the whole and none beyond it, each part some.
                if let Kind::LabeledText(t) = &o.kind {
                    let union = t.parts.iter().fold(0, |u, p| l.union(u, p.set));
                    if t.set == 0
                        || t.parts
                            .iter()
                            .any(|p| p.set == 0 || !l.covers(t.set, p.set))
                        || !l.covers(union, t.set)
                    {
                        return Err(invalid("labeled text's parts don't carry its labels."));
                    }
                }
                if let Kind::LabeledFrom(f) = &o.kind
                    && f.set == 0
                {
                    return Err(invalid("a derived value has no labels."));
                }
            }
            for job in &vm.jobs {
                if let Job::Reaction { reaction: r, .. } = job
                    && relabels(r) as usize >= count
                {
                    return Err(invalid("a label set is out of range."));
                }
            }
            // A run that had made a label set had held a labeled value: its built-ins take their label classes, the
            // ones they were given when they were made.
            l.live.set(count > 1);
            let mut classes = Vec::new();
            for c in field_list(j, "classes")? {
                let code = u8::try_from(uint(at(c, 1)?)?)
                    .map_err(|_| invalid("a built-in's label class is unknown."))?;
                let name = match c.get(2) {
                    Some(n) => Some(string(n)?),
                    None => None,
                };
                classes.push((u32_(at(c, 0)?)?, code, name));
            }
            if !vm.restore_label_classes(classes) {
                return Err(invalid("a built-in's label class is unknown."));
            }
            vm.flag_natives();
        }
        (Some(_), None) => {
            return Err(SnapshotError::new(
                "This state was saved by a run with labels on; resume it with a runtime that has them (Runtime::labels).",
            ));
        }
        _ => {}
    }
    // Labeled values, and what makes or runs them, come only with the labels they were saved with.
    #[cfg(feature = "labels")]
    if st.get("labels").is_none() && holds_labels(vm, &dec) {
        return Err(invalid("it holds labeled values but no labels."));
    }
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
    let cursor = vm
        .host
        .providers
        .as_mut()
        .and_then(|p| p.math_state.as_mut());
    match (cursor, st.get("mathState")) {
        (Some(cursor), Some(saved)) => {
            *cursor = saved
                .as_str()
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| invalid("the Math.random state is malformed."))?;
        }
        (None, None) => {}
        _ => return Err(invalid("resume with the original deterministic mode.")),
    }
    vm.arrays_walked = field(st, "arraysWalked")?
        .as_bool()
        .ok_or_else(|| invalid("the array-iteration protector is malformed."))?;
    vm.lazy_builtins = match st.get("lazyBuiltins") {
        Some(ids) => ids
            .as_array()
            .ok_or_else(|| invalid("the lazy built-ins are malformed."))?
            .iter()
            .map(|id| dec.id(id))
            .collect::<R<_>>()?,
        None => Vec::new(),
    };
    let slots = field_list(st, "std")?;
    let loaded = lazy_bits(field(st, "loaded")?)?;
    if slots.len() != STD_SLOT_COUNT
        || vm
            .lazy_builtins
            .iter()
            .any(|&id| id as usize >= vm.heap.len())
    {
        return Err(invalid("the built-in tables are malformed."));
    }
    let mut ids = [0; STD_SLOT_COUNT];
    for (i, (id, slot)) in ids.iter_mut().zip(slots).enumerate() {
        if u32_(slot)? as usize >= dec.heap_len {
            return Err(invalid("a built-in prototype is out of range."));
        }
        *id = dec.id(slot)?;
        let group = std_slot_lazy_bit(i);
        if (*id != 0) != (group == 0 || loaded & group != 0) {
            return Err(invalid(format!(
                "built-in slot {i} disagrees with its lazy group."
            )));
        }
    }
    let s = &mut vm.realm.std;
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
    ] = ids;
    s.loaded = loaded;
    vm.delimited = match st.get("delimited") {
        Some(d) => dec.opt_id(d)?,
        None => None,
    };
    if !vm.intern_restored(base.heap) {
        return Err(invalid("a BigInt is saved twice."));
    }
    for (const_idx, n) in pending_bigints {
        vm.consts[const_idx] = Slot::pack(vm.big_val(n));
    }

    restore_host(vm, &dec, field(st, "host")?, base)?;
    if st.get("inbox").is_some() {
        for i in field_list(st, "inbox")? {
            let entry = restore_settlement(vm, &dec, i)?;
            vm.inbox.push_back(entry);
        }
    }
    // A state saved with labels off, resumed with them: its built-ins' classes by where they are under their own
    // names, once the realm is back. A native the program made (a promise's resolve function) has none.
    #[cfg(feature = "labels")]
    if st.get("labels").is_none() && vm.labels.is_some() {
        let lazy: rustc_hash::FxHashSet<Id> = vm.lazy_builtins.iter().copied().collect();
        let builtins = vm
            .native_ids()
            .into_iter()
            .filter(|i| (*i as usize) < base.heap || lazy.contains(i))
            .collect();
        vm.classify_natives(Some(&builtins));
    }
    // Last: everything restore itself allocates (interned BigInts, module constants, host wrappers) is the run's,
    // world 0, and only then does the run's own allocation world come back.
    restore_worlds(vm, st)?;
    vm.atoms.restore_free_strings(&free_strings);
    vm.recount_active_handlers();
    vm.unbuild_all();
    vm.rebudget();
    Ok(())
}

/// Algebraic effects' world tables (see `worlds.rs`): each world's parent, and the objects and cells tagged with one,
/// as `[id, world]` pairs.
fn worlds_json(vm: &Vm, w: &crate::worlds::Worlds) -> J {
    // Only live ids: a trimmed heap's or arena's tail (`drop_free_tail`) may leave stale zeros past the end.
    let tagged = |tags: &[u32], len: usize| -> Vec<J> {
        tags.iter()
            .take(len)
            .enumerate()
            // An in-progress GC may have retired a branch before sweeping its
            // unreachable objects and cells. Such tags no longer name a world.
            .filter(|(_, t)| {
                **t != 0 && w.parent.get(**t as usize) != Some(&crate::worlds::FREE_WORLD)
            })
            .map(|(i, t)| json!([i, t]))
            .collect()
    };
    let mut guards: Vec<(&u32, &Vec<Id>)> = w.guards.iter().collect();
    guards.sort_by_key(|(wid, _)| **wid);
    let guards: Vec<J> = guards
        .into_iter()
        // Marking can finish before incremental guard cleanup. Do not
        // retain a guard whose slot heap_obj already saves as empty.
        .filter_map(|(wid, list)| {
            let ids: Vec<_> = list
                .iter()
                .copied()
                .filter(|&id| !vm.gc_is_doomed(Value::Obj(id)))
                .collect();
            (!ids.is_empty()).then(|| json!([wid, ids]))
        })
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
        if region > 0
            && f.base
                .checked_add(2)
                .is_none_or(|base| base < splits[region - 1].1 as usize)
        {
            return Err(bad());
        }
    }
    Ok(())
}

/// Which objects the restored run can reach (from its roots and the fresh runtime's objects), as marking would find
/// them: the checks of what a record's ids name apply to these, since garbage the sweep had not reached yet when the
/// run was saved may name slots freed or reused since.
pub(crate) fn reachable(vm: &Vm) -> Vec<bool> {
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
                            #[cfg(feature = "labels")]
                            Value::Lbl(id) => self.see(Ref::Obj(id)),
                            Value::Big(id) if crate::builtins::bigint::on_heap(id) => {
                                self.see(Ref::Obj(id))
                            }
                            _ => {}
                        }
                    }
                }
                Ref::Str(_) | Ref::Atom(_) | Ref::Shape(_) => {}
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
        crate::reach::bulk_of::<false>(o, &vm.heap.shapes, 0, usize::MAX, &mut |r| w.see(r));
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
        r.scheduler()
            .is_none_or(|s| matches!(kind(s), Some(Kind::DelimitedScheduler(_))))
            && r.environment()
                .is_none_or(|e| matches!(kind(e), Some(Kind::HandlerEnv(_))))
            && match r.inner() {
                Reaction::Await(cid) => (*cid as usize) < vm.coroutines.len(),
                _ => true,
            }
    };
    let job_ok = |j: &Job| -> bool {
        match j {
            Job::Thenable { env, .. } => {
                env.is_none_or(|e| matches!(kind(e), Some(Kind::HandlerEnv(_))))
            }
            Job::Reaction { reaction, .. } => reaction_ok(reaction),
        }
    };
    let env_ok = |e: &crate::effects::HandlerEnv| {
        e.parked
            .as_deref()
            .is_none_or(|s| markers_ok(s, true) && async_ids_in_bounds(s))
            && match e.pending.as_deref() {
                Some(Pending::Waiting(r)) => reaction_ok(r),
                Some(Pending::Ready(d, _, j)) => {
                    d.is_none_or(|id| matches!(kind(id), Some(Kind::DelimitedScheduler(_))))
                        && job_ok(j)
                }
                Some(Pending::Task(d, t)) => [d, t]
                    .into_iter()
                    .all(|id| matches!(kind(*id), Some(Kind::Array(_)))),
                None => true,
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
                if p.reactions.has_reactions()
                    && reached.get_or_insert_with(|| reachable(vm))[id]
                    && !p.reactions.iter().all(reaction_ok)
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
                        || [h.work, h.aliases]
                            .into_iter()
                            .flatten()
                            .any(|p| !matches!(kind(p), Some(Kind::Map(_)))))
                {
                    return Err(bad("a handler's spec or async state"));
                }
            }
            Kind::HandlerEnv(e) => {
                if !live(e.world) {
                    return Err(bad("a handler environment's world"));
                }
                if reached.get_or_insert_with(|| reachable(vm))[id]
                    && (!handler(e.handler)
                        || !valid_pending_work(vm, &o.kind)
                        || e.parent
                            .is_some_and(|p| !matches!(kind(p), Some(Kind::HandlerEnv(_))))
                        || !env_ok(e))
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
                if (a.shared.is_some() || !a.queue.is_empty())
                    && reached.get_or_insert_with(|| reachable(vm))[id]
                    && !valid_pending_work(vm, &o.kind)
                {
                    return Err(bad("an async generator's requests"));
                }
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
    let mut seen_images = rustc_hash::FxHashSet::default();
    while let Some(o) = embedded.pop() {
        if !seen_images.insert(std::ptr::from_ref(o)) {
            continue;
        }
        if !valid_pending_work(vm, &o.kind) {
            return Err(bad("trailed pending work"));
        }
        match &o.kind {
            Kind::Promise(p) => {
                if !p.reactions.iter().all(reaction_ok) {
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
                    || [h.work, h.aliases]
                        .into_iter()
                        .flatten()
                        .any(|p| !matches!(kind(p), Some(Kind::Map(_))))
                {
                    return Err(bad("a trailed handler"));
                }
            }
            Kind::HandlerEnv(e) => {
                if !live(e.world)
                    || !handler(e.handler)
                    || e.parent
                        .is_some_and(|p| !matches!(kind(p), Some(Kind::HandlerEnv(_))))
                    || !env_ok(e)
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
    if w.parent.first() != Some(&0)
        || vm.heap.world as usize >= n
        || w.parent[vm.heap.world as usize] == crate::worlds::FREE_WORLD
    {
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
            if t == 0 || t as usize >= n || w.parent[t as usize] == crate::worlds::FREE_WORLD {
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
            let tags = if cells { &w.cell } else { &w.obj };
            if tags.get(i as usize).is_some_and(|&tag| tag != 0) {
                return Err(invalid("an object or cell has multiple world tags."));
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
        .map(|u| {
            let marker = u.get(2).map(|id| dec.id(id)).transpose()?;
            Ok((dec.id(at(u, 0)?)?, dec.val(at(u, 1)?)?, marker))
        })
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

/// Version 6 stores in-progress promise combinations and their first decision.
/// The outer FRKSEAL1 guest and host domains remain v2.
pub(crate) const CONTINUATION_VERSION: u64 = 6;

/// Error returned by [`serialize_continuation`]: distinguishes `TypeError` from `RangeError`.
pub(crate) enum ContSerErr {
    Type(String),
    Range(String),
}

/// The run's loaded module sources, in load order (`source_id - 1`).
fn loaded_sources(vm: &Vm) -> Vec<Arc<crate::bytecode::ModuleSource>> {
    vm.loaded_code
        .as_deref()
        .map(|l| l.sources.clone())
        .unwrap_or_default()
}

/// Bind every source and option that can change a parked frame. Only a trailing
/// Array.fromAsync prelude can be added or omitted without shifting later code.
/// Boot sources (including stripped ones) are already bound by the boot digest.
fn vm_program_digest(vm: &Vm) -> Option<String> {
    let hosts = hosts_id_with(
        &vm.host.globals,
        &vm.host.effects,
        &vm.host.modules,
        vm.host.scope_ids(),
        vm.host.boot_digest(),
    );
    // A session can load the same module many times. Bind the load order,
    // hashing each distinct source once without copying its body per load.
    let mut maps = Vec::new();
    let mut bind_map = |id: u64, map: &crate::PositionMap| {
        let bytes = serde_json::to_vec(&map.to_parts()).expect("integer arrays serialize");
        maps.extend_from_slice(&id.to_le_bytes());
        maps.extend_from_slice(&crate::seal::sha256(&[&bytes]));
    };
    if let Some(map) = &vm.source.positions {
        bind_map(u64::MAX, map);
    }
    let mut modules = Vec::new();
    if let Some(loaded) = &vm.loaded_code {
        let mut seen = rustc_hash::FxHashSet::default();
        let loads = loaded.loads.strip_suffix(&[None]).unwrap_or(&loaded.loads);
        for &load in loads {
            modules.extend_from_slice(&load.map_or(u64::MAX, u64::from).to_le_bytes());
            if let Some(id) = load
                && seen.insert(id)
            {
                let src = loaded.sources.get(id as usize)?;
                if src.source_stripped {
                    return None;
                }
                modules.extend_from_slice(&src.source.line_offset.to_le_bytes());
                modules.push(u8::from(src.typescript));
                if let Some(map) = &src.source.positions {
                    bind_map(u64::from(id), map);
                }
                modules.extend_from_slice(&crate::seal::sha256(&[
                    &(src.name.len() as u64).to_le_bytes(),
                    src.name.as_bytes(),
                    src.source.text.as_bytes(),
                ]));
            }
        }
    }
    Some(bytes_hex(&crate::seal::sha256(&[
        &(vm.source.text.len() as u64).to_le_bytes(),
        vm.source.text.as_bytes(),
        &vm.source.line_offset.to_le_bytes(),
        &(vm.template_objs_ref().len() as u64).to_le_bytes(),
        hosts.as_bytes(),
        &modules,
        &maps,
    ])))
}

fn has_from_async_compiled(vm: &Vm) -> bool {
    vm.loaded_code
        .as_ref()
        .is_some_and(|code| code.loads.contains(&None))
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

fn lazy_bits(j: &J) -> R<u16> {
    j.as_u64()
        .and_then(|n| u16::try_from(n).ok())
        .filter(|bits| bits & !crate::builtins::lazy_mask() == 0)
        .ok_or_else(|| invalid("unknown or missing lazy built-in flags."))
}

/// The lazy group that makes each slot of `std_slots`.
fn std_slot_lazy_bit(slot: usize) -> u16 {
    use crate::builtins::*;
    match slot {
        0 => LAZY_REGEXP,
        1 => LAZY_DATE,
        2..=5 => LAZY_BYTES,
        6..=7 => LAZY_COLLECTIONS,
        8..=9 => 0, // Iterator helpers and URIError belong to the eager image.
        10..=12 => LAZY_WEB,
        13..=24 => LAZY_TYPED,
        25 => LAZY_BIGINT,
        26..=31 => LAZY_EFFECTS,
        32 => LAZY_TYPED,
        33 => LAZY_WEB_GLOBALS,
        _ => 0,
    }
}

fn is_handle_marker(f: &Frame) -> bool {
    f.kind == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
        && f.yield_pc != crate::vm::NO_YIELD
}

fn forbidden_portable_frame(kind: FrameKind) -> Option<&'static str> {
    use crate::native::NativeOp;
    match kind {
        FrameKind::Native(NativeOp::Effects, crate::effects::HOST_EFFECT_WAIT) => {
            Some("host-effect wait")
        }
        #[cfg(feature = "labels")]
        FrameKind::Native(NativeOp::Labeled, _) => Some("labeled native"),
        _ => None,
    }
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
    trail_indices: FxHashMap<usize, usize>,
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
    pending: Vec<Id>,
    bound: rustc_hash::FxHashSet<Id>,
    captured: rustc_hash::FxHashSet<u32>,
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
        let key = std::ptr::from_ref(o) as usize;
        if let Some(&idx) = self.trail_indices.get(&key) {
            return Ok(idx);
        }
        if self.objs.len() + self.trail_imgs.len() >= MAX_CONTINUATION_RECORDS {
            return Err(self.range(format!(
                "holds more than {MAX_CONTINUATION_RECORDS} objects."
            )));
        }
        let idx = self.trail_imgs.len();
        self.trail_indices.insert(key, idx);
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
            Value::Token(_) => return Err(self.refuse("contains an opaque host token.")),
            #[cfg(feature = "labels")]
            Value::Lbl(_) => return Err(self.refuse("contains label state.")),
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

    fn slots_ref(&mut self, items: &[Slot]) -> Result<J, ContSerErr> {
        items
            .iter()
            .map(|s| self.slot_ref(s))
            .collect::<Result<Vec<_>, _>>()
            .map(J::Array)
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
        let env = r.environment();
        Ok(match r.inner() {
            Reaction::Context(_) => unreachable!("a reaction has only one context"),
            #[cfg(feature = "labels")]
            Reaction::Relabel { .. } => return Err(self.refuse("contains label state.")),
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
            } => json!([
                "then",
                self.val_ref(&on_ful.get())?,
                self.val_ref(&on_rej.get())?,
                self.id_ref(*derived)?,
                self.opt_id_ref(env)?
            ]),
            Reaction::Await(c) => json!(["await", self.coro_ref(*c)?, self.opt_id_ref(env)?]),
            Reaction::Resolve(t) => json!(["resolve", self.id_ref(*t)?, self.opt_id_ref(env)?]),
            Reaction::Host(t, i) => json!(["host", self.id_ref(*t)?, i, self.opt_id_ref(env)?]),
            Reaction::Comb { comb, index } => {
                json!(["comb", self.id_ref(*comb)?, index, self.opt_id_ref(env)?])
            }
            Reaction::Finally { cleanup, derived } => json!([
                "finally",
                self.val_ref(&cleanup.get())?,
                self.id_ref(*derived)?,
                self.opt_id_ref(env)?
            ]),
            Reaction::Restore { derived, value, ok } => {
                let o = if *ok {
                    Ok(value.get())
                } else {
                    Err(value.get())
                };
                json!([
                    "restore",
                    self.id_ref(*derived)?,
                    self.outcome_ref(&o)?,
                    self.opt_id_ref(env)?
                ])
            }
            Reaction::Program => {
                return Err(self.refuse("contains a live program-level promise reaction."));
            }
            Reaction::Cross(_) => {
                return Err(self.refuse("contains a live host-crossing promise reaction."));
            }
            Reaction::AwaitGen(g) => json!(["awaitgen", self.id_ref(*g)?, self.opt_id_ref(env)?]),
            Reaction::GenReturn(g) => json!(["genreturn", self.id_ref(*g)?, self.opt_id_ref(env)?]),
            Reaction::FromSync { made, done, close } => {
                json!([
                    "fromsync",
                    self.id_ref(*made)?,
                    done,
                    self.opt_id_ref(*close)?,
                    self.opt_id_ref(env)?
                ])
            }
        })
    }

    fn job_ref(&mut self, j: &Job) -> Result<J, ContSerErr> {
        Ok(match j {
            Job::Reaction {
                reaction,
                value,
                thrown: t,
                ok,
            } => {
                let o = if *ok {
                    Ok(value.get())
                } else {
                    Err(value.get())
                };
                json!([
                    "r",
                    self.reaction_ref(reaction)?,
                    self.outcome_ref(&o)?,
                    thrown(t)
                ])
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => json!([
                "t",
                self.id_ref(*promise)?,
                self.val_ref(&thenable.get())?,
                self.val_ref(&then.get())?,
                self.opt_id_ref(*env)?
            ]),
        })
    }

    fn set_ref(&mut self, set: &OrderedSet) -> Result<J, ContSerErr> {
        let mut entries = Vec::new();
        for (pos, v) in set.positioned() {
            entries.push(json!([pos, self.val_ref(&v)?]));
        }
        Ok(json!([set.end(), entries]))
    }

    fn map_ref(&mut self, m: &OrderedMap) -> Result<J, ContSerErr> {
        let mut entries = Vec::new();
        for (p, k, v) in m.positioned() {
            entries.push(json!([p, self.val_ref(&k)?, self.val_ref(&v)?]));
        }
        Ok(json!([m.end(), entries]))
    }

    fn frame_ref(&mut self, f: &Frame) -> Result<J, ContSerErr> {
        if let Some(what) = forbidden_portable_frame(f.kind) {
            return Err(self.refuse(format!("holds a {what} frame.")));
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
        #[cfg(feature = "labels")]
        if !s.label_frames.is_empty() {
            return Err(self.refuse("contains a labeled native frame."));
        }
        let mut cell_at = vec![false; s.stack.len()];
        let mark = |f: &Frame, start: usize, cell_at: &mut [bool]| {
            if matches!(f.kind, FrameKind::Native(..)) {
                return;
            }
            for &c in f.func.meta.cell_slots.iter() {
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
        // A generator alone has a GENERATOR_FIRST split and no child frames.
        // It still needs to switch stacks when its caller resumes it.
        if (!s.above.is_empty() || !s.splits.is_empty())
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
            let proto = self.opt_id_ref(o.proto())?;
            return Ok(json!([proto, o.flags, [], ["p", ["pending"], []]]));
        }
        // Delivered host data retains a private world even in a portable
        // continuation, so later isolated resumes can still copy it.
        if let Some(id) = obj_id
            && matches!(o.kind, Kind::Promise(_))
            && o.proto().is_none()
        {
            let world = self.vm.obj_world(id);
            if world != 0 {
                self.owned_worlds.insert(world);
            }
        }
        if let Some(id) = obj_id
            && matches!(&o.kind,Kind::Promise(d) if d.reactions.is_pending())
            && let Kind::Continuation(c) = &self.vm.heap[self.root_k as usize].kind
            && c.worlds.binary_search(&self.vm.obj_world(id)).is_err()
        {
            if o.proto().is_none() {
                return Err(self.refuse("has a host call still in flight."));
            }
            self.pending.push(id);
        }
        let mut props = Vec::with_capacity(o.props.len(&self.vm.heap.shapes));
        for p in o.props.iter(&self.vm.heap.shapes) {
            props.push(json!([
                self.atom_ref(p.key)?,
                self.val_ref(&p.value())?,
                p.flags
            ]));
        }
        let proto = self.opt_id_ref(o.proto())?;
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
            Kind::HostItems(_) => return Err(self.refuse("contains live host item callbacks.")),
            #[cfg(feature = "labels")]
            Kind::Labeled { .. } | Kind::LabeledText(_) | Kind::LabeledFrom(_) => {
                return Err(self.refuse("contains label state."));
            }
            Kind::Array(items) => json!(["a", self.slots_ref(items)?]),
            Kind::Arguments(items) => json!(["g", self.slots_ref(items)?]),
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
                    self.slot_ref(&c.this)?,
                    self.slot_ref(&c.home)?,
                    self.slot_ref(&c.fields)?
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
                    self.slot_ref(data)?,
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
                let state = match &d.reactions {
                    PromiseState::PendingNone
                    | PromiseState::PendingOne(_)
                    | PromiseState::PendingMany(_) => json!(["pending"]),
                    PromiseState::Fulfilled(v) => json!(["ok", self.val_ref(&v.get())?]),
                    PromiseState::Rejected(e) => json!(["err", self.val_ref(&e.get())?]),
                };
                let mut reactions = Vec::with_capacity(d.reactions.reactions().len());
                for r in d.reactions.iter() {
                    let encoded = self.reaction_ref(r)?;
                    match r.scheduler() {
                        Some(id) => reactions.push(json!([encoded, self.id_ref(id)?])),
                        None => reactions.push(encoded),
                    }
                }
                json!(["p", state, reactions, call_site(&d.site), thrown(&d.thrown)])
            }
            Kind::Map(m) => json!(["m", self.map_ref(m)?]),
            Kind::Set(m) => json!(["s", self.set_ref(m)?]),
            Kind::WeakMap(m) => json!(["wm", self.map_ref(m)?]),
            Kind::WeakSet(m) => json!(["ws", self.set_ref(m)?]),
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
                    CombKind::Race => 3,
                };
                json!([
                    "cb",
                    kind,
                    self.id_ref(c.promise)?,
                    self.vals_ref(&c.values)?,
                    c.remaining,
                    c.decided
                ])
            }
            Kind::RegExp(r) => json!(["re", r.source(), r.flags(), num(r.last_index)]),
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
                    #[cfg(feature = "labels")]
                    HelperOp::Label(_) | HelperOp::ArrayLike(_) => {
                        return Err(self.refuse("contains a labeled iterator."));
                    }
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
                        self.id_ref(r.promise)?,
                        self.id_ref(r.ticket)?
                    ]));
                }
                json!([
                    "ag",
                    self.gen_state_ref(&a.state)?,
                    phase,
                    queue,
                    self.opt_id_ref(a.shared)?
                ])
            }
            Kind::AsyncFromSync { sync, next } => {
                json!(["afs", self.id_ref(*sync)?, self.slot_ref(next)?])
            }
            Kind::Accessor(a) => json!(["acc", self.slot_ref(&a.get)?, self.slot_ref(&a.set)?]),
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
                if let Some(id) = h.aliases {
                    let table = self
                        .root_trail
                        .and_then(|t| t.objs.get(&id).map(|o| &**o))
                        .unwrap_or(&self.vm.heap[id as usize]);
                    if let Kind::Map(m) = &table.kind {
                        self.bound.extend(m.iter().filter_map(|(k, _)| k.as_obj()));
                    }
                }
                json!([
                    "hd",
                    self.id_ref(h.spec)?,
                    h.world,
                    h.parent,
                    self.opt_id_ref(h.saved_delimited)?,
                    self.opt_id_ref(h.async_settling)?,
                    self.opt_id_ref(h.work)?,
                    self.opt_id_ref(h.aliases)?,
                    h.flags
                ])
            }
            Kind::HandlerEnv(e) => {
                if e.world != 0 {
                    self.owned_worlds.insert(e.world);
                }
                json!([
                    "he",
                    self.id_ref(e.handler)?,
                    e.world,
                    self.opt_id_ref(e.parent)?,
                    match e.pending.as_deref() {
                        None => J::Null,
                        Some(Pending::Waiting(r)) => json!([
                            "wait",
                            self.reaction_ref(r)?,
                            self.opt_id_ref(r.scheduler())?
                        ]),
                        Some(Pending::Ready(s, pos, j)) =>
                            json!(["ready", self.opt_id_ref(*s)?, pos, self.job_ref(j)?]),
                        Some(Pending::Task(d, t)) =>
                            json!(["task", self.id_ref(*d)?, self.id_ref(*t)?]),
                    },
                    match &e.parked {
                        Some(s) => self.saved_ref(s, false)?,
                        None => J::Null,
                    }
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
                self.captured.extend(c.worlds.iter().copied());
                // Each shot substitutes its own completion. The original may
                // live in the enclosing world even for a fully captured body.
                self.bound.extend(c.async_settling);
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
                    self.opt_id_ref(c.async_settling)?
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
    let program = vm_program_digest(vm).ok_or_else(|| {
        ContSerErr::Type(
            "Cannot serialize a continuation with a dynamically loaded stripped module.".into(),
        )
    })?;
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
            let delivered = matches!(&vm.heap[c.handler as usize].kind,
                Kind::Handler(h) if h.flags & crate::effects::H_DELIVERED != 0);
            (
                op_name,
                c.trail.as_deref(),
                if delivered {
                    [None, None]
                } else {
                    [c.async_settling, h_settling]
                },
            )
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
        trail_indices: FxHashMap::default(),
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
        pending: Vec::new(),
        bound: rustc_hash::FxHashSet::default(),
        captured: rustc_hash::FxHashSet::default(),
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

    // A shared outer shot may refer to an inner continuation beside its
    // own subtree. Only the complete graph tells us which pending handles
    // belong to such a continuation or are rebound by a nested handler.
    if enc
        .pending
        .iter()
        .any(|id| !enc.bound.contains(id) && !enc.captured.contains(&vm.obj_world(*id)))
    {
        return Err(enc.refuse("holds an unsettled outside promise."));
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
        "program": program,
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
    cell_ids: &'a [u32],
    coro_ids: &'a [u32],
    world_map: &'a FxHashMap<u32, u32>,
    caller_world: u32,
    // Staging uses dense local indices. Keep built-ins outside that range
    // so they cannot pass a handler, promise or storage kind check by alias.
    core_offset: Id,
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
            return Ok((p.code.len(), p.meta.captures.len()));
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
                    Ok(self.core_offset + b)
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
                    Value::Obj(self.core_offset + b)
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
        let (j, sched) = if at(j, 0)?.is_array() {
            (at(j, 0)?, Some(self.id(at(j, 1)?)?))
        } else {
            (j, None)
        };
        let tag = at(j, 0)?.as_str().unwrap_or("");
        let env = match tag {
            "then" => self.opt_id(at(j, 4)?)?,
            "finally" | "comb" | "restore" | "relabel" | "host" => self.opt_id(at(j, 3)?)?,
            "fromsync" => self.opt_id(at(j, 4)?)?,
            "program" => self.opt_id(at(j, 1)?)?,
            _ => self.opt_id(at(j, 2)?)?,
        };
        let reaction = match tag {
            "then" => Reaction::Then {
                on_ful: Slot::pack(self.val(at(j, 1)?)?),
                on_rej: Slot::pack(self.val(at(j, 2)?)?),
                derived: self.id(at(j, 3)?)?,
            },
            "await" => Reaction::Await(self.coro_id(at(j, 1)?)?),
            "resolve" => Reaction::Resolve(self.id(at(j, 1)?)?),
            "host" => Reaction::Host(self.id(at(j, 1)?)?, boolean(at(j, 2)?)?),
            "comb" => Reaction::Comb {
                comb: self.id(at(j, 1)?)?,
                index: u32_(at(j, 2)?)?,
            },
            "finally" => Reaction::Finally {
                cleanup: Slot::pack(self.val(at(j, 1)?)?),
                derived: self.id(at(j, 2)?)?,
            },
            "restore" => {
                let (ok, value) = match self.outcome(at(j, 2)?)? {
                    Ok(v) => (true, Slot::pack(v)),
                    Err(e) => (false, Slot::pack(e)),
                };
                Reaction::Restore {
                    derived: self.id(at(j, 1)?)?,
                    value,
                    ok,
                }
            }
            "awaitgen" => Reaction::AwaitGen(self.id(at(j, 1)?)?),
            "genreturn" => Reaction::GenReturn(self.id(at(j, 1)?)?),
            "fromsync" => Reaction::FromSync {
                made: self.id(at(j, 1)?)?,
                done: boolean(at(j, 2)?)?,
                close: self.opt_id(at(j, 3)?)?,
            },
            _ => return Err(invalid(format!("forbidden or unknown reaction {tag}."))),
        };
        Ok(reaction.with_context(sched, env))
    }

    fn job(&self, j: &J) -> R<Job> {
        Ok(match at(j, 0)?.as_str() {
            Some("r") => {
                let (ok, value) = match self.outcome(at(j, 2)?)? {
                    Ok(v) => (true, Slot::pack(v)),
                    Err(e) => (false, Slot::pack(e)),
                };
                Job::Reaction {
                    reaction: self.reaction(at(j, 1)?)?,
                    value,
                    thrown: self.thrown_from(j.get(3))?,
                    ok,
                }
            }
            Some("t") => Job::Thenable {
                promise: self.id(at(j, 1)?)?,
                thenable: Slot::pack(self.val(at(j, 2)?)?),
                then: Slot::pack(self.val(at(j, 3)?)?),
                env: match j.get(4) {
                    Some(e) => self.opt_id(e)?,
                    None => None,
                },
            },
            _ => return Err(invalid("a job is unknown.")),
        })
    }

    fn set(&self, vm: Option<&mut Vm>, j: &J, weak: bool) -> R<OrderedSet> {
        let end = uint(at(j, 0)?)?;
        let raw = at(j, 1)?
            .as_array()
            .ok_or_else(|| invalid("set entries are not a list."))?;
        match vm {
            None => {
                let mut last: Option<u64> = None;
                for e in raw {
                    let pos = uint(at(e, 0)?)?;
                    if pos >= end || last.is_some_and(|l| pos <= l) {
                        return Err(invalid("set positions are malformed."));
                    }
                    last = Some(pos);
                    let _ = self.val(at(e, 1)?)?;
                }
                Ok(OrderedSet::default())
            }
            Some(vm) => {
                let mut entries = Vec::with_capacity(raw.len());
                let mut keys = Vec::with_capacity(raw.len());
                for e in raw {
                    let k = self.val(at(e, 1)?)?;
                    if weak && !matches!(k, Value::Obj(_)) {
                        return Err(invalid("a weak collection key is not an object."));
                    }
                    keys.push(k);
                    entries.push((uint(at(e, 0)?)?, k));
                }
                let (keys, entry_keys) = restore_collection_keys(vm, keys)?;
                let mut collection = OrderedSet::restore(end, entries, Vec::new())
                    .ok_or_else(|| invalid("set positions are malformed."))?;
                collection.restore_keys(keys, entry_keys);
                Ok(collection)
            }
        }
    }

    fn map(&self, vm: Option<&mut Vm>, j: &J, weak: bool) -> R<OrderedMap> {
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
                    if weak && !matches!(k, Value::Obj(_)) {
                        return Err(invalid("a weak collection key is not an object."));
                    }
                    keys.push(k);
                    entries.push((uint(at(e, 0)?)?, k, v));
                }
                let (keys, entry_keys) = restore_collection_keys(vm, keys)?;
                let mut collection = OrderedMap::restore(end, entries, Vec::new())
                    .ok_or_else(|| invalid("map positions are malformed."))?;
                collection.restore_keys(keys, entry_keys);
                Ok(collection)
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
                if let Some(what) = forbidden_portable_frame(fk) {
                    return Err(invalid(format!(
                        "a {what} frame is forbidden in a continuation."
                    )));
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
        if upvals.len() != captures_len {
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
            let at = u32_(yield_pc_j)?;
            // The staging pass only has lengths for the optional prelude.
            // The installation pass always has the real bytecode.
            if at != NO_YIELD && (native || proto < self.protos.len()) {
                validate_yield(&func, at)?;
            }
            at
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
        let mut stack = self.slots(at(j, 1)?)?;
        for f in &above {
            if f.base > stack.len() || f.hbase as usize > handlers.len() {
                return Err(invalid(
                    "a saved frame's stack or handler base is out of range.",
                ));
            }
        }
        for (f, start) in frame
            .iter()
            .map(|f| (f, 2))
            .chain(above.iter().map(|f| (f, f.base + 2)))
        {
            crate::effects::abort::remap_parent(f.kind, &mut stack, start, |w| {
                self.world_map.get(&w).copied().unwrap_or(self.caller_world)
            });
        }
        if j.get(6).is_some() {
            return Err(invalid(
                "a portable continuation cannot contain parked labels.",
            ));
        }
        let saved = Box::new(SavedFrame {
            #[cfg(feature = "labels")]
            label_frames: Box::default(),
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
        mut vm: Option<&mut Vm>,
        j: &J,
        is_root: bool,
        image: bool,
        decoded_imgs: &Images,
    ) -> R<Obj> {
        let proto = self.opt_id(at(j, 0)?)?;
        let flags = u8_(at(j, 1)?)?;
        let mut items = Vec::new();
        for p in at(j, 2)?
            .as_array()
            .ok_or_else(|| invalid("object properties are not a list."))?
        {
            items.push(Prop::new(
                self.atom(at(p, 0)?)?,
                self.val(at(p, 1)?)?,
                u8_(at(p, 2)?)?,
            ));
        }
        // Stage without touching the receiving shape table. The separate image table
        // is always materialized. Only committed live objects can acquire a shape.
        let props = match (vm.as_deref_mut(), image) {
            (Some(vm), false) => Props::from_items(items, &mut vm.heap.shapes),
            _ => Props::image_props(items).ok_or_else(|| invalid("duplicate image property."))?,
        };
        let kind = self.kind(vm, at(j, 3)?, is_root, decoded_imgs)?;
        Ok(Obj::from_snapshot(proto, props, kind, flags))
    }

    fn kind(&self, vm: Option<&mut Vm>, j: &J, is_root: bool, decoded_imgs: &Images) -> R<Kind> {
        if j.as_str() == Some("o") {
            return Ok(Kind::Ordinary);
        }
        let f = |i: usize| at(j, i);
        let tag = f(0)?.as_str().unwrap_or("");
        Ok(match tag {
            "a" => Kind::Array(self.slots(f(1)?)?),
            "g" => Kind::Arguments(self.slots(f(1)?)?),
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
                    this: Slot::pack(self.val(f(3)?)?),
                    home: Slot::pack(self.val(f(4)?)?),
                    fields: Slot::pack(self.val(f(5)?)?),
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
                    data: Slot::pack(self.val(f(2)?)?),
                    name: self.atom(f(3)?)?,
                    length: u8_(f(4)?)?,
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
                let s = f(1)?;
                let mut reactions = match at(s, 0)?.as_str() {
                    Some("pending") => PromiseState::PendingNone,
                    Some("ok") => PromiseState::Fulfilled(Slot::pack(self.val(at(s, 1)?)?)),
                    Some("err") => PromiseState::Rejected(Slot::pack(self.val(at(s, 1)?)?)),
                    _ => return Err(invalid("a promise state is unknown.")),
                };
                for r in f(2)?
                    .as_array()
                    .ok_or_else(|| invalid("reactions are not a list."))?
                {
                    if !reactions.is_pending() {
                        return Err(invalid("a settled promise has pending reactions."));
                    }
                    reactions.push(self.reaction(r)?);
                }
                Kind::Promise(Box::new(PromiseData {
                    reactions,
                    site: self.call_site(f(3).ok())?,
                    thrown: self.thrown_from(f(4).ok())?,
                }))
            }
            "m" => Kind::Map(Box::new(self.map(vm, f(1)?, false)?)),
            "s" => Kind::Set(Box::new(self.set(vm, f(1)?, false)?)),
            "wm" => Kind::WeakMap(Box::new(self.map(vm, f(1)?, true)?)),
            "ws" => Kind::WeakSet(Box::new(self.set(vm, f(1)?, true)?)),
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
                    2 => CombKind::Any,
                    3 => CombKind::Race,
                    _ => return Err(invalid("unknown promise combinator.")),
                },
                promise: self.id(f(2)?)?,
                values: self.vals(f(3)?)?,
                remaining: usize_(f(4)?)?,
                decided: boolean(f(5)?)?,
            })),
            "re" => {
                let source = string(f(1)?)?;
                let flags = string(f(2)?)?;
                let compiled = match vm {
                    Some(vm) => {
                        crate::builtins::regexp::compile_cached_restored(vm, &source, &flags)
                    }
                    None => {
                        crate::builtins::regexp::compile(&source, &flags).map(|(regex, flags)| {
                            Arc::new(crate::builtins::regexp::CompiledRegExp {
                                source: source.into(),
                                flags: flags.into(),
                                regex,
                            })
                        })
                    }
                }
                .map_err(|_| invalid("a regular expression does not compile."))?;
                Kind::RegExp(Box::new(crate::builtins::regexp::RegExpData {
                    compiled,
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
                        ticket: self.id(at(r, 3)?)?,
                        kind: u8_(at(r, 0)?)?,
                        value: self.val(at(r, 1)?)?,
                        promise: self.id(at(r, 2)?)?,
                    });
                }
                Kind::AsyncGenerator(Box::new(AsyncGen {
                    shared: self.opt_id(f(4)?)?,
                    state: self.gen_state(f(1)?)?,
                    phase,
                    queue,
                }))
            }
            "acc" => Kind::Accessor(AccessorSlots {
                get: Slot::pack(self.val(f(1)?)?),
                set: Slot::pack(self.val(f(2)?)?),
            }),
            "afs" => Kind::AsyncFromSync {
                sync: self.id(f(1)?)?,
                next: Slot::pack(self.val(f(2)?)?),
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
                    flags: u8_(f(5)?)?,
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
                    work: self.opt_id(f(6)?)?,
                    aliases: self.opt_id(f(7)?)?,
                    flags: u8_(f(8)?)?,
                }))
            }
            "he" => {
                let raw_w = u32_(f(2)?)?;
                Kind::HandlerEnv(Box::new(crate::effects::HandlerEnv {
                    handler: self.id(f(1)?)?,
                    world: self.world_map.get(&raw_w).copied().unwrap_or(0),
                    parent: self.opt_id(f(3)?)?,
                    pending: match f(4)? {
                        J::Null => None,
                        record => Some(Box::new(match at(record, 0)?.as_str() {
                            Some("wait") => {
                                let r = self.reaction(at(record, 1)?)?.split_context();
                                Pending::Waiting(
                                    r.reaction.with_context(self.opt_id(at(record, 2)?)?, r.env),
                                )
                            }
                            Some("ready") => Pending::Ready(
                                self.opt_id(at(record, 1)?)?,
                                usize_(at(record, 2)?)?,
                                self.job(at(record, 3)?)?,
                            ),
                            Some("task") => {
                                Pending::Task(self.id(at(record, 1)?)?, self.id(at(record, 2)?)?)
                            }
                            _ => return Err(invalid("unknown paused registration.")),
                        })),
                    },
                    parked: match f(5)? {
                        J::Null => None,
                        s => Some(self.saved(s)?),
                    },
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
                flags: u8_(f(2)?)?,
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
                if worlds.windows(2).any(|w| w[0] == w[1]) || !worlds.contains(&world) {
                    return Err(invalid("a continuation's worlds are malformed."));
                }
                let active = self.map_world(u32_(f(5)?)?)?;
                let op = self.atom(f(6)?)?;
                let used = u32_(f(7)?)?;
                let flags = u8_(f(8)?)?;
                let one_shot = flags & crate::effects::ONE_SHOT != 0;
                // Always construct decoded trails with `armed = false`; Phase 2 arms every live multi-shot trail
                // through `vm.heap.arm(oid)` so `worlds.cover` and `worlds.armed` stay exact.
                let trail = if is_root {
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
                            for o in at(t, 0)?
                                .as_array()
                                .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                            {
                                let target_id = self.id(at(o, 0)?)?;
                                if trail.objs.contains_key(&target_id) {
                                    return Err(invalid("an object appears twice in a trail."));
                                }
                                trail
                                    .objs
                                    .insert(target_id, restore_image(decoded_imgs, o)?);
                            }
                            for c in at(t, 1)?
                                .as_array()
                                .ok_or_else(|| invalid("a continuation's trail is not a list."))?
                            {
                                let cell = self.cell_id(at(c, 0)?)?;
                                if trail.cells.contains_key(&cell) {
                                    return Err(invalid("a cell appears twice in a trail."));
                                }
                                trail.cells.insert(cell, self.slot(at(c, 1)?)?);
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
                                if trail.coroutines.contains_key(&cid) {
                                    return Err(invalid("a coroutine appears twice in a trail."));
                                }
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
    if let Some(trail) = &c.trail {
        for (saved, promise, env) in trail.coroutines.values() {
            import::check_coroutine_links(saved.as_deref(), *promise, *env, staged_objs)?;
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
    Ok(())
}

mod import;

/// A restored run has no right to consume the recipient's resources until
/// both the saved values and the supplied host action fit.
pub(crate) fn check_host_limits(vm: &Vm) -> R<()> {
    import::check_counts(vm, 0, 0).map_err(invalid)?;
    if let Some(limit) = vm.limits.max_heap_bytes
        && crate::heap::measure(vm) > limit
    {
        return Err(invalid("recipient heap limit exceeded."));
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
    if Some(prog) != vm_program_digest(vm).as_deref() {
        return Err(fail("continuation belongs to a different program."));
    }
    let loaded = field(&parsed, "loaded")
        .and_then(lazy_bits)
        .map_err(|e| fail(e.message))?;
    let code_len = parsed
        .get("code")
        .and_then(J::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| fail("missing code table size."))?;
    let payload_from_async = parsed
        .get("hasFromAsync")
        .and_then(J::as_bool)
        .ok_or_else(|| fail("missing prelude flag."))?;
    let receiver_from_async = has_from_async_compiled(vm);
    let need_compile_from_async = payload_from_async && !receiver_from_async;
    let extra_protos: &[(usize, usize)] = if need_compile_from_async {
        crate::builtins::array::from_async_meta()
    } else {
        &[]
    };
    let expected_code_len = if receiver_from_async && !payload_from_async {
        vm.protos
            .len()
            .checked_sub(crate::builtins::array::from_async_meta().len())
    } else {
        vm.protos.len().checked_add(extra_protos.len())
    };
    if Some(code_len) != expected_code_len
        || (payload_from_async && loaded & crate::builtins::LAZY_FROM_ASYNC == 0)
    {
        return Err(fail("continuation code table does not match this program."));
    }

    // Validate against synthetic IDs before reserving any recipient slots.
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
    if atoms_text
        .iter()
        .collect::<rustc_hash::FxHashSet<_>>()
        .len()
        != atoms_text.len()
    {
        return Err(fail("a continuation atom appears twice."));
    }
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
    let core_offset = MAX_CONTINUATION_RECORDS as Id;
    let synthetic_std: [Id; STD_SLOT_COUNT] =
        std::array::from_fn(|i| core_offset + (natives().core_heap + i) as Id);

    let stage_dec = ContDec {
        natives: natives(),
        protos: &vm.protos[..code_len.min(vm.protos.len())],
        extra_protos,
        native_proto: &vm.native_proto,
        str_ids: &synthetic_strs,
        atom_ids: &synthetic_atoms,
        big_vals: &synthetic_bigs,
        obj_ids: &synthetic_objs,
        cell_ids: &synthetic_cells,
        coro_ids: &synthetic_coros,
        world_map: &synthetic_worlds,
        caller_world: 0,
        core_offset,
        std_ids: synthetic_std,
        used_std_bits: std::cell::Cell::new(0),
        sources: loaded_sources(vm),
    };

    let order = image_order(trail_imgs_j).map_err(|e| fail(e.message))?;
    let mut staged_trail_imgs = vec![None; trail_imgs_j.len()];
    for &i in &order {
        let o = stage_dec
            .obj(None, &trail_imgs_j[i], false, true, &staged_trail_imgs)
            .map_err(|e| fail(e.message))?;
        validate_effect_op_obj(&o, &atoms_text).map_err(fail)?;
        staged_trail_imgs[i] = Some(Arc::new(o));
    }
    let mut staged_objs = Vec::with_capacity(obj_bodies.len());
    for (i, body) in obj_bodies.iter().enumerate() {
        let o = stage_dec
            .obj(None, body, i == root_idx, false, &staged_trail_imgs)
            .map_err(|e| fail(e.message))?;
        validate_effect_op_obj(&o, &atoms_text).map_err(fail)?;
        staged_objs.push(o);
    }
    for cv in &cell_vals {
        stage_dec.slot(cv).map_err(|e| fail(e.message))?;
    }
    import::check_coroutines(&stage_dec, &staged_objs, coros_j).map_err(|e| fail(e.message))?;

    let length = atoms_text
        .iter()
        .position(|text| text == "length")
        .map(|i| synthetic_atoms[i]);
    // Images can contain the same parked frames as live objects.
    if !matches!(staged_objs[root_idx].kind, Kind::Continuation(_)) {
        return Err(fail("root value is not a Continuation."));
    }
    for (i, o) in staged_objs
        .iter()
        .chain(staged_trail_imgs.iter().flatten().map(Arc::as_ref))
        .enumerate()
    {
        import::check_size(
            o,
            vm.gc.max_array_len as usize,
            length,
            &vm.heap.shapes,
            |id| match &staged_objs.get(id as usize)?.kind {
                Kind::Storage(bytes) => Some(bytes.len()),
                _ => None,
            },
        )
        .map_err(fail)?;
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
    let need_lazy = loaded | stage_dec.used_std_bits.get() | crate::builtins::LAZY_EFFECTS;
    import::check_holders(
        vm,
        need_lazy & !vm.realm.std.loaded,
        need_compile_from_async,
    )
    .map_err(fail)?;
    import::check_counts(vm, obj_bodies.len(), strings.len()).map_err(fail)?;
    import::check_capacity(vm, world_pairs.len(), cell_vals.len(), coros_j.len()).map_err(fail)?;

    // Only setup and materialization depend on the receiver's actual IDs. Keep
    // every side effect provisional until the imported root itself is admitted.
    import::transaction(vm, |vm| {
        vm.preserving_global_map(|vm| {
            for bit in 0..16 {
                let mask = 1u16 << bit;
                if need_lazy & mask != 0 {
                    crate::builtins::ensure(vm, mask);
                }
            }
        });
        if need_compile_from_async
            && (!crate::builtins::array::ensure_from_async_live(vm) || vm.protos.len() != code_len)
        {
            return Err(fail(
                "Array.fromAsync built-in code could not be initialized.",
            ));
        }
        // Atoms are unique in the payload. Only names still absent after lazy setup
        // allocate a recipient string. Admit those slots before interning anything.
        let new_atoms = atoms_text
            .iter()
            .filter(|s| vm.atoms.lookup(s).is_none())
            .count();
        import::check_counts(vm, obj_bodies.len(), strings.len() + new_atoms).map_err(fail)?;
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
        import::check_counts(vm, obj_bodies.len(), 0).map_err(fail)?;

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
            cell_ids: &cell_ids,
            coro_ids: &coro_ids,
            world_map: &world_map,
            caller_world,
            core_offset: 0,
            std_ids,
            used_std_bits: std::cell::Cell::new(0),
            sources: loaded_sources(vm),
        };

        let mut decoded_trail_imgs = vec![None; trail_imgs_j.len()];
        for &i in &order {
            let obj = real_dec
                .obj(Some(vm), &trail_imgs_j[i], false, true, &decoded_trail_imgs)
                .map_err(|e| fail(e.message))?;
            decoded_trail_imgs[i] = Some(Arc::new(obj));
        }
        let mut decoded_objs = Vec::with_capacity(obj_bodies.len());
        for (i, body) in obj_bodies.iter().enumerate() {
            decoded_objs.push(
                real_dec
                    .obj(Some(vm), body, i == root_idx, false, &decoded_trail_imgs)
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
            if should_arm {
                conts_to_arm.push(oid);
            }
        }
        // Staging has synthetic ids and may not have the prelude bytecode.
        // Check the installed graph while the entire import can still roll back.
        let objects = || {
            obj_ids
                .iter()
                .map(|&id| &vm.heap[id as usize])
                .chain(decoded_trail_imgs.iter().flatten().map(Arc::as_ref))
        };
        let sort = SortCheck {
            has_labels: false,
            max_array_len: vm.gc.max_array_len as usize,
            #[cfg(feature = "labels")]
            label_ops: &[],
            _p: std::marker::PhantomData,
        };
        validate_chains(vm, obj_ids.iter().copied(), None).map_err(|e| fail(e.message))?;
        validate_weak_keys(vm, objects()).map_err(|e| fail(e.message))?;
        validate_saved_objects(vm, objects(), sort, 0).map_err(|e| fail(e.message))?;
        if !objects().all(|o| valid_pending_work(vm, &o.kind)) {
            return Err(fail("invalid pending work.".to_owned()));
        }
        validate_comb_reactions(
            vm,
            obj_ids.iter().map(|&id| &vm.heap[id as usize]),
            0,
            &[],
            None,
        )
        .map_err(|e| fail(e.message))?;
        let mut running = rustc_hash::FxHashSet::default();
        let active = rustc_hash::FxHashSet::default();
        for &cid in &coro_ids {
            if let Some(saved) = vm.coroutines[cid as usize].saved.as_deref() {
                validate_saved_coroutine(vm, cid, saved, &mut running, &active, sort, 0)
                    .map_err(|e| fail(e.message))?;
            }
        }
        for oid in conts_to_arm {
            vm.arm_trail(oid);
        }

        Ok(obj_ids[root_idx])
    })
}

#[cfg(all(test, feature = "compiler", unix))]
mod import_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "compiler")]
    #[test]
    fn a_free_string_stays_free_beside_a_live_empty_string() {
        let rt = crate::Runtime::make();
        let mut program = rt.program("return 42", &crate::ProgramOptions::new());
        let vm = program.vm();
        let base = vm.snapshot_base.bufs;
        let hole = vm.atoms.alloc("temporary".into());
        let empty = vm.atoms.alloc(String::new());
        vm.push(Value::Str(empty));
        vm.gc_collect_full();
        let live = vm.atoms.live_len();
        assert!(vm.atoms.string_slot_free(hole));
        let saved = program.capture();
        let strings = &saved.0["state"]["strings"];
        assert!(strings[hole as usize - base].is_null());
        assert_eq!(strings[empty as usize - base][0], "");
        let mut restored = rt.resume_bytes(&to_bytes(&saved)).unwrap();
        let vm = restored.vm();
        assert_eq!(vm.atoms.live_len(), live);
        assert_eq!(vm.atoms.alloc("reused".into()), hole);
        assert_eq!(vm.atoms.get(empty), "");
        assert_eq!(vm.atoms.live_len(), live + 1);

        for (field, why) in [("stack", "string reference"), ("atoms", "free string")] {
            let bad = tampered(&saved, |state, _| {
                let id = if field == "atoms" {
                    json!(hole)
                } else {
                    json!(format!("s{hole}"))
                };
                state[field].as_array_mut().unwrap().push(id);
            });
            assert!(
                rt.resume_bytes(&to_bytes(&bad))
                    .is_err_and(|e| e.message.contains(why)),
                "{field}"
            );
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn an_ordinary_session_does_not_pay_for_unused_effect_state() {
        let rt = crate::Runtime::make();
        let (session, started) = rt.session(
            "let n = 40; return { next: () => ++n }",
            &crate::ProgramOptions::new(),
        );
        started.result.unwrap();
        let snapshot = session.save().unwrap();
        for key in ["world", "worlds", "delimited", "trailImgs", "inbox"] {
            assert!(snapshot.0["state"].get(key).is_none(), "unused {key}");
        }
        let mut restored = rt
            .restore_session(&from_bytes(&to_bytes(&snapshot)).unwrap())
            .unwrap();
        assert_eq!(restored.call("next", &[]).json().unwrap(), json!(41));
    }

    /// A run saved while it waits on the host, holding a multi-shot continuation whose trail kept an object and a cell
    /// written since, and a one-shot one over an async body (with its token and its coroutine record): the runtime
    /// that resumes it, and the state.
    #[cfg(feature = "compiler")]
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
    #[cfg(feature = "compiler")]
    fn tampered(state: &Snapshot, edit: impl FnOnce(&mut J, usize)) -> Snapshot {
        let mut s = state.clone();
        let base = s.0["header"]["base"][0].as_u64().unwrap() as usize;
        edit(&mut s.0["state"], base);
        let h = state_hash(&s.0["state"]);
        s.0["header"]["state"] = json!(h);
        s
    }

    /// The saved continuations: each one's id and its kind record (`["k", saved, handler, ...]`).
    #[cfg(feature = "compiler")]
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
    #[cfg(feature = "compiler")]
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
                "an empty captured stack",
                Box::new(|st, base| {
                    conts(st, base)[0].1[1][1] = json!([]);
                }),
            ),
            (
                "a captured handler above the stack",
                Box::new(|st, base| {
                    conts(st, base)[0].1[1][2] = json!([[0, u32::MAX]]);
                }),
            ),
            (
                "a missing operation atom",
                Box::new(|st, base| {
                    conts(st, base)[0].1[6] = json!(u32::MAX);
                }),
            ),
            (
                "a cell repeated in a trail",
                Box::new(move |st, base| {
                    let (_, k) = conts(st, base).into_iter().find(|(_, k)| trail(k)).unwrap();
                    let cells = k[9][1].as_array_mut().unwrap();
                    cells.push(cells[0].clone());
                }),
            ),
            (
                "a prototype cycle visible only to a shot",
                Box::new(move |st, base| {
                    let (_, k) = conts(st, base).into_iter().find(|(_, k)| trail(k)).unwrap();
                    let id = k[9][0][0][0].clone();
                    let image = k[9][0][0][1].as_u64().unwrap() as usize;
                    st["trailImgs"][image][0] = id;
                }),
            ),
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
                    let images = st["trailImgs"].as_array_mut().unwrap();
                    let bad_img = images.len();
                    images.push(one_shot_obj.expect("one-shot continuation"));
                    for (id, k) in conts(st, base) {
                        if trail(k) {
                            k[9][0].as_array_mut().unwrap().push(json!([id, bad_img]));
                        }
                    }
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

    #[cfg(feature = "compiler")]
    #[test]
    fn a_detached_wait_checks_its_own_combinator() {
        let rt = crate::Runtime::make();
        let (session, init) = rt.session(
            r#"
            const Ask = Fx.op("Ask")
            let release
            const k = Fx.handle(() => {
                let settle
                const p = new Promise(resolve => { settle = resolve })
                release = settle
                const all = Promise.all([p])
                const v = Fx.perform(Ask, 0)
                settle(v)
                return all
            }, { [Ask](_, k) { return k } })
            release(100)
            await Promise.resolve()
            return { probe: v => k.resume(v) }
            "#,
            &crate::ProgramOptions::new(),
        );
        init.json().unwrap();
        let saved = session.save().unwrap();
        let mut restored = rt.restore_session(&saved).unwrap();
        for n in [11, 42] {
            assert_eq!(
                restored.call("probe", &[json!(n).into()]).json().unwrap(),
                json!([n])
            );
        }

        let bad = tampered(&saved, |st, _| {
            // The reaction was detached from p. Releasing p outside the
            // handler no longer mutates the captured combinator.
            let heap = st["heap"].as_array_mut().unwrap();
            let comb = heap.iter_mut().find(|o| o[3][0] == "cb").unwrap();
            comb[3][4] = json!(0);
        });
        let err = rt
            .restore_session(&bad)
            .err()
            .expect("invalid pending count");
        assert!(err.message.contains("combinator index"), "{}", err.message);
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn a_detached_await_requires_its_parked_stack() {
        let rt = crate::Runtime::make();
        let (session, init) = rt.session(
            r#"
            const k = Fx.handle(() => {
                (async () => { await new Promise(() => {}) })()
                return Fx.perform('pick')
            }, { pick(_, k) { return k } })
            return { run: () => k.resume(1) }
            "#,
            &crate::ProgramOptions::new(),
        );
        init.json().unwrap();
        let saved = session.save().unwrap();
        rt.restore_session(&saved).unwrap();
        let bad = tampered(&saved, |st, _| {
            let env = st["heap"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|o| o[3][0] == "he" && o[3][4][0] == "wait" && !o[3][5].is_null())
                .expect("a parked wait");
            env[3][5] = J::Null;
        });
        let err = rt.restore_session(&bad).err().expect("orphaned wait");
        assert!(
            err.message.contains("handler environment"),
            "{}",
            err.message
        );
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn restored_scheduler_checks_its_parent_and_wrapped_reactions() {
        let (rt, state) = effect_state();
        let scheduler = |record: fn(usize) -> J| {
            tampered(&state, |st, base| {
                let heap = st["heap"].as_array_mut().unwrap();
                let id = base + heap.len();
                heap.push(json!([null, 0, [], record(id)]));
                st["delimited"] = json!(id);
            })
        };
        expect_restore_rejected(
            &rt,
            scheduler(|id| json!(["ds", [], id, true])),
            "delimited scheduler forms a cycle",
        );
        expect_restore_rejected(
            &rt,
            scheduler(|id| {
                let job = json!(["r", [["comb", id, u32::MAX], id], ["ok", null]]);
                json!(["ds", [job], null, true])
            }),
            "promise combinator index is out of range",
        );
        expect_restore_rejected(
            &rt,
            scheduler(|_| json!(["ds", [["r", ["await", 999_999], ["ok", null]]], null, true])),
            "coroutine is out of range",
        );
    }

    #[cfg(feature = "compiler")]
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

    #[cfg(feature = "compiler")]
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

    #[cfg(feature = "compiler")]
    #[test]
    fn duplicate_collection_keys_are_refused_on_restore() {
        use std::sync::mpsc;

        use crate::{HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            [(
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
            )]
        });
        let code = r#"
            const m = new Map([["a", 1], ["b", 2]])
            const s = new Set(["a", "b"])
            await pause()
            return [m.size, s.size]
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
        for tag in ["m", "s"] {
            let mut tampered = saved.state.clone();
            let heap = tampered.0["state"]["heap"].as_array_mut().unwrap();
            let obj = heap
                .iter_mut()
                .find(|o| o[3][0].as_str() == Some(tag))
                .expect("collection in snapshot");
            let entries = obj[3][1][1].as_array_mut().unwrap();
            let key = entries[0][1].clone();
            entries[1][1] = key;
            tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
            let err = rt
                .resume(&tampered)
                .err()
                .unwrap_or_else(|| panic!("{tag}: duplicate keys must be rejected"));
            assert!(
                err.message.contains("contains a duplicate key"),
                "{tag}: unexpected error: {}",
                err.message
            );
        }
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn labeled_duplicate_unwrapped_collection_keys_are_refused_on_restore() {
        use std::sync::mpsc;

        use crate::{
            HostFunction, HostValue, Labels, ProgramOptions, RunOutcome, Runtime, Verdict,
        };

        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let rt = Runtime::make()
            .labels(|_| Ok(Verdict::Allow))
            .globals(move |_| {
                let tx = tx.clone();
                [
                    (
                        "lab",
                        HostValue::from(HostFunction::new(|args, _| {
                            args.first()
                                .cloned()
                                .unwrap_or_default()
                                .labeled(Labels::new(["k"]))
                        })),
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
            const a = lab("a")
            const m = new Map([["a", 1], ["b", 2]])
            const s = new Set(["a", "b"])
            await pause()
            return [a, m.size, s.size]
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
        let lb_id = heap
            .iter()
            .enumerate()
            .find_map(|(i, o)| (o[3][0].as_str() == Some("lb")).then_some(base_heap + i as u64))
            .expect("labeled value in snapshot");
        for tag in ["m", "s"] {
            let mut tampered = saved.state.clone();
            let heap = tampered.0["state"]["heap"].as_array_mut().unwrap();
            let obj = heap
                .iter_mut()
                .find(|o| o[3][0].as_str() == Some(tag))
                .expect("collection in snapshot");
            let entries = obj[3][1][1].as_array_mut().unwrap();
            entries[1][1] = json!(format!("l{lb_id}"));
            tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
            let err = rt
                .resume(&tampered)
                .err()
                .unwrap_or_else(|| panic!("{tag}: duplicate unwrapped keys must be rejected"));
            assert!(
                err.message.contains("contains a duplicate key"),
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
        snapshot_id(shape)
    }

    /// `Boolean.prototype.toString` and `valueOf` made the other way around: each at the other's id.
    fn swap_boolean_methods(vm: &mut Vm) {
        let proto = vm.realm.boolean_proto as usize;
        let keys = [vm.atoms.lookup("toString"), vm.atoms.lookup("valueOf")].map(Option::unwrap);
        let at = keys.map(|k| vm.heap[proto].props.find(k, &vm.heap.shapes).unwrap());
        let ids = at.map(|i| {
            match vm.heap[proto]
                .props
                .get_at(i, &vm.heap.shapes)
                .unwrap()
                .value()
            {
                Value::Obj(id) => id,
                _ => unreachable!(),
            }
        });
        vm.heap.edit(proto, |o, shapes| {
            o.props.set_value_at(at[0], Value::Obj(ids[1]), shapes);
            o.props.set_value_at(at[1], Value::Obj(ids[0]), shapes);
        });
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

    #[test]
    fn host_value_located_with_token_sets_has_token_and_plain_arg_rejects_nested() {
        let located_field = HostValue::Located(Box::new(
            HostError::named("Error", "boom").with_field("tok", HostValue::Token(7)),
        ));
        let flag = std::cell::Cell::new(false);
        let _ = host_value_checked(&located_field, Some(&flag));
        assert!(flag.get(), "Located field token must set has_token");

        let located_cause = HostValue::Located(Box::new(
            HostError::named("Error", "boom").with_cause(HostValue::Token(9)),
        ));
        let flag2 = std::cell::Cell::new(false);
        let _ = host_value_checked(&located_cause, Some(&flag2));
        assert!(flag2.get(), "Located cause token must set has_token");

        let nested_arg = HostValue::object([("inner", HostValue::array([HostValue::Token(1)]))]);
        assert!(!plain_arg(&nested_arg));
        assert!(!plain_arg(&located_field));
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn discarded_temporary_token_does_not_block_session_save_and_restored_regexps_share_compiled() {
        let rt = crate::Runtime::make().globals(|_| {
            [(
                "makeToken",
                HostFunction::direct(|_, _| Ok(crate::Val::token(0x1234))),
            )]
        });
        let src = r#"
            let tmp = { t: makeToken() };
            tmp = null;
            const r1 = /abc_[0-9]+/g;
            const r2 = /abc_[0-9]+/g;
            r1.exec("abc_1 abc_2");
            return {
                check() {
                    return [r1.lastIndex, r2.lastIndex, r1.exec("abc_1 abc_2")[0]];
                },
            };
        "#;
        let (s, started) = rt.session(src, &crate::ProgramOptions::new());
        assert!(started.result.is_ok(), "start failed: {started:?}");

        let snap = s
            .save()
            .expect("discarded unreachable token must not block save");
        let bytes = to_bytes(&snap);
        let decoded = from_bytes(&bytes).expect("from_bytes");
        let mut restored = rt.restore_session(&decoded).expect("restore_session");

        let vm = restored.vm_ref().expect("restored vm");
        let regexps: Vec<&crate::builtins::regexp::RegExpData> = vm
            .heap
            .iter()
            .filter_map(|o| match &o.kind {
                Kind::RegExp(r) if r.source() == "abc_[0-9]+" => Some(r.as_ref()),
                _ => None,
            })
            .collect();
        assert_eq!(regexps.len(), 2);
        assert!(Arc::ptr_eq(&regexps[0].compiled, &regexps[1].compiled));
        assert_ne!(regexps[0].last_index, regexps[1].last_index);

        let out = restored.call("check", &[]);
        assert_eq!(
            out.result.unwrap().to_json(),
            serde_json::json!([5, 0, "abc_2"])
        );
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn session_save_rejects_dynamically_loaded_stripped_module() {
        let rt = crate::Runtime::make();
        let compiled = rt
            .compile_module("return { answer: () => 42 };", "stripped_dyn.js")
            .expect("compile_module");
        let stripped =
            crate::CompiledModule::from_bytes(&compiled.to_bytes_stripped()).expect("from_bytes");
        assert!(stripped.is_source_stripped());

        let (mut session, init) = rt.session("return {};", &crate::ProgramOptions::new());
        assert!(init.result.is_ok(), "session init: {init:?}");
        let eval = session.eval_compiled(&stripped);
        assert!(eval.result.is_ok(), "eval_compiled: {eval:?}");

        let err = session
            .save()
            .expect_err("saving a session with a dynamically loaded stripped module must fail");
        assert!(
            err.message.contains("stripped_dyn.js") && err.message.contains("without source text"),
            "unexpected save refusal message: {}",
            err.message
        );

        // Re-evaluating a stripped boot module dynamically also refuses save.
        let boot_rt = crate::Runtime::make().boot_modules([stripped.clone()]);
        let (mut boot_session, boot_init) = boot_rt.session(
            "return { get: () => answer() };",
            &crate::ProgramOptions::new(),
        );
        assert!(boot_init.result.is_ok(), "boot session init: {boot_init:?}");
        // Saving with only the immutable boot module succeeds.
        assert!(boot_session.save().is_ok());
        // Dynamically re-evaluating the stripped module records a load entry and refuses save.
        assert!(boot_session.eval_compiled(&stripped).result.is_ok());
        let err2 = boot_session
            .save()
            .expect_err("re-evaluating a stripped boot module dynamically must refuse save");
        assert!(
            err2.message.contains("stripped_dyn.js"),
            "unexpected save refusal message: {}",
            err2.message
        );
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn snapshot_rejects_decreasing_end_line_and_out_of_range_position_maps() {
        let rt = crate::Runtime::make();
        let lowered = "\nconst aaaa = 1;\nreturn aaaa;";
        let at = lowered.find("aaaa").unwrap() as u32;
        let mapped_mod = rt
            .compile_module_with_positions(
                lowered,
                "m.js",
                &crate::CompileOptions::new().line_offset(1),
                crate::PositionMap::new(lowered, [(at..at + 4, "a")], std::iter::empty()),
            )
            .expect("compile");
        let (mut session, init) = rt.session("return 1;", &crate::ProgramOptions::new());
        init.json().expect("session init");
        session.eval_compiled(&mapped_mod).json().expect("eval");
        let base = session.save().expect("save");
        assert!(rt.restore_session(&base).is_ok());

        let bad_maps = [
            // Decreasing shift end_line across shifts.
            json!([[[0, 2, 2, 1], [3, 5, 1, 1]], []]),
            // Shift end past code.len().
            json!([[[0, 999, 1, 1]], []]),
            // Anchor end past code.len().
            json!([[], [[0, 999, 0]]]),
            // Anchor target `to` past code.len().
            json!([[], [[0, 2, 999]]]),
        ];

        // 1) Entry header.source.positions rejection.
        for bad in &bad_maps {
            let mut tampered = base.clone();
            tampered.0["header"]["source"]["positions"] = bad.clone();
            let err = rt
                .restore_session(&tampered)
                .err()
                .unwrap_or_else(|| panic!("header positions {bad} must be rejected"));
            assert!(
                err.to_string().contains("position map"),
                "unexpected header error for {bad}: {err}"
            );
        }

        // 2) Loaded module state.modules.sources[*][4] rejection (with recomputed state hash).
        for bad in &bad_maps {
            let mut tampered = base.clone();
            tampered.0["state"]["modules"]["sources"][0][4] = bad.clone();
            tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
            let err = rt
                .restore_session(&tampered)
                .err()
                .unwrap_or_else(|| panic!("module positions {bad} must be rejected"));
            assert!(
                err.to_string().contains("position map"),
                "unexpected module error for {bad}: {err}"
            );
        }
    }

    /// A suspended state whose active frames include a closure with a captured cell, and whose heap holds that
    /// closure; the program loops in the closure until the test suspends it.
    #[cfg(feature = "compiler")]
    fn suspended_closure_state() -> (crate::Runtime, Snapshot) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            let sent = sent.clone();
            [(
                "tick",
                HostFunction::new(move |_, _| {
                    if !sent.swap(true, Ordering::Relaxed) {
                        let _ = tx.send(());
                    }
                    HostValue::Undefined
                }),
            )]
        });
        let code = r#"
            let x = 1;
            const f = () => {
                let s = 0;
                while (true) {
                    x++;
                    s = (s + 1) % 7;
                    tick();
                }
            };
            f();
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let (outcome, state) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(
                matches!(out, RunOutcome::Suspended(_)),
                "expected a suspended run"
            );
            (out, state)
        });
        let _ = outcome;
        (rt, state)
    }

    #[cfg(feature = "compiler")]
    fn tamper_state(state: &Snapshot, edit: impl FnOnce(&mut J)) -> Snapshot {
        let mut tampered = state.clone();
        edit(&mut tampered.0["state"]);
        tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
        tampered
    }

    #[cfg(feature = "compiler")]
    fn expect_restore_rejected(rt: &crate::Runtime, tampered: Snapshot, needle: &str) {
        match rt.resume(&tampered) {
            Ok(_) => {
                panic!("forged snapshot was accepted; expected an error containing {needle:?}");
            }
            Err(e) => assert!(
                e.message.contains(needle),
                "unexpected refusal message: {}",
                e.message
            ),
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_frame_base_out_of_range_is_refused() {
        let (rt, state) = suspended_closure_state();
        let stack_len = state.0["state"]["stack"].as_array().unwrap().len();
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let frame = frames
            .iter()
            .position(|f| !f[3].as_array().unwrap().is_empty())
            .expect("a closure frame with upvalues");
        for base in [stack_len + 1, stack_len] {
            let tampered = tamper_state(&state, |st| {
                st["frames"][frame][2] = json!(base);
            });
            expect_restore_rejected(&rt, tampered, "stack slot is out of range");
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_frame_upvalue_count_is_refused() {
        let (rt, state) = suspended_closure_state();
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let frame = frames
            .iter()
            .position(|f| !f[3].as_array().unwrap().is_empty())
            .expect("a closure frame with upvalues");
        let tampered = tamper_state(&state, |st| {
            st["frames"][frame][3] = json!([]);
        });
        expect_restore_rejected(&rt, tampered, "upvalues");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_frame_upvalue_cell_is_refused() {
        let (rt, state) = suspended_closure_state();
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let frame = frames
            .iter()
            .position(|f| !f[3].as_array().unwrap().is_empty())
            .expect("a closure frame with upvalues");
        let tampered = tamper_state(&state, |st| {
            st["frames"][frame][3][0] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "cell id is out of range");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_frame_async_coroutine_is_refused() {
        let (rt, state) = suspended_closure_state();
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let frame = frames
            .iter()
            .position(|f| !f[3].as_array().unwrap().is_empty())
            .expect("a closure frame with upvalues");
        let tampered = tamper_state(&state, |st| {
            st["frames"][frame][7] = json!(["a", 999]);
        });
        expect_restore_rejected(&rt, tampered, "coroutine is out of range");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_closure_cell_is_refused() {
        let (rt, state) = suspended_closure_state();
        let heap = state.0["state"]["heap"].as_array().unwrap();
        let closure = heap
            .iter()
            .position(|o| o[3][0].as_str() == Some("c") && !o[3][2].as_array().unwrap().is_empty())
            .expect("a closure with upvalues");
        let tampered = tamper_state(&state, |st| {
            st["heap"][closure][3][2][0] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "cell id is out of range");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_builtin_prototype_ids_are_refused() {
        let (rt, state) = suspended_closure_state();
        let tampered = tamper_state(&state, |st| {
            st["std"][1] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "built-in prototype is out of range");
        let tampered = tamper_state(&state, |st| {
            st["std"][15] = json!(999_999); // ForkScript stores typed prototypes inline.
        });
        expect_restore_rejected(&rt, tampered, "built-in prototype is out of range");
    }

    #[cfg(feature = "compiler")]
    fn suspended_state(code: &str) -> (crate::Runtime, Snapshot) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            let sent = sent.clone();
            [(
                "tick",
                HostFunction::new(move |_, _| {
                    if !sent.swap(true, Ordering::Relaxed) {
                        let _ = tx.send(());
                    }
                    HostValue::Undefined
                }),
            )]
        });
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let (outcome, state) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(
                matches!(out, RunOutcome::Suspended(_)),
                "expected a suspended run"
            );
            (out, state)
        });
        let _ = outcome;
        (rt, state)
    }

    #[cfg(feature = "compiler")]
    fn saved_generator(state: &mut J) -> &mut J {
        state["heap"]
            .as_array_mut()
            .expect("heap")
            .iter_mut()
            .find(|o| {
                o[3][0].as_str() == Some("gen")
                    && o[3][1][0].as_str() == Some("susp")
                    && o[3][1][1][0].is_array()
            })
            .map(|o| &mut o[3][1][1])
            .expect("a suspended generator")
    }

    #[cfg(feature = "compiler")]
    fn suspended_generator_proto(state: &Snapshot) -> usize {
        state.0["state"]["heap"]
            .as_array()
            .expect("heap")
            .iter()
            .find(|o| {
                o[3][0].as_str() == Some("gen")
                    && o[3][1][0].as_str() == Some("susp")
                    && o[3][1][1][0].is_array()
            })
            .and_then(|o| o[3][1][1][0][0].as_u64())
            .map(|p| p as usize)
            .expect("a suspended generator's frame")
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_suspended_generator_base_is_refused() {
        let code = r#"
            function* gen() {
                const local = 1;
                yield local;
            }
            const g = gen();
            g.next();
            while (true) {
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        for base in [0, 1_000_000] {
            let tampered = tamper_state(&state, |st| {
                saved_generator(st)[0][2] = json!(base);
            });
            expect_restore_rejected(&rt, tampered, "stack slot is out of range");
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_yield_point_is_refused() {
        let (rt, state) = suspended_closure_state();
        let frame = state.0["state"]["frames"]
            .as_array()
            .unwrap()
            .iter()
            .position(|f| f[7][0].as_str() == Some("n"))
            .expect("a normal frame");
        let tampered = tamper_state(&state, |st| {
            st["frames"][frame][9] = json!(4_000_000);
        });
        expect_restore_rejected(&rt, tampered, "yield point is out of range.");

        let code = r#"
            function* gen() {
                const local = 1;
                yield local;
            }
            const g = gen();
            g.next();
            while (true) {
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let proto = suspended_generator_proto(&state);
        let mut restored = rt.resume(&state).expect("original state restores");
        let code_len = restored.vm().protos[proto].code.len();
        assert!(code_len > 0);
        for yield_pc in [4_000_000u32, (code_len - 1) as u32] {
            let tampered = tamper_state(&state, |st| {
                saved_generator(st)[0][9] = json!(yield_pc);
            });
            expect_restore_rejected(&rt, tampered, "yield point is out of range.");
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_handler_stack_point_is_refused() {
        let code = r#"
            function work() {
                let local = 1;
                try {
                    while (true) {
                        local++;
                        tick();
                    }
                } catch (e) {
                    return local + e;
                }
            }
            work();
        "#;
        let (rt, state) = suspended_state(code);
        assert!(!state.0["state"]["handlers"].as_array().unwrap().is_empty());
        for sp in [0, 999] {
            let tampered = tamper_state(&state, |st| {
                st["handlers"][0][1] = json!(sp);
            });
            expect_restore_rejected(&rt, tampered, "handler is out of range.");
        }
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_saved_frame_split_is_refused() {
        let code = r#"
            function* gen() {
                const local = 1;
                yield local;
            }
            const g = gen();
            g.next();
            while (true) {
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            let saved = saved_generator(st);
            let frame = saved[0].clone();
            let items = saved.as_array_mut().unwrap();
            items.push(json!([frame]));
            items.push(json!([[0, 999_999]]));
        });
        expect_restore_rejected(&rt, tampered, "split is out of range.");

        let tampered = tamper_state(&state, |st| {
            let saved = saved_generator(st);
            let mut frame = saved[0].clone();
            frame[7] = json!(["n"]);
            let items = saved.as_array_mut().unwrap();
            items.push(json!([frame]));
            items.push(json!([[0, 0]]));
        });
        expect_restore_rejected(&rt, tampered, "split names another frame.");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_atom_ids_are_refused() {
        let code = r#"
            const holder = { value: 1 };
            while (true) {
                holder.value++;
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        assert!(!state.0["state"]["globalMap"].as_array().unwrap().is_empty());
        let tampered = tamper_state(&state, |st| {
            st["globalMap"][0][0] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "atom id is out of range.");

        let object = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| !o[2].as_array().unwrap().is_empty())
            .expect("a heap object with a property");
        let tampered = tamper_state(&state, |st| {
            st["heap"][object][2][0][0] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "atom id is out of range.");
    }

    #[cfg(feature = "compiler")]
    fn saved_coroutine(state: &mut J) -> &mut J {
        state["coroutines"]
            .as_array_mut()
            .expect("coroutines")
            .iter_mut()
            .find_map(|c| (!c[0].is_null()).then_some(&mut c[0]))
            .expect("a saved coroutine")
    }

    #[cfg(feature = "compiler")]
    fn running_generator_saved(state: &mut J) -> &mut J {
        state["heap"]
            .as_array_mut()
            .expect("heap")
            .iter_mut()
            .find(|o| o[3][0].as_str() == Some("gen") && o[3][1][0].as_str() == Some("run"))
            .map(|o| &mut o[3][1][1])
            .expect("a running generator")
    }

    #[cfg(feature = "compiler")]
    fn running_generator_id(state: &Snapshot) -> u64 {
        state.0["state"]["frames"]
            .as_array()
            .expect("frames")
            .iter()
            .find_map(|f| (f[7][0].as_str() == Some("g")).then(|| f[7][1].as_u64()))
            .flatten()
            .expect("a generator frame")
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_freed_atom_ids_are_refused() {
        let code = r#"
            const holder = { value: 1 };
            const key = "k" + String(1);
            holder[key] = 2;
            while (true) {
                holder.value++;
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let base_atoms = state.0["header"]["base"][2].as_u64().unwrap();
        let atom_index = state.0["state"]["atoms"]
            .as_array()
            .unwrap()
            .iter()
            .position(|a| !a.is_null())
            .expect("a saved atom");
        let atom = base_atoms + atom_index as u64;
        let object = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| !o[2].as_array().unwrap().is_empty())
            .expect("a heap object with a property");
        let tampered = tamper_state(&state, |st| {
            st["atoms"][atom_index] = json!(null);
            st["heap"][object][2][0][0] = json!(atom);
        });
        expect_restore_rejected(&rt, tampered, "freed atom");

        let tampered = tamper_state(&state, |st| {
            st["atoms"][atom_index] = json!(null);
            st["globalMap"][0][0] = json!(atom);
        });
        expect_restore_rejected(&rt, tampered, "freed atom");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_running_generator_saved_state_is_refused() {
        let code = r#"
            function* gen() {
                let n = 0;
                while (true) {
                    n++;
                    tick();
                }
            }
            const g = gen();
            g.next();
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            running_generator_saved(st)[2] = json!([[0, 0]]);
        });
        expect_restore_rejected(&rt, tampered, "holds handlers or frames");

        let code = r#"
            function* gen() {
                const local = 1;
                yield local;
            }
            const g = gen();
            g.next();
            while (true) {
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            let generator = st["heap"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|o| o[3][0].as_str() == Some("gen") && o[3][1][0].as_str() == Some("susp"))
                .expect("a suspended generator");
            generator[3][1][0] = json!("run");
        });
        expect_restore_rejected(&rt, tampered, "holds a frame");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_suspended_generator_parked_frames_are_refused() {
        let code = r#"
            function* gen() {
                const local = 1;
                yield local;
            }
            const g = gen();
            g.next();
            while (true) {
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            let saved = saved_generator(st);
            let mut above = saved[0].clone();
            above[7] = json!(["n"]);
            above[2] = json!(200);
            let items = saved.as_array_mut().unwrap();
            items[1]
                .as_array_mut()
                .unwrap()
                .extend(std::iter::repeat_n(json!(null), 500));
            items.push(json!([above]));
        });
        expect_restore_rejected(&rt, tampered, "holds parked frames");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_duplicate_or_invalid_active_generator_frames_are_refused() {
        let code = r#"
            function* gen() {
                let n = 0;
                while (true) {
                    n++;
                    tick();
                }
            }
            const g = gen();
            g.next();
        "#;
        let (rt, state) = suspended_state(code);
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let gi = frames
            .iter()
            .position(|f| f[7][0].as_str() == Some("g"))
            .expect("a generator frame");
        assert!(gi > 0);
        let kind = frames[gi][7].clone();
        let tampered = tamper_state(&state, |st| {
            st["frames"][0][7] = kind.clone();
        });
        expect_restore_rejected(&rt, tampered, "running twice");

        let tampered = tamper_state(&state, |st| {
            st["frames"][0][7] = json!(["g", 0, "i"]);
        });
        expect_restore_rejected(&rt, tampered, "not running");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_coroutine_saved_splits_are_refused() {
        let code = r#"
            async function waiting() {
                await new Promise(() => {});
            }
            function* gen() {
                let n = 0;
                while (true) {
                    n++;
                    tick();
                }
            }
            waiting();
            const g = gen();
            g.next();
        "#;
        let (rt, state) = suspended_state(code);
        let g = running_generator_id(&state);

        let tampered = tamper_state(&state, |st| {
            let saved = saved_coroutine(st).as_array_mut().unwrap();
            saved.push(json!([]));
            saved.push(json!([[GENERATOR_FIRST, 0]]));
        });
        expect_restore_rejected(&rt, tampered, "splits");

        let tampered = tamper_state(&state, |st| {
            let saved = saved_coroutine(st).as_array_mut().unwrap();
            saved[0][7] = json!(["g", 0, "i"]);
            saved.push(json!([]));
            saved.push(json!([[GENERATOR_FIRST, 0]]));
        });
        expect_restore_rejected(&rt, tampered, "not running");

        let tampered = tamper_state(&state, |st| {
            let saved = saved_coroutine(st);
            let mut above = saved[0].clone();
            above[7] = json!(["g", 0, "i"]);
            above[2] = json!(50);
            let saved = saved.as_array_mut().unwrap();
            saved[1]
                .as_array_mut()
                .unwrap()
                .extend(std::iter::repeat_n(json!(null), 500));
            saved.push(json!([above]));
            saved.push(json!([[0, 50]]));
        });
        expect_restore_rejected(&rt, tampered, "not running");

        let tampered = tamper_state(&state, |st| {
            let saved = saved_coroutine(st);
            let mut above = saved[0].clone();
            above[7] = json!(["g", g, "i"]);
            above[2] = json!(200);
            let saved = saved.as_array_mut().unwrap();
            saved[1]
                .as_array_mut()
                .unwrap()
                .extend(std::iter::repeat_n(json!(null), 500));
            saved.push(json!([above]));
        });
        expect_restore_rejected(&rt, tampered, "has no split");

        let tampered = tamper_state(&state, |st| {
            let saved = saved_coroutine(st);
            let mut above = saved[0].clone();
            above[7] = json!(["g", g, "i"]);
            above[2] = json!(50);
            let saved = saved.as_array_mut().unwrap();
            saved[1]
                .as_array_mut()
                .unwrap()
                .extend(std::iter::repeat_n(json!(null), 500));
            saved.push(json!([above]));
            saved.push(json!([[0, 50]]));
        });
        expect_restore_rejected(&rt, tampered, "running twice");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn a_for_await_close_handler_survives_consuming_the_loop_value() {
        let (rt, state) = suspended_state(
            r#"
            for await (const item of [1]) {
                while (item) tick()
            }
        "#,
        );
        rt.resume(&state).unwrap();
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn an_async_generator_can_suspend_above_a_guest_handler() {
        let (rt, state) = suspended_state(
            r#"
            return await Fx.handle(async () => {
                async function* gen() { await 0; while (true) tick() }
                return await gen().next()
            }, {})
        "#,
        );
        rt.resume(&state).unwrap();
        let tampered = tamper_state(&state, |st| {
            let generator = st["heap"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|o| o[3][0] == "ag" && o[3][1][0] == "run")
                .unwrap();
            generator[3][3] = json!([]);
        });
        expect_restore_rejected(&rt, tampered, "active async request");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn a_generator_captured_alone_keeps_its_stack_boundary() {
        let (rt, state) = suspended_state(
            r#"
            return await Fx.handle(async () => {
                async function* gen() { await 0; yield Fx.perform('pick') }
                return await gen().next()
            }, { pick(_, k) { while (!k.used) tick() } })
        "#,
        );
        rt.resume(&state).unwrap();
        let tampered = tamper_state(&state, |st| {
            let saved = &mut conts(st, 0)[0].1[1];
            assert_eq!(saved[0][7][0], "g");
            assert_eq!(saved[4], json!([]));
            assert_eq!(saved[5], json!([[GENERATOR_FIRST, 0]]));
            saved.as_array_mut().unwrap().truncate(4);
        });
        expect_restore_rejected(&rt, tampered, "has no split");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_async_generator_active_frame_above_base_is_refused() {
        let code = r#"
            function* gen() {
                let n = 0;
                while (true) {
                    n++;
                    tick();
                }
            }
            const g = gen();
            g.next();
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            let idx = st["heap"]
                .as_array()
                .unwrap()
                .iter()
                .position(|o| o[3][0].as_str() == Some("gen") && o[3][1][0].as_str() == Some("run"))
                .expect("a running generator");
            let saved = st["heap"][idx][3][1].clone();
            st["heap"][idx][3] = json!(["ag", saved, 2, [], null]);
        });
        expect_restore_rejected(&rt, tampered, "not a sync generator");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_combiner_reaction_index_is_refused() {
        let code = r#"
            const pending = new Promise(() => {});
            const combined = Promise.all([pending]);
            if (combined) {
                while (true) {
                    tick();
                }
            }
        "#;
        let (rt, state) = suspended_state(code);
        let tampered = tamper_state(&state, |st| {
            let mut found = false;
            for o in st["heap"].as_array_mut().unwrap() {
                if o[3][0].as_str() == Some("p") {
                    for r in o[3][2].as_array_mut().unwrap() {
                        if r[0].as_str() == Some("comb") {
                            r[2] = json!(9);
                            found = true;
                        }
                    }
                }
            }
            assert!(found, "a combinator reaction");
        });
        expect_restore_rejected(&rt, tampered, "combinator");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_cyclic_prototype_and_namespace_parent_are_refused() {
        let code = r#"
            const holder = { value: 1 };
            while (true) {
                holder.value++;
                tick();
            }
        "#;
        let (rt, state) = suspended_state(code);
        let base_heap = state.0["header"]["base"][0].as_u64().unwrap();
        let object = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| !o[2].as_array().unwrap().is_empty())
            .expect("a heap object with a property");
        let id = base_heap + object as u64;
        let tampered = tamper_state(&state, |st| {
            st["heap"][object][0] = json!(id);
        });
        expect_restore_rejected(&rt, tampered, "prototype forms a cycle");

        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{Namespace, ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            let sent = sent.clone();
            [
                (
                    "ns",
                    HostValue::Namespace(Namespace::new(
                        |_| Ok(Vec::new()),
                        |_| -> crate::Resolved { crate::Failure::missing("none").into() },
                    )),
                ),
                (
                    "tick",
                    HostValue::Function(HostFunction::new(move |_, _| {
                        if !sent.swap(true, Ordering::Relaxed) {
                            let _ = tx.send(());
                        }
                        HostValue::Undefined
                    })),
                ),
            ]
        });
        let code = r#"
            const sub = ns.child;
            while (true) {
                if (sub) {
                    tick();
                }
            }
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let (outcome, state) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(
                matches!(out, RunOutcome::Suspended(_)),
                "expected a suspended run"
            );
            (out, state)
        });
        let _ = outcome;
        let base_heap = state.0["header"]["base"][0].as_u64().unwrap();
        let child = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .find_map(|(i, o)| (o[3][0].as_str() == Some("t") && !o[3][1].is_null()).then_some(i))
            .expect("a namespace path");
        let id = base_heap + child as u64;
        let tampered = tamper_state(&state, |st| {
            st["heap"][child][3][1] = json!(id);
        });
        expect_restore_rejected(&rt, tampered, "namespace path forms a cycle");
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn labeled_heap_ids_are_refused_outside_labeled_values() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{Decision, ProgramOptions, RunOutcome, Runtime, Verdict};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make()
            .labels(|_: &Decision<'_>| Ok(Verdict::Allow))
            .globals(move |_| {
                let tx = tx.clone();
                let sent = sent.clone();
                [(
                    "tick",
                    HostFunction::new(move |_, _| {
                        if !sent.swap(true, Ordering::Relaxed) {
                            let _ = tx.send(());
                        }
                        HostValue::from(1.0).labeled(crate::Labels::new(["secret"]))
                    }),
                )]
            });
        let code = r#"
            const holder = { value: 1 };
            const other = {};
            let seen = tick();
            while (true) {
                other.x = holder.value++;
                seen = tick();
            }
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let state = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(matches!(out, RunOutcome::Suspended(_)));
            state
        });
        let base_heap = state.0["header"]["base"][0].as_u64().unwrap();
        let heap = state.0["state"]["heap"].as_array().unwrap();
        let other = heap
            .iter()
            .position(|o| !o[2].as_array().unwrap().is_empty())
            .expect("a heap object");
        let extra_id = base_heap + heap.len() as u64;

        let tampered = tamper_state(&state, |st| {
            st["heap"]
                .as_array_mut()
                .unwrap()
                .push(json!([null, 0, [], ["lb", 1, 0]]));
            st["heap"][other][0] = json!(extra_id);
        });
        expect_restore_rejected(&rt, tampered, "an object id names a labeled value");

        let tampered = tamper_state(&state, |st| {
            st["heap"]
                .as_array_mut()
                .unwrap()
                .push(json!([null, 0, [], ["lb", 1, 0]]));
            st["std"][1] = json!(extra_id);
        });
        expect_restore_rejected(&rt, tampered, "an object id names a labeled value");

        // A bound function cycling back to itself through a labeled wrapper must also be refused.
        let bound_id = extra_id + 1;
        let tampered = tamper_state(&state, |st| {
            let h = st["heap"].as_array_mut().unwrap();
            h.push(json!([null, 0, [], ["lb", format!("o{bound_id}"), 0]]));
            h.push(json!([null, 0, [], ["b", format!("l{extra_id}"), "u", []]]));
        });
        expect_restore_rejected(&rt, tampered, "bound function forms a cycle");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_duplicate_combinator_reaction_resumes_and_settles() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let release_gate = release.clone();
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            let sent = sent.clone();
            let release = release.clone();
            [(
                "tick",
                HostFunction::new(move |_, _| {
                    if !sent.swap(true, Ordering::Relaxed) {
                        let _ = tx.send(());
                    }
                    HostValue::Bool(release.load(Ordering::Relaxed))
                }),
            )]
        });
        let code = r#"
            let resolvePending;
            const pending = new Promise((r) => { resolvePending = r; });
            const combined = Promise.all([pending]);
            while (true) {
                if (tick()) {
                    resolvePending(1);
                    const v = await combined;
                    return v;
                }
            }
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let (outcome, state) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(
                matches!(out, RunOutcome::Suspended(_)),
                "expected a suspended run"
            );
            (out, state)
        });
        let _ = outcome;
        let tampered = tamper_state(&state, |st| {
            let mut found = false;
            for o in st["heap"].as_array_mut().unwrap() {
                if o[3][0].as_str() == Some("p") {
                    let reactions = o[3][2].as_array_mut().unwrap();
                    if let Some(comb) = reactions
                        .iter()
                        .find(|r| r[0].as_str() == Some("comb"))
                        .cloned()
                    {
                        reactions.push(comb);
                        found = true;
                        break;
                    }
                }
            }
            assert!(found, "a combinator reaction");
        });
        release_gate.store(true, Ordering::Relaxed);
        let out = match rt.resume(&tampered).unwrap().run_resumable().unwrap() {
            crate::RunOutcome::Done(o) => o.json().unwrap(),
            crate::RunOutcome::Suspended(_) => panic!("expected an ended run"),
        };
        assert_eq!(out, json!([1]));
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_bound_function_cycle_is_refused() {
        let code = r#"
            const f = (function (a) { return a; }).bind(null, 1);
            while (true) {
                if (f) {
                    tick();
                }
            }
        "#;
        let (rt, state) = suspended_state(code);
        let base_heap = state.0["header"]["base"][0].as_u64().unwrap();
        let bound = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| o[3][0].as_str() == Some("b"))
            .expect("a bound function");
        let id = base_heap + bound as u64;
        let tampered = tamper_state(&state, |st| {
            st["heap"][bound][3][1] = json!(format!("o{id}"));
        });
        expect_restore_rejected(&rt, tampered, "bound function forms a cycle");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_active_and_parked_coroutine_is_refused() {
        let code = r#"
            async function waiting() {
                await new Promise(() => {});
            }
            function* gen() {
                let n = 0;
                while (true) {
                    n++;
                    tick();
                }
            }
            waiting();
            const g = gen();
            g.next();
        "#;
        let (rt, state) = suspended_state(code);
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let active = frames
            .iter()
            .find_map(|f| match f[7][0].as_str() {
                Some("a") => f[7][1].as_u64(),
                _ => None,
            })
            .expect("an active async frame");
        let parked = state.0["state"]["coroutines"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|c| (!c[0].is_null()).then_some(c[0].clone()))
            .expect("a parked coroutine");
        let tampered = tamper_state(&state, |st| {
            let mut parked = parked;
            parked[0][7] = json!(["a", active]);
            st["coroutines"][active as usize][0] = parked;
        });
        expect_restore_rejected(&rt, tampered, "both running and parked");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_extra_base_frames_are_refused() {
        let (rt, state) = suspended_closure_state();
        let frames = state.0["state"]["frames"].as_array().unwrap();
        let tampered = tamper_state(&state, |st| {
            st["frames"][0][8] = json!(false);
        });
        expect_restore_rejected(&rt, tampered, "base flag");
        assert!(frames.len() > 1);
        let tampered = tamper_state(&state, |st| {
            st["frames"][1][8] = json!(true);
        });
        expect_restore_rejected(&rt, tampered, "base flag");
    }

    /// A `SortWith` frame in `st`'s active frames, direct or wrapped in `NativeOp::Labeled`.
    #[cfg(feature = "compiler")]
    fn sort_frame_index(st: &J) -> usize {
        use crate::native::NativeOp;
        let frames = st["frames"].as_array().expect("frames");
        #[cfg(feature = "labels")]
        let label_ops: Vec<Option<u64>> = st
            .get("labels")
            .and_then(|l| l.get("frames"))
            .and_then(J::as_array)
            .map(|fs| fs.iter().map(|f| f.get(0).and_then(J::as_u64)).collect())
            .unwrap_or_default();
        frames
            .iter()
            .position(|f| {
                let kind = &f[7];
                if kind[0].as_str() != Some("x") {
                    return false;
                }
                if kind[1].as_u64() == Some(NativeOp::SortWith.code() as u64) {
                    return true;
                }
                #[cfg(feature = "labels")]
                if kind[1].as_u64() == Some(NativeOp::Labeled.code() as u64) {
                    let sub = kind.get(2).and_then(J::as_u64).unwrap_or(u64::MAX) as usize;
                    return label_ops.get(sub).copied().flatten()
                        == Some(NativeOp::SortWith.code() as u64);
                }
                false
            })
            .expect("a sort frame")
    }

    /// A suspended run inside an array sort's comparator, with labeled undefineds when labels are on.
    #[cfg(feature = "compiler")]
    fn suspended_sort_state() -> (crate::Runtime, Snapshot) {
        let code = r#"
            const a = [3, undefined, 1, undefined, 2];
            a.sort((x, y) => { while (true) { tick(); } });
        "#;
        suspended_state(code)
    }

    /// The same with labels live and two labeled undefineds, so the sort frame carries their trailing slots.
    #[cfg(all(feature = "compiler", feature = "labels"))]
    fn suspended_labeled_sort_state() -> (crate::Runtime, Snapshot) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{
            HostFunction, HostValue, Labels, ProgramOptions, RunOutcome, Runtime, Verdict,
        };

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make()
            .labels(|_| Ok(Verdict::Allow))
            .globals(move |_| {
                let tx = tx.clone();
                let sent = sent.clone();
                [
                    (
                        "tick",
                        HostValue::from(HostFunction::new(move |_, _| {
                            if !sent.swap(true, Ordering::Relaxed) {
                                let _ = tx.send(());
                            }
                            HostValue::Undefined
                        })),
                    ),
                    (
                        "known",
                        HostValue::from(HostFunction::new(|args, _| {
                            let name = args[0].as_str().unwrap_or("").to_owned();
                            args.get(1)
                                .cloned()
                                .unwrap_or_default()
                                .labeled(Labels::new([format!("from:{name}")]))
                        })),
                    ),
                ]
            });
        let code = r#"
            const a = [known("u", undefined), known("v", undefined), known("a", 3), known("b", 1)];
            a.sort((x, y) => { while (true) { tick(); } });
        "#;
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let (outcome, state) = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(
                matches!(out, RunOutcome::Suspended(_)),
                "expected a suspended run"
            );
            (out, state)
        });
        let _ = outcome;
        (rt, state)
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_sort_frame_with_extra_slots_is_refused() {
        let (rt, state) = suspended_sort_state();
        assert_eq!(state.0["format"], json!(FORMAT));
        assert!(rt.resume(&state).is_ok());
        let st = &state.0["state"];
        let frame = sort_frame_index(st);
        let base = st["frames"][frame][2].as_u64().unwrap() as usize;
        let n = st["stack"][base + crate::builtins::array::SORT_N]
            .as_f64()
            .unwrap() as u64;
        assert!(n >= 2);
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_N] = json!(n - 1);
        });
        expect_restore_rejected(&rt, tampered, "a sort frame's stack is out of range");
        let huge_undefs = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_UNDEFS] = json!(1e15);
        });
        expect_restore_rejected(&rt, huge_undefs, "a sort frame's length is out of range");
        let bad_cursor = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_RIGHT] = json!(1_000_000_000);
        });
        expect_restore_rejected(&rt, bad_cursor, "a sort frame's length is out of range");
        let bad_plan = tamper_state(&state, |st| {
            let plan = base + crate::builtins::array::SORT_WORK + 2 * (n as usize);
            st["stack"][plan] = json!(1_000_000_000);
        });
        expect_restore_rejected(&rt, bad_plan, "a sort frame's length is out of range");
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn forged_sort_frame_with_truncated_undefined_slots_is_refused() {
        let (rt, state) = suspended_labeled_sort_state();
        assert_eq!(state.0["format"], json!(LABELED_FORMAT));
        assert!(rt.resume(&state).is_ok());
        let st = &state.0["state"];
        let frame = sort_frame_index(st);
        let base = st["frames"][frame][2].as_u64().unwrap() as usize;
        let undefs = st["stack"][base + crate::builtins::array::SORT_UNDEFS]
            .as_f64()
            .unwrap() as u64;
        assert_eq!(undefs, 2);
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_UNDEFS] = json!(undefs + 1);
        });
        expect_restore_rejected(&rt, tampered, "a sort frame's stack is out of range");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_sort_frame_target_and_convert_flag_are_refused() {
        let (rt, state) = suspended_sort_state();
        assert!(rt.resume(&state).is_ok());
        let st = &state.0["state"];
        let frame = sort_frame_index(st);
        let base = st["frames"][frame][2].as_u64().unwrap() as usize;
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_TARGET] = json!(2);
        });
        expect_restore_rejected(
            &rt,
            tampered,
            "a sort frame's undefined or hole count is invalid.",
        );
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_TARGET] = json!(2);
            st["stack"][base + crate::builtins::array::SORT_UNDEFS] = json!(0);
        });
        expect_restore_rejected(
            &rt,
            tampered,
            "a sort frame's bytes target is not a typed array.",
        );
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_TARGET] = json!(3);
        });
        expect_restore_rejected(&rt, tampered, "a sort frame's target is out of range.");
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_CONV] = json!(2);
        });
        expect_restore_rejected(
            &rt,
            tampered,
            "a sort frame's convert flag is out of range.",
        );
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_sort_frame_with_stale_cursor_under_child_is_refused() {
        let (rt, state) = suspended_sort_state();
        assert!(rt.resume(&state).is_ok());
        let st = &state.0["state"];
        let frame = sort_frame_index(st);
        let base = st["frames"][frame][2].as_u64().unwrap() as usize;
        let middle = st["stack"][base + crate::builtins::array::SORT_MIDDLE]
            .as_f64()
            .unwrap() as u64;
        let high = st["stack"][base + crate::builtins::array::SORT_HIGH]
            .as_f64()
            .unwrap() as u64;
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_LEFT] = json!(middle);
        });
        expect_restore_rejected(
            &rt,
            tampered,
            "a sort frame's merge bounds are out of range.",
        );
        let tampered = tamper_state(&state, |st| {
            st["stack"][base + crate::builtins::array::SORT_RIGHT] = json!(high);
        });
        expect_restore_rejected(
            &rt,
            tampered,
            "a sort frame's merge bounds are out of range.",
        );
        let dropped_child = tamper_state(&state, |st| {
            let frames = st["frames"].as_array_mut().unwrap();
            frames.truncate(frame + 1);
            let stack = st["stack"].as_array_mut().unwrap();
            let n = stack[base + crate::builtins::array::SORT_N]
                .as_f64()
                .unwrap() as usize;
            let end = base + crate::builtins::array::SORT_WORK + 2 * n + 3 * n.saturating_sub(1);
            stack.truncate(end);
        });
        expect_restore_rejected(
            &rt,
            dropped_child,
            "a sort frame waiting on a child has no child.",
        );
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn forged_sort_frame_with_labeled_number_in_undefined_tail_is_refused() {
        let (rt, state) = suspended_labeled_sort_state();
        assert!(rt.resume(&state).is_ok());
        let tampered = tamper_state(&state, |st| {
            let heap = st["heap"].as_array_mut().unwrap();
            let lb = heap
                .iter_mut()
                .find(|o| o[3][0].as_str() == Some("lb") && o[3][1].as_str() == Some("u"))
                .expect("a labeled undefined");
            lb[3][1] = json!(42);
        });
        expect_restore_rejected(&rt, tampered, "a sort frame's undefined slot is invalid.");
    }

    #[cfg(feature = "compiler")]
    #[test]
    fn forged_awaitgen_on_a_finished_generator_does_not_panic() {
        use std::sync::mpsc;

        use crate::{HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime};

        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let rt = Runtime::make().globals(move |_| {
            let tx = tx.clone();
            [(
                "pause",
                HostValue::from(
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
            )]
        });
        let code = r#"
            async function* g() {
                return 1;
            }
            const it = g();
            await it.next();
            await pause();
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
        let state = saved.state;
        let base_heap = state.0["header"]["base"][0].as_u64().unwrap();
        let heap = state.0["state"]["heap"].as_array().unwrap();
        let generator = heap
            .iter()
            .enumerate()
            .find_map(|(i, o)| {
                (o[3][0].as_str() == Some("ag") && o[3][1][0].as_str() == Some("done"))
                    .then_some(base_heap + i as u64)
            })
            .expect("a finished async generator");
        let generator_id = generator as Id;
        let resume_rt = Runtime::make().globals(|_| {
            [(
                "pause",
                HostValue::from(
                    HostFunction::new_async(|_, _| async { Ok(HostValue::Undefined) }).idempotent(),
                ),
            )]
        });
        for target in [generator_id, 0] {
            let tampered = tamper_state(&state, |st| {
                st["jobs"].as_array_mut().unwrap().push(json!([
                    "r",
                    ["awaitgen", target],
                    ["ok", "u"],
                    null
                ]));
            });
            let resumed = resume_rt.resume(&tampered).unwrap();
            assert!(resumed.run_resumable().is_ok());
        }
    }

    /// The state of a run suspended while `Array.fromAsync` maps its labeled source.
    #[cfg(all(feature = "compiler", feature = "labels"))]
    fn suspended_from_async_state() -> (crate::Runtime, Snapshot) {
        suspended_from_async_code(
            r#"
            Array.fromAsync(known("src", [1, 2]), (x) => {
                let n = 0
                while (true) { n++; ready() }
            })
        "#,
        )
    }

    /// The state of a run suspended while `Array.fromAsync` maps `code`'s labeled source.
    #[cfg(all(feature = "compiler", feature = "labels"))]
    fn suspended_from_async_code(code: &str) -> (crate::Runtime, Snapshot) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        use crate::{Decision, ProgramOptions, RunOutcome, Runtime, Verdict};

        let (tx, rx) = mpsc::channel::<()>();
        let sent = Arc::new(AtomicBool::new(false));
        let rt = Runtime::make()
            .labels(|_: &Decision<'_>| Ok(Verdict::Allow))
            .globals(move |_| {
                let tx = tx.clone();
                let sent = sent.clone();
                [
                    (
                        "known",
                        HostValue::from(HostFunction::new(|args, _| {
                            let v = args.get(1).cloned().unwrap_or_default();
                            v.labeled(crate::Labels::new(["from:src"]))
                        })),
                    ),
                    (
                        "ready",
                        HostValue::from(HostFunction::new(move |_, _| {
                            if !sent.swap(true, Ordering::Relaxed) {
                                let _ = tx.send(());
                            }
                            HostValue::Bool(true)
                        })),
                    ),
                ]
            });
        let program = rt.program(code, &ProgramOptions::new());
        let suspender = program.suspender();
        let state = std::thread::scope(|s| {
            let h = s.spawn(move || {
                rx.recv().unwrap();
                loop {
                    match suspender.suspend(None) {
                        Ok(RunOutcome::Suspended(s)) => return s.state,
                        Ok(other) => panic!("expected a suspended run, got {other:?}"),
                        Err(e) if !e.running.is_empty() => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(e) => panic!("suspend failed: {}", e.message),
                    }
                }
            });
            let out = program.run_resumable().expect("not interrupted");
            let state = h.join().unwrap();
            assert!(matches!(out, RunOutcome::Suspended(_)));
            state
        });
        (rt, state)
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn forged_from_async_frame_label_set_and_argc_are_refused() {
        let (rt, base_state) = suspended_from_async_state();
        assert!(base_state.0["state"].get("labels").is_some());
        for wrapped in [false, true] {
            let mut base = 0;
            let state = tamper_state(&base_state, |st| {
                let handlers = st["handlers"].as_array().unwrap().len();
                let stack = st["stack"].as_array_mut().unwrap();
                base = stack.len() + 2;
                stack.extend((0..9).map(|_| json!("u")));
                stack[base + 2] = json!(1);
                stack[base + 3] = json!(1);
                let kind = if wrapped {
                    let sub = st["labels"]["frames"].as_array().unwrap().len();
                    st["labels"]["frames"].as_array_mut().unwrap().push(json!([
                        crate::native::NativeOp::Collections.code(),
                        crate::builtins::sets::FROM_ASYNC,
                        0,
                        0,
                        0,
                        false,
                        0
                    ]));
                    json!(["x", crate::native::NativeOp::Labeled.code(), sub])
                } else {
                    json!([
                        "x",
                        crate::native::NativeOp::Collections.code(),
                        crate::builtins::sets::FROM_ASYNC
                    ])
                };
                st["frames"].as_array_mut().unwrap().push(json!([
                    0,
                    2,
                    base,
                    [],
                    handlers,
                    [],
                    0,
                    kind,
                    false,
                    u32::MAX
                ]));
            });
            // A well-formed frame passes validation.
            if let Err(e) = rt.resume(&state) {
                panic!("wrapped={wrapped}: {}", e.message);
            }
            let source_set = base + 2;
            let argc_slot = base + 3;
            let tampered = tamper_state(&state, |st| {
                st["stack"][source_set] = json!(999_999);
            });
            expect_restore_rejected(&rt, tampered, "fromAsync frame's label set");
            for argc in [0, 4, 999_999] {
                let tampered = tamper_state(&state, |st| {
                    st["stack"][argc_slot] = json!(argc);
                });
                expect_restore_rejected(&rt, tampered, "fromAsync frame's argument count");
            }
        }
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn a_state_without_labels_cannot_hold_a_from_async_frame() {
        let (rt, state) = suspended_from_async_state();
        let mut tampered = state.clone();
        tampered.0["format"] = json!(FORMAT);
        tampered.0["state"]
            .as_object_mut()
            .unwrap()
            .remove("labels");
        tampered.0["header"]["state"] = json!(state_hash(&tampered.0["state"]));
        let e = rt.resume(&tampered).err().unwrap();
        assert!(e.message.contains("labels"), "{}", e.message);

        // A direct (unwrapped) FROM_ASYNC frame in a state without labels is refused too.
        let (rt, state) =
            suspended_state("Array.from([1], (x) => { let n = 0; while (true) { n++; tick() } })");
        assert!(state.0["state"].get("labels").is_none());
        let frame = state.0["state"]["frames"]
            .as_array()
            .unwrap()
            .iter()
            .position(|f| f[7][0].as_str() == Some("x"))
            .expect("a native frame");
        let tampered = tamper_state(&state, |st| {
            st["frames"][frame][7] = json!([
                "x",
                crate::native::NativeOp::Collections.code(),
                crate::builtins::sets::FROM_ASYNC
            ]);
        });
        let e = rt.resume(&tampered).err().unwrap();
        assert!(e.message.contains("labels"), "{}", e.message);
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn a_state_with_retained_labels_must_keep_the_labeled_format() {
        let (rt, state) = suspended_from_async_state();
        let mut tampered = state;
        tampered.0["format"] = json!(FORMAT);
        let e = rt.resume(&tampered).err().unwrap();
        assert!(e.message.contains("labels"), "{}", e.message);
    }

    #[cfg(all(feature = "compiler", feature = "labels"))]
    #[test]
    fn forged_array_like_helper_state_is_refused() {
        let (rt, state) = suspended_from_async_code(
            r#"
            Array.fromAsync(known("src", { length: 2, 0: 1, 1: 2 }), (x) => {
                let n = 0
                while (true) { n++; ready() }
            })
        "#,
        );
        let helper = state.0["state"]["heap"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| {
                o[3][0].as_str() == Some("ih") && o[3][3][0].as_str() == Some("arraylike")
            })
            .expect("an array-like iterator helper");
        assert!(rt.resume(&state).is_ok());
        let tampered = tamper_state(&state, |st| {
            st["heap"][helper][3][3][1] = json!(0);
        });
        expect_restore_rejected(&rt, tampered, "array-like iterator helper");
        let tampered = tamper_state(&state, |st| {
            st["heap"][helper][3][3][1] = json!(999_999);
        });
        expect_restore_rejected(&rt, tampered, "array-like iterator helper");
        let tampered = tamper_state(&state, |st| {
            st["heap"][helper][3][1] = json!("u");
        });
        expect_restore_rejected(&rt, tampered, "array-like iterator helper");
        for length in [json!(-1), json!(0.5), json!(9_007_199_254_740_992.0)] {
            let tampered = tamper_state(&state, |st| {
                st["heap"][helper][3][2] = length.clone();
            });
            expect_restore_rejected(&rt, tampered, "array-like iterator helper");
        }
        for counter in [json!(-1), json!(0.5)] {
            let tampered = tamper_state(&state, |st| {
                st["heap"][helper][3][4] = counter.clone();
            });
            expect_restore_rejected(&rt, tampered, "array-like iterator helper");
        }
    }
}
