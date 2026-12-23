//! Relocating clones of a continuation's worlds, for each multi-shot resume and `k.clone()` (see `effects.rs` and
//! `worlds.rs`).
//!
//! A clone copies the continuation's parked frames, and every object and closure cell they reach whose world is one
//! of the continuation's, into fresh worlds mirroring those (each one's parent the copy of its parent, the
//! continuation's own world the new root): the program's own objects stay shared outside them. It reads what each
//! object or cell was as the continuation was captured: its before-image in the continuation's trail if it was written
//! since, else the heap. References are relocated through one map, so every path to an object reaches one copy; a
//! copy is allocated before its contents are filled, from a work list, so a long chain clones in bounded stack.
//!
//! Stack slots hold closure cells as raw indexes, which read as tiny numbers: a bytecode frame's cell locals are known
//! from its function (`ProtoMeta::cell_slots`), and only those are taken as cells. Under `isolate: false` only the
//! control state is copied (handlers, promises with the functions that settle them, combinators), and the program's
//! objects and cells stay shared. A copied async frame gets a coroutine record of its own, for the promise its
//! continuation's record has; a copied one-shot continuation shares the original's consumption token.
//!
//! An argument wait can be copied before a host call starts. Forking a crossing of the program result to the
//! host fails with a TypeError before the copy becomes visible to the program.

use rustc_hash::{FxHashMap, FxHashSet};
use std::sync::Arc;

use crate::effects::{
    ASYNC_CHAINED, Cont, DelimitedScheduler, H_CHAINED, H_FROM_ASYNC_WAKE, H_OPS_OFF, HandlerData,
    HandlerEnv, HandlerSpec, ISOLATE,
};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{Frame, FrameKind, Job, NO_YIELD, Reaction, SavedFrame, Vm};

/// How a saved frame's stack is laid out: a park's segment starts two slots below its first frame's locals and keeps
/// the other frames' bases relative to it; a suspended generator's stack is its own, its frame's base absolute.
#[derive(Clone, Copy)]
enum Layout {
    Park,
    Generator,
}

struct Cloner {
    /// The continuation whose trail overlays the heap.
    src: Option<Id>,
    /// The continuation's worlds, ascending.
    set: Box<[u32]>,
    isolate: bool,
    /// The new world the continuation's own world becomes.
    root: u32,
    // A measurement during relocation cannot see the unfinished copies.
    // Keep one running reservation and charge their non-arena payloads
    // when all edges have been relocated successfully.
    staged: u64,
    payload: u64,
    tail_objects: usize,
    source_root: u32,
    shallow: bool,
    worlds: FxHashMap<u32, u32>,
    objs: FxHashMap<Id, Id>,
    cells: FxHashMap<u32, u32>,
    /// Old coroutine id -> cloned coroutine id within this fork.
    coroutines_map: FxHashMap<u32, u32>,
    /// Copies allocated but not filled yet, with the contents to relocate into them.
    work: Vec<(Id, Obj)>,
    cell_work: Vec<(u32, Slot)>,
    /// Continuations copied with an armed trail, armed once the copy is complete.
    arm: Vec<Id>,
    /// Coroutines made for copied async frames or cloned await reactions, freed again if the copy fails.
    coroutines: Vec<u32>,
    /// The working state of the native loops the copied frames are paused in (see `native::loop_state`): each shot's
    /// own, like its frames, even when the shots share the program's objects.
    own: FxHashSet<Id>,
    bindings: FxHashSet<Id>,
}

fn unsupported(vm: &mut Vm, what: &str) -> Value {
    vm.type_error(&format!(
        "Cannot fork a continuation across {what}: resume it once (oneShot: true) instead."
    ))
}

impl Cloner {
    fn new(vm: &mut Vm, src: Option<Id>, set: Box<[u32]>, isolate: bool, source_root: u32) -> Self {
        let root = vm.alloc_world(vm.heap.world);
        Self {
            src,
            set,
            isolate,
            root,
            staged: 0,
            payload: 0,
            tail_objects: 0,
            source_root,
            shallow: false,
            worlds: FxHashMap::default(),
            objs: FxHashMap::default(),
            cells: FxHashMap::default(),
            coroutines_map: FxHashMap::default(),
            work: Vec::new(),
            cell_work: Vec::new(),
            arm: Vec::new(),
            coroutines: Vec::new(),
            own: FxHashSet::default(),
            bindings: FxHashSet::default(),
        }
    }

    fn in_set(&self, w: u32) -> bool {
        w != 0 && self.set.binary_search(&w).is_ok()
    }

    /// The copy of world `w`, made on first use under the copy of its parent; a world outside the set is its own.
    /// Walks ancestors iteratively so deeply nested handler trees cannot overflow the Rust stack.
    fn world(&mut self, vm: &mut Vm, w: u32) -> u32 {
        if w == self.source_root {
            return self.root;
        }
        if !self.in_set(w) {
            return w;
        }
        if let Some(&n) = self.worlds.get(&w) {
            return n;
        }
        let mut chain = Vec::new();
        let mut cur = w;
        let mut np = self.root;
        while self.in_set(cur) {
            if cur == self.source_root {
                break;
            }
            if let Some(&mapped) = self.worlds.get(&cur) {
                np = mapped;
                break;
            }
            chain.push(cur);
            let p = vm.worlds_mut().parent_of(cur);
            if p == cur {
                break;
            }
            cur = p;
        }
        while let Some(orig) = chain.pop() {
            let n = vm.alloc_world(np);
            self.worlds.insert(orig, n);
            np = n;
        }
        np
    }

