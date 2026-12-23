//! Allocation worlds and trails for algebraic effects' multi-shot continuations (see `effects.rs`).
//!
//! - Every `Fx.handle` (and every multi-shot resume) runs its body in a fresh world whose parent is the world it was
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
//!   limit (`Worlds::debt`, `heap.rs`).
//!
//! After mark convergence, reclamation disarms dead trails and unlinks
//! unreachable subtrees before publishing any reusable world IDs. The
//! mutator records births, captures and parent changes during that walk.

use rustc_hash::{FxHashMap, FxHashSet};

use crate::collector::{Heap, TRAILING};
use crate::effects::ISOLATE;
use crate::object::Kind;
use crate::strings::StrId;
use crate::value::{Id, Slot};
use crate::vm::Vm;

/// A world id no world has (a reclaimed one's parent).
pub(crate) const FREE_WORLD: u32 = u32::MAX;

#[derive(Clone, Default)]
pub struct Worlds {
    /// The world of each object, by id; past the end, or 0, the root.
    pub(crate) obj: Vec<u32>,
    /// The world of each closure cell, by index.
    pub(crate) cell: Vec<u32>,
    /// Each world's parent, by id; `FREE_WORLD` for a reclaimed id. World 0 is its own parent.
    pub(crate) parent: Vec<u32>,
    /// Each world's children, in no particular order.
    pub(crate) kids: Vec<Vec<u32>>,
    /// Where each world is in its parent's `kids`, so it leaves them in O(1) however many siblings it has.
    pub(crate) slot: Vec<u32>,
    /// Reclaimed ids, reused first.
    pub(crate) free: Vec<u32>,
    /// The continuations whose armed trails cover each world.
    pub(crate) cover: FxHashMap<u32, Vec<Id>>,
    /// Reverse positions for O(1) deletion even with many sibling shots.
    cover_slot: FxHashMap<(u32, Id), usize>,
    /// How many trails are armed; the barrier's `TRAILING` switch is on while any is.
    pub(crate) armed: u32,
    /// Bumped whenever a trail is armed (`Heap::arm`); an object or cell stamped with the current epoch has already
    /// been handled for every currently armed trail, so repeated writes exit in O(1).
    pub(crate) epoch: u32,
    /// Last `epoch` at which each object was checked/trailed by `trail_obj`.
    pub(crate) obj_epoch: Vec<u32>,
    /// Last `epoch` at which each cell was checked/trailed by `trail_cell`.
    pub(crate) cell_epoch: Vec<u32>,
    /// Linear / affine `ResourceGuard` objects registered per owning world (see `effects.rs`).
    pub(crate) guards: FxHashMap<u32, Vec<Id>>,
    /// The size of the before-images trails took since the heap meter last looked (see `heap.rs`).
    pub(crate) debt: u64,
    /// Absolute mutable string IDs flagged since the last capture. An ID can
    /// be freed and reused many times while the same continuation is armed.
    builders: FxHashSet<StrId>,
    /// The collector can enable this log while it computes world liveness.
    pub(crate) born: Option<Vec<u32>>,
    /// Reparenting can swap a child behind the guard cursor during marking.
    pub(crate) guard_moves: Option<Vec<u32>>,
    /// Only present while a portable import is preparing its tables. Kept in
    /// the cold world tables to avoid growing the hot heap representation.
    pub(crate) import: Option<Box<crate::collector::ImportWrites>>,
}

impl Worlds {
    pub fn new() -> Worlds {
        Worlds {
            parent: vec![0],
            kids: vec![Vec::new()],
            slot: vec![0],
            epoch: 1,
            ..Worlds::default()
        }
    }

    /// Owned allocation capacities for the runtime memory report. A trail's
    /// images are charged separately with the owning continuation.
    pub(crate) fn table_bytes(&self) -> usize {
        use crate::mem_stats::{hash_table_bytes, vec_bytes};

        let mut bytes = std::mem::size_of_val(self)
            .saturating_add(hash_table_bytes::<((u32, Id), usize)>(
                self.cover_slot.capacity(),
            ))
            .saturating_add(vec_bytes(&self.obj))
            .saturating_add(vec_bytes(&self.cell))
            .saturating_add(vec_bytes(&self.obj_epoch))
            .saturating_add(vec_bytes(&self.cell_epoch))
            .saturating_add(vec_bytes(&self.parent))
            .saturating_add(vec_bytes(&self.slot))
            .saturating_add(vec_bytes(&self.free))
            .saturating_add(vec_bytes(&self.kids))
            .saturating_add(self.born.as_ref().map_or(0, vec_bytes))
            .saturating_add(self.guard_moves.as_ref().map_or(0, vec_bytes))
            .saturating_add(hash_table_bytes::<StrId>(self.builders.capacity()));
        for map in [&self.cover, &self.guards] {
            bytes = bytes.saturating_add(hash_table_bytes::<(u32, Vec<Id>)>(map.capacity()));
        }
        self.kids
            .iter()
            .chain(self.cover.values())
            .chain(self.guards.values())
            .fold(bytes, |n, v| n.saturating_add(vec_bytes(v)))
    }

    /// A fresh world under `parent`.
    pub(crate) fn alloc(&mut self, parent: u32) -> u32 {
        let w = match self.free.pop() {
            Some(w) => w,
            None => {
                self.parent.push(FREE_WORLD);
                self.kids.push(Vec::new());
                self.slot.push(0);
                (self.parent.len() - 1) as u32
            }
        };
        self.kids[w as usize].clear();
        self.link(w, parent);
        self.note_live(w);
        w
    }

    /// Preserve a newly allocated, captured or reparented world and its ancestors
    /// if the collector has already examined them.
    pub(crate) fn note_live(&mut self, w: u32) {
        if let Some(born) = &mut self.born {
            born.push(w);
        }
    }

    /// Makes `w` a child of `parent`.
    pub(crate) fn link(&mut self, w: u32, parent: u32) {
        self.parent[w as usize] = parent;
        if let Some(k) = self.kids.get_mut(parent as usize) {
            self.slot[w as usize] = k.len() as u32;
            k.push(w);
        }
    }

