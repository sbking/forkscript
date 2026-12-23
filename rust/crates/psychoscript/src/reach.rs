//! Which heap objects a run can still reach. [`roots`] lists every reference the VM holds outside its heap, and
//! [`children`] every reference one object holds: a walk over the two (the collector's marking) sees everything a run
//! can reach. `WeakMap` and `WeakSet` entries are ephemerons, so [`bulk`] omits them and the collector and heap meter
//! trace them separately.

use crate::object::*;
use crate::strings::{Atom, StrId};
use crate::value::{Id, Slot, Value};
use crate::vm::{Frame, FrameKind, Job, Reaction, Resume, SavedFrame, Vm};

/// What a walk finds: an object, a string, a closure cell, or an atom (a property key or a name). A stack slot whose
/// bits could be a cell's raw index (see `Op::NewCell`) is reported as that cell, which may not exist.
#[derive(Clone, Copy)]
pub enum Ref {
    Obj(Id),
    Str(StrId),
    Cell(u32),
    Atom(Atom),
    Shape(crate::shape::ShapeId),
}

/// Every reference the VM holds outside its heap objects and cells: stacks, frames, globals, constants, the realm's
/// lazily made prototypes, jobs, coroutines, the host's calls (queued, in flight, settled), and the outcome.
pub fn roots(vm: &Vm, visit: &mut impl FnMut(Ref)) {
    roots_but(vm, false, visit);
}

/// [`roots`], without the compiled program's constants when `measuring`: a heap measurement counts a literal
/// only where the program stored it.
pub fn roots_but(vm: &Vm, measuring: bool, visit: &mut impl FnMut(Ref)) {
    roots_non_code(vm, true, visit);
    if !measuring {
        roots_code_from(vm, (0, 0, 0), visit);
    }
}

/// Every reference held by loaded bytecode tails starting at `(protos, consts, templates)`, always
/// skipping the immutable `BootImage` prefix (`boot_protos_len`, `boot_consts_len`).
pub fn roots_code_from(
    vm: &Vm,
    (from_protos, from_consts, from_templates): (usize, usize, usize),
    visit: &mut impl FnMut(Ref),
) {
    let mut t = Tracer(visit);
    // Built-in code (`Array.fromAsync`, no positions) and dynamically loaded named modules
    // (`p.source != 0`): their atoms were made after the permanent ones, so they live by their
    // code, without billing the run's heap limit.
    let p_start = from_protos.max(vm.boot_protos_len as usize);
    let protos_slice = vm.protos.get(p_start..).unwrap_or_default();
    for p in protos_slice
        .iter()
        .filter(|p| p.meta.pos.is_empty() || p.source() != 0)
    {
        for a in p.atoms() {
            t.atom(a);
        }
    }
    let c_start = from_consts.max(vm.boot_consts_len as usize);
    let consts_slice = vm.consts.get(c_start..).unwrap_or_default();
    t.slot_vals(consts_slice);
    let templates_slice = vm.templates_ref().get(from_templates..).unwrap_or_default();
    for site in templates_slice {
        t.vals(site.cooked.iter().flatten());
        t.vals(site.raw.iter());
    }
}