    /// Object `id` as the continuation was captured.
    fn image<'v>(&self, vm: &'v Vm, id: Id) -> &'v Obj {
        if let Some(k) = self.src
            && let Kind::Continuation(c) = &vm.heap[k as usize].kind
            && let Some(t) = &c.trail
            && let Some(o) = t.objs.get(&id)
        {
            return o;
        }
        &vm.heap[id as usize]
    }

    fn cell_image(&self, vm: &Vm, c: u32) -> Slot {
        if let Some(k) = self.src
            && let Kind::Continuation(cont) = &vm.heap[k as usize].kind
            && let Some(t) = &cont.trail
            && let Some(s) = t.cells.get(&c)
        {
            return *s;
        }
        vm.cells.get(c as usize).copied().unwrap_or(Slot::UNDEF)
    }

    fn coroutine_image(
        &self,
        vm: &Vm,
        c: u32,
    ) -> (Option<Box<SavedFrame>>, Option<Id>, Option<Id>) {
        if let Some(k) = self.src
            && let Kind::Continuation(cont) = &vm.heap[k as usize].kind
            && let Some(t) = &cont.trail
            && let Some(snap) = t.coroutines.get(&c)
        {
            return snap.clone();
        }
        match vm.coroutines.get(c as usize) {
            Some(co) => (co.saved.clone(), co.promise, co.handler_env),
            None => (None, None, None),
        }
    }

    /// Clones a pending coroutine reached from a `Reaction::Await(c)` if its promise belongs to `self.set`.
    fn clone_coroutine(&mut self, vm: &mut Vm, c: u32) -> Result<u32, Value> {
        if let Some(&nc) = self.coroutines_map.get(&c) {
            return Ok(nc);
        }
        let (saved, promise, handler_env) = self.coroutine_image(vm, c);
        let Some(p) = promise else {
            return Err(unsupported(vm, "pending async work"));
        };
        if !self.in_set(vm.obj_world(p)) {
            return Ok(c);
        }
        let nc = vm.new_coroutine(None);
        self.coroutines.push(nc);
        self.coroutines_map.insert(c, nc);
        let np = self.obj(vm, p)?;
        vm.coroutines[nc as usize].promise = Some(np);
        let nenv = match handler_env {
            Some(e) => Some(self.obj(vm, e)?),
            None => None,
        };
        let nsaved = match saved {
            Some(mut s) => {
                let mut ignored = Vec::new();
                self.saved(vm, &mut s, Layout::Park, &[(c, p)], Some(&mut ignored))?;
                Some(s)
            }
            None => None,
        };
        vm.coroutines[nc as usize].saved = nsaved;
        vm.coroutines[nc as usize].handler_env = nenv;
        Ok(nc)
    }

    /// The copy of object `id`, allocated now and filled later; `id` itself when it is not copied.
    fn obj(&mut self, vm: &mut Vm, id: Id) -> Result<Id, Value> {
        if let Some(&n) = self.objs.get(&id) {
            return Ok(n);
        }
        let tag = vm.obj_world(id);
        // A shared generator can start its loop before this handler or in an earlier shot.
        // Once it performs, its live frame owns the position even if the iterable is shared.
        let tag = if self.in_set(tag) {
            tag
        } else if self.own.contains(&id) && crate::native::is_cursor(&vm.heap[id as usize].kind) {
            self.source_root
        } else {
            return Ok(id);
        };
        let image = self.image(vm, id);
        let copy = match &image.kind {
            // Shared by every branch, or immutable.
            Kind::EffectOp(_)
            | Kind::EffectNamespace(_)
            | Kind::SharedCell(_)
            | Kind::Namespace(_)
            | Kind::BigInt(_) => false,
            // A wrapper may point at a relocated control object even for shared data.
            #[cfg(feature = "labels")]
            Kind::Labeled { .. } | Kind::LabeledText(_) | Kind::LabeledFrom(_) => true,
            // Control state, each shot's own: a promise and the functions that settle it go together.
            _ if crate::worlds::is_control(&vm.heap, image) => true,
            // A paused native loop's working state, which the shot's copy of its frame goes on filling.
            _ if self.own.contains(&id) => true,
            _ => self.isolate,
        };
        if !copy {
            return Ok(id);
        }
        let limit = vm.gc.max_array_len as usize;
        match &image.kind {
            Kind::Array(v) | Kind::Arguments(v) if v.len() > limit => {
                return Err(vm.range_error("Invalid array length."));
            }
            Kind::Storage(v) if v.len() > limit.saturating_mul(8) => {
                return Err(vm.range_error("Invalid array buffer length"));
            }
            _ => {}
        }
        admit_objects(vm, self.tail_objects + 1)?;
        if vm.heap_meter.is_some() {
            let bytes = crate::heap::copy_bytes(vm, self.image(vm, id));
            self.staged = self.staged.saturating_add(bytes);
            if !vm.heap_admit(self.staged) {
                return Err(Value::Undef);
            }
            self.payload = self
                .payload
                .saturating_add(bytes.saturating_sub(crate::heap::OBJECT_BYTES));
        }
        let image = self.image(vm, id).clone();
        let w = self.world(vm, tag);
        let n = vm.alloc(Obj::new(None, Kind::Ordinary));
        if vm.fatal.is_some() {
            return Err(Value::Undef);
        }
        vm.tag_obj(n, w);
        self.objs.insert(id, n);
        self.work.push((n, image));
        Ok(n)
    }

    fn cell(&mut self, vm: &mut Vm, c: u32) -> Result<u32, Value> {
        if let Some(&n) = self.cells.get(&c) {
            return Ok(n);
        }
        let tag = vm.cell_world(c);
        if !self.isolate || !self.in_set(tag) {
            return Ok(c);
        }
        let image = self.cell_image(vm, c);
        let w = self.world(vm, tag);
        let n = vm.new_cell() as u32;
        vm.tag_cell(n, w);
        self.cells.insert(c, n);
        self.cell_work.push((n, image));
        Ok(n)
    }

    fn val(&mut self, vm: &mut Vm, v: Value) -> Result<Value, Value> {
        Ok(match v {
            Value::Obj(id) => Value::Obj(self.obj(vm, id)?),
            #[cfg(feature = "labels")]
            Value::Lbl(id) => Value::Lbl(self.obj(vm, id)?),
            // Tokens are opaque host payloads. Their low bits never denote an object.
            Value::Token(_) => v,
            other => other,
        })
    }

    fn vals(&mut self, vm: &mut Vm, vs: &mut [Value]) -> Result<(), Value> {
        for v in vs {
            *v = self.val(vm, *v)?;
        }
        Ok(())
    }

    fn slot(&mut self, vm: &mut Vm, s: Slot) -> Result<Slot, Value> {
        // Keep numeric bits (including cell indices), tombstones and tokens untouched.
        if let Some(id) = s.obj() {
            return Ok(Slot::pack(Value::Obj(self.obj(vm, id)?)));
        }
        #[cfg(feature = "labels")]
        if s.is_lbl() {
            return Ok(Slot::pack(Value::Lbl(self.obj(vm, s.payload())?)));
        }
        Ok(s)
    }

    fn slots(&mut self, vm: &mut Vm, slots: &mut [Slot]) -> Result<(), Value> {
        for slot in slots {
            *slot = self.slot(vm, *slot)?;
        }
        Ok(())
    }

    // A guest can keep the same promise or resolver in a register and in a
    // shared object. Copy its settlement state, but keep the original handle
    // in the register. The handler routes operations to this shot's copy.
    fn shared_handle(&self, vm: &Vm, id: Option<Id>) -> bool {
        if self.isolate {
            return false;
        }
        match id.map(|i| &vm.heap[i as usize].kind) {
            Some(Kind::Promise(_)) => true,
            Some(Kind::Native { data, .. }) => data
                .obj()
                .is_some_and(|d| matches!(vm.heap[d as usize].kind, Kind::Resolvers { .. })),
            _ => false,
        }
    }

    fn upvals(&mut self, vm: &mut Vm, upvals: &mut Arc<[u32]>) -> Result<(), Value> {
        for index in 0..upvals.len() {
            let old = upvals[index];
            let new = self.cell(vm, old)?;
            if old != new {
                Arc::make_mut(upvals)[index] = new;
            }
        }
        Ok(())
    }

    /// Relocates a parked frame. An async frame gets a coroutine record of its own, for the promise `asyncs` (the
    /// owning continuation's records) has for it, and the new record goes to `made`; with no `made` (the frames of a
    /// trail's before-image, which never run) it keeps its record's id, which names it in the image's own list.
    fn frame(
        &mut self,
        vm: &mut Vm,
        f: &mut Frame,
        asyncs: &[(u32, Id)],
        made: Option<&mut Vec<(u32, Id)>>,
    ) -> Result<(), Value> {
        // A default parameter can perform before the rest array is built.
        for arg in &mut f.extra {
            let copy = self.val(vm, *arg)?;
            if !self.shared_handle(vm, arg.as_obj()) {
                *arg = copy;
            }
        }
        self.upvals(vm, &mut f.upvals)?;
        match f.kind {
            FrameKind::Generator(g, r) => {
                let g = self.obj(vm, g)?;
                let r = match r {
                    crate::vm::Resume::Collect(a) => crate::vm::Resume::Collect(self.obj(vm, a)?),
                    r => r,
                };
                f.kind = FrameKind::Generator(g, r);
            }
            FrameKind::Async(c) => {
                if let Some(&nc) = self.coroutines_map.get(&c) {
                    if let Some(made) = made
                        && let Some(p) = vm.coroutines[nc as usize].promise
                    {
                        made.push((nc, p));
                    }
                    f.kind = FrameKind::Async(nc);
                } else {
                    let promise = match asyncs.iter().find(|(r, _)| *r == c) {
                        Some((_, p)) => self.obj(vm, *p)?,
                        None => return Err(unsupported(vm, "the program's own body")),
                    };
                    if let Some(made) = made {
                        let n = vm.new_coroutine(Some(promise));
                        self.coroutines.push(n);
                        self.coroutines_map.insert(c, n);
                        made.push((n, promise));
                        f.kind = FrameKind::Async(n);
                    }
                }
            }
            FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
                if f.yield_pc != NO_YIELD =>
            {
                f.yield_pc = self.obj(vm, f.yield_pc)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Relocates a saved frame's frames and stack in place (see `frame` for `asyncs` and `made`).
    fn saved(
        &mut self,
        vm: &mut Vm,
        s: &mut SavedFrame,
        layout: Layout,
        asyncs: &[(u32, Id)],
        mut made: Option<&mut Vec<(u32, Id)>>,
    ) -> Result<(), Value> {
        let mut cell_at = vec![0u8; s.stack.len()];
        // Discover loop state before relocating any frame. Isolation already covers the current
        // worlds, but a running generator can bring its loop position in from outside them.
        if !self.isolate || !s.splits.is_empty() {
            let first = match layout {
                Layout::Park => 2,
                Layout::Generator => s.frame.as_deref().map_or(0, |f| f.base),
            };
            let starts = s.frame.iter().map(|f| (&**f, first));
            for (f, start) in starts.chain(s.above.iter().map(|f| (&**f, f.base + 2))) {
                let Some(slots) = s.stack.get(start..) else {
                    continue;
                };
                match f.kind {
                    FrameKind::Native(op, sub) => {
                        crate::native::loop_state(vm, op, sub, slots, &mut self.own)
                    }
                    _ => {
                        use crate::bytecode::Op;
                        if let Some(at) = f.func.meta.loop_result
                            && let Some(out) = slots.get(at as usize).and_then(|s| s.obj())
                        {
                            self.own.insert(out);
                        }
                        // Both synchronous and asynchronous loops keep their
                        // cursor in a local, including Array.fromAsync's prelude.
                        for op in f.func.code.iter() {
                            let at = match *op {
                                Op::GetIter(at, _) | Op::GetAsyncIter(at, _) | Op::ForIn(at) => at,
                                _ => continue,
                            } as usize;
                            let Some(it) = slots.get(at).and_then(|v| v.obj()) else {
                                continue;
                            };
                            let next = if matches!(op, Op::ForIn(_)) {
                                Slot::UNDEF
                            } else {
                                slots.get(at + 1).copied().unwrap_or(Slot::UNDEF)
                            };
                            crate::native::own_cursor(vm, it, next, &mut self.own);
                        }
                    }
                }
            }
        }
        #[cfg(feature = "labels")]
        for (_, w) in &mut s.label_frames {
            w.native = self.obj(vm, w.native)?;
        }
        let mark = |f: &Frame, start: usize, end: usize, cell_at: &mut [u8]| {
            if matches!(f.kind, FrameKind::Native(..)) {
                if let Some(slots) = cell_at.get_mut(start..end) {
                    slots.fill(2);
                }
                return;
            }
            for c in f.func.meta.cell_slots.iter() {
                if let Some(b) = cell_at.get_mut(start + *c as usize) {
                    *b = 1;
                }
            }
        };
        if let Some(f) = s.frame.as_deref_mut() {
            let start = match layout {
                Layout::Park => 2,
                Layout::Generator => f.base,
            };
            mark(
                f,
                start,
                s.above.first().map_or(s.stack.len(), |next| next.base),
                &mut cell_at,
            );
            crate::effects::abort::remap_parent(f.kind, &mut s.stack, start, |w| self.world(vm, w));
            self.frame(vm, f, asyncs, made.as_deref_mut())?;
        }
        for i in 0..s.above.len() {
            let end = s.above.get(i + 1).map_or(s.stack.len(), |next| next.base);
            let f = &mut s.above[i];
            let start = f.base + 2;
            mark(f, start, end, &mut cell_at);
            crate::effects::abort::remap_parent(f.kind, &mut s.stack, start, |w| self.world(vm, w));
            self.frame(vm, f, asyncs, made.as_deref_mut())?;
        }
        // The copy and its source now both hold these strings: neither may grow one in place.
        vm.unbuild_slots(&s.stack);
        let cells = vm.cells.len() as u64;
        for (i, slot) in s.stack.iter_mut().enumerate() {
            if cell_at[i] == 1 && slot.0 < cells {
                *slot = Slot(self.cell(vm, slot.0 as u32)? as u64);
            } else {
                let copy = self.slot(vm, *slot)?;
                if cell_at[i] != 0 || !self.shared_handle(vm, slot.obj()) {
                    *slot = copy;
                }
            }
        }
        Ok(())
    }

    fn gen_state(&mut self, vm: &mut Vm, g: &mut GenState) -> Result<(), Value> {
        match g {
            GenState::Suspended(s) => self.saved(vm, s, Layout::Generator, &[], None),
            // Its body runs in frames the copy reinstates (which give it its resumer's stack back), or nowhere.
            GenState::Running(_) => {
                *g = GenState::Running(crate::effects::blank_saved());
                Ok(())
            }
            GenState::Done => Ok(()),
        }
    }

    fn job(&mut self, vm: &mut Vm, j: &mut Job) -> Result<(), Value> {
        match j {
            Job::Reaction {
                reaction, value, ..
            } => {
                self.reaction(vm, reaction)?;
                *value = self.slot(vm, *value)?;
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => {
                *promise = self.obj(vm, *promise)?;
                *thenable = self.slot(vm, *thenable)?;
                *then = self.slot(vm, *then)?;
                if let Some(e) = env {
                    *e = self.obj(vm, *e)?;
                }
            }
        }
        Ok(())
    }

    fn reaction(&mut self, vm: &mut Vm, r: &mut Reaction) -> Result<(), Value> {
        match r {
            Reaction::Context(ctx) => {
                if let Some(s) = &mut ctx.sched {
                    *s = self.obj(vm, *s)?;
                }
                if let Some(e) = &mut ctx.env {
                    *e = self.obj(vm, *e)?;
                }
                self.reaction(vm, &mut ctx.reaction)?;
            }
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
            } => {
                *on_ful = self.slot(vm, *on_ful)?;
                *on_rej = self.slot(vm, *on_rej)?;
                *derived = self.obj(vm, *derived)?;
            }
            Reaction::Await(c) => {
                *c = self.clone_coroutine(vm, *c)?;
            }
            // The private argument wait runs before there is a host call.
            // Its cursor and answer promise belong to this shot. A result
            // crossing (Kind::Cross) still cannot be forked.
            Reaction::Cross(id) if crate::cross::wait_result(vm, *id).is_some() => {
                self.own.insert(*id);
                *id = self.obj(vm, *id)?;
            }
            Reaction::Program | Reaction::Cross(_) => {
                return Err(unsupported(vm, "pending async work"));
            }
            Reaction::Resolve(t) | Reaction::Host(t, _) => *t = self.obj(vm, *t)?,
            Reaction::Comb { comb, .. } => *comb = self.obj(vm, *comb)?,
            Reaction::Finally { cleanup, derived } => {
                *cleanup = self.slot(vm, *cleanup)?;
                *derived = self.obj(vm, *derived)?;
            }
            Reaction::Restore { derived, value, .. } => {
                *derived = self.obj(vm, *derived)?;
                *value = self.slot(vm, *value)?;
            }
            #[cfg(feature = "labels")]
            Reaction::Relabel { target, .. } => *target = self.obj(vm, *target)?,
            Reaction::AwaitGen(g) | Reaction::GenReturn(g) => *g = self.obj(vm, *g)?,
            Reaction::FromSync { made, close, .. } => {
                *made = self.obj(vm, *made)?;
                if let Some(c) = close {
                    *c = self.obj(vm, *c)?;
                }
            }
        }
        Ok(())
    }

    fn map(&mut self, vm: &mut Vm, m: &mut OrderedMap, aliases: bool) -> Result<(), Value> {
        let end = m.end();
        let old: Vec<(u64, Value, Value)> = m.positioned().collect();
        let mut entries = Vec::with_capacity(old.len());
        let mut keys = Vec::with_capacity(old.len());
        for (pos, k, v) in old {
            let k = if aliases { k } else { self.val(vm, k)? };
            let v = self.val(vm, v)?;
            let key = vm.map_key(&k);
            keys.push(key);
            entries.push((pos, vm.map_entry_key(key, k), v));
        }
        *m = OrderedMap::restore(end, entries, keys)
            .ok_or_else(|| unsupported(vm, "an invalid map"))?;
        Ok(())
    }

    fn set(&mut self, vm: &mut Vm, set: &mut OrderedSet) -> Result<(), Value> {
        let end = set.end();
        let mut entries = Vec::new();
        let mut keys = Vec::new();
        for (pos, v) in set.positioned() {
            let v = self.val(vm, v)?;
            let key = vm.map_key(&v);
            keys.push(key);
            entries.push((pos, vm.map_entry_key(key, v)));
        }
        *set = OrderedSet::restore(end, entries, keys)
            .ok_or_else(|| unsupported(vm, "an invalid set"))?;
        Ok(())
    }

    /// Relocates continuation `c`, the contents of copy `copy`, or a before-image in a trail when that is `None`.
    /// Returns any remapped `(key, before_image)` entries from `c.trail.objs` for iterative relocation by `relocate`.
    fn cont(
        &mut self,
        vm: &mut Vm,
        copy: Option<Id>,
        c: &mut Cont,
    ) -> Result<Option<Vec<(Id, Obj)>>, Value> {
        // A copy's async frames get records of their own, which it owns as the original owns its; an image's keep
        // theirs, which only name them (with the promise each one's copy is for) to the copies made from it later.
        let asyncs = std::mem::take(&mut c.asyncs);
        let mut made = Vec::new();
        if let Some(s) = c.saved.as_deref_mut() {
            self.saved(
                vm,
                s,
                Layout::Park,
                &asyncs,
                copy.is_some().then_some(&mut made),
            )?;
        }
        if copy.is_some() {
            self.parked(vm, &asyncs, &mut made)?;
        }
        c.asyncs = match copy {
            Some(n) => {
                for (r, _) in &made {
                    vm.coroutines[*r as usize].owner = Some(n);
                }
                made
            }
            None => {
                let mut kept = Vec::with_capacity(asyncs.len());
                for (r, p) in asyncs {
                    kept.push((r, self.obj(vm, p)?));
                }
                kept
            }
        };
        // A continuation's shot counter is shared, never copied: whichever copy resumes increments them all.
        c.handler = self.obj(vm, c.handler)?;
        c.world = self.world(vm, c.world);
        c.active = self.world(vm, c.active);
        if let Some(d) = c.saved_delimited {
            c.saved_delimited = Some(self.obj(vm, d)?);
        }
        if let Some(p) = c.async_settling {
            c.async_settling = Some(self.obj(vm, p)?);
        }
        for (g, owner) in c.guards.iter_mut() {
            *g = self.obj(vm, *g)?;
            *owner = self.world(vm, *owner);
        }
        let mut worlds: Vec<u32> = c.worlds.to_vec();
        for w in worlds.iter_mut() {
            *w = self.world(vm, *w);
        }
        worlds.sort_unstable();
        worlds.dedup();
        vm.note_live_worlds(&worlds);
        c.worlds = worlds.into_boxed_slice();
        let mut pending = None;
        if let Some(t) = c.trail.as_deref_mut() {
            // Armed once the copy is complete (`finish`), if it ever is.
            t.armed = false;
            let objs = std::mem::take(&mut t.objs);
            if !objs.is_empty() {
                let mut entries = Vec::with_capacity(objs.len());
                for (id, image) in objs {
                    let n = self.obj(vm, id)?;
                    entries.push((n, std::sync::Arc::unwrap_or_clone(image)));
                }
                pending = Some(entries);
            }
            let cells = std::mem::take(&mut t.cells);
            for (cell, s) in cells {
                let n = self.cell(vm, cell)?;
                let s = self.slot(vm, s)?;
                t.cells.insert(n, s);
            }
            let coroutines = std::mem::take(&mut t.coroutines);
            for (cid, (mut s, p, e)) in coroutines {
                let nc = if let Some(&mapped) = self.coroutines_map.get(&cid) {
                    mapped
                } else {
                    cid
                };
                let np = match p {
                    Some(pid) => Some(self.obj(vm, pid)?),
                    None => None,
                };
                let ne = match e {
                    Some(eid) => Some(self.obj(vm, eid)?),
                    None => None,
                };
                if let Some(sv) = s.as_deref_mut() {
                    let list: Vec<(u32, Id)> = p.into_iter().map(|pid| (cid, pid)).collect();
                    self.saved(vm, sv, Layout::Park, &list, None)?;
                }
                t.coroutines.insert(nc, (s, np, ne));
            }
            if let Some(n) = copy {
                self.arm.push(n);
            }
        }
        Ok(pending)
    }

    /// Relocates the references `o` holds, including any nested trail before-images iteratively so deeply nested
    /// continuations cannot overflow the Rust stack.
    fn relocate(&mut self, vm: &mut Vm, copy: Option<Id>, root: &mut Obj) -> Result<(), Value> {
        let Some(mut root_pending) = self.relocate_shallow(vm, copy, root)? else {
            return Ok(());
        };
        struct TrailFrame {
            key: Id,
            img: Obj,
            pending: Vec<(Id, Obj)>,
            done: crate::effects::Ordered<Id, std::sync::Arc<Obj>>,
        }
        let mut root_done = crate::effects::Ordered::default();
        let mut stack: Vec<TrailFrame> = Vec::new();
        loop {
            let next = match stack.last_mut() {
                Some(f) => f.pending.pop(),
                None => root_pending.pop(),
            };
            if let Some((key, mut img)) = next {
                match self.relocate_shallow(vm, None, &mut img)? {
                    Some(pending) => {
                        stack.push(TrailFrame {
                            key,
                            img,
                            pending,
                            done: crate::effects::Ordered::default(),
                        });
                    }
                    None => match stack.last_mut() {
                        Some(f) => {
                            f.done.insert(key, std::sync::Arc::new(img));
                        }
                        None => {
                            root_done.insert(key, std::sync::Arc::new(img));
                        }
                    },
                }
            } else if let Some(mut f) = stack.pop() {
                if let Kind::Continuation(c) = &mut f.img.kind
                    && let Some(t) = c.trail.as_deref_mut()
                {
                    t.objs = f.done;
                }
                match stack.last_mut() {
                    Some(parent) => {
                        parent.done.insert(f.key, std::sync::Arc::new(f.img));
                    }
                    None => {
                        root_done.insert(f.key, std::sync::Arc::new(f.img));
                    }
                }
            } else {
                break;
            }
        }
        if let Kind::Continuation(c) = &mut root.kind
            && let Some(t) = c.trail.as_deref_mut()
        {
            t.objs = root_done;
        }
        Ok(())
    }

    /// Relocates one object's direct references; for a continuation with trail before-images, returns them for
    /// iterative processing by `relocate`.
    fn relocate_shallow(
        &mut self,
        vm: &mut Vm,
        copy: Option<Id>,
        o: &mut Obj,
    ) -> Result<Option<Vec<(Id, Obj)>>, Value> {
        if let Some(p) = o.proto() {
            o.set_proto(Some(self.obj(vm, p)?));
        }
        // In this VM live objects can retain their shape. Trail images have already
        // materialized their own keys and flags before the first layout change.
        for i in 0..o.props.len(&vm.heap.shapes) {
            let slot = o
                .props
                .get_at(i, &vm.heap.shapes)
                .expect("valid property index")
                .slot();
            // The scheduler's private task list and rejection map are control
            // state even in a handler which shares ordinary guest objects.
            if matches!(o.kind, Kind::DelimitedScheduler(_))
                && let Some(id) = slot.obj()
            {
                self.own.insert(id);
            }
            let remapped = self.slot(vm, slot)?;
            o.props.set_slot_at(i, remapped, &vm.heap.shapes);
        }
        match &mut o.kind {
            Kind::Ordinary
            | Kind::Error(_)
            | Kind::RegExp(_)
            | Kind::Date(_)
            | Kind::Storage(_)
            | Kind::TextDecoder(_)
            | Kind::Headers(_)
            | Kind::BigInt(_)
            | Kind::EffectOp(_)
            | Kind::EffectNamespace(_)
            | Kind::StrIter { .. } => {}
            Kind::SharedCell(v) => *v = self.val(vm, *v)?,
            Kind::Array(items) | Kind::Arguments(items) => self.slots(vm, items)?,
            Kind::HostItems(hooks) => self.vals(vm, &mut hooks[..])?,
            #[cfg(feature = "labels")]
            Kind::Labeled { value, .. } => *value = self.val(vm, *value)?,
            #[cfg(feature = "labels")]
            Kind::LabeledText(text) => text.value = self.val(vm, text.value)?,
            #[cfg(feature = "labels")]
            Kind::LabeledFrom(from) => {
                from.value = self.val(vm, from.value)?;
                let inputs = match &mut from.inputs {
                    FromInputs::Two(n, a) => &mut a[..*n as usize],
                    FromInputs::Many(xs) => &mut xs[..],
                };
                for (v, _) in inputs {
                    *v = self.val(vm, *v)?;
                }
            }
            Kind::Closure(c) => {
                self.upvals(vm, &mut c.upvals)?;
                c.this = self.slot(vm, c.this)?;
                c.home = self.slot(vm, c.home)?;
                c.fields = self.slot(vm, c.fields)?;
            }
            Kind::Native { data, .. } => *data = self.slot(vm, *data)?,
            Kind::Bound(b) => {
                b.0 = self.val(vm, b.0)?;
                b.1 = self.val(vm, b.1)?;
                self.vals(vm, &mut b.2)?;
            }
            Kind::Promise(p) => match &mut p.reactions {
                PromiseState::PendingNone => {}
                PromiseState::PendingOne(r) => self.reaction(vm, r)?,
                PromiseState::PendingMany(rs) => {
                    for r in &mut rs.0 {
                        self.reaction(vm, r)?;
                    }
                }
                PromiseState::Fulfilled(v) | PromiseState::Rejected(v) => *v = self.slot(vm, *v)?,
            },
            Kind::Map(m) | Kind::WeakMap(m) => {
                self.map(vm, m, copy.is_some_and(|id| self.bindings.contains(&id)))?
            }
            Kind::Set(s) | Kind::WeakSet(s) => self.set(vm, s)?,
            Kind::Generator(g) => self.gen_state(vm, g)?,
            Kind::ArrayIter { target, .. }
            | Kind::MapIter { target, .. }
            | Kind::ExoticIter { target, .. } => *target = self.obj(vm, *target)?,
            Kind::ListIter { items, .. } => {
                let mut v: Vec<Value> = items.to_vec();
                self.vals(vm, &mut v)?;
                *items = Arc::from(v);
            }
            Kind::Namespace(ns) => {
                if !ns.is_root() {
                    ns.parent = self.obj(vm, ns.parent)?;
                }
            }
            Kind::Resolvers { promise, .. } => *promise = self.obj(vm, *promise)?,
            Kind::Combinator(c) => {
                c.promise = self.obj(vm, c.promise)?;
                self.vals(vm, &mut c.values)?;
            }
            Kind::Bytes(b) => b.store = self.obj(vm, b.store)?,
            Kind::IterHelper(h) => {
                use crate::builtins::iterator::HelperOp;
                h.iter = self.val(vm, h.iter)?;
                h.next = self.val(vm, h.next)?;
                h.site = self.val(vm, h.site)?;
                match &mut h.op {
                    HelperOp::Map(f) | HelperOp::Filter(f) => *f = self.val(vm, *f)?,
                    HelperOp::FlatMap(f, inner) => {
                        *f = self.val(vm, *f)?;
                        if let Some((a, b)) = inner {
                            *a = self.val(vm, *a)?;
                            *b = self.val(vm, *b)?;
                        }
                    }
                    #[cfg(feature = "labels")]
                    HelperOp::Label(_) | HelperOp::ArrayLike(_) => {}
                    HelperOp::Wrap | HelperOp::Take(_) | HelperOp::Drop(_) => {}
                }
            }
            Kind::Url(u) => u.params = self.obj(vm, u.params)?,
            Kind::SearchParams(p) => {
                if let Some(u) = p.url {
                    p.url = Some(self.obj(vm, u)?);
                }
            }
            Kind::Cross(_) => return Err(unsupported(vm, "a crossing to the host")),
            Kind::AsyncGenerator(a) => {
                self.gen_state(vm, &mut a.state)?;
                let copy_queue = match a.shared {
                    Some(g) => {
                        let other = self.obj(vm, g)?;
                        a.shared = Some(other);
                        other != g
                    }
                    None => true,
                };
                for r in a.queue.iter_mut() {
                    if copy_queue {
                        r.ticket = self.obj(vm, r.ticket)?;
                    }
                    r.value = self.val(vm, r.value)?;
                    r.promise = self.obj(vm, r.promise)?;
                }
            }
            Kind::AsyncFromSync { sync, next } => {
                *sync = self.obj(vm, *sync)?;
                *next = self.slot(vm, *next)?;
            }
            Kind::Accessor(a) => {
                a.get = self.slot(vm, a.get)?;
                a.set = self.slot(vm, a.set)?;
            }
            Kind::Continuation(c) => return self.cont(vm, copy, c),
            Kind::HandlerSpec(s) => self.handler_spec(vm, s)?,
            Kind::Handler(h) => self.handler(vm, h)?,
            Kind::HandlerEnv(e) => self.handler_env(vm, e)?,
            Kind::DelimitedScheduler(d) => self.delimited_scheduler(vm, d)?,
            Kind::Abort(v) => *v = self.val(vm, *v)?,
            Kind::ResourceGuard(g) => {
                g.on_fork = self.val(vm, g.on_fork)?;
                g.on_suspend = self.val(vm, g.on_suspend)?;
                g.on_abort = self.val(vm, g.on_abort)?;
            }
        }
        Ok(None)
    }

    fn handler_spec(&mut self, vm: &mut Vm, s: &mut HandlerSpec) -> Result<(), Value> {
        for (_, f) in s.clauses.iter_mut() {
            *f = self.val(vm, *f)?;
        }
        s.wildcard = self.val(vm, s.wildcard)?;
        s.ret = self.val(vm, s.ret)?;
        s.throw = self.val(vm, s.throw)?;
        Ok(())
    }

    fn handler(&mut self, vm: &mut Vm, h: &mut HandlerData) -> Result<(), Value> {
        h.spec = self.obj(vm, h.spec)?;
        h.world = self.world(vm, h.world);
        h.parent = self.world(vm, h.parent);
        if let Some(d) = h.saved_delimited {
            h.saved_delimited = Some(self.obj(vm, d)?);
        }
        if let Some(p) = h.async_settling {
            h.async_settling = Some(self.obj(vm, p)?);
        }
        if let Some(id) = h.work {
            self.own.insert(id);
            h.work = Some(self.obj(vm, id)?);
        }
        if let Some(id) = h.aliases {
            self.own.insert(id);
            let aliases = self.obj(vm, id)?;
            self.bindings.insert(aliases);
            h.aliases = Some(aliases);
        }
        if h.world == self.root && self.shallow {
            h.flags |= H_OPS_OFF;
        }
        Ok(())
    }

    fn parked(
        &mut self,
        vm: &mut Vm,
        asyncs: &[(u32, Id)],
        made: &mut Vec<(u32, Id)>,
    ) -> Result<(), Value> {
        for &(cid, promise) in asyncs {
            if !self.coroutines_map.contains_key(&cid) {
                let p = self.obj(vm, promise)?;
                let nc = vm.new_coroutine(Some(p));
                self.coroutines.push(nc);
                self.coroutines_map.insert(cid, nc);
                made.push((nc, p));
            }
        }
        Ok(())
    }

    fn handler_env(&mut self, vm: &mut Vm, e: &mut HandlerEnv) -> Result<(), Value> {
        use crate::effects::work::Pending;
        e.handler = self.obj(vm, e.handler)?;
        e.world = self.world(vm, e.world);
        if let Some(p) = e.parent {
            e.parent = Some(self.obj(vm, p)?);
        }
        match e.pending.as_deref_mut() {
            Some(Pending::Waiting(r)) => self.reaction(vm, r)?,
            Some(Pending::Ready(d, _, j)) => {
                if let Some(id) = d {
                    *id = self.obj(vm, *id)?;
                }
                self.job(vm, j)?;
            }
            Some(Pending::Task(d, t)) => {
                self.own.insert(*d);
                self.own.insert(*t);
                *d = self.obj(vm, *d)?;
                *t = self.obj(vm, *t)?;
            }
            None => {}
        }
        if let Some(s) = e.parked.as_deref_mut() {
            self.saved(vm, s, Layout::Park, &[], None)?;
        }
        Ok(())
    }

    fn delimited_scheduler(
        &mut self,
        vm: &mut Vm,
        d: &mut DelimitedScheduler,
    ) -> Result<(), Value> {
        for j in d.queue.iter_mut() {
            self.job(vm, j)?;
        }
        if let Some(p) = d.prev {
            d.prev = Some(self.obj(vm, p)?);
        }
        Ok(())
    }

    /// Fills every copy allocated so far, then arms the copied continuations' trails.
    fn finish(&mut self, vm: &mut Vm) -> Result<(), Value> {
        loop {
            if let Some((n, mut image)) = self.work.pop() {
                self.relocate(vm, Some(n), &mut image)?;
                fill_copy(vm, n, image);
                continue;
            }
            if let Some((n, s)) = self.cell_work.pop() {
                let s = self.slot(vm, s)?;
                vm.cells[n as usize] = s;
                continue;
            }
            break;
        }
        // A nested binding must accept the handle delivered by an enclosing
        // marker as well as the one kept in shared guest data. Even a shared
        // shot copies promise state. Wait for the complete relocation map so
        // we never copy a handle solely because it was a key.
        for &id in &self.bindings {
            if let Kind::Map(m) = &mut vm.heap[id as usize].kind {
                let extra: Vec<_> = m
                    .iter()
                    .filter_map(|(key, value)| self.objs.get(&key.as_obj()?).map(|&k| (k, value)))
                    .collect();
                let before = m.live;
                for (key, value) in extra {
                    m.set(MapKey::Obj(key), Value::Obj(key), value);
                }
                self.payload += (m.live - before) as u64 * crate::heap::ENTRY_BYTES;
            }
        }
        admit_objects(vm, self.tail_objects)?;
        vm.charge_heap(self.payload);
        for k in std::mem::take(&mut self.arm) {
            vm.arm_trail(k);
        }
        Ok(())
    }

    /// A failed copy leaves nothing the program can see: its copies are garbage (their trails never armed), its
    /// coroutines freed.
    fn abandon(&mut self, vm: &mut Vm) {
        for c in std::mem::take(&mut self.coroutines) {
            vm.free_coroutine(c);
        }
    }
}

/// Fills copy `n`, which nothing could see yet, with `image` relocated, past the barrier.
///
/// - `contained` is set: the copy may sit in any container of its world, so the cycle walk (#209) never skips it.
/// - `visit` is cleared: a resume from inside a `toJSON` callback must not copy the live walk's stamp.
/// - A weak table is registered with the collector, so marking scans it and the weak sweep sweeps it (#155).
/// - A host-function wrapper's table slot counts the copy, so sweeping one copy never reclaims a slot another still
///   calls (`HostCtx::local_fn`).
fn fill_copy(vm: &mut Vm, n: Id, mut image: Obj) {
    image.contained = true;
    image.visit = 0;
    let weak = matches!(image.kind, Kind::WeakMap(_) | Kind::WeakSet(_));
    if let Kind::Native { f, data, .. } = &image.kind
        && std::ptr::fn_addr_eq(*f, crate::host::host_native as crate::vm::NativeFn)
        && data.is_num()
        && data.f() >= 0.0
        && let Some(entry) = vm.host.functions.get_mut(data.f() as usize)
        && entry.reclaimable
    {
        entry.copies += 1;
    }
    *vm.heap.raw_mut(n as usize) = image;
    if weak {
        vm.gc_new_weak(n);
    }
}

/// Reads what a copy of continuation `k` starts from: its frames, handler, worlds, options, shot counter, guards and
/// async/scheduler context.
struct Source {
    saved: Box<SavedFrame>,
    handler: HandlerData,
    world: u32,
    worlds: Box<[u32]>,
    active: u32,
    op: Atom,
    flags: u8,
    shot_state: Id,
    asyncs: Vec<(u32, Id)>,
    guards: Vec<(Id, u32)>,
    saved_delimited: Option<Id>,
    async_settling: Option<Id>,
}

/// Include the handler and other objects the caller must create after
/// relocation. Never publish new trails or advance shot state on failure.
fn admit_objects(vm: &mut Vm, count: usize) -> Result<(), Value> {
    if vm
        .heap
        .len()
        .saturating_sub(vm.gc.free_len())
        .saturating_add(count)
        > vm.gc.max_objects as usize
    {
        vm.object_limit();
    }
    if vm.fatal.is_some() {
        Err(Value::Undef)
    } else {
        Ok(())
    }
}

fn source(vm: &mut Vm, k: Id) -> Result<Option<Source>, Value> {
    if vm.heap_meter.is_some()
        && let Kind::Continuation(c) = &vm.heap[k as usize].kind
        && !vm.heap_admit(crate::heap::cont_own_bytes(c))
    {
        return Err(Value::Undef);
    }
    Ok(source_image(vm, k))
}

fn source_image(vm: &Vm, k: Id) -> Option<Source> {
    let Kind::Continuation(c) = &vm.heap[k as usize].kind else {
        return None;
    };
    let handler = match &vm.heap[c.handler as usize].kind {
        Kind::Handler(h) => (**h).clone(),
        _ => HandlerData::default(),
    };
    Some(Source {
        saved: c.saved.clone()?,
        handler,
        world: c.world,
        worlds: c.worlds.clone(),
        active: c.active,
        op: c.op,
        flags: c.flags,
        shot_state: c.shot_state,
        asyncs: c.asyncs.clone(),
        guards: c.guards.clone(),
        saved_delimited: c.saved_delimited,
        async_settling: c.async_settling,
    })
}

/// A copy of a continuation: its frames, the handler for its marker, its root world, the world the performing code
/// ran in, the coroutine records made for its async frames, its relocated guards, and its relocated delimited
/// scheduler / async promises.
type Copy = (
    Box<SavedFrame>,
    HandlerData,
    u32,
    u32,
    Vec<(u32, Id)>,
    Vec<(Id, u32)>,
    Option<Id>,
    Option<Id>,
);

/// Copies continuation `k` into a fresh world under the running one: its frames, its handler (as a shallow one, its op
/// clauses off, if `shallow`) and the world the performing code ran in, each the copy's.
fn copy(
    vm: &mut Vm,
    k: Id,
    src: Source,
    shallow: bool,
    sub_outer: Option<(Id, Id)>,
    tail_objects: usize,
) -> Result<Copy, Value> {
    admit_objects(vm, tail_objects)?;
    let mut c = Cloner::new(vm, Some(k), src.worlds, src.flags & ISOLATE != 0, src.world);
    c.tail_objects = tail_objects;
    c.shallow = shallow;
    if vm.heap_meter.is_some()
        && let Kind::Continuation(cont) = &vm.heap[k as usize].kind
    {
        c.staged = crate::heap::cont_own_bytes(cont)
            .saturating_add(crate::heap::OBJECT_BYTES.saturating_mul(tail_objects as u64));
        if !vm.heap_admit(c.staged) {
            return Err(Value::Undef);
        }
    }
    let root = c.root;
    if let Some((orig_outer, shot_outer)) = sub_outer {
        c.objs.insert(orig_outer, shot_outer);
    }
    let mut saved = src.saved;
    let mut h = src.handler;
    let mut made = Vec::new();
    let mut guards = src.guards;
    let r = (|| {
        c.saved(vm, &mut saved, Layout::Park, &src.asyncs, Some(&mut made))?;
        c.parked(vm, &src.asyncs, &mut made)?;
        c.handler(vm, &mut h)?;
        for (g, owner) in guards.iter_mut() {
            *g = c.obj(vm, *g)?;
            *owner = c.world(vm, *owner);
        }
        let branch_delimited = match src.saved_delimited {
            Some(d) => Some(c.obj(vm, d)?),
            None => None,
        };
        let branch_settling = match src.async_settling {
            Some(p) => Some(c.obj(vm, p)?),
            None => None,
        };
        let active = c.world(vm, src.active);
        c.finish(vm)?;
        let mut bindings: Vec<_> = c
            .objs
            .iter()
            .filter_map(|(&old, &new)| {
                (c.in_set(vm.obj_world(old))
                    && matches!(
                        &vm.heap[new as usize].kind,
                        Kind::Promise(_) | Kind::Resolvers { .. }
                    ))
                .then_some((old, new))
            })
            .collect();
        if !bindings.is_empty() {
            bindings.sort_unstable();
            let aliases = if let Some(id) = h.aliases {
                id
            } else {
                admit_objects(vm, tail_objects + 1)?;
                let id = vm.alloc(Obj::new(None, Kind::Map(Box::default())));
                vm.tag_obj(id, root);
                h.aliases = Some(id);
                id
            };
            vm.charge_heap(bindings.len() as u64 * crate::heap::ENTRY_BYTES);
            if let Kind::Map(m) = &mut vm.heap[aliases as usize].kind {
                for (old, new) in bindings {
                    m.set(MapKey::Obj(old), Value::Obj(old), Value::Obj(new));
                }
            }
            for &id in c.objs.values() {
                if matches!(&vm.heap[id as usize].kind,Kind::Handler(marker) if marker.world == root)
                    && let Kind::Handler(marker) = &mut vm.heap[id as usize].kind
                {
                    marker.aliases = Some(aliases);
                }
            }
        }
        Ok((active, branch_delimited, branch_settling))
    })();
    let (active, branch_delimited, branch_settling) = match r {
        Ok(res) => res,
        Err(e) => {
            c.abandon(vm);
            return Err(e);
        }
    };
    h.world = root;
    h.parent = vm.heap.world;
    if shallow {
        h.flags |= H_OPS_OFF;
    }
    Ok((
        saved,
        h,
        root,
        active,
        made,
        guards,
        branch_delimited,
        branch_settling,
    ))
}

/// A multi-shot resume's copy of continuation `k`: its frames, the handler for its marker, the world to run in,
/// its branch-local guards paired with their owning worlds, and its branch-local delimited scheduler.
pub(crate) type Shot = (Box<SavedFrame>, Id, u32, Vec<(Id, u32)>, Option<Id>);

pub(crate) fn shot(vm: &mut Vm, k: Id, shallow: bool) -> Result<Shot, Value> {
    let Some(src) = source(vm, k)? else {
        return Err(vm.type_error("The continuation has no frames to resume."));
    };
    let prev_delimited = vm.delimited;
    let shot_state = src.shot_state;
    let chained = src.flags & ASYNC_CHAINED != 0 && src.async_settling.is_some();
    let sub_outer = if let Some(p) = src.async_settling
        && src.handler.flags & crate::effects::H_DELIVERED == 0
    {
        admit_objects(vm, 2)?;
        Some((p, vm.new_promise()))
    } else {
        None
    };
    let (saved, mut h, root, active, _, guards, branch_delimited, _) =
        copy(vm, k, src, shallow, sub_outer, 1)?;
    if let Kind::Continuation(c) = &mut vm.heap[k as usize].kind {
        c.used += 1;
    }
    crate::effects::inc_shot_state(vm, shot_state);
    h.saved_delimited = prev_delimited;
    h.flags &= !(H_FROM_ASYNC_WAKE | H_CHAINED);
    if chained {
        h.flags |= H_CHAINED;
    }
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
    vm.tag_obj(hid, root);
    Ok((saved, hid, active, guards, branch_delimited))
}

/// An abort's copy of continuation `k` (multi-shot, or captured in an async job): its frames, the active world to
/// unwind in, the branch's guards, and the branch's delimited scheduler.
pub(crate) type AbortCopy = (Box<SavedFrame>, HandlerData, Vec<Id>, Option<Id>);

pub(crate) fn abort_copy(vm: &mut Vm, k: Id) -> Result<AbortCopy, Value> {
    let Some(src) = source(vm, k)? else {
        return Err(vm.type_error("The continuation has no frames to abort."));
    };
    // Captured in an async job, the frames' promise chain runs on to the handler's answer, which the clause settles.
    // The branch gets an answer of its own that nobody reads, so a `finally` that awaits (or throws) later cannot
    // settle the live one with the abort.
    let abandoned = match src.async_settling {
        Some(answer) if src.flags & ASYNC_CHAINED != 0 => {
            admit_objects(vm, 1)?;
            Some((answer, vm.new_promise()))
        }
        _ => None,
    };
    let (saved, h, _, _, _, guards, branch_delimited, _) = copy(vm, k, src, false, abandoned, 0)?;
    let gids = guards.into_iter().map(|(g, _)| g).collect();
    Ok((saved, h, gids, branch_delimited))
}

/// `k.clone()`: a new continuation over a copy of `k`'s worlds, as captured, sharing `k`'s `shot_state`.
pub(crate) fn template(vm: &mut Vm, k: Id) -> Result<Id, Value> {
    let Some(src) = source(vm, k)? else {
        return Err(vm.type_error("The continuation has no frames to clone."));
    };
    let (op, flags, shot_state) = (src.op, src.flags, src.shot_state);
    let (saved, h, root, active, asyncs, guards, saved_delimited, async_settling) =
        copy(vm, k, src, false, None, 2)?;
    let hid = vm.alloc(Obj::new(None, Kind::Handler(Box::new(h))));
    vm.tag_obj(hid, root);
    let worlds = vm.worlds_mut().subtree(root);
    vm.note_live_worlds(&worlds);
    let one_shot = flags & crate::effects::ONE_SHOT != 0;
    let proto = vm.realm.std.continuation;
    let cont = Cont {
        saved: Some(saved),
        handler: hid,
        world: root,
        worlds: worlds.clone(),
        active,
        op,
        used: 0,
        flags: flags & !crate::effects::ABORTED,
        trail: (!one_shot).then(Default::default),
        shot_state,
        asyncs,
        guards,
        saved_delimited,
        async_settling,
    };
    vm.charge_heap(crate::heap::cont_bytes(&cont));
    let n = vm.alloc(Obj::new(Some(proto), Kind::Continuation(Box::new(cont))));
    vm.own_coroutines(n);
    vm.arm_trail(n);
    Ok(n)
}

/// Host data was imported into a world separate from both the driver’s callers
/// and the guest. Use the ordinary graph copier so aliases and backing stores
/// survive, with a new copy for each isolated subscriber.
pub(crate) fn delivery(vm: &mut Vm, target: Id, value: Value) -> Result<Value, Value> {
    let Some(id) = value.as_obj() else {
        return Ok(value);
    };
    let source = vm.obj_world(id);
    if source == 0 {
        return Ok(value);
    }
    let world = vm.obj_world(target);
    let parent = std::mem::replace(&mut vm.heap.world, world);
    let mut c = Cloner::new(vm, None, Box::new([source]), true, source);
    vm.heap.world = parent;
    let result = c.val(vm, value).and_then(|v| c.finish(vm).map(|_| v));
    if result.is_err() {
        c.abandon(vm);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Limits, host::RunHost, strings::Strings};

    #[test]
    fn one_memo_covers_slots_hooks_accessors_cells_and_cycles() {
        let mut vm = Vm::new(RunHost::bare(), Limits::default(), Strings::fresh());
        assert!(vm.heap.is_base(0));
        let root = vm.alloc(Obj::new(None, Kind::Ordinary));
        let root_cell = vm.new_cell() as u32;
        let source = vm.alloc_world(0);
        vm.heap.world = source;
        let shared = vm.alloc(Obj::new(None, Kind::SharedCell(Value::Num(1.))));
        let local = vm.alloc(Obj::new(Some(0), Kind::Ordinary));
        let local_cell = vm.new_cell() as u32;
        vm.cells[local_cell as usize] = Slot::pack(Value::Obj(local));
        let token = Value::Token(0xffff_0000_0000 | u64::from(local));
        let hooks = vm.alloc(Obj::new(
            None,
            Kind::HostItems(Box::new([Value::Obj(local), Value::Obj(root), token])),
        ));
        let pair = vm.alloc(Obj::new(
            Some(local),
            Kind::Accessor(AccessorSlots {
                get: Slot::pack(Value::Obj(hooks)),
                set: Slot::pack(Value::Obj(local)),
            }),
        ));
        let preserved = [
            Slot::pack(token),
            Slot::UNINIT,
            Slot::num(-0.),
            Slot(u64::from(local)),
        ];
        let mut slots = vec![Slot::pack(Value::Obj(pair)), Slot::pack(Value::Obj(shared))];
        slots.extend(preserved);
        vm.heap[local as usize].kind = Kind::Array(slots);
        vm.heap[local as usize].visit = 77;
        vm.heap.world = 0;
        let mut c = Cloner::new(&mut vm, None, Box::new([source]), true, source);
        assert!(c.slot(&mut vm, Slot::TOMBSTONE).unwrap().is_tombstone());
        let cell = c.cell(&mut vm, local_cell).unwrap();
        assert_ne!(cell, local_cell);
        assert_eq!(c.cell(&mut vm, root_cell).unwrap(), root_cell);
        let copy = c.obj(&mut vm, local).unwrap();
        c.finish(&mut vm).unwrap();
        assert_ne!(copy, local);
        assert_eq!(vm.obj_world(copy), c.root);
        assert_eq!(vm.cell_world(cell), c.root);
        assert_eq!(vm.cells[cell as usize].obj(), Some(copy));
        assert_eq!(vm.cells[local_cell as usize].obj(), Some(local));
        let o = &vm.heap[copy as usize];
        assert_eq!(o.proto(), Some(0));
        assert!(o.contained);
        assert_eq!(o.visit, 0);
        let Kind::Array(slots) = &o.kind else {
            unreachable!()
        };
        assert_eq!(slots[1].obj(), Some(shared));
        for (after, before) in slots[2..].iter().zip(preserved) {
            assert_eq!(after.0, before.0);
        }
        let a = slots[0].obj().unwrap();
        assert_ne!(a, pair);
        assert_eq!(vm.heap[a as usize].proto(), Some(copy));
        let Kind::Accessor(a) = &vm.heap[a as usize].kind else {
            unreachable!()
        };
        assert_eq!(a.set.obj(), Some(copy));
        let h = a.get.obj().unwrap();
        assert_ne!(h, hooks);
        let Kind::HostItems(fields) = &vm.heap[h as usize].kind else {
            unreachable!()
        };
        assert_eq!(fields[0].as_obj(), Some(copy));
        assert_eq!(fields[1].as_obj(), Some(root));
        assert_eq!(Slot::pack(fields[2]).0, Slot::pack(token).0);
    }

    #[cfg(feature = "labels")]
    #[test]
    fn labeled_payloads_and_derivation_inputs_use_the_same_memo() {
        for n in [2, 3] {
            let mut vm = Vm::new(RunHost::bare(), Limits::default(), Strings::fresh());
            let source = vm.alloc_world(0);
            vm.heap.world = source;
            let obj = vm.alloc(Obj::new(None, Kind::Ordinary));
            let value = Value::Obj(obj);
            let label = vm.alloc(Obj::new(None, Kind::Labeled { value, set: 1 }));
            let derived = vm.alloc(Obj::new(
                None,
                Kind::LabeledFrom(Box::new(LabeledFrom {
                    value,
                    set: 2,
                    op: "toString".into(),
                    inputs: FromInputs::of((0..n).map(|_| (value, 1))),
                })),
            ));
            vm.heap.world = 0;
            let mut c = Cloner::new(&mut vm, None, Box::new([source]), true, source);
            let Value::Lbl(l) = c.val(&mut vm, Value::Lbl(label)).unwrap() else {
                unreachable!()
            };
            let Value::Lbl(d) = c
                .slot(&mut vm, Slot::pack(Value::Lbl(derived)))
                .unwrap()
                .get()
            else {
                unreachable!()
            };
            c.finish(&mut vm).unwrap();
            assert_ne!(l, label);
            assert_ne!(d, derived);
            let Kind::Labeled { value, set: 1 } = vm.heap[l as usize].kind else {
                unreachable!()
            };
            let copy = value.as_obj().unwrap();
            assert_ne!(copy, obj);
            let Kind::LabeledFrom(f) = &vm.heap[d as usize].kind else {
                unreachable!()
            };
            assert_eq!(f.value.as_obj(), Some(copy));
            assert_eq!(f.inputs.len(), n);
            assert!(
                f.inputs
                    .iter()
                    .all(|(v, s)| v.as_obj() == Some(copy) && *s == 1)
            );
            assert_eq!(f.set, 2);
        }
    }

    #[test]
    fn copy_refusal_midway_never_arms_a_partial_trail() {
        for headroom in [2, 3, 4] {
            let mut vm = Vm::new(RunHost::bare(), Limits::default(), Strings::fresh());
            let world = vm.alloc_world(0);
            vm.heap.world = world;
            let a = vm.alloc(Obj::new(None, Kind::Ordinary));
            let b = vm.alloc(Obj::new(None, Kind::Ordinary));
            let root = vm.alloc(Obj::new(
                None,
                Kind::Array(vec![Slot::pack(Value::Obj(a)), Slot::pack(Value::Obj(b))]),
            ));
            vm.heap.world = 0;
            let k = crate::worlds::tests::cover(&mut vm, world);
            vm.push(Value::Obj(k));
            vm.push(Value::Obj(root));
            let n = vm.heap.len();
            vm.gc.max_objects = (n + headroom) as u32;
            let mut c = Cloner::new(&mut vm, Some(k), Box::new([world]), true, world);
            let copy = c.obj(&mut vm, root).unwrap();
            let result = c.finish(&mut vm);
            assert_eq!(result.is_ok(), headroom >= 3);
            if result.is_err() {
                c.abandon(&mut vm);
                assert!(matches!(
                    vm.fatal,
                    Some((crate::DiagnosticKind::ObjectLimitExceeded, _))
                ));
                assert_eq!(vm.heap.len(), n + headroom);
                assert!(matches!(vm.heap[copy as usize].kind, Kind::Ordinary));
            } else {
                assert_eq!(vm.heap.len(), n + 3);
            }
            assert_eq!(vm.worlds_mut().armed, 1);
            assert_eq!(vm.worlds_mut().cover[&world], vec![k]);
            let Kind::Array(v) = &vm.heap[root as usize].kind else {
                panic!()
            };
            assert_eq!((v[0].obj(), v[1].obj()), (Some(a), Some(b)));
        }
    }

    #[test]
    fn cumulative_copy_admission_counts_distinct_storage_once() {
        const N: usize = 1024 * 1024;
        for room in [2 * N - 1, 2 * N, 2 * N + 1] {
            let mut vm = Vm::new(RunHost::bare(), Limits::default(), Strings::fresh());
            vm.setup();
            vm.snapshot_base = crate::snapshot::Base::of(&vm);
            let w = vm.alloc_world(0);
            vm.heap.world = w;
            let a = vm.alloc(Obj::new(None, Kind::Storage(vec![1; N])));
            let b = vm.alloc(Obj::new(None, Kind::Storage(vec![2; N])));
            vm.heap.world = 0;
            vm.push(Value::Obj(a));
            vm.push(Value::Obj(b));
            let live = crate::heap::measure(&vm);
            vm.limits.max_heap_bytes = Some(live + room as u64);
            vm.start_heap_meter(true, false);
            let mut c = Cloner::new(&mut vm, None, Box::new([w]), true, w);
            let first = c.obj(&mut vm, a).unwrap();
            assert_eq!(c.obj(&mut vm, a).unwrap(), first);
            let second = c.obj(&mut vm, b);
            assert_eq!(second.is_ok(), room >= 2 * N);
            if second.is_ok() {
                c.finish(&mut vm).unwrap();
                assert!(matches!(&vm.heap[first as usize].kind, Kind::Storage(v) if v.len() == N));
            } else {
                assert_eq!(c.objs.len(), 1);
                assert!(matches!(
                    vm.fatal,
                    Some((crate::DiagnosticKind::MemoryLimitExceeded, _))
                ));
                c.abandon(&mut vm);
            }
        }
    }
}