    /// Takes `w` out of its parent's children, in O(1): the last of them takes its place.
    fn unlink(&mut self, w: u32) {
        let parent = self.parent_of(w);
        let Some(k) = self.kids.get_mut(parent as usize) else {
            return;
        };
        let at = self.slot[w as usize] as usize;
        assert_eq!(k.get(at), Some(&w), "world {w} is not where its slot says");
        k.swap_remove(at);
        if let Some(&moved) = k.get(at) {
            self.slot[moved as usize] = at as u32;
        }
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

    /// Moves `w` (with its subtree) under `parent`, unless that would make it its own ancestor. While worlds are
    /// reclaimed, `parent` and its ancestors are kept: they may be worlds marking found nothing in.
    pub(crate) fn reparent(&mut self, w: u32, parent: u32) {
        if w == 0 || self.parent_of(w) == parent || self.within(parent, w) {
            return;
        }
        if let Some(moves) = &mut self.guard_moves {
            moves.push(w);
            if let Some(&last) = self.kids[self.parent[w as usize] as usize].last() {
                moves.push(last);
            }
        }
        self.unlink(w);
        self.link(w, parent);
        self.note_live(w);
    }

    pub(crate) fn obj_world(&self, id: Id) -> u32 {
        self.obj.get(id as usize).copied().unwrap_or(0)
    }

    pub(crate) fn cell_world(&self, c: u32) -> u32 {
        self.cell.get(c as usize).copied().unwrap_or(0)
    }

    pub(crate) fn set_obj(&mut self, id: Id, w: u32) {
        let i = id as usize;
        if let Some(e) = self.obj_epoch.get_mut(i) {
            *e = 0;
        }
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
        if let Some(e) = self.cell_epoch.get_mut(i) {
            *e = 0;
        }
        if self.cell.len() <= i {
            if w == 0 {
                return;
            }
            self.cell.resize(i + 1, 0);
        }
        self.cell[i] = w;
    }

    pub(crate) fn forget_cell(&mut self, c: usize) {
        if let Some(t) = self.cell.get_mut(c) {
            *t = 0;
        }
        if let Some(e) = self.cell_epoch.get_mut(c) {
            *e = 0;
        }
    }

    fn uncover(&mut self, world: u32, k: Id) {
        let Some(at) = self.cover_slot.remove(&(world, k)) else {
            return;
        };
        let list = self.cover.get_mut(&world).expect("indexed trail");
        list.swap_remove(at);
        if let Some(&moved) = list.get(at) {
            self.cover_slot.insert((world, moved), at);
        }
        if list.is_empty() {
            self.cover.remove(&world);
        }
    }

    fn bump_epoch(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        if self.epoch == 0 {
            self.epoch = 1;
            self.obj_epoch.clear();
            self.cell_epoch.clear();
        }
    }
}

/// Whether object `o` is control state, which every shot copies even under `isolate: false`: a handler, a handler
/// spec or environment, a delimited scheduler, a promise, its resolving functions and their state, a combinator's.
pub(crate) fn is_control(heap: &Heap, o: &crate::object::Obj) -> bool {
    match &o.kind {
        Kind::AsyncGenerator(a) if a.shared.is_some() => true,
        Kind::Handler(_)
        | Kind::HandlerSpec(_)
        | Kind::HandlerEnv(_)
        | Kind::DelimitedScheduler(_)
        | Kind::Promise(_)
        | Kind::Resolvers { .. }
        | Kind::Combinator(_) => true,
        Kind::Native { data, .. } => matches!(
            data.obj()
                .and_then(|d| heap.get(d as usize))
                .map(|o| &o.kind),
            Some(Kind::Resolvers { .. } | Kind::Combinator(_))
        ),
        _ => false,
    }
}

impl Heap {
    /// The trail's half of the write barrier: before object `i` is first written, each armed continuation whose worlds
    /// include its world keeps its before-image (only control state's, for one that shares its worlds' objects).
    ///
    /// The world tables are moved out of the heap for the duration (a `Box` move), so the objects can be read and the
    /// covering continuations written through the heap's own accessors: chunked storage can't be split safely.
    #[cold]
    #[inline(never)]
    pub(crate) fn trail_obj(&mut self, i: usize) {
        let Some(mut w) = self.worlds.take() else {
            return;
        };
        self.trail_obj_in(&mut w, i);
        self.worlds = Some(w);
    }

    fn trail_obj_in(&mut self, w: &mut Worlds, i: usize) {
        let world = w.obj_world(i as Id);
        // The fresh runtime's objects (read in place from the shared image) are world 0 and never imaged, so a
        // trail never makes the run copy them (`own_base`).
        if world == 0 || i >= self.len() || self.is_base(i) {
            return;
        }
        let epoch = w.epoch;
        if w.obj_epoch.get(i).copied() == Some(epoch) {
            return;
        }
        let mut added = 0u64;
        if let Some(ks) = w.cover.get(&world) {
            let mut control = None;
            // All trails faulting on this write see the same immutable bytes.
            let mut before = None;
            for &k in ks {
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
                if !wants
                    || (!isolate && !*control.get_or_insert_with(|| is_control(self, &self[i])))
                {
                    continue;
                }
                let image = before.get_or_insert_with(|| {
                    let image = self.trail_image(i);
                    added = added.saturating_add(crate::heap::image_bytes(&image));
                    image
                });
                if let Kind::Continuation(c) = &mut self.raw_mut(k as usize).kind
                    && let Some(t) = &mut c.trail
                {
                    t.objs.insert(i as Id, image.clone());
                }
            }
        }
        if added != 0 {
            w.debt = w.debt.saturating_add(added);
        }
        if w.obj_epoch.len() <= i {
            w.obj_epoch.resize(i + 1, 0);
        }
        w.obj_epoch[i] = epoch;
    }

    /// The trail's barrier for a write to closure cell `c`, whose value is `old` until then. A continuation that shares
    /// its worlds' cells keeps none.
    #[cold]
    #[inline(never)]
    pub(crate) fn trail_cell(&mut self, c: usize, old: Slot) {
        let Some(mut w) = self.worlds.take() else {
            return;
        };
        self.trail_cell_in(&mut w, c, old);
        self.worlds = Some(w);
    }

