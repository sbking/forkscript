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
}

/// Every reference the VM holds outside its heap objects and cells: stacks, frames, globals, constants, the realm's
/// lazily made prototypes, jobs, coroutines, the host's calls (queued, in flight, settled), and the outcome.
pub fn roots(vm: &Vm, visit: &mut impl FnMut(Ref)) {
    roots_but(vm, false, visit);
}

/// [`roots`], without the compiled program's constants when `measuring`: a heap measurement counts a literal
/// only where the program stored it.
pub fn roots_but(vm: &Vm, measuring: bool, visit: &mut impl FnMut(Ref)) {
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
        t.vals(live.values());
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
    if !measuring {
        // Built-in code (`Array.fromAsync`, no positions) and dynamically loaded named modules
        // (`p.source != 0`): their atoms were made after the permanent ones, so they live by their
        // code, without billing the run's heap limit.
        for p in vm
            .protos
            .iter()
            .filter(|p| p.pos.is_empty() || p.source() != 0)
        {
            for a in p.atoms() {
                t.atom(a);
            }
        }
        t.vals(vm.consts.iter());
        for site in vm.templates_ref() {
            t.vals(site.cooked.iter().flatten());
            t.vals(site.raw.iter());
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
    if let Some(d) = vm.delimited {
        t.id(d);
    }
    for id in vm.template_objs_ref().iter().flatten() {
        t.id(*id);
    }
    for j in &vm.jobs {
        t.job(j);
    }
    for (p, _) in &vm.inbox {
        t.id(*p);
    }
    // A record a continuation owns (an async frame it parked) lives by the continuation, which traces its promise.
    for c in vm.coroutines.iter().filter(|c| c.owner.is_none()) {
        if let Some(s) = &c.saved {
            t.saved(s);
        }
        if let Some(p) = c.promise {
            t.id(p);
        }
        if let Some(e) = c.handler_env {
            t.id(e);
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
    for (p, v) in &h.unhandled {
        t.id(*p);
        t.val(v);
    }
    t.vals(h.modules_loaded.values());
    t.vals(h.namespaces.values());
    for a in h.host_namespaces.keys() {
        t.atom(*a);
    }
    if let Some(w) = vm.heap.worlds.as_deref()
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
pub fn children(o: &Obj, visit: &mut impl FnMut(Ref)) {
    head(o, visit);
    bulk(o, 0, usize::MAX, visit);
}

/// What `o` holds apart from its [`bulk`]: a bounded number of references, unless its kind keeps a list (a bound
/// function's arguments, a promise's reactions, a generator's saved stack).
pub fn head(o: &Obj, visit: &mut impl FnMut(Ref)) {
    Tracer(visit).head(o);
}

/// [`head`] without anything a continuation's trail keeps, which the collector traces an entry at a time
/// ([`trail_entry`], [`image_at`]).
pub fn head_shallow(o: &Obj, visit: &mut impl FnMut(Ref)) {
    let mut nested = Vec::new();
    Tracer(visit).head_one(o, &mut nested, false);
}

/// Where a trail's entries are, for [`trail_entry`]: its before-images, then its cells, then its coroutines.
pub const TRAIL_PARTS: u8 = 3;

/// What [`trail_entry`] left for the caller to trace of an entry.
pub enum Entry<'t> {
    /// Nothing: the entry is traced.
    Done,
    /// The before-image of the object whose id it visited.
    Image(&'t std::sync::Arc<Obj>),
    /// A coroutine's saved frames, which may be long ([`saved_at`]).
    Saved(&'t SavedFrame),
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
            Some(s.as_deref().map_or(Entry::Done, Entry::Saved))
        }
    }
}

/// How many parts [`saved_at`] traces saved frames `s` in: each of its frames, then each slot of its stack.
pub fn saved_len(s: &SavedFrame) -> usize {
    usize::from(s.frame.is_some()) + s.above.len() + s.stack.len()
}

/// The frame that is the `i`-th part of saved frames `s`, if that part is a frame rather than a stack slot.
fn saved_frame(s: &SavedFrame, i: usize) -> Option<&Frame> {
    let first = usize::from(s.frame.is_some());
    if i < first {
        s.frame.as_deref()
    } else {
        s.above.get(i - first).map(|f| &**f)
    }
}

/// How many fields the `i`-th part of saved frames `s` has (see [`saved_at`]): a frame's arguments beyond its
/// parameters, its upvalues and what its kind keeps, which may be many; a stack slot is one.
pub fn saved_part_len(s: &SavedFrame, i: usize) -> usize {
    saved_frame(s, i).map_or(1, frame_len)
}

/// Visits fields `from` to `to` of the `i`-th part of saved frames `s` (see [`saved_len`] and [`saved_part_len`]) as
/// [`head`] would, so one wide frame is traced a range of its fields at a time.
pub fn saved_at(s: &SavedFrame, i: usize, from: usize, to: usize, visit: &mut impl FnMut(Ref)) {
    let mut t = Tracer(visit);
    if let Some(f) = saved_frame(s, i) {
        t.frame_fields(f, from, to);
    } else if from == 0
        && to > 0
        && let Some(slot) = s
            .stack
            .get(i - usize::from(s.frame.is_some()) - s.above.len())
    {
        t.slots(std::slice::from_ref(slot));
    }
}

/// How many fields [`Tracer::frame_fields`] has for frame `f`: its extra arguments, then its upvalues, then what its
/// kind keeps.
fn frame_len(f: &Frame) -> usize {
    f.extra.len() + f.upvals.len() + 1
}

/// Visits every reference saved frames `s` hold, as [`head`] would.
pub fn saved(s: &SavedFrame, visit: &mut impl FnMut(Ref)) {
    Tracer(visit).saved(s);
}

/// The slots of `o` from `from` to `to`, of the [`bulk_len_of::<true>`] there are: its properties (key and value), then its
/// elements or entries. These are what may be long, which the collector traces a range at a time.
pub fn bulk(o: &Obj, from: usize, to: usize, visit: &mut impl FnMut(Ref)) {
    bulk_of::<true>(o, from, to, visit)
}

/// [`bulk`], with `WeakMap` and `WeakSet` entries traced as a Map's unless `EPHEMERONS`: the collector's marking
/// traces so in a run that has made no weak table, where it is the same thing, at what tracing cost before weak tables.
pub fn bulk_of<const EPHEMERONS: bool>(
    o: &Obj,
    from: usize,
    to: usize,
    visit: &mut impl FnMut(Ref),
) {
    let mut t = Tracer(visit);
    let props = &o.props.items;
    for p in range(props, from, to) {
        t.atom(p.key);
        t.val(&p.value());
    }
    let (from, to) = (
        from.saturating_sub(props.len()),
        to.saturating_sub(props.len()),
    );
    match &o.kind {
        Kind::Array(items) | Kind::Arguments(items) => t.vals(range(items, from, to)),
        Kind::ListIter { items, .. } => t.vals(range(items, from, to)),
        Kind::Map(m) | Kind::Set(m) => {
            for (k, v) in range(m.slots(), from, to).iter().flatten() {
                t.val(k);
                t.val(v);
            }
        }
        Kind::WeakMap(m) | Kind::WeakSet(m) if !EPHEMERONS => {
            for (k, v) in range(m.slots(), from, to).iter().flatten() {
                t.val(k);
                t.val(v);
            }
        }
        // WeakMap and WeakSet entries are ephemerons, traced by the collector and heap meter.
        _ => {}
    }
}

/// How many slots [`bulk_of`] has for `o`.
pub fn bulk_len_of<const EPHEMERONS: bool>(o: &Obj) -> usize {
    o.props.items.len()
        + match &o.kind {
            Kind::Array(items) | Kind::Arguments(items) => items.len(),
            Kind::ListIter { items, .. } => items.len(),
            Kind::Map(m) | Kind::Set(m) => m.slots().len(),
            Kind::WeakMap(m) | Kind::WeakSet(m) if !EPHEMERONS => m.slots().len(),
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
            Value::Str(s) => (self.0)(Ref::Str(*s)),
            _ => {}
        }
    }

    fn vals<'a>(&mut self, vs: impl IntoIterator<Item = &'a Value>) {
        for v in vs {
            self.val(v);
        }
    }

    fn slots(&mut self, slots: &[Slot]) {
        for s in slots {
            if let Ok(c) = u32::try_from(s.0) {
                (self.0)(Ref::Cell(c));
            }
            self.val(&s.get());
        }
    }

    fn frame(&mut self, f: &Frame) {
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
        if let Some(f) = &s.frame {
            self.frame(f);
        }
        for f in &s.above {
            self.frame(f);
        }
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
            Job::Reaction(r, o, _) => {
                self.reaction(r);
                self.outcome(o);
            }
            Job::Thenable {
                promise,
                thenable,
                then,
                env,
            } => {
                self.id(*promise);
                self.val(thenable);
                self.val(then);
                if let Some(e) = env {
                    self.id(*e);
                }
            }
        }
    }

    fn reaction(&mut self, r: &Reaction) {
        match r {
            Reaction::Then {
                on_ful,
                on_rej,
                derived,
                env,
            } => {
                self.val(on_ful);
                self.val(on_rej);
                self.id(*derived);
                if let Some(e) = env {
                    self.id(*e);
                }
            }
            Reaction::Await(_) | Reaction::Program => {}
            Reaction::Cross(id) => self.id(*id),
            Reaction::Resolve(t) => self.id(*t),
            Reaction::Comb { comb, .. } => self.id(*comb),
            Reaction::Finally {
                cleanup,
                derived,
                env,
            } => {
                self.val(cleanup);
                self.id(*derived);
                if let Some(e) = env {
                    self.id(*e);
                }
            }
            Reaction::Restore { derived, outcome } => {
                self.id(*derived);
                self.outcome(outcome);
            }
            Reaction::AwaitGen(g) | Reaction::GenReturn(g) => self.id(*g),
            Reaction::FromSync { made, close, .. } => {
                self.id(*made);
                if let Some(c) = close {
                    self.id(*c);
                }
            }
        }
    }

    fn head(&mut self, o: &Obj) {
        let mut nested = Vec::new();
        self.head_one(o, &mut nested, true);
        while let Some(img) = nested.pop() {
            self.head_one(img, &mut nested, true);
            // A before-image is not a heap object, so neither the collector's ephemeron scan nor the meter's ever
            // reaches it as a weak table: a `WeakMap` or `WeakSet` image's entries are traced strongly here, or a
            // value only it keeps would be freed and its id reused under the trail.
            bulk_of::<false>(img, 0, usize::MAX, &mut *self.0);
        }
    }

    /// [`head`] of `o` alone, its trail's before-images going to `nested`; without its trail at all unless `trail`.
    fn head_one<'a>(&mut self, o: &'a Obj, nested: &mut Vec<&'a Obj>, trail: bool) {
        if let Some(p) = o.proto {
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
            Kind::StrIter { s, .. } => self.val(&Value::Str(*s)),
            Kind::Bytes(b) => self.id(b.store),
            // Its prototype slot, traced above, is its `ArrayBuffer`.
            Kind::Storage(_) => {}
            Kind::Namespace(ns) => {
                self.atom(ns.name);
                if !ns.is_root() {
                    self.id(ns.parent);
                }
            }
            Kind::Closure(c) => {
                self.val(&c.this);
                self.val(&c.home);
                self.val(&c.fields);
                for cell in c.upvals.iter() {
                    (self.0)(Ref::Cell(*cell));
                }
            }
            Kind::Native { data, name, .. } => {
                self.atom(*name);
                self.val(data);
            }
            Kind::Bound(b) => {
                self.val(&b.0);
                self.val(&b.1);
                self.vals(b.2.iter());
            }
            Kind::Promise(p) => {
                match &p.state {
                    PromiseState::Pending => {}
                    PromiseState::Fulfilled(v) | PromiseState::Rejected(v) => self.val(v),
                }
                for sr in &p.reactions {
                    self.reaction(&sr.reaction);
                    if let Some(s) = sr.sched {
                        self.id(s);
                    }
                }
            }
            Kind::Generator(g) => self.gen_state(g),
            Kind::ArrayIter { target, .. }
            | Kind::MapIter { target, .. }
            | Kind::ExoticIter { target, .. } => self.id(*target),
            Kind::Resolvers { promise, .. } => self.id(*promise),
            Kind::Cross(c) => {
                let values: Vec<Value> = crate::cross::values(c).collect();
                self.vals(values.iter());
            }
            Kind::Combinator(c) => {
                self.id(c.promise);
                self.vals(c.values.iter());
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
                }
            }
            Kind::Url(u) => self.id(u.params),
            Kind::SearchParams(p) => {
                if let Some(u) = p.url {
                    self.id(u);
                }
            }
            Kind::AsyncGenerator(a) => {
                self.gen_state(&a.state);
                for r in &a.queue {
                    self.val(&r.value);
                    self.id(r.promise);
                }
            }
            Kind::Accessor(a) => {
                self.val(&a.get);
                self.val(&a.set);
            }
            Kind::AsyncFromSync { sync, next } => {
                self.id(*sync);
                self.val(next);
            }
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
                for (k, f) in &s.clauses {
                    self.atom(*k);
                    self.val(f);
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
                if let Some(p) = h.async_inner {
                    self.id(p);
                }
            }
            Kind::HandlerEnv(e) => {
                self.id(e.spec);
                if let Some(p) = e.parent {
                    self.id(p);
                }
                if let Some(p) = e.async_settling {
                    self.id(p);
                }
                if let Some(p) = e.async_inner {
                    self.id(p);
                }
            }
            Kind::DelimitedScheduler(d) => {
                for j in &d.queue {
                    self.job(j);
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
                if let Some(s) = &c.saved {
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
                for (_, p) in &c.asyncs {
                    self.id(*p);
                }
                for (g, _) in &c.guards {
                    self.id(*g);
                }
                // What the trail keeps of the continuation's worlds as captured: each before-image's references,
                // and the cells it overwrote. The objects it keeps images of live as long as it does, so their ids
                // are never another object's while the trail names them.
                if trail && let Some(t) = &c.trail {
                    for (id, o) in &t.objs {
                        self.id(*id);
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
        }
    }
}
