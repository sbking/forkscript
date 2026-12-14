//! Mutable objects are re-borrowed by ID, immutable trail images by Arc.
//! No cursor points into movable storage.
use super::*;
use crate::reach::{self, Fields};

/// Always take at least one item. The fixed head, one indivisible item
/// and one first-use shape (at most 64 keys) fit inside the step's slack.
#[inline]
pub(super) fn count(room: usize, cost: usize) -> usize {
    let cap = if stress() { STRESS_CHUNK } else { CHUNK };
    (room.min(cap) / cost).max(1)
}

#[derive(Clone, Copy, Default)]
pub(super) enum Cursor {
    #[default]
    Head,
    Bulk(usize),
    Fields(Fields),
    Trail(u8, usize),
    Coroutine(usize, Fields),
}

#[derive(Default)]
struct Range {
    slots: usize,
    next: Option<Cursor>,
    image: Option<Arc<Obj>>,
}

impl Cursor {
    fn scan<const WEAK: bool>(
        mut self,
        o: &Obj,
        shapes: &crate::shape::ShapeTable,
        room: usize,
        mut visit: impl FnMut(Ref),
    ) -> Range {
        let mut out = Range::default();
        if matches!(self, Self::Head) {
            reach::gc_head(o, &mut visit);
            self = Self::Bulk(0);
        }
        if let Self::Bulk(from) = self {
            let len = reach::bulk_len_of::<WEAK>(o, shapes);
            if from < len {
                // A dictionary key and value, or a map pair, cost two
                // references in addition to the slot (even a tombstone).
                let to = len.min(from + count(room, 3));
                reach::gc_bulk_of::<WEAK>(o, shapes, from, to, &mut visit);
                out.slots = to - from;
                out.next = Some(if to < len {
                    Self::Bulk(to)
                } else {
                    Self::Fields(Fields::default())
                });
                return out;
            }
            self = Self::Fields(Fields::default());
        }
        if let Self::Fields(mut fields) = self {
            if let Some(n) = fields.trace(&o.kind, count(room, 7), &mut visit) {
                out.slots = n.max(1);
                out.next = Some(Self::Fields(fields));
                return out;
            }
            self = Self::Trail(0, 0);
        }
        let Kind::Continuation(c) = &o.kind else {
            return out;
        };
        let Some(t) = &c.trail else {
            return out;
        };
        if let Self::Coroutine(index, mut fields) = self {
            if let Some((_, (Some(s), _, _))) = t.coroutines.entry_at(index)
                && let Some(n) = fields.saved(s, count(room, 3), &mut visit)
            {
                out.slots = n.max(1);
                out.next = Some(Self::Coroutine(index, fields));
                return out;
            }
            self = Self::Trail(reach::TRAIL_PARTS - 1, index + 1);
        }
        if let Self::Trail(part, index) = self {
            #[cfg(test)]
            bounds::slots(1);
            out.slots = 1;
            out.next = match reach::trail_entry(t, part, index, &mut visit) {
                Some(reach::Entry::Image(img)) => {
                    out.image = Some(img.clone());
                    Some(Self::Trail(part, index + 1))
                }
                Some(reach::Entry::Saved) => Some(Self::Coroutine(index, Fields::default())),
                Some(reach::Entry::Done) => Some(Self::Trail(part, index + 1)),
                None if part + 1 < reach::TRAIL_PARTS => Some(Self::Trail(part + 1, 0)),
                None => None,
            };
        }
        out
    }
}

impl Marks {
    fn shade(&mut self, r: Ref) {
        match r {
            Ref::Obj(id) => {
                if self.color.transition_white(id as usize, GREY) {
                    self.grey.push(id);
                }
            }
            _ => self.pending.push(r),
        }
    }

    fn image(&mut self, image: Option<Arc<Obj>>) {
        if let Some(img) = image {
            self.images.push((img, Cursor::Head));
        }
    }

    /// Complete only the mutable part before the write. Enqueue immutable
    /// images even if the write drops the last trail that points at them.
    /// This is mutator work, separate from a collector step.
    pub(super) fn before_write(&mut self, id: Id, o: &Obj, shapes: &crate::shape::ShapeTable) {
        let mut cursor = if self.resume.is_some_and(|(k, _)| k == id) {
            self.resume.take().unwrap().1
        } else {
            self.guard_owner(o);
            Cursor::Head
        };
        loop {
            let range = cursor.scan::<true>(o, shapes, CHUNK, |r| self.shade(r));
            self.image(range.image);
            let Some(next) = range.next else {
                return;
            };
            cursor = next;
        }
    }

