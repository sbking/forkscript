//! Allocation worlds and trails for algebraic effects' multi-shot continuations (see `effects.rs`).
//!
//! - Every `Effect.handle` (and every multi-shot resume) runs its body in a fresh world whose parent is the world it was
//!   entered from; world 0 is the run's root. Objects and closure cells made while a world is active are tagged with
//!   it, in side tables parallel to the heap and the cells (`Worlds::obj`, `Worlds::cell`): an object made in world 0
//!   has no entry, so a run that never enters a handler keeps no table at all, and allocation tests one field.
//! - A continuation captures its body's frames without copying anything (`Vm::park_range`), and records the worlds of
//!   its subtree at that moment (`Cont::worlds`). A multi-shot one arms a trail over them: from then on, the first
//!   write to each object or cell tagged with one of those worlds saves its prior state (its before-image) in the
//!   continuation's trail. The barrier is the collector's: one byte (`Heap::barrier`) holds both switches, so a write
//!   with neither on tests one flag. What the continuation sees of its worlds is the live heap overlaid with its
//!   trail, which is the heap as it was captured; each multi-shot resume copies that view into fresh worlds
//!   (`relocate.rs`), and a one-shot continuation, which no trail arms, runs in place. Under `isolate: false` the
//!   trail keeps only control state (`is_control`), which each shot copies while sharing the rest.
//! - Arming is explicit (`Trail::armed`): a continuation copied by a fork that then failed was never armed, and
//!   disarming it changes nothing. A trail is disarmed when its continuation is freed, and the objects it keeps
//!   images of live while it does, so their ids are not reused under it. What its images hold counts toward the heap
//!   limit (`Worlds::debt`, `heap.rs`). A world is reclaimed once nothing tags it, no live handler or continuation
//!   names it and no live world descends from it (`Vm::reclaim_worlds`, as marking ends), so a long search does not
//!   grow the tables without bound.

use rustc_hash::FxHashMap;

use crate::collector::{Heap, TRAILING};
use crate::effects::ISOLATE;
use crate::object::Kind;
use crate::value::{Id, Slot, Value};
use crate::vm::Vm;

/// A world id no world has (a reclaimed one's parent).
pub(crate) const FREE_WORLD: u32 = u32::MAX;

#[derive(Default)]
pub struct Worlds {
    /// The world of each object, by id; past the end, or 0, the root.
    pub(crate) obj: Vec<u32>,
    /// The world of each closure cell, by index.
    pub(crate) cell: Vec<u32>,
    /// Each world's parent, by id; `FREE_WORLD` for a reclaimed id. World 0 is its own parent.
    pub(crate) parent: Vec<u32>,
    /// Each world's children.
    pub(crate) kids: Vec<Vec<u32>>,
    /// Reclaimed ids, reused first.
    pub(crate) free: Vec<u32>,
    /// The continuations whose armed trails cover each world.
    pub(crate) cover: FxHashMap<u32, Vec<Id>>,
    /// How many trails are armed; the barrier's `TRAILING` switch is on while any is.
    pub(crate) armed: u32,
    /// The size of the before-images trails took since the heap meter last looked (see `heap.rs`).
    pub(crate) debt: u64,
}

impl Worlds {
    pub fn new() -> Worlds {
        Worlds {
            parent: vec![0],
            kids: vec![Vec::new()],
            ..Worlds::default()
        }
    }

    /// A fresh world under `parent`.
    pub(crate) fn alloc(&mut self, parent: u32) -> u32 {
        let w = match self.free.pop() {
            Some(w) => w,
            None => {
                self.parent.push(FREE_WORLD);
                self.kids.push(Vec::new());
                (self.parent.len() - 1) as u32
            }
        };
        self.parent[w as usize] = parent;
        self.kids[w as usize].clear();
        if let Some(k) = self.kids.get_mut(parent as usize) {
            k.push(w);
        }
        w
    }

    pub(crate) fn parent_of(&self, w: u32) -> u32 {
        self.parent.get(w as usize).copied().unwrap_or(0)
    }

    /// Whether `w` is `root` or below it.
    pub(crate) fn within(&self, mut w: u32, root: u32) -> bool {
        let mut steps = 0;
        while w != 0 && steps < self.parent.len() {
            if w == root {
                return true;
            }
            w = self.parent_of(w);
            if w == FREE_WORLD {
                return false;
            }
            steps += 1;
        }
        root == 0
    }