/// Every non-bytecode root the VM holds outside its heap objects and cells (all of [`roots`] except
/// `vm.protos`, `vm.consts`, and `vm.templates`).
pub fn roots_non_code(vm: &Vm, guards: bool, visit: &mut impl FnMut(Ref)) {
    let mut t = Tracer(visit);
    t.slots(&vm.stack);
    for f in &vm.frames {
        t.frame(f);
    }
    t.vals(vm.globals.iter());
    if let Some(s) = &vm.session {
        t.vals(s.exports.iter());
    }
    if let Some(live) = &vm.live {
        for s in live.slots() {
            t.slot_val(s);
        }
    }
    for &(store, _) in &vm.lends {
        t.id(store);
    }
    for (k, v) in &vm.global_map {
        t.atom(*k);
        t.val(v);
    }
    for a in &vm.global_names {
        t.atom(*a);
    }
    if let Some(resolved) = &vm.resolved_globals {
        for a in resolved.iter() {
            t.atom(*a);
        }
    }
    let std = &vm.realm.std;
    for id in [
        std.regexp,
        std.date,
        std.uint8,
        std.buffer,
        std.text_encoder,
        std.text_decoder,
        std.weak_map,
        std.weak_set,
        std.iterator_helper,
        std.uri_error,
        std.url,
        std.params,
        std.headers,
        std.array_buffer,
        std.data_view,
        std.bigint,
        std.crypto,
        std.effect_op,
        std.continuation,
        std.shared_cell,
        std.resource_guard,
        std.delimited_scheduler,
        std.schedule_op,
    ]
    .into_iter()
    .chain(std.typed)
    {
        t.id(id);
    }
    for id in vm.template_objs_ref().iter().flatten() {
        t.id(*id);
    }
    if let Some(d) = vm.delimited {
        t.id(d);
    }
    for j in &vm.jobs {
        t.job(j);
    }
    for (p, _) in &vm.inbox {
        t.id(*p);
    }
    // The built-ins the run's labels class, and the atoms they are named by (`label_vm.rs`): one the program deleted
    // stays, so the table never names an object or an atom the collector freed or made again.
    #[cfg(feature = "labels")]
    if let Some(l) = vm.labels.as_deref() {
        for id in l.classes.borrow().keys() {
            t.id(*id);
        }
        for name in l.names.borrow().values() {
            match name {
                crate::label_vm::NameOf::Global(a) | crate::label_vm::NameOf::Member(_, a) => {
                    t.atom(*a)
                }
                crate::label_vm::NameOf::Of(g, _, k) => {
                    t.atom(*g);
                    t.atom(*k);
                }
                crate::label_vm::NameOf::Text(_) => {}
            }
        }
    }
    for c in vm.coroutines.iter().filter(|c| c.owner.is_none()) {
        if let Some(env) = c.handler_env {
            t.id(env);
        }
        if let Some(s) = &c.saved {
            t.saved(s);
        }
        if let Some(p) = c.promise {
            t.id(p);
        }
    }
    t.vals(vm.replay.iter());
    match &vm.convert_req {
        Some(crate::conversion::Request::One(v, _)) => t.val(v),
        Some(crate::conversion::Request::List(values, ..)) => t.vals(values.iter()),
        Some(crate::conversion::Request::Read(pairs)) => {
            for (r, _) in pairs {
                t.val(r);
            }
        }
        None => {}
    }
    for (r, _, v) in &vm.reads.table {
        t.val(r);
        t.val(v);
    }
    for (r, _) in &vm.reads.missing {
        t.val(r);
    }
    if let Some((it, next)) = &vm.opened_next {
        t.id(*it);
        t.val(next);
    }
    let h = &vm.host;
    for q in &h.queued {
        match q {
            crate::host::Queued::Call(p, _, r, _) => {
                t.id(*p);
                t.id(r.promise);
            }
            crate::host::Queued::Work(p, _, f) => {
                t.id(*p);
                t.id(f.promise);
            }
        }
    }
    for tag in h.tasks.tags() {
        t.id(tag);
    }
    for call in &h.calls {
        t.id(call.promise);
    }
    for r in &h.restarts {
        t.id(r.promise);
    }
    for id in h.suggestions.keys() {
        t.id(*id);
    }
    if let Some(p) = h.promise_like {
        t.id(p);
    }
    for (p, v, marker) in &h.unhandled {
        t.id(*p);
        t.val(v);
        if let Some(id) = marker {
            t.id(*id);
        }
    }
    t.vals(h.modules_loaded.values());
    t.vals(h.namespaces.values());
    for a in h.host_namespaces.keys() {
        t.atom(*a);
    }
    if guards
        && let Some(w) = vm.heap.worlds.as_deref()
        && !w.guards.is_empty()
    {
        // Trace unreleased guards belonging to root world 0, the current active world, active handler markers on the
        // stack, and handler environments parked on live coroutines so implicitly held guards survive GC without
        // pinning finished child worlds.
        let mut active_roots: Vec<u32> = Vec::new();
        if vm.heap.world != 0 {
            active_roots.push(vm.heap.world);
        }
        for f in &vm.frames {
            if f.kind == FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
                && f.yield_pc != crate::vm::NO_YIELD
                && let Some(Kind::Handler(h)) = vm.heap.get(f.yield_pc as usize).map(|o| &o.kind)
                && h.world != 0
            {
                active_roots.push(h.world);
            }
        }
        for c in &vm.coroutines {
            let mut cur = c.handler_env;
            let mut guard = 0usize;
            while let Some(eid) = cur {
                guard += 1;
                if guard > 4096 {
                    break;
                }
                let Some(Kind::HandlerEnv(e)) = vm.heap.get(eid as usize).map(|o| &o.kind) else {
                    break;
                };
                if e.world != 0 {
                    active_roots.push(e.world);
                }
                cur = e.parent;
            }
        }
        for (&wid, list) in &w.guards {
            let live_world = wid == 0 || active_roots.iter().any(|&root| w.within(wid, root));
            if live_world {
                for &gid in list {
                    if matches!(
                        vm.heap.get(gid as usize).map(|o| &o.kind),
                        Some(Kind::ResourceGuard(g)) if !g.released()
                    ) {
                        t.id(gid);
                    }
                }
            }
        }
    }
    if let Some(o) = &vm.outcome {
        t.outcome(o);
    }
}