    fn guard_owner(&mut self, o: &Obj) {
        if let Some(g) = self.guards.as_mut() {
            let world = match &o.kind {
                Kind::Handler(h) => h.world,
                Kind::HandlerEnv(e) => e.world,
                _ => return,
            };
            g.start(world);
        }
    }
}

/// Walk the indexed subtree of each reachable handler once. World zero
/// implicitly owns its own guards only, never all abandoned child worlds.
#[derive(Clone, Default)]
pub(super) struct Guards {
    seen: rustc_hash::FxHashSet<u32>,
    stack: Vec<(u32, usize, usize)>,
    moves: usize,
    /// The logical owner of a shared guard can differ from its allocation
    /// world. Pass it to reclamation even if the handler is the only root.
    pub(super) owners: Vec<u32>,
}

impl Guards {
    pub(super) fn start(&mut self, world: u32) {
        if self.seen.insert(world) {
            self.stack.push((world, 0, 0));
        }
    }

    pub(super) fn bytes(&self) -> usize {
        std::mem::size_of_val(self)
            .saturating_add(crate::mem_stats::vec_bytes(&self.stack))
            .saturating_add(crate::mem_stats::vec_bytes(&self.owners))
            .saturating_add(crate::mem_stats::hash_table_bytes::<u32>(
                self.seen.capacity(),
            ))
    }

    /// One guard, child edge, parent change or completed list per call.
    fn step(&mut self, vm: &Vm) -> Option<Option<Id>> {
        let w = vm.heap.worlds.as_deref()?;
        if let Some(&x) = w.guard_moves.as_ref().and_then(|v| v.get(self.moves)) {
            self.moves += 1;
            self.start(x);
            return Some(None);
        }
        let (x, guard, child) = self.stack.last_mut()?;
        if let Some(&id) = w.guards.get(x).and_then(|v| v.get(*guard)) {
            *guard += 1;
            let active = matches!(vm.heap.get(id as usize).map(|o| &o.kind),
                Some(Kind::ResourceGuard(g)) if !g.released());
            if active && *x != 0 && self.owners.last() != Some(x) {
                self.owners.push(*x);
            }
            return Some(active.then_some(id));
        }
        if *x != 0
            && let Some(&kid) = w.kids.get(*x as usize).and_then(|kids| kids.get(*child))
        {
            *child += 1;
            self.start(kid);
        } else {
            self.stack.pop();
        }
        Some(None)
    }
}

impl Marker<'_> {
    /// The no-weak specialization never records weak tables or wakes keys.
    pub(super) fn trace<const WEAK: bool>(&mut self, budget: usize) -> bool {
        let vm = self.vm;
        while self.work < budget {
            if let Some((image, cursor)) = self.marks.images.pop() {
                #[cfg(test)]
                bounds::image();
                self.work += 1;
                if matches!(cursor, Cursor::Head) {
                    self.marks.guard_owner(&image);
                    if matches!(
                        image.kind,
                        Kind::Handler(_) | Kind::HandlerEnv(_) | Kind::Continuation(_)
                    ) {
                        self.marks.owners.push(image.clone());
                    }
                }
                let range =
                    cursor.scan::<false>(&image, &vm.heap.shapes, budget - self.work, |r| {
                        self.mark(r)
                    });
                self.work += range.slots;
                if let Some(next) = range.next {
                    self.marks.images.push((image, next));
                }
                self.marks.image(range.image);
                continue;
            }
            let (id, cursor) = if let Some(resume) = self.marks.resume.take() {
                resume
            } else if let Some(id) = self.marks.grey.pop() {
                #[cfg(test)]
                bounds::grey();
                self.work += 1;
                let o = &vm.heap[id as usize];
                if WEAK {
                    self.traced(id, o);
                }
                if self.marks.color.get_at(id as usize) != GREY {
                    continue;
                }
                self.marks.guard_owner(o);
                (id, Cursor::Head)
            } else {
                if let Some(g) = self.marks.guards.as_mut()
                    && let Some(id) = g.step(vm)
                {
                    #[cfg(test)]
                    bounds::slots(1);
                    self.work += 1;
                    if let Some(id) = id {
                        self.mark(Ref::Obj(id));
                    }
                    continue;
                }
                if self.ephemerons(budget) {
                    continue;
                }
                return true;
            };
            let o = &vm.heap[id as usize];
            let range =
                cursor.scan::<WEAK>(o, &vm.heap.shapes, budget - self.work, |r| self.mark(r));
            self.work += range.slots;
            self.marks.image(range.image);
            if let Some(next) = range.next {
                self.marks.resume = Some((id, next));
            } else {
                self.marks.color.set(id as usize, BLACK);
            }
        }
        // A pending drain that spent the budget cannot announce
        // convergence before the next queue/ephemeron check.
        false
    }
}