    /// `w` and every world below it, ascending.
    pub(crate) fn subtree(&self, w: u32) -> Box<[u32]> {
        let mut out = vec![w];
        let mut i = 0;
        while i < out.len() {
            if let Some(k) = self.kids.get(out[i] as usize) {
                out.extend_from_slice(k);
            }
            i += 1;
        }
        out.sort_unstable();
        out.dedup();
        out.into_boxed_slice()
    }

    /// Moves `w` (with its subtree) under `parent`, unless that would make it its own ancestor.
    pub(crate) fn reparent(&mut self, w: u32, parent: u32) {
        if w == 0 || self.parent_of(w) == parent || self.within(parent, w) {
            return;
        }
        let old = self.parent_of(w);
        if let Some(k) = self.kids.get_mut(old as usize) {
            k.retain(|c| *c != w);
        }
        self.parent[w as usize] = parent;
        if let Some(k) = self.kids.get_mut(parent as usize) {
            k.push(w);
        }
    }

    pub(crate) fn obj_world(&self, id: Id) -> u32 {
        self.obj.get(id as usize).copied().unwrap_or(0)
    }

    pub(crate) fn cell_world(&self, c: u32) -> u32 {
        self.cell.get(c as usize).copied().unwrap_or(0)
    }

    pub(crate) fn set_obj(&mut self, id: Id, w: u32) {
        let i = id as usize;
        if self.obj.len() <= i {
            if w == 0 {
                return;
            }
            self.obj.resize(i + 1, 0);
        }
        self.obj[i] = w;
    }

    pub(crate) fn set_cell(&mut self, c: u32, w: u32) {
        let i = c as usize;
        if self.cell.len() <= i {
            if w == 0 {
                return;
            }
            self.cell.resize(i + 1, 0);
        }
        self.cell[i] = w;
    }
}

/// Whether object `o` is control state, which every shot copies even under `isolate: false`: a handler, a promise,
/// its resolving functions and their state, a combinator's.
pub(crate) fn is_control(heap: &Heap, o: &crate::object::Obj) -> bool {
    match &o.kind {
        Kind::Handler(_) | Kind::Promise(_) | Kind::Resolvers { .. } | Kind::Combinator(_) => true,
        Kind::Native {
            data: Value::Obj(d),
            ..
        } => matches!(
            heap.get(*d as usize).map(|o| &o.kind),
            Some(Kind::Resolvers { .. } | Kind::Combinator(_))
        ),
        _ => false,
    }
}

impl Heap {
    /// The trail's half of the write barrier: before object `i` is first written, each armed continuation whose worlds
    /// include its world keeps its before-image (only control state's, for one that shares its worlds' objects).
    #[cold]
    #[inline(never)]
    pub(crate) fn trail_obj(&mut self, i: usize) {
        let Some(w) = self.worlds.as_deref() else {
            return;
        };
        let world = w.obj_world(i as Id);
        if world == 0 {
            return;
        }
        let Some(ks) = w.cover.get(&world) else {
            return;
        };
        let ks = ks.clone();
        let mut control = None;
        for k in ks {
            if k as usize == i || k as usize >= self.len() {
                continue;
            }
            let (wants, isolate) = match &self[k as usize].kind {
                Kind::Continuation(c) => (
                    c.trail
                        .as_ref()
                        .is_some_and(|t| t.armed && !t.objs.contains_key(&(i as Id))),
                    c.flags & ISOLATE != 0,
                ),
                _ => (false, false),
            };
            if !wants || (!isolate && !*control.get_or_insert_with(|| is_control(self, &self[i]))) {
                continue;
            }
            let image = self[i].clone();
            let bytes = crate::heap::image_bytes(&image);
            if let Kind::Continuation(c) = &mut self.raw_mut(k as usize).kind
                && let Some(t) = &mut c.trail
            {
                t.objs.insert(i as Id, image);
            }
            if let Some(w) = self.worlds.as_deref_mut() {
                w.debt = w.debt.saturating_add(bytes);
            }
        }
    }