/// Every reference an object holds: its prototype, its properties, and what its kind keeps.
#[allow(dead_code)]
pub fn children(o: &Obj, shapes: &crate::shape::ShapeTable, visit: &mut impl FnMut(Ref)) {
    head(o, visit);
    bulk_of::<true>(o, shapes, 0, usize::MAX, visit);
}

/// What `o` holds apart from its [`bulk_of`]: a bounded number of references, unless its kind keeps a list (a bound
/// function's arguments, a promise's reactions, a generator's saved stack).
pub fn head(o: &Obj, visit: &mut impl FnMut(Ref)) {
    Tracer(visit).head(o);
}

/// Only fixed-size references live in the incremental head. The exhaustive
/// walker above remains independent for snapshots, exports and measurement.
pub(crate) fn gc_head(o: &Obj, visit: &mut impl FnMut(Ref)) {
    Tracer(visit).head_one(o, &mut Vec::new(), false);
}

/// A cursor contains positions only. The owner is re-borrowed on every step
/// (a heap ID protected by the write barrier, or an immutable retained image).
#[derive(Clone, Copy, Default)]
pub(crate) struct Fields {
    part: usize,
    offset: usize,
}

impl Fields {
    /// Take a range of one part. Even a frame with no arguments or upvalues
    /// has a final field for its kind. Empty vectors advance in one operation.
    fn take(&mut self, len: usize, limit: usize) -> std::ops::Range<usize> {
        let from = self.offset.min(len);
        let to = (from + limit).min(len);
        if to == len {
            self.part += 1;
            self.offset = 0;
        } else {
            self.offset = to;
        }
        #[cfg(test)]
        crate::collector::bounds::slots(to - from);
        from..to
    }

    fn parts(s: &SavedFrame) -> usize {
        usize::from(s.frame.is_some()) + s.above.len() + 1 + usize::from(cfg!(feature = "labels"))
    }

    /// One range of one frame, stack or label vector. Never flatten frames
    /// into offsets or seek through earlier parts when resuming a deep stack.
    pub(crate) fn saved(
        &mut self,
        s: &SavedFrame,
        limit: usize,
        visit: &mut impl FnMut(Ref),
    ) -> Option<usize> {
        let mut t = Tracer(visit);
        let base = usize::from(s.frame.is_some());
        let frames = base + s.above.len();
        let range = if self.part < frames {
            let f = if self.part < base {
                s.frame.as_deref()?
            } else {
                &s.above[self.part - base]
            };
            let r = self.take(f.extra.len() + f.upvals.len() + 1, limit);
            t.frame_fields(f, r.start, r.end);
            r
        } else if self.part == frames {
            let r = self.take(s.stack.len(), limit);
            t.slots(&s.stack[r.clone()]);
            r
        } else {
            #[cfg(feature = "labels")]
            if self.part == frames + 1 {
                let r = self.take(s.label_frames.len(), limit);
                for (_, w) in &s.label_frames[r.clone()] {
                    t.id(w.native);
                }
                return Some(r.len());
            }
            return None;
        };
        Some(range.len())
    }

