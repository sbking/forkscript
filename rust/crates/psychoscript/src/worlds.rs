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
}

impl Worlds {
    pub fn new() -> Worlds {
        Worlds {
            parent: vec![0],
            kids: vec![Vec::new()],
            epoch: 1,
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
pub(crate) fn is_control(objs: &[crate::object::Obj], o: &crate::object::Obj) -> bool {
    match &o.kind {
        Kind::Handler(_)
        | Kind::HandlerSpec(_)
        | Kind::HandlerEnv(_)
        | Kind::DelimitedScheduler(_)
        | Kind::Promise(_)
        | Kind::Resolvers { .. }
        | Kind::Combinator(_) => true,
        Kind::Native {
            data: Value::Obj(d),
            ..
        } => matches!(
            objs.get(*d as usize).map(|o| &o.kind),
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
        let (objs, worlds) = self.split_worlds_mut();
        let Some(w) = worlds else {
            return;
        };
        let world = w.obj_world(i as Id);
        if world == 0 {
            return;
        }
        let epoch = w.epoch;
        if w.obj_epoch.get(i).copied() == Some(epoch) {
            return;
        }
        let mut added = 0u64;
        if let Some(ks) = w.cover.get(&world) {
            let mut control = None;
            for &k in ks {
                if k as usize == i || k as usize >= objs.len() {
                    continue;
                }
                let (wants, isolate) = match &objs[k as usize].kind {
                    Kind::Continuation(c) => (
                        c.trail
                            .as_ref()
                            .is_some_and(|t| t.armed && !t.objs.contains_key(&(i as Id))),
                        c.flags & ISOLATE != 0,
                    ),
                    _ => (false, false),
                };
                if !wants
                    || (!isolate && !*control.get_or_insert_with(|| is_control(objs, &objs[i])))
                {
                    continue;
                }
                let image = objs[i].clone();
                let bytes = crate::heap::image_bytes(&image);
                if let Kind::Continuation(c) = &mut objs[k as usize].kind
                    && let Some(t) = &mut c.trail
                {
                    t.objs.insert(i as Id, image);
                }
                added = added.saturating_add(bytes);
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
        let (objs, worlds) = self.split_worlds_mut();
        let Some(w) = worlds else {
            return;
        };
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
                if k as usize >= objs.len() {
                    continue;
                }
                if let Kind::Continuation(cont) = &mut objs[k as usize].kind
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
        let is_guard = matches!(self.get(i).map(|o| &o.kind), Some(Kind::ResourceGuard(_)));
        if let Some(w) = self.worlds.as_deref_mut() {
            let old = w.obj.get(i).copied().unwrap_or(0);
            if is_guard && !w.guards.is_empty() {
                // Under `isolate: false` a guard may also be registered under a shot's world besides its birth world.
                w.guards.retain(|_, list| {
                    list.retain(|&g| g as usize != i);
                    !list.is_empty()
                });
            }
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
            w.cover.entry(*world).or_default().push(k);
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

    /// Registers `gid` as a resource guard owned by `world`.
    pub(crate) fn register_guard(&mut self, world: u32, gid: Id) {
        let list = self.worlds_mut().guards.entry(world).or_default();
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

    /// As marking ends: disarms unreachable continuations' trails and frees the worlds nothing live names. A world
    /// lives while a live object or cell is tagged with it, a live handler or continuation names it, the run is in it,
    /// or a live world descends from it.
    pub(crate) fn reclaim_worlds(&mut self) {
        let Some(w) = self.heap.worlds.as_deref() else {
            return;
        };
        let n = w.parent.len();
        if n <= 1 || w.free.len() + 1 >= n {
            return;
        }
        let mut live = vec![false; n];
        let mark = |live: &mut Vec<bool>, x: u32| {
            if let Some(l) = live.get_mut(x as usize) {
                *l = true;
            }
        };
        mark(&mut live, 0);
        mark(&mut live, self.heap.world);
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
        let mut dead_trails = Vec::new();
        for (id, o) in self.heap.iter().enumerate() {
            match &o.kind {
                Kind::Handler(h) if self.heap.marked(id) => {
                    mark(&mut live, h.world);
                    mark(&mut live, h.parent);
                }
                Kind::HandlerEnv(e) if self.heap.marked(id) => {
                    mark(&mut live, e.world);
                }
                Kind::Continuation(c) => {
                    if self.heap.marked(id) {
                        mark(&mut live, c.world);
                        mark(&mut live, c.active);
                        for x in c.worlds.iter() {
                            mark(&mut live, *x);
                        }
                    } else if c.trail.as_ref().is_some_and(|t| t.armed) {
                        dead_trails.push(id as Id);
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
        // Disarm unreachable continuations before their worlds are recycled so a mid-sweep snapshot or reuse of those
        // world ids never sees a stale armed trail.
        for k in dead_trails {
            self.heap.disarm(k);
        }
        let Some(w) = self.heap.worlds.as_deref_mut() else {
            return;
        };
        let mut freed_any = false;
        for (x, alive) in live.iter().enumerate().skip(1) {
            if *alive || w.parent[x] == FREE_WORLD {
                continue;
            }
            w.parent[x] = FREE_WORLD;
            w.kids[x].clear();
            w.cover.remove(&(x as u32));
            w.guards.remove(&(x as u32));
            w.free.push(x as u32);
            freed_any = true;
        }
        if freed_any {
            for (p, alive) in live.iter().enumerate() {
                if *alive {
                    w.kids[p].retain(|&c| w.parent[c as usize] != FREE_WORLD);
                }
            }
        }
    }
}