    /// The trail's barrier for a write to closure cell `c`, whose value is `old` until then. A continuation that shares
    /// its worlds' cells keeps none.
    #[cold]
    #[inline(never)]
    pub(crate) fn trail_cell(&mut self, c: usize, old: Slot) {
        let Some(w) = self.worlds.as_deref() else {
            return;
        };
        let world = w.cell_world(c as u32);
        if world == 0 {
            return;
        }
        let Some(ks) = w.cover.get(&world) else {
            return;
        };
        let ks = ks.clone();
        let mut kept = 0;
        for k in ks {
            if k as usize >= self.len() {
                continue;
            }
            if let Kind::Continuation(cont) = &mut self.raw_mut(k as usize).kind
                && cont.flags & ISOLATE != 0
                && let Some(t) = &mut cont.trail
                && t.armed
                && !t.cells.contains_key(&(c as u32))
            {
                t.cells.insert(c as u32, old);
                kept += 1;
            }
        }
        if let Some(w) = self.worlds.as_deref_mut() {
            w.debt = w.debt.saturating_add(kept * crate::heap::ELEMENT_BYTES);
        }
    }

    /// The sweep freed object `i`: it has no world any more, and a continuation freed with it no trail.
    pub(crate) fn forget_world_obj(&mut self, i: usize) {
        self.disarm(i as Id);
        if let Some(w) = self.worlds.as_deref_mut()
            && let Some(t) = w.obj.get_mut(i)
        {
            *t = 0;
        }
    }

    /// Arms continuation `k`'s trail over its worlds, unless it has none or is armed already.
    pub(crate) fn arm(&mut self, k: Id) {
        let worlds = match &self[k as usize].kind {
            Kind::Continuation(c) if c.trail.as_ref().is_some_and(|t| !t.armed) => c.worlds.clone(),
            _ => return,
        };
        let Some(w) = self.worlds.as_deref_mut() else {
            return;
        };
        for world in worlds.iter() {
            w.cover.entry(*world).or_default().push(k);
        }
        w.armed += 1;
        self.barrier |= TRAILING;
        if let Kind::Continuation(c) = &mut self.raw_mut(k as usize).kind
            && let Some(t) = &mut c.trail
        {
            t.armed = true;
        }
    }

    /// Disarms continuation `k`'s trail, if it is armed; the barrier's switch goes off with the last one. A trail that
    /// never was armed (a copy a failed fork left) changes nothing.
    pub(crate) fn disarm(&mut self, k: Id) {
        let worlds = match self.get(k as usize).map(|o| &o.kind) {
            Some(Kind::Continuation(c)) if c.trail.as_ref().is_some_and(|t| t.armed) => {
                c.worlds.clone()
            }
            _ => return,
        };
        if let Kind::Continuation(c) = &mut self.raw_mut(k as usize).kind
            && let Some(t) = &mut c.trail
        {
            t.armed = false;
        }
        let Some(w) = self.worlds.as_deref_mut() else {
            return;
        };
        for world in worlds.iter() {
            if let Some(list) = w.cover.get_mut(world) {
                list.retain(|x| *x != k);
                if list.is_empty() {
                    w.cover.remove(world);
                }
            }
        }
        w.armed = w.armed.saturating_sub(1);
        if w.armed == 0 {
            w.cover.clear();
            self.barrier &= !TRAILING;
        }
    }
}

impl Vm {
    /// The sweep frees object `at`: it leaves its world, and a continuation its trail and the coroutine records of the
    /// async frames it parked, which nothing else can run now.
    pub(crate) fn forget_effect_obj(&mut self, at: usize) {
        if let Kind::Continuation(c) = &mut self.heap.raw_mut(at).kind
            && !c.asyncs.is_empty()
        {
            // Only records it still owns: a copy a failed fork left names records freed then, and maybe reused since.
            for (co, _) in std::mem::take(&mut c.asyncs) {
                if self
                    .coroutines
                    .get(co as usize)
                    .is_some_and(|r| r.owner == Some(at as Id))
                {
                    self.free_coroutine(co);
                }
            }
        }
        self.heap.forget_world_obj(at);
    }

    /// The coroutine records of the async frames in `saved`, a continuation's being made, with their promises.
    pub(crate) fn parked_coroutines(&self, saved: &crate::vm::SavedFrame) -> Vec<(u32, Id)> {
        saved
            .frame
            .iter()
            .chain(saved.above.iter())
            .filter_map(|f| match f.kind {
                crate::vm::FrameKind::Async(c) => self
                    .coroutines
                    .get(c as usize)
                    .and_then(|co| co.promise)
                    .map(|p| (c, p)),
                _ => None,
            })
            .collect()
    }