    /// Trace at most one range. Large vectors, including a single conversion
    /// visit's property names, are indexed directly. A job emits at most six
    /// references (context, three reaction fields and the job value).
    pub(crate) fn trace(
        &mut self,
        kind: &Kind,
        limit: usize,
        visit: &mut impl FnMut(Ref),
    ) -> Option<usize> {
        let saved = match kind {
            Kind::Generator(g) => Some(g),
            Kind::AsyncGenerator(g) => Some(&g.state),
            _ => None,
        };
        let saved = match (saved, kind) {
            (Some(GenState::Suspended(s) | GenState::Running(s)), _) => Some(&**s),
            (_, Kind::HandlerEnv(e)) => e.parked.as_deref(),
            (_, Kind::Continuation(c)) => c.saved.as_deref(),
            _ => None,
        };
        let prefix = saved.map_or(0, Self::parts);
        if self.part < prefix {
            return self.saved(saved?, limit, visit);
        }
        let part = self.part - prefix;
        let mut t = Tracer(visit);
        let r = match kind {
            Kind::AsyncGenerator(a) if part == 0 => {
                let r = self.take(a.queue.len(), limit);
                for req in a.queue.range(r.clone()) {
                    t.val(&req.value);
                    t.id(req.promise);
                    t.id(req.ticket);
                }
                r
            }
            Kind::Continuation(c) if part == 0 => {
                let r = self.take(c.asyncs.len(), limit);
                for &(_, p) in &c.asyncs[r.clone()] {
                    t.id(p);
                }
                r
            }
            Kind::Continuation(c) if part == 1 => {
                let r = self.take(c.guards.len(), limit);
                for &(g, _) in &c.guards[r.clone()] {
                    t.id(g);
                }
                r
            }
            Kind::Cross(c) => {
                if part < 3 {
                    let vals = [&c.roots, &c.crossed, &c.ancestors][part];
                    let r = self.take(vals.len(), limit);
                    t.vals(&vals[r.clone()]);
                    r
                } else {
                    use crate::cross::Step;
                    let v = c.stack.get(part - 3)?;
                    let names = match &v.step {
                        Step::Object { names, .. } => names.as_slice(),
                        _ => &[],
                    };
                    let r = self.take(names.len() + 1, limit);
                    if r.start == 0 {
                        t.val(&v.holder);
                        t.val(&v.key);
                        match &v.step {
                            Step::Start => {}
                            Step::Array { target, out, .. } | Step::Object { target, out, .. } => {
                                t.val(target);
                                t.id(*out);
                            }
                        }
                    }
                    t.vals(range(names, r.start.saturating_sub(1), r.end - 1));
                    r
                }
            }
            _ if part != 0 => return None,
            Kind::Promise(p) => {
                let PromiseState::PendingMany(list) = &p.reactions else {
                    return None;
                };
                let r = self.take(list.0.len(), limit);
                for reaction in &list.0[r.clone()] {
                    t.reaction(reaction);
                }
                r
            }
            Kind::DelimitedScheduler(d) => {
                let r = self.take(d.queue.len(), limit);
                for j in d.queue.range(r.clone()) {
                    t.job(j);
                }
                r
            }
            Kind::HandlerSpec(spec) => {
                let r = self.take(spec.clauses.len(), limit);
                for (a, v) in &spec.clauses[r.clone()] {
                    t.atom(*a);
                    t.val(v);
                }
                r
            }
            Kind::Bound(b) => {
                let r = self.take(b.2.len(), limit);
                t.vals(&b.2[r.clone()]);
                r
            }
            Kind::Closure(c) => {
                let r = self.take(c.upvals.len(), limit);
                for &cell in &c.upvals[r.clone()] {
                    (t.0)(Ref::Cell(cell));
                }
                r
            }
            Kind::Combinator(c) => {
                let r = self.take(c.values.len(), limit);
                t.vals(&c.values[r.clone()]);
                r
            }
            #[cfg(feature = "labels")]
            Kind::LabeledFrom(f) => {
                let r = self.take(f.inputs.len(), limit);
                for (v, _) in &f.inputs[r.clone()] {
                    t.val(v);
                }
                r
            }
            _ => return None,
        };
        Some(r.len())
    }
}

/// Where a trail's entries are, for [`trail_entry`]: its before-images, then its cells, then its coroutines.
pub const TRAIL_PARTS: u8 = 3;

/// What [`trail_entry`] left for the caller to trace of an entry.
pub enum Entry<'t> {
    /// Nothing: the entry is traced.
    Done,
    /// The before-image of the object whose id it visited.
    Image(&'t std::sync::Arc<Obj>),
    /// A coroutine's saved frames, which may be long (see `Fields::saved`).
    Saved,
}

/// Visits the `i`-th entry of `part` of trail `t` (see [`TRAIL_PARTS`]) as [`head`] would, but for what may be long:
/// a before-image, of which it visits the id, and a coroutine's saved frames, which it returns for the caller to
/// trace. `None` past the end of that part.
pub fn trail_entry<'t>(
    t: &'t crate::effects::Trail,
    part: u8,
    i: usize,
    visit: &mut impl FnMut(Ref),
) -> Option<Entry<'t>> {
    let mut tr = Tracer(visit);
    match part {
        0 => {
            let (id, image) = t.objs.entry_at(i)?;
            tr.id(id);
            Some(Entry::Image(image))
        }
        1 => {
            let (cell, s) = t.cells.entry_at(i)?;
            (tr.0)(Ref::Cell(cell));
            tr.val(&s.get());
            Some(Entry::Done)
        }
        _ => {
            let (_, (s, p, e)) = t.coroutines.entry_at(i)?;
            if let Some(p) = p {
                tr.id(*p);
            }
            if let Some(e) = e {
                tr.id(*e);
            }
            Some(if s.is_some() {
                Entry::Saved
            } else {
                Entry::Done
            })
        }
    }
}

/// The slots of `o` from `from` to `to`, with `WeakMap` and `WeakSet` entries traced as a Map's unless `EPHEMERONS`:
/// the collector's marking traces so in a run that has made no weak table, where it is the same thing, at what
/// tracing cost before weak tables.
pub fn bulk_of<const EPHEMERONS: bool>(
    o: &Obj,
    shapes: &crate::shape::ShapeTable,
    from: usize,
    to: usize,
    visit: &mut impl FnMut(Ref),
) {
    let mut t = Tracer(visit);
    o.props.trace_range(shapes, from, to, &mut |k, v| {
        t.atom(k);
        t.slot_val(v);
    });
    let plen = o.props.len(shapes);
    let (from, to) = (from.saturating_sub(plen), to.saturating_sub(plen));
    bulk_kind::<EPHEMERONS>(&mut t, &o.kind, from, to);
}