    fn trail_cell_in(&mut self, w: &mut Worlds, c: usize, old: Slot) {
        let world = w.cell_world(c as u32);
        if world == 0 {
            return;
        }
        let epoch = w.epoch;
        if w.cell_epoch.get(c).copied() == Some(epoch) {
            return;
        }
        let mut kept = 0u64;
        if let Some(ks) = w.cover.get(&world) {
            for &k in ks {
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
        }
        if kept != 0 {
            w.debt = w.debt.saturating_add(kept * crate::heap::ELEMENT_BYTES);
        }
        if w.cell_epoch.len() <= c {
            w.cell_epoch.resize(c + 1, 0);
        }
        w.cell_epoch[c] = epoch;
    }

    /// The sweep freed object `i`: it has no world any more, and a continuation freed with it no trail.
    pub(crate) fn forget_world_obj(&mut self, i: usize) {
        self.disarm(i as Id);
        if let Some(w) = self.worlds.as_deref_mut() {
            // Guard lists were filtered by the indexed reclamation pass.
            let old = w.obj.get(i).copied().unwrap_or(0);
            if old != 0
                && let Some(t) = w.obj.get_mut(i)
            {
                *t = 0;
            }
            if let Some(e) = w.obj_epoch.get_mut(i) {
                *e = 0;
            }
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
            let list = w.cover.entry(*world).or_default();
            w.cover_slot.insert((*world, k), list.len());
            list.push(k);
        }
        w.armed += 1;
        w.bump_epoch();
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
        if let Some(w) = self.worlds.as_deref_mut() {
            for &world in worlds.iter() {
                w.uncover(world, k);
            }
        }
        self.finish_disarm(k);
    }

    fn finish_disarm(&mut self, k: Id) {
        if let Kind::Continuation(c) = &mut self.raw_mut(k as usize).kind
            && let Some(t) = &mut c.trail
        {
            t.armed = false;
        }
        let Some(w) = self.worlds.as_deref_mut() else {
            return;
        };
        w.armed = w.armed.saturating_sub(1);
        if w.armed == 0 {
            debug_assert!(w.cover.is_empty() && w.cover_slot.is_empty());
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
                    // Reclamation can already have reused the promise's world
                    // ID. A dead owner's cleanup must not publish an image
                    // into a newly armed continuation in that world.
                    self.recycle_coroutine(co);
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
        if self.heap.worlds.is_none() {
            self.unbuild_all();
        }
        self.heap
            .worlds
            .get_or_insert_with(|| Box::new(Worlds::new()))
    }

    /// Arms continuation `k`'s trail (`Heap::arm`) and ends every string builder there is.
    ///
    /// A string flagged `builder` grows in place on `s += x` (`Op::AddLocal`), which is sound only while the one local
    /// holding it is its only holder. A trail's before-image, a relocated shot's frames or a copied generator would be
    /// another holder no barrier sees (strings are outside the heap), so a branch's append would show in its
    /// siblings. Clearing the flags as a trail arms makes the next append in any branch copy first; builders made
    /// after it are fresh strings one local holds (`Worlds::builders` records their IDs).
    pub(crate) fn arm_trail(&mut self, k: Id) {
        self.heap.arm(k);
        let Some(worlds) = &mut self.heap.worlds else {
            return;
        };
        for id in std::mem::take(&mut worlds.builders) {
            // A sweep may have trimmed the delta since the builder was flagged.
            if (id as usize) < self.atoms.bufs_len() {
                self.atoms.clear_builder(id);
            }
        }
    }

    /// Ends every string builder (see `arm_trail`): once, as the world tables are made or restored, after which
    /// `Worlds::builders` tracks new ones without retaining the strings themselves.
    pub(crate) fn unbuild_all(&mut self) {
        for id in self.atoms.base_bufs..self.atoms.bufs_len() as u32 {
            self.atoms.clear_builder(id);
        }
        if let Some(worlds) = &mut self.heap.worlds {
            worlds.builders.clear();
        }
    }

    /// Ends the string builders a saved frame's slots hold, which a copy or a capture is about to share.
    pub(crate) fn unbuild_slots(&mut self, slots: &[Slot]) {
        for s in slots {
            if s.is_str() {
                self.atoms.clear_builder(s.payload());
            }
        }
    }

    /// Only worlds can acquire a second owner of a local without executing a JS load.
    #[inline]
    pub(crate) fn start_builder(&mut self, id: crate::strings::StrId) {
        self.atoms.set_builder(id);
        if let Some(worlds) = &mut self.heap.worlds
            && id >= self.atoms.base_bufs
        {
            worlds.builders.insert(id);
        }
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

    /// A continuation made now names `worlds`: kept, with their ancestors, by a reclamation in progress
    /// (`Worlds::note_live`), which may have judged them before the continuation existed.
    pub(crate) fn note_live_worlds(&mut self, worlds: &[u32]) {
        if let Some(w) = self.heap.worlds.as_deref_mut()
            && let Some(born) = &mut w.born
        {
            born.extend_from_slice(worlds);
        }
    }

    /// Registers `gid` as a resource guard owned by `world`.
    pub(crate) fn register_guard(&mut self, world: u32, gid: Id) {
        let w = self.worlds_mut();
        w.note_live(world);
        let list = w.guards.entry(world).or_default();
        if !list.contains(&gid) {
            list.push(gid);
        }
    }

    /// Collects all active (unreleased) resource guards in `root_world`'s subtree, paired with each guard's deepest
    /// logical owning world on `performer_world`'s ancestor path (so shared guards under `isolate: false` belong to
    /// the running shot's world rather than an earlier shot's).
    pub(crate) fn collect_active_guards(
        &self,
        root_world: u32,
        performer_world: u32,
    ) -> Vec<(Id, u32)> {
        let Some(w) = self.heap.worlds.as_deref() else {
            return Vec::new();
        };
        if w.guards.is_empty() {
            return Vec::new();
        }
        let depth = |mut x: u32| -> usize {
            let mut d = 0usize;
            while x != 0 && d < w.parent.len() {
                let p = w.parent_of(x);
                if p == FREE_WORLD || p == x {
                    break;
                }
                x = p;
                d += 1;
            }
            d
        };
        let mut guards: Vec<(Id, u32, bool)> = Vec::new();
        // Iterate worlds in ascending order for deterministic guard ordering across runs and snapshots.
        let mut worlds: Vec<u32> = w
            .guards
            .keys()
            .copied()
            .filter(|&wid| w.within(wid, root_world))
            .collect();
        worlds.sort_unstable();
        for wid in worlds {
            let on_path = w.within(performer_world, wid);
            let Some(list) = w.guards.get(&wid) else {
                continue;
            };
            for &gid in list {
                let unreleased = matches!(
                    self.heap.get(gid as usize).map(|o| &o.kind),
                    Some(Kind::ResourceGuard(g)) if !g.released()
                );
                if !unreleased {
                    continue;
                }
                if let Some(entry) = guards.iter_mut().find(|(g, _, _)| *g == gid) {
                    if on_path && (!entry.2 || depth(wid) > depth(entry.1)) {
                        entry.1 = wid;
                        entry.2 = true;
                    }
                } else {
                    guards.push((gid, wid, on_path));
                }
            }
        }
        guards.into_iter().map(|(g, owner, _)| (g, owner)).collect()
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

    /// Trails coroutine `c`'s before-image into every armed continuation whose worlds include `c`'s promise's world,
    /// before `c` is mutated by `Op::Await`, `resume_coroutine`, or `free_coroutine`.
    #[cold]
    #[inline(never)]
    pub(crate) fn trail_coroutine(&mut self, c: u32) {
        let Some(co) = self.coroutines.get(c as usize) else {
            return;
        };
        let Some(promise) = co.promise else {
            return;
        };
        let world = self.obj_world(promise);
        if world == 0 {
            return;
        }
        let ks: Vec<Id> = match self
            .heap
            .worlds
            .as_deref()
            .and_then(|w| w.cover.get(&world))
        {
            Some(ks) => ks.clone(),
            None => return,
        };
        let mut added = 0u64;
        for k in ks {
            let wants = match self.heap.get(k as usize).map(|o| &o.kind) {
                Some(Kind::Continuation(cont)) => cont
                    .trail
                    .as_ref()
                    .is_some_and(|t| t.armed && !t.coroutines.contains_key(&c)),
                _ => false,
            };
            if !wants {
                continue;
            }
            let co = &self.coroutines[c as usize];
            let snapshot = (co.saved.clone(), co.promise, co.handler_env);
            let bytes = snapshot
                .0
                .as_deref()
                .map_or(0, crate::heap::saved_bytes)
                .saturating_add(crate::heap::OBJECT_BYTES);
            if let Kind::Continuation(cont) = &mut self.heap.raw_mut(k as usize).kind
                && let Some(t) = &mut cont.trail
            {
                t.coroutines.insert(c, snapshot);
            }
            added = added.saturating_add(bytes);
        }
        if added != 0
            && let Some(w) = self.heap.worlds.as_deref_mut()
        {
            w.debt = w.debt.saturating_add(added);
        }
    }
    /// As marking ends: starts reclaiming worlds (`reclaim_worlds`) when there may be some to reclaim. False when
    /// there are none.
    pub(crate) fn start_reclaim(&mut self) -> bool {
        let images = self.heap.take_world_images();
        let owners = self.heap.take_guard_worlds();
        let Some(w) = self.heap.worlds.as_deref_mut() else {
            return false;
        };
        let n = w.parent.len();
        if w.free.len() + 1 >= n && w.guards.is_empty() && w.armed == 0 {
            return false;
        }
        w.born = Some(owners);
        self.gc.reclaim = Some(Box::new(Reclaim {
            stage: Stage::Objects,
            images,
            offset: 0,
            guard_at: 0,
            guard_index: 0,
            at: 0,
            n,
            live: vec![false; n],
            new_live: FxHashSet::default(),
            walk: FREE_WORLD,
            dead: Vec::new(),
            climb: FREE_WORLD,
            climb_from: FREE_WORLD,
            climb_hops: 0,
            unlinked: Vec::new(),
        }));
        true
    }

    /// Reclaims worlds as marking ends, a part per step, up to `budget` work units: disarms unreachable continuations'
    /// trails and frees the worlds nothing live names. A world lives while a live object or cell is tagged with it, a
    /// live handler or continuation names it, the run is in it, it was made since marking ended, or a live world
    /// descends from it. Colours are final meanwhile, and what the program makes is black, so the program reaches no
    /// world this finds dead. Returns whether it is done, and the work it did.
    pub(crate) fn reclaim_worlds(&mut self, budget: usize) -> (bool, usize) {
        let Some(mut r) = self.gc.reclaim.take() else {
            return (true, 0);
        };
        let mut work = 0;
        let done = self.reclaim_part(&mut r, budget, &mut work);
        if done {
            if let Some(w) = self.heap.worlds.as_deref_mut() {
                w.born = None;
            }
        } else {
            self.gc.reclaim = Some(r);
        }
        (done, work)
    }

    fn reclaim_part(&mut self, r: &mut Reclaim, budget: usize, work: &mut usize) -> bool {
        let n = r.n;
        while *work < budget {
            let room = budget - *work;
            match r.stage {
                Stage::Objects => {
                    let Some(w) = self.heap.worlds.as_deref() else {
                        return true;
                    };
                    let end = w.obj.len().min(r.at + room);
                    for id in r.at..end {
                        let tag = w.obj[id];
                        if tag != 0 && self.heap.marked(id) {
                            r.see(tag);
                        }
                    }
                    *work += end - r.at + 1;
                    r.at = end;
                    if end >= w.obj.len() {
                        r.next(Stage::Cells);
                    }
                }
                Stage::Cells => {
                    let Some(w) = self.heap.worlds.as_deref() else {
                        return true;
                    };
                    let end = w.cell.len().min(r.at + room);
                    for c in r.at..end {
                        let tag = w.cell[c];
                        if tag != 0 && self.gc.cell_marked(c) {
                            r.see(tag);
                        }
                    }
                    *work += end - r.at + 1;
                    r.at = end;
                    if end >= w.cell.len() {
                        r.next(Stage::Heap);
                    }
                }
                Stage::Heap => {
                    // Immutable images may name an old parent, handler or
                    // continuation even after the live record was consumed.
                    if let Some(img) = r.images.pop() {
                        *work += 1;
                        if !r.owner(&img.kind, work, budget) {
                            r.images.push(img);
                        }
                        continue;
                    }
                    if r.at >= self.heap.len() {
                        r.next(Stage::Ancestors);
                        continue;
                    }
                    let id = r.at;
                    *work += 1;
                    let kind = &self.heap[id].kind;
                    if self.heap.marked(id) {
                        if !r.owner(kind, work, budget) {
                            continue;
                        }
                    } else if let Kind::Continuation(c) = kind
                        && c.trail.as_ref().is_some_and(|t| t.armed)
                    {
                        r.dead.push(id as Id);
                    }
                    r.at += 1;
                }
                // A live world's ancestors live: each walk goes up to the first live one, so each world is marked once.
                Stage::Ancestors => {
                    let Some(w) = self.heap.worlds.as_deref() else {
                        return true;
                    };
                    while *work < budget {
                        *work += 1;
                        if r.walk != FREE_WORLD {
                            let p = w.parent.get(r.walk as usize).copied().unwrap_or(FREE_WORLD);
                            r.walk = match p {
                                FREE_WORLD => FREE_WORLD,
                                p if (p as usize) < n && !r.live[p as usize] => {
                                    r.live[p as usize] = true;
                                    p
                                }
                                _ => FREE_WORLD,
                            };
                            continue;
                        }
                        if r.at >= n {
                            break;
                        }
                        if r.live[r.at] {
                            r.walk = r.at as u32;
                        }
                        r.at += 1;
                    }
                    if r.walk == FREE_WORLD && r.at >= n {
                        r.next(Stage::Disarm);
                    }
                }
                // Unreachable continuations' trails go before their worlds are recycled, so a mid-sweep snapshot or
                // a reuse of those world ids never sees a stale armed trail.
                Stage::Disarm => {
                    *work += 1;
                    if !self.keep_born(r, budget, work) {
                        return false;
                    }
                    while *work < budget
                        && let Some(&k) = r.dead.last()
                    {
                        *work += 1;
                        if let Kind::Continuation(c) = &self.heap[k as usize].kind
                            && c.trail.as_ref().is_some_and(|t| t.armed)
                        {
                            if let Some(&x) = c.worlds.get(r.offset) {
                                if let Some(w) = self.heap.worlds.as_deref_mut() {
                                    w.uncover(x, k);
                                }
                                r.offset += 1;
                                continue;
                            }
                            self.heap.finish_disarm(k);
                        }
                        r.offset = 0;
                        r.dead.pop();
                    }
                    if !r.dead.is_empty() {
                        return false;
                    }
                    // A guard can be registered in several worlds. Remove all
                    // references to white guards before any heap slot is reused.
                    if self
                        .heap
                        .worlds
                        .as_deref()
                        .is_none_or(|w| w.guards.is_empty())
                    {
                        r.guard_at = n;
                    }
                    while *work < budget && r.guard_at < n {
                        *work += 1;
                        if self
                            .heap
                            .filter_guard(r.guard_at as u32, &mut r.guard_index)
                        {
                            r.guard_index = 0;
                            r.guard_at += 1;
                        }
                    }
                    if r.guard_at >= n {
                        r.next(Stage::Unlink);
                        r.at = 1;
                    }
                }
                // The top of each dead subtree (a dead world whose parent lives) leaves its parent's children, in
                // O(1) (`Worlds::unlink`); the worlds below it are all dead, since a live world's ancestors live, and
                // go with it in `Free`. Each keeps its parent until then, so the tables stay a tree a snapshot
                // restores at every step. Every world made so far, and its ancestors, are kept first, in every step.
                Stage::Unlink => {
                    *work += 1;
                    if !self.keep_born(r, budget, work) {
                        return false;
                    }
                    let Some(w) = self.heap.worlds.as_deref_mut() else {
                        return true;
                    };
                    while *work < budget && r.at < n {
                        let x = r.at;
                        r.at += 1;
                        *work += 1;
                        if r.live[x] || w.parent[x] == FREE_WORLD {
                            continue;
                        }
                        let p = w.parent[x];
                        if p != 0 && r.live.get(p as usize) == Some(&false) {
                            continue;
                        }
                        w.unlink(x as u32);
                        r.unlinked.push(x as u32);
                    }
                    if r.at >= n {
                        if r.unlinked.is_empty() {
                            return true;
                        }
                        r.next(Stage::Free);
                    }
                }
                // No live world names an unlinked one or any below it: each is freed after its children, so no world
                // is ever under a free one, and with its guards in the same step. Its id may be reused once free.
                Stage::Free => {
                    *work += 1;
                    if !self.keep_born(r, budget, work) {
                        return false;
                    }
                    let Some(w) = self.heap.worlds.as_deref_mut() else {
                        return true;
                    };
                    while *work < budget
                        && let Some(&x) = r.unlinked.last()
                    {
                        *work += 1;
                        if let Some(c) = w.kids[x as usize].pop() {
                            debug_assert!(
                                r.live.get(c as usize) != Some(&true),
                                "live world {c} is under dead world {x}"
                            );
                            r.unlinked.push(c);
                            continue;
                        }
                        r.unlinked.pop();
                        w.parent[x as usize] = FREE_WORLD;
                        w.cover.remove(&x);
                        w.guards.remove(&x);
                        w.free.push(x);
                    }
                    if r.unlinked.is_empty() {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Marks live the worlds made since marking ended, the world the run is in, and their ancestors, a hop per work
    /// unit up to `budget`: a reclaimed world's id is reused by the next one made. Each walk ends at the first
    /// ancestor already live, whose own are, or after as many hops as there are worlds. A walk the budget stops
    /// resumes in the next step, and the worlds not walked yet stay listed. Returns whether all are kept.
    fn keep_born(&mut self, r: &mut Reclaim, budget: usize, work: &mut usize) -> bool {
        let Some(w) = self.heap.worlds.as_deref_mut() else {
            return true;
        };
        // The world the run is in, unless it is live already or was made since marking ended, when it is listed.
        let here = self.heap.world;
        if r.live.get(here as usize).is_some_and(|l| !*l)
            && let Some(born) = &mut w.born
        {
            born.push(here);
        }
        loop {
            if r.climb == FREE_WORLD {
                let Some(b) = w.born.as_mut().and_then(Vec::pop) else {
                    return true;
                };
                r.climb = b;
                r.climb_from = b;
                r.climb_hops = 0;
            }
            if *work >= budget {
                return false;
            }
            *work += 1;
            let x = r.climb;
            let already_live = match r.live.get_mut(x as usize) {
                Some(l) => std::mem::replace(l, true),
                None => !r.new_live.insert(x),
            };
            let seen = already_live && x != r.climb_from;
            r.climb_hops += 1;
            let p = w.parent_of(x);
            r.climb = if seen || p == x || p == FREE_WORLD || r.climb_hops > w.parent.len() {
                FREE_WORLD
            } else {
                p
            };
        }
    }
}

/// Where world reclamation is (`Vm::reclaim_worlds`): the stage, the position in it, how many worlds there were as
/// marking ended (the only ones it may free), the worlds seen live so far (growing to the worlds made since as
/// `keep_born` walks them), the live world whose ancestors are being marked, the unreachable continuations whose
/// trails go, the world made since whose ancestors `keep_born` is marking (where its walk is, the world it started
/// from and its hops so far), and the dead worlds being freed: the top of each dead subtree, unlinked from its live
/// parent, and in `Free` the worlds below the last one, each freed after its children.
#[derive(Clone)]
pub(crate) struct Reclaim {
    stage: Stage,
    pub(crate) images: Vec<std::sync::Arc<crate::object::Obj>>,
    offset: usize,
    guard_at: usize,
    guard_index: usize,
    at: usize,
    n: usize,
    live: Vec<bool>,
    // Preserve constant work per hop when a long chain is born between
    // two steps. Never resize the old table to its newest descendant.
    new_live: FxHashSet<u32>,
    walk: u32,
    dead: Vec<Id>,
    climb: u32,
    climb_from: u32,
    climb_hops: usize,
    unlinked: Vec<u32>,
}

#[derive(Clone, Copy)]
enum Stage {
    Objects,
    Cells,
    Heap,
    Ancestors,
    Disarm,
    Unlink,
    Free,
}

impl Reclaim {
    pub(crate) fn table_bytes(&self) -> usize {
        use crate::mem_stats::vec_bytes;
        std::mem::size_of_val(self)
            .saturating_add(vec_bytes(&self.images))
            .saturating_add(vec_bytes(&self.live))
            .saturating_add(crate::mem_stats::hash_table_bytes::<u32>(
                self.new_live.capacity(),
            ))
            .saturating_add(vec_bytes(&self.dead))
            .saturating_add(vec_bytes(&self.unlinked))
    }

    fn owner(&mut self, kind: &Kind, work: &mut usize, budget: usize) -> bool {
        match kind {
            Kind::Handler(h) => {
                self.see(h.world);
                self.see(h.parent);
            }
            Kind::HandlerEnv(e) => self.see(e.world),
            Kind::Continuation(c) => {
                self.see(c.world);
                self.see(c.active);
                let n = c.worlds.len() + c.guards.len();
                while self.offset < n && *work < budget {
                    *work += 1;
                    let x = self.offset;
                    self.see(if x < c.worlds.len() {
                        c.worlds[x]
                    } else {
                        c.guards[x - c.worlds.len()].1
                    });
                    self.offset += 1;
                }
                if self.offset < n {
                    return false;
                }
            }
            _ => {}
        }
        self.offset = 0;
        true
    }

    fn see(&mut self, w: u32) {
        if let Some(l) = self.live.get_mut(w as usize) {
            *l = true;
        }
    }

    fn next(&mut self, stage: Stage) {
        self.stage = stage;
        self.at = 0;
    }

    /// The stage reclamation is in, by name.
    #[cfg(all(test, feature = "compiler"))]
    pub(crate) fn stage_for_test(&self) -> &'static str {
        match self.stage {
            Stage::Objects => "Objects",
            Stage::Cells => "Cells",
            Stage::Heap => "Heap",
            Stage::Ancestors => "Ancestors",
            Stage::Disarm => "Disarm",
            Stage::Unlink => "Unlink",
            Stage::Free => "Free",
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::effects::{Cont, Trail};
    use crate::host::RunHost;
    use crate::object::{DEFAULT_FLAGS, HIDDEN, Obj, Props};
    use crate::strings::Strings;
    use crate::value::Value;

    pub(crate) fn cover(vm: &mut Vm, world: u32) -> Id {
        let op = vm.atoms.intern("probe");
        let c = Cont {
            saved: None,
            handler: 0,
            world,
            worlds: Box::new([world]),
            active: world,
            op,
            used: 0,
            flags: ISOLATE,
            trail: Some(Box::default()),
            shot_state: 0,
            asyncs: Vec::new(),
            guards: Vec::new(),
            saved_delimited: None,
            async_settling: None,
            async_inner: None,
        };
        let k = vm.alloc(Obj::new(None, Kind::Continuation(Box::new(c))));
        vm.arm_trail(k);
        k
    }

    fn trail(vm: &Vm, k: Id) -> &Trail {
        let Kind::Continuation(c) = &vm.heap[k as usize].kind else {
            unreachable!()
        };
        c.trail.as_deref().unwrap()
    }

    #[test]
    fn builder_tracking_is_bounded_by_string_slots_after_reuse() {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        let tables =
            |vm: &Vm| crate::mem_stats::measure_allocated(vm, &mut Default::default()).vm_tables;
        let ordinary = tables(&vm);
        let world = vm.alloc_world(0);
        let initial = tables(&vm);
        assert!(initial >= ordinary + std::mem::size_of::<Worlds>());
        vm.heap.world = world;
        let live = vm.atoms.alloc_inline_str("persistent");
        vm.start_builder(live);
        vm.stack.push(Slot::pack(Value::Str(live)));
        let mut peak = 0;
        for _ in 0..32 {
            for _ in 0..128 {
                let b = vm.atoms.alloc_inline_str("temporary");
                vm.start_builder(b);
            }
            peak = peak.max(vm.atoms.bufs.len());
            vm.gc_collect_full();
        }
        assert!(peak < 32 * 128, "the fixture must reuse string slots");
        let tracked = vm.heap.worlds.as_ref().unwrap().builders.len();
        assert!(
            tracked <= peak,
            "{} tracked builders for a peak of {peak} string slots",
            tracked,
        );
        let reused = vm.atoms.alloc_inline_str("reused");
        assert!(!vm.atoms.is_builder(reused));
        vm.start_builder(reused);
        assert!(vm.atoms.is_builder(reused));
        assert!(vm.atoms.is_builder(live));
        let _ = cover(&mut vm, world);
        assert!(vm.heap.worlds.as_ref().unwrap().builders.is_empty());
        assert!(!vm.atoms.is_builder(live));
        assert!(!vm.atoms.is_builder(reused));
        assert_eq!(vm.atoms.get(live), "persistent");
        assert_eq!(vm.atoms.get(reused), "reused");
    }

    #[test]
    fn first_writes_survive_shape_sweep_and_reuse() {
        for width in [2, 4, 8, 16, 32, 64] {
            for n in [width - 1, width, width + 1] {
                let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
                let world = vm.alloc_world(0);
                vm.heap.world = world;
                let mut o = Obj::new(Some(0), Kind::Ordinary);
                o.contained = true;
                o.visit = 79;
                let mut expected = Vec::new();
                for i in 0..n {
                    let key = vm.atoms.intern(&format!("old{i}"));
                    let flags = if i % 2 == 0 { DEFAULT_FLAGS } else { HIDDEN };
                    o.props
                        .push_new(key, Value::Num(i as f64), flags, &mut vm.heap.shapes);
                    expected.push((key, flags, i));
                }
                let shape = o.props.shape_id();
                if (2..=64).contains(&n) {
                    assert!(shape.is_some(), "width {n}");
                }
                let id = vm.alloc(o);
                let buf = vm.alloc(Obj::new(None, Kind::Storage(vec![0, 42, 255])));
                let cell = vm.new_cell() as usize;
                vm.cells[cell] = Slot::pack(Value::Obj(id));
                let builder = vm.atoms.alloc_inline_str("123456789012345678901");
                vm.start_builder(builder);
                let k = cover(&mut vm, world);
                assert!(!vm.atoms.is_builder(builder));
                assert!(!vm.heap.marking());
                vm.heap[id as usize].props = Props::Empty;
                vm.heap[id as usize].set_proto(None);
                vm.cell_barrier(cell);
                vm.cells[cell] = Slot::num(42.0);
                vm.cell_barrier(cell);
                let mut lent = std::mem::take(vm.heap.bytes_of(buf).unwrap());
                lent[1] = 91;
                *vm.heap.bytes_raw(buf).unwrap() = lent;
                vm.heap.bytes_of(buf).unwrap()[0] = 99;
                vm.reclaim_dead_shapes();
                let mut new = Props::Empty;
                let mut reused = false;
                for i in 0..n.max(2) {
                    let key = vm.atoms.intern(&format!("new{i}"));
                    new.push_new(key, Value::Null, DEFAULT_FLAGS, &mut vm.heap.shapes);
                    if shape.is_some() && new.shape_id() == shape {
                        reused = true;
                    }
                }
                if shape.is_some() {
                    assert!(reused, "shape ID was not recycled at {n}");
                }
                let t = trail(&vm, k);
                let old = &t.objs[&id];
                assert!(old.props.shape_id().is_none());
                assert!(old.contained);
                assert_eq!(old.proto(), Some(0));
                assert_eq!(old.visit, 0);
                assert_eq!(old.props.len(&vm.heap.shapes), n);
                for (i, (key, flags, v)) in expected.iter().enumerate() {
                    let p = old.props.get_at(i, &vm.heap.shapes).unwrap();
                    assert_eq!((p.key, p.flags, p.slot().f()), (*key, *flags, *v as f64));
                    assert_eq!(old.props.find(*key, &vm.heap.shapes), Some(i));
                }
                assert_eq!(t.cells[&(cell as u32)].obj(), Some(id));
                assert!(matches!(&t.objs[&buf].kind, Kind::Storage(data) if data==&[0,42,255]));
            }
        }
    }

    #[test]
    fn rearming_covers_each_capture_and_never_tags_a_reused_root() {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        let w = vm.alloc_world(0);
        vm.heap.world = w;
        let b = vm.alloc(Obj::new(None, Kind::Storage(vec![1])));
        let a = cover(&mut vm, w);
        vm.heap.bytes_of(b).unwrap()[0] = 2;
        let c = cover(&mut vm, w);
        vm.heap.bytes_of(b).unwrap()[0] = 3;
        for (k, expected) in [(a, 1), (c, 2)] {
            assert!(matches!(&trail(&vm,k).objs[&b].kind, Kind::Storage(v) if v[0]==expected));
            vm.heap.disarm(k);
        }
        assert_eq!(vm.heap.barrier & TRAILING, 0);
        vm.heap.world = 0;
        vm.heap.forget_world_obj(b as usize);
        *vm.heap.raw_mut(b as usize) = Obj::new(None, Kind::Ordinary);
        vm.heap
            .put(b as usize, Obj::new(None, Kind::Storage(vec![0])));
        assert_eq!(vm.obj_world(b), 0);
    }

    #[test]
    fn first_write_distinguishes_base_root_shared_and_private_state() {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        let base = 0u32;
        assert!(vm.heap.is_base(base as usize));
        let root = vm.alloc(Obj::new(None, Kind::Ordinary));
        let root_cell = vm.new_cell() as usize;
        let w = vm.alloc_world(0);
        vm.heap.world = w;
        let local = vm.alloc(Obj::new(None, Kind::Ordinary));
        let local_cell = vm.new_cell() as usize;
        vm.cells[local_cell] = Slot::num(41.);
        let promise = vm.new_promise();
        vm.heap.world = 0;
        let isolated = cover(&mut vm, w);
        let shared = cover(&mut vm, w);
        let Kind::Continuation(c) = &mut vm.heap[shared as usize].kind else {
            unreachable!()
        };
        c.flags &= !ISOLATE;
        for i in [base, root, local, promise] {
            vm.heap[i as usize].set_proto(None);
        }
        for i in [root_cell, local_cell] {
            vm.cell_barrier(i);
            vm.cells[i] = Slot::num(42.);
        }
        for k in [isolated, shared] {
            let t = trail(&vm, k);
            assert!(!t.objs.contains_key(&base));
            assert!(!t.objs.contains_key(&root));
            assert!(!t.cells.contains_key(&(root_cell as u32)));
            assert!(t.objs.contains_key(&promise));
            assert_eq!(t.objs.contains_key(&local), k == isolated);
            assert_eq!(t.cells.contains_key(&(local_cell as u32)), k == isolated);
        }
        assert_eq!(trail(&vm, isolated).cells[&(local_cell as u32)].f(), 41.);
    }

    #[test]
    fn a_wake_and_later_reuse_keep_the_first_coroutine_image() {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        let w = vm.alloc_world(0);
        vm.heap.world = w;
        let p = vm.new_promise();
        let original = vm.new_coroutine(Some(p));
        let env = vm.alloc(Obj::new(None, Kind::Ordinary));
        vm.coroutines[original as usize].handler_env = Some(env);
        vm.coroutines[original as usize].saved = Some(Box::new(crate::vm::SavedFrame {
            frame: None,
            stack: vec![Slot::num(10.)],
            handlers: vec![],
            started: true,
            above: vec![],
            splits: vec![],
            #[cfg(feature = "labels")]
            label_frames: Box::default(),
        }));
        vm.heap.world = 0;
        let first = cover(&mut vm, w);
        let (mut saved, handler) = vm.take_coroutine(original).unwrap();
        assert_eq!(handler, Some(env));
        saved.stack[0] = Slot::num(20.);
        vm.coroutines[original as usize].saved = Some(saved);
        let next = cover(&mut vm, w);
        vm.free_coroutine(original);
        let new_p = vm.new_promise();
        let reused = vm.new_coroutine(Some(new_p));
        assert_eq!(original, reused);
        assert!(vm.coroutines[reused as usize].handler_env.is_none());
        for (k, value, handler) in [(first, 10., Some(env)), (next, 20., None)] {
            let (saved, promise, recorded) = &trail(&vm, k).coroutines[&original];
            assert_eq!(*promise, Some(p));
            assert_eq!(*recorded, handler);
            assert_eq!(saved.as_ref().unwrap().stack[0].f(), value);
        }
    }
    #[test]
    fn shared_storage_and_two_retaining_shots_charge_one_real_image() {
        use crate::builtins::bytes::{Bytes, Elem};
        const N: usize = 1 << 20;
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        vm.setup();
        vm.snapshot_base = crate::snapshot::Base::of(&vm);
        let base = crate::heap::measure(&vm);
        let world = vm.alloc_world(0);
        let store = vm.alloc(Obj::new(None, Kind::Storage(vec![7; N])));
        vm.tag_obj(store, world);
        for elem in [Elem::U8, Elem::DataView, Elem::ArrayBuffer] {
            let id = vm.alloc(Obj::new(
                None,
                Kind::Bytes(Box::new(Bytes {
                    store,
                    start: 0,
                    len: N,
                    buffer: false,
                    elem,
                })),
            ));
            vm.push(Value::Obj(id));
        }
        let original = crate::heap::measure(&vm);
        assert_eq!(original - base, N as u64 + 3 * crate::heap::OBJECT_BYTES);
        let first = cover(&mut vm, world);
        let second = cover(&mut vm, world);
        vm.push(Value::Obj(first));
        vm.push(Value::Obj(second));
        let before = crate::heap::measure(&vm);
        let allocated =
            |vm: &Vm| crate::mem_stats::measure_allocated(vm, &mut Default::default()).heap_payload;
        let before_alloc = allocated(&vm);
        assert!(vm.heap_meter.is_none());
        let exact = before + N as u64 + crate::heap::OBJECT_BYTES;
        let saved = vm.enter_heap_limit(Some(exact));
        vm.heap_enter_end();
        vm.heap.bytes_of(store).unwrap()[0] = 9;
        assert!(std::sync::Arc::ptr_eq(
            &trail(&vm, first).objs[&store],
            &trail(&vm, second).objs[&store]
        ));
        assert_eq!(crate::heap::measure(&vm), exact);
        let extra = allocated(&vm) - before_alloc;
        assert!((N..N + 4096).contains(&extra), "retained {extra}");
        assert_eq!(vm.heap.worlds.as_ref().unwrap().debt, exact - before);
        vm.heap_enter_end();
        assert!(vm.fatal.is_none());
        assert_eq!(vm.heap.worlds.as_ref().unwrap().debt, 0);
        assert_eq!(vm.host.run.heap_bytes(), Some(exact));
        vm.restore_heap_limit(saved);
        assert!(vm.heap_meter.is_none());
        vm.pop();
        vm.gc_collect_full();
        assert!(crate::heap::measure(&vm) >= original + N as u64);
        assert_eq!(vm.heap.worlds.as_ref().unwrap().armed, 1);
        vm.pop();
        vm.gc_trim_idle();
        assert_eq!(crate::heap::measure(&vm), original);
        assert!(allocated(&vm) < before_alloc);
        assert_eq!(vm.heap.worlds.as_ref().unwrap().armed, 0);
        let _saved = vm.enter_heap_limit(Some(original - 1));
        vm.heap_enter_end();
        assert!(matches!(
            vm.fatal,
            Some((crate::DiagnosticKind::MemoryLimitExceeded, _))
        ));
    }

    #[test]
    fn numeric_append_respects_armed_trails_with_and_without_marking() {
        let mut vm = Vm::new(RunHost::bare(), crate::Limits::default(), Strings::fresh());
        let world = vm.alloc_world(0);
        let id = vm.alloc(Obj::new(None, Kind::Array(Vec::new())));
        vm.tag_obj(id, world);
        let n = Slot::pack(Value::Num(100.0));
        assert_eq!(vm.heap.try_inline_push(id, n, 5), Some(1));
        let k = cover(&mut vm, world);
        vm.push(Value::Obj(k));
        vm.push(Value::Obj(id));
        assert!(vm.heap.try_inline_push(id, n, 5).is_none());
        vm.gc_start_for_test();
        assert!(vm.heap.try_inline_push(id, n, 5).is_none());
        if let Kind::Array(a) = &mut vm.heap[id as usize].kind {
            a.push(n);
        }
        assert!(matches!(&trail(&vm, k).objs[&id].kind, Kind::Array(a) if a.len() == 1));
        vm.heap.disarm(k);
        assert_eq!(vm.heap.try_inline_push(id, n, 5), Some(3));
    }
}