    /// Continuation `k` takes the coroutine records its `asyncs` lists: they are its own until its frames run again.
    pub(crate) fn own_coroutines(&mut self, k: Id) {
        let records: Vec<u32> = match &self.heap[k as usize].kind {
            Kind::Continuation(c) => c.asyncs.iter().map(|(r, _)| *r).collect(),
            _ => return,
        };
        for r in records {
            if let Some(co) = self.coroutines.get_mut(r as usize) {
                co.owner = Some(k);
            }
        }
    }

    /// The world tables, made on first use.
    pub(crate) fn worlds_mut(&mut self) -> &mut Worlds {
        self.heap
            .worlds
            .get_or_insert_with(|| Box::new(Worlds::new()))
    }

    /// Tags object `id` with world `w`.
    #[cold]
    #[inline(never)]
    pub(crate) fn tag_obj(&mut self, id: Id, w: u32) {
        self.worlds_mut().set_obj(id, w);
    }

    /// Tags closure cell `c` with world `w`.
    #[cold]
    #[inline(never)]
    pub(crate) fn tag_cell(&mut self, c: u32, w: u32) {
        self.worlds_mut().set_cell(c, w);
    }

    /// Object `id`'s world, 0 when no handler made it.
    pub(crate) fn obj_world(&self, id: Id) -> u32 {
        self.heap.worlds.as_deref().map_or(0, |w| w.obj_world(id))
    }

    pub(crate) fn cell_world(&self, c: u32) -> u32 {
        self.heap.worlds.as_deref().map_or(0, |w| w.cell_world(c))
    }

    /// A fresh world under `parent`.
    pub(crate) fn alloc_world(&mut self, parent: u32) -> u32 {
        self.worlds_mut().alloc(parent)
    }

    /// The barrier of a write to closure cell `c` (`SetCell`, `SetUpval`): marking shades what it overwrites, and an
    /// armed trail keeps it.
    #[cold]
    #[inline(never)]
    pub(crate) fn cell_barrier(&mut self, c: usize) {
        if self.heap.marking() {
            self.gc_cell_write(c);
        }
        if self.heap.barrier & TRAILING != 0 {
            let old = self.cells.get(c).copied().unwrap_or(Slot::UNDEF);
            self.heap.trail_cell(c, old);
        }
    }

    /// As marking ends: frees the worlds nothing live names. A world lives while a live object or cell is tagged with
    /// it, a live handler or continuation names it, the run is in it, or a live world descends from it.
    pub(crate) fn reclaim_worlds(&mut self) {
        let Some(w) = self.heap.worlds.as_deref() else {
            return;
        };
        let n = w.parent.len();
        let mut live = vec![false; n];
        let mark = |live: &mut Vec<bool>, x: u32| {
            if let Some(l) = live.get_mut(x as usize) {
                *l = true;
            }
        };
        mark(&mut live, 0);
        mark(&mut live, self.world);
        for (id, &tag) in w.obj.iter().enumerate() {
            if tag != 0 && self.heap.marked(id) {
                mark(&mut live, tag);
            }
        }
        for (c, &tag) in w.cell.iter().enumerate() {
            if tag != 0 && self.gc.cell_marked(c) {
                mark(&mut live, tag);
            }
        }
        for (id, o) in self.heap.iter().enumerate() {
            match &o.kind {
                Kind::Handler(h) if self.heap.marked(id) => {
                    mark(&mut live, h.world);
                    mark(&mut live, h.parent);
                }
                Kind::Continuation(c) if self.heap.marked(id) => {
                    mark(&mut live, c.world);
                    mark(&mut live, c.active);
                    for x in c.worlds.iter() {
                        mark(&mut live, *x);
                    }
                }
                _ => {}
            }
        }
        // A live world's ancestors live.
        for x in 0..n {
            if !live[x] {
                continue;
            }
            let mut p = w.parent[x];
            let mut steps = 0;
            while p != FREE_WORLD && (p as usize) < n && !live[p as usize] && steps < n {
                live[p as usize] = true;
                p = w.parent[p as usize];
                steps += 1;
            }
        }
        let Some(w) = self.heap.worlds.as_deref_mut() else {
            return;
        };
        for (x, alive) in live.iter().enumerate().skip(1) {
            if *alive || w.parent[x] == FREE_WORLD {
                continue;
            }
            let p = w.parent[x];
            if let Some(k) = w.kids.get_mut(p as usize) {
                k.retain(|c| *c as usize != x);
            }
            w.parent[x] = FREE_WORLD;
            w.kids[x].clear();
            w.cover.remove(&(x as u32));
            w.free.push(x as u32);
        }
    }
}