/// Like [`bulk_of`], for GC marking and heap measurement: for `Props::Shaped*` with a non-empty
/// shape, emits `Ref::Shape(*shape)` once when `from == 0` and traces only the value slots in
/// `from..to`, letting callers deduplicate per-shape property-key atom visits.
pub fn gc_bulk_of<const EPHEMERONS: bool>(
    o: &Obj,
    shapes: &crate::shape::ShapeTable,
    from: usize,
    to: usize,
    visit: &mut impl FnMut(Ref),
) {
    let mut t = Tracer(visit);
    #[cfg(test)]
    crate::collector::bounds::slots(
        to.min(bulk_len_of::<EPHEMERONS>(o, shapes))
            .saturating_sub(from),
    );
    let plen = match &o.props {
        Props::Empty => 0,
        Props::Inline1 { value, key, .. } => {
            if from == 0 && to > 0 {
                t.atom(*key);
                t.slot_val(*value);
            }
            1
        }
        Props::Shaped2 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shaped4 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shaped8 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shaped16 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shaped32 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shaped64 { shape, values } => {
            trace_shaped(&mut t, *shape, &values[..], shapes, from, to)
        }
        Props::Shared(d) => {
            for p in range(&d.items, from, to) {
                t.atom(p.key);
                t.slot_val(p.slot());
            }
            d.items.len()
        }
        Props::Boot(b) => {
            for p in range(&b.items, from, to) {
                t.atom(p.key);
                t.slot_val(p.slot());
            }
            b.items.len()
        }
        Props::Dict(d) => {
            for p in range(&d.items, from, to) {
                t.atom(p.key);
                t.slot_val(p.slot());
            }
            d.items.len()
        }
    };
    let (from, to) = (from.saturating_sub(plen), to.saturating_sub(plen));
    bulk_kind::<EPHEMERONS>(&mut t, &o.kind, from, to);
}

#[inline(always)]
fn trace_shaped(
    t: &mut Tracer<'_, impl FnMut(Ref)>,
    shape: crate::shape::ShapeId,
    values: &[Slot],
    shapes: &crate::shape::ShapeTable,
    from: usize,
    to: usize,
) -> usize {
    if shape.is_empty() {
        return 0;
    }
    if from == 0 {
        (t.0)(Ref::Shape(shape));
    }
    let plen = shapes.len_of(shape);
    let start = from.min(plen);
    let end = to.min(plen);
    t.slot_vals(&values[start..end]);
    plen
}

fn bulk_kind<const EPHEMERONS: bool>(
    t: &mut Tracer<'_, impl FnMut(Ref)>,
    kind: &Kind,
    from: usize,
    to: usize,
) {
    match kind {
        Kind::Array(items) | Kind::Arguments(items) => t.slot_vals(range(items, from, to)),
        Kind::ListIter { items, .. } => t.vals(range(items, from, to)),
        Kind::Map(m) => {
            for &(k, v) in range(m.slots(), from, to) {
                if !k.is_tombstone() {
                    t.slot_val(k);
                    t.slot_val(v);
                }
            }
        }
        Kind::Set(s) => {
            for &k in range(s.slots(), from, to) {
                if !k.is_tombstone() {
                    t.slot_val(k);
                }
            }
        }
        Kind::WeakMap(m) if !EPHEMERONS => {
            for &(k, v) in range(m.slots(), from, to) {
                if !k.is_tombstone() {
                    t.slot_val(k);
                    t.slot_val(v);
                }
            }
        }
        Kind::WeakSet(s) if !EPHEMERONS => {
            for &k in range(s.slots(), from, to) {
                if !k.is_tombstone() {
                    t.slot_val(k);
                }
            }
        }
        // WeakMap and WeakSet entries are ephemerons, traced by the collector and heap meter.
        _ => {}
    }
}

/// How many slots [`bulk_of`] has for `o`.
pub fn bulk_len_of<const EPHEMERONS: bool>(o: &Obj, shapes: &crate::shape::ShapeTable) -> usize {
    o.props.len(shapes)
        + match &o.kind {
            Kind::Array(items) | Kind::Arguments(items) => items.len(),
            Kind::ListIter { items, .. } => items.len(),
            Kind::Map(m) => m.slots().len(),
            Kind::Set(s) => s.slots().len(),
            Kind::WeakMap(m) if !EPHEMERONS => m.slots().len(),
            Kind::WeakSet(s) if !EPHEMERONS => s.slots().len(),
            _ => 0,
        }
}

/// The part of `s` from `from` to `to`, as far as it goes.
fn range<T>(s: &[T], from: usize, to: usize) -> &[T] {
    &s[from.min(s.len())..to.min(s.len())]
}

struct Tracer<'f, F>(&'f mut F);

impl<F: FnMut(Ref)> Tracer<'_, F> {
    fn id(&mut self, id: Id) {
        (self.0)(Ref::Obj(id));
    }

    fn atom(&mut self, a: Atom) {
        (self.0)(Ref::Atom(a));
    }

    fn val(&mut self, v: &Value) {
        match v {
            Value::Big(id) if !crate::builtins::bigint::on_heap(*id) => {}
            Value::Obj(id) | Value::Big(id) => (self.0)(Ref::Obj(*id)),
            #[cfg(feature = "labels")]
            Value::Lbl(id) => (self.0)(Ref::Obj(*id)),
            Value::Str(s) => (self.0)(Ref::Str(*s)),
            _ => {}
        }
    }

    fn vals<'a>(&mut self, vs: impl IntoIterator<Item = &'a Value>) {
        for v in vs {
            self.val(v);
        }
    }

    #[inline(always)]
    fn slot_val(&mut self, s: Slot) {
        if !s.is_num() {
            self.val(&s.get());
        }
    }

    fn slot_vals(&mut self, slots: &[Slot]) {
        for &s in slots {
            self.slot_val(s);
        }
    }

    fn slots(&mut self, slots: &[Slot]) {
        for &s in slots {
            if s.is_num() {
                if let Ok(c) = u32::try_from(s.0) {
                    (self.0)(Ref::Cell(c));
                }
            } else {
                self.val(&s.get());
            }
        }
    }

    fn frame(&mut self, f: &Frame) {
        #[cfg(test)]
        crate::collector::bounds::slots(1 + f.extra.len() + f.upvals.len());
        self.frame_fields(f, 0, usize::MAX);
    }

    /// Fields `from` to `to` of frame `f`, of the [`frame_len`] there are.
    fn frame_fields(&mut self, f: &Frame, from: usize, to: usize) {
        let (extra, upvals) = (f.extra.len(), f.upvals.len());
        self.vals(range(&f.extra, from, to));
        for c in range(
            &f.upvals,
            from.saturating_sub(extra),
            to.saturating_sub(extra),
        ) {
            (self.0)(Ref::Cell(*c));
        }
        if !(from..to).contains(&(extra + upvals)) {
            return;
        }
        match f.kind {
            FrameKind::Generator(g, resume) => {
                self.id(g);
                if let Resume::Collect(a) = resume {
                    self.id(a);
                }
            }
            // A handler's marker keeps its handler's id while its body runs (see `effects.rs`).
            FrameKind::Native(crate::native::NativeOp::Effects, crate::effects::HANDLE)
                if f.yield_pc != crate::vm::NO_YIELD =>
            {
                self.id(f.yield_pc);
            }
            _ => {}
        }
    }

    fn saved(&mut self, s: &SavedFrame) {
        #[cfg(feature = "labels")]
        for (_, w) in &s.label_frames {
            self.id(w.native);
        }
        if let Some(f) = &s.frame {
            self.frame(f);
        }
        for f in &s.above {
            self.frame(f);
        }
        #[cfg(test)]
        crate::collector::bounds::slots(s.stack.len());
        self.slots(&s.stack);
    }

    fn gen_state(&mut self, g: &GenState) {
        match g {
            GenState::Suspended(s) | GenState::Running(s) => self.saved(s),
            GenState::Done => {}
        }
    }

    fn outcome(&mut self, o: &Result<Value, Value>) {
        match o {
            Ok(v) | Err(v) => self.val(v),
        }
    }

    fn job(&mut self, j: &Job) {
        match j {
            Job::Reaction {
                reaction, value, ..
            } => {
                self.reaction(reaction);
                self.slot_val(*value);
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => {
                if let Some(e) = env {
                    self.id(*e);
                }
                self.id(*promise);
                self.slot_val(*thenable);
                self.slot_val(*then);
            }
        }
    }

    fn reaction(&mut self, r: &Reaction) {
        match r {
            Reaction::Context(ctx) => {
                if let Some(s) = ctx.sched {
                    self.id(s);
                }
                if let Some(e) = ctx.env {
                    self.id(e);
                }
                self.reaction(&ctx.reaction);
            }
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
            } => {
                self.slot_val(*on_ful);
                self.slot_val(*on_rej);
                self.id(*derived);
            }
            Reaction::Await(_) | Reaction::Program => {}
            Reaction::Cross(id) => self.id(*id),
            Reaction::Resolve(t) | Reaction::Host(t, _) => self.id(*t),
            Reaction::Comb { comb, .. } => self.id(*comb),
            Reaction::Finally { cleanup, derived } => {
                self.slot_val(*cleanup);
                self.id(*derived);
            }
            Reaction::Restore { derived, value, .. } => {
                self.id(*derived);
                self.slot_val(*value);
            }
            Reaction::AwaitGen(g) | Reaction::GenReturn(g) => self.id(*g),
            Reaction::FromSync { made, close, .. } => {
                self.id(*made);
                if let Some(c) = close {
                    self.id(*c);
                }
            }
            #[cfg(feature = "labels")]
            Reaction::Relabel { target, .. } => self.id(*target),
        }
    }

    // An iterative full trace. Before-images have dictionary properties and
    // strong weak-table entries. An incremental scan must retain its nested
    // image cursor and charge bulk edges separately from the object's head.
    fn head(&mut self, o: &Obj) {
        let mut nested = Vec::new();
        self.head_one(o, &mut nested, true);
        while let Some(img) = nested.pop() {
            self.head_one(img, &mut nested, true);
            // A before-image is not a heap object, so neither the collector's ephemeron scan nor the meter's ever
            // reaches it as a weak table: a `WeakMap` or `WeakSet` image's entries are traced strongly here, or a
            // value only it keeps would be freed and its id reused under the trail.
            bulk_of::<false>(
                img,
                &crate::shape::ShapeTable::default(),
                0,
                usize::MAX,
                &mut *self.0,
            );
        }
    }

    /// Fixed fields only unless `full`, when trails go to the iterative walker.
    fn head_one<'a>(&mut self, o: &'a Obj, nested: &mut Vec<&'a Obj>, full: bool) {
        if let Some(p) = o.proto() {
            self.id(p);
        }
        match &o.kind {
            Kind::Ordinary
            | Kind::Array(_)
            | Kind::Arguments(_)
            | Kind::ListIter { .. }
            | Kind::Map(_)
            | Kind::Set(_)
            | Kind::WeakMap(_)
            | Kind::WeakSet(_)
            | Kind::Error(_)
            | Kind::RegExp(_)
            | Kind::Date(_)
            | Kind::TextDecoder(_)
            | Kind::Headers(_)
            | Kind::BigInt(_) => {}
            Kind::EffectOp(op) => {
                self.atom(op.name);
                self.atom(op.key);
            }
            Kind::EffectNamespace(ns) => {
                self.atom(ns.name);
                self.atom(ns.prefix);
            }
            Kind::SharedCell(v) => self.val(v),
            Kind::HandlerSpec(s) => {
                if full {
                    for (k, f) in &s.clauses {
                        self.atom(*k);
                        self.val(f);
                    }
                }
                self.val(&s.wildcard);
                self.val(&s.ret);
                self.val(&s.throw);
            }
            Kind::Handler(h) => {
                self.id(h.spec);
                if let Some(d) = h.saved_delimited {
                    self.id(d);
                }
                if let Some(p) = h.async_settling {
                    self.id(p);
                }
                if let Some(p) = h.work {
                    self.id(p);
                }
                if let Some(p) = h.aliases {
                    self.id(p);
                }
            }
            Kind::HandlerEnv(e) => {
                use crate::effects::work::Pending;
                self.id(e.handler);
                if let Some(p) = e.parent {
                    self.id(p);
                }
                if full && let Some(s) = &e.parked {
                    self.saved(s);
                }
                match e.pending.as_deref() {
                    Some(Pending::Waiting(r)) => self.reaction(r),
                    Some(Pending::Ready(d, _, j)) => {
                        if let Some(id) = d {
                            self.id(*id);
                        }
                        self.job(j);
                    }
                    Some(Pending::Task(d, t)) => {
                        self.id(*d);
                        self.id(*t);
                    }
                    None => {}
                }
            }
            Kind::DelimitedScheduler(d) => {
                if full {
                    for j in &d.queue {
                        self.job(j);
                    }
                }
                if let Some(p) = d.prev {
                    self.id(p);
                }
            }
            Kind::Abort(v) => self.val(v),
            Kind::ResourceGuard(g) => {
                self.atom(g.name);
                self.val(&g.on_fork);
                self.val(&g.on_suspend);
                self.val(&g.on_abort);
            }
            Kind::Continuation(c) => {
                if full && let Some(s) = &c.saved {
                    self.saved(s);
                }
                self.id(c.handler);
                self.atom(c.op);
                self.id(c.shot_state);
                if let Some(d) = c.saved_delimited {
                    self.id(d);
                }
                if let Some(p) = c.async_settling {
                    self.id(p);
                }
                if let Some(p) = c.async_inner {
                    self.id(p);
                }
                if full {
                    for (_, p) in &c.asyncs {
                        self.id(*p);
                    }
                    for (g, _) in &c.guards {
                        self.id(*g);
                    }
                }
                // What the trail keeps of the continuation's worlds as captured: each before-image's references,
                // and the cells it overwrote. The objects it keeps images of live as long as it does, so their ids
                // are never another object's while the trail names them.
                if full && let Some(t) = &c.trail {
                    // Follow first-write order, the same stable positions available
                    // to the collector when it resumes a partial walk.
                    for i in 0..t.objs.len() {
                        let (id, o) = t.objs.entry_at(i).expect("ordered trail entry");
                        self.id(id);
                        nested.push(o);
                    }
                    for (cell, s) in &t.cells {
                        (self.0)(Ref::Cell(*cell));
                        self.val(&s.get());
                    }
                    for (s, p, e) in t.coroutines.values() {
                        if let Some(s) = s {
                            self.saved(s);
                        }
                        if let Some(p) = p {
                            self.id(*p);
                        }
                        if let Some(e) = e {
                            self.id(*e);
                        }
                    }
                }
            }
            Kind::StrIter { s, .. } => self.val(&Value::Str(*s)),
            Kind::Bytes(b) => self.id(b.store),
            // Its prototype slot, traced above, is its `ArrayBuffer`.
            Kind::Storage(_) => {}
            Kind::HostItems(hooks) => {
                self.val(&hooks[0]);
                self.val(&hooks[1]);
                self.val(&hooks[2]);
            }
            Kind::Namespace(ns) => {
                self.atom(ns.name);
                if !ns.is_root() {
                    self.id(ns.parent);
                }
            }
            Kind::Closure(c) => {
                self.slot_val(c.this);
                self.slot_val(c.home);
                self.slot_val(c.fields);
                if full {
                    for cell in c.upvals.iter() {
                        (self.0)(Ref::Cell(*cell));
                    }
                }
            }
            Kind::Native { data, name, .. } => {
                self.atom(*name);
                self.slot_val(*data);
            }
            Kind::Bound(b) => {
                self.val(&b.0);
                self.val(&b.1);
                if full {
                    self.vals(b.2.iter());
                }
            }
            Kind::Promise(p) => match &p.reactions {
                PromiseState::PendingNone => {}
                PromiseState::PendingOne(r) => self.reaction(r),
                PromiseState::PendingMany(list) => {
                    if full {
                        for r in &list.0 {
                            self.reaction(r);
                        }
                    }
                }
                PromiseState::Fulfilled(v) | PromiseState::Rejected(v) => self.slot_val(*v),
            },
            Kind::Generator(g) => {
                if full {
                    self.gen_state(g);
                }
            }
            Kind::ArrayIter { target, .. }
            | Kind::MapIter { target, .. }
            | Kind::ExoticIter { target, .. } => self.id(*target),
            Kind::Resolvers { promise, .. } => self.id(*promise),
            Kind::Cross(c) => {
                if full {
                    let values: Vec<Value> = crate::cross::values(c).collect();
                    self.vals(values.iter());
                }
            }
            Kind::Combinator(c) => {
                self.id(c.promise);
                if full {
                    self.vals(c.values.iter());
                }
            }
            Kind::IterHelper(h) => {
                use crate::builtins::iterator::HelperOp;
                self.val(&h.iter);
                self.val(&h.next);
                self.val(&h.site);
                match &h.op {
                    HelperOp::Map(f) | HelperOp::Filter(f) => self.val(f),
                    HelperOp::FlatMap(f, inner) => {
                        self.val(f);
                        if let Some((a, b)) = inner {
                            self.val(a);
                            self.val(b);
                        }
                    }
                    HelperOp::Wrap | HelperOp::Take(_) | HelperOp::Drop(_) => {}
                    #[cfg(feature = "labels")]
                    HelperOp::Label(_) | HelperOp::ArrayLike(_) => {}
                }
            }
            Kind::Url(u) => self.id(u.params),
            Kind::SearchParams(p) => {
                if let Some(u) = p.url {
                    self.id(u);
                }
            }
            Kind::AsyncGenerator(a) => {
                if let Some(id) = a.shared {
                    self.id(id);
                }
                if full {
                    self.gen_state(&a.state);
                    #[cfg(test)]
                    crate::collector::bounds::slots(a.queue.len());
                    for r in &a.queue {
                        self.val(&r.value);
                        self.id(r.promise);
                        self.id(r.ticket);
                    }
                }
            }
            Kind::Accessor(a) => {
                self.slot_val(a.get);
                self.slot_val(a.set);
            }
            Kind::AsyncFromSync { sync, next } => {
                self.id(*sync);
                self.slot_val(*next);
            }
            #[cfg(feature = "labels")]
            Kind::Labeled { value, .. } => self.val(value),
            #[cfg(feature = "labels")]
            Kind::LabeledText(t) => self.val(&t.value),
            #[cfg(feature = "labels")]
            Kind::LabeledFrom(f) => {
                self.val(&f.value);
                if full {
                    for (v, _) in f.inputs.iter() {
                        self.val(v);
                    }
                }
            }
        }
    }
}
