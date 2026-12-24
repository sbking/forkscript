//! Map, Set, Promise, generators and built-in iterators.

use super::{arg, fuel};
use crate::native::{
    FOR_OF_SLOTS, Flow, ForOf, Frame, Input, Step, enter_for_of, enter_for_of_sub,
};
use crate::object::*;
use crate::value::{Id, Slot, Value};
use crate::vm::{Reaction, Res, Vm};

pub fn setup(vm: &mut Vm) {
    let mp = vm.realm.map_proto;
    vm.ctor("Map", 0, map_ctor, mp, Value::Undef);
    super::accessors(vm, mp, &["size"]);
    vm.fast_method(mp, "get", 1, map_get, FastMath::MapGet);
    vm.fast_method(mp, "has", 1, map_has::<false>, FastMath::MapHas);
    vm.fast_method(mp, "set", 2, map_set, FastMath::MapSet);
    vm.methods(
        mp,
        &[
            ("getOrInsert", 2, super::sets::map_get_or_insert),
            (
                "getOrInsertComputed",
                2,
                super::sets::map_get_or_insert_computed,
            ),
            ("delete", 1, map_delete::<false>),
            ("clear", 0, map_clear::<false>),
            ("keys", 0, map_keys),
            ("values", 0, map_values::<false>),
            ("entries", 0, map_entries::<false>),
            ("forEach", 1, map_for_each::<false>),
        ],
    );
    let ek = vm.atoms.intern_static("entries");
    let entries = vm.get_obj(mp, ek);
    vm.define_hidden(mp, SYM_ITERATOR, entries);

    let sp = vm.realm.set_proto;
    vm.ctor("Set", 0, set_ctor, sp, Value::Undef);
    super::accessors(vm, sp, &["size"]);
    vm.fast_method(sp, "has", 1, map_has::<true>, FastMath::SetHas);
    vm.fast_method(sp, "add", 1, set_add, FastMath::SetAdd);
    vm.methods(
        sp,
        &[
            ("delete", 1, map_delete::<true>),
            ("clear", 0, map_clear::<true>),
        ],
    );
    let values = vm.method(sp, "values", 0, map_values::<true>);
    vm.method(sp, "entries", 0, map_entries::<true>);
    let keys = vm.atoms.intern_static("keys");
    vm.define_hidden(sp, keys, values);
    vm.define_hidden(sp, SYM_ITERATOR, values);
    vm.method(sp, "forEach", 1, map_for_each::<true>);

    let pp = vm.realm.promise_proto;
    let promise = vm.ctor("Promise", 1, promise_ctor, pp, Value::Undef);
    // The inner native runs the iterator so the outer frame can catch an abrupt close.
    let collect = vm.native_fn("", 3, collect_items, Value::Undef);
    let combinators: [(&'static str, crate::vm::NativeFn); 4] = [
        ("all", promise_combinator::<ALL>),
        ("allSettled", promise_combinator::<ALL_SETTLED>),
        ("race", promise_combinator::<RACE>),
        ("any", promise_combinator::<ANY>),
    ];
    for (name, f) in combinators {
        let v = vm.native_fn(name, 1, f, collect);
        let key = vm.atoms.intern(name);
        vm.define_hidden(promise, key, v);
    }
    vm.methods(
        promise,
        &[
            ("resolve", 1, promise_resolve),
            ("reject", 1, promise_reject),
            ("withResolvers", 0, promise_with_resolvers),
            ("try", 1, promise_try),
        ],
    );
    // Combinators are not callbacks: `[p].map(Promise.resolve)` must ask for an arrow function.
    for name in [
        "all",
        "allSettled",
        "race",
        "any",
        "resolve",
        "reject",
        "withResolvers",
        "try",
    ] {
        let key = vm.atoms.intern(name);
        if let Value::Obj(f) = vm.get_obj(promise, key) {
            vm.heap[f as usize].flags |= NOT_CALLBACK;
        }
    }
    let then = vm.method(pp, "then", 2, promise_then);
    vm.realm.promise_then = then.as_obj().unwrap_or(0);
    vm.methods(
        pp,
        &[("catch", 1, promise_catch), ("finally", 1, promise_finally)],
    );

    // `Iterator.prototype.next` is `builtins::iterator`'s.
    let ip = vm.realm.iter_proto;
    let self_iter = vm.native_fn("[Symbol.iterator]", 0, iter_self, Value::Undef);
    vm.define_hidden(ip, SYM_ITERATOR, self_iter);

    let gp = vm.realm.generator_proto;
    vm.fast_method(
        gp,
        "next",
        1,
        gen_next,
        crate::object::FastMath::GeneratorNext,
    );
    vm.methods(gp, &[("return", 1, gen_return), ("throw", 1, gen_throw)]);
}

// ---------- Map and Set ----------

/// The receiver of a Map method (`SET` false) or a Set method (`SET` true).
fn map_of<const SET: bool>(vm: &mut Vm, this: &Value, what: &str) -> Result<Id, Value> {
    if let Value::Obj(id) = this {
        match vm.heap[*id as usize].kind {
            Kind::Map(_) if !SET => return Ok(*id),
            Kind::Set(_) if SET => return Ok(*id),
            _ => {}
        }
    }
    let ty = if SET { "Set" } else { "Map" };
    Err(super::incompatible(
        vm,
        &format!("{ty}.prototype.{what}"),
        this,
    ))
}

#[inline(always)]
fn map_table(vm: &mut Vm, id: Id) -> &mut OrderedMap {
    match &mut vm.heap[id as usize].kind {
        Kind::Map(m) => m,
        _ => unreachable!("checked by map_of"),
    }
}

#[inline(always)]
fn map_table_ref(vm: &Vm, id: Id) -> &OrderedMap {
    match &vm.heap[id as usize].kind {
        Kind::Map(m) => m,
        _ => unreachable!("checked by map_of"),
    }
}

#[inline(always)]
fn set_table(vm: &mut Vm, id: Id) -> &mut OrderedSet {
    match &mut vm.heap[id as usize].kind {
        Kind::Set(s) => s,
        _ => unreachable!("checked by map_of"),
    }
}

#[inline(always)]
fn set_table_ref(vm: &Vm, id: Id) -> &OrderedSet {
    match &vm.heap[id as usize].kind {
        Kind::Set(s) => s,
        _ => unreachable!("checked by map_of"),
    }
}

/// The reference's `fillCollection` into the Map or Set in the frame's first own slot: for a Map, `$IsObject`, then
/// `$Table("add")`, for each entry; for a Set, `$Table("add")` for each value.
pub(crate) struct FillCollection;

impl ForOf for FillCollection {
    fn item(vm: &mut Vm, fr: Frame, x: Value) -> Result<Flow, Value> {
        let id = fr.slot(vm, FOR_OF_SLOTS).obj().unwrap_or(0);
        if matches!(vm.heap[id as usize].kind, Kind::Set(_)) {
            let key = vm.map_key(&x);
            let entry_key = vm.map_entry_key(key, x);
            set_table(vm, id).add(key, entry_key);
            fuel::native(vm);
            return Ok(Flow::Next);
        }
        fuel::native(vm);
        if vm.obj_through(x).is_none() {
            return Err(vm.type_error("new Map(...) expects [key, value] pairs as entry objects."));
        }
        match crate::native::read_entry(vm, fr, x, FOR_OF_SLOTS + 1)? {
            Ok((k, v)) => map_entry(vm, id, k, v),
            Err(flow) => Ok(flow),
        }
    }

    fn returned(vm: &mut Vm, fr: Frame, r: crate::value::Slot) -> Result<Flow, Value> {
        let id = fr.slot(vm, FOR_OF_SLOTS).obj().unwrap_or(0);
        match crate::native::entry_read(vm, fr, r.get(), FOR_OF_SLOTS + 1)? {
            Ok((k, v)) => map_entry(vm, id, k, v),
            Err(flow) => Ok(flow),
        }
    }

    fn finish(vm: &mut Vm, fr: Frame) -> Res {
        Ok(fr.get(vm, FOR_OF_SLOTS))
    }
}

/// One entry of `new Map(iterable)`, read.
fn map_entry(vm: &mut Vm, id: Id, k: Value, v: Value) -> Result<Flow, Value> {
    vm.ask_map_key_if_labeled(&k)?;
    let key = vm.map_key(&k);
    let entry_key = vm.map_entry_key(key, k);
    map_table(vm, id).set(key, entry_key, v);
    fuel::native(vm);
    Ok(Flow::Next)
}

fn map_ctor(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    if !matches!(this, Value::Uninit) {
        return Err(vm.type_error("Constructor Map requires 'new'"));
    }
    let proto = vm.realm.map_proto;
    let id = vm.alloc(Obj::new(Some(proto), Kind::Map(Box::default())));
    let src = arg(args, 0);
    if !src.is_nullish() {
        fuel::method(vm);
        let op = crate::native::NativeOp::FillCollection;
        // The map, then where an entry is kept while a getter of it runs (see `native::read_entry`).
        let own = [Value::Obj(id), Value::Undef, Value::Num(0.0), Value::Undef];
        return enter_for_of(vm, op, callee, Value::Undef, src, &own);
    }
    Ok(Value::Obj(id))
}

fn set_ctor(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    if !matches!(this, Value::Uninit) {
        return Err(vm.type_error("Constructor Set requires 'new'"));
    }
    let proto = vm.realm.set_proto;
    let id = vm.alloc(Obj::new(Some(proto), Kind::Set(Box::default())));
    let src = arg(args, 0);
    if !src.is_nullish() {
        fuel::method(vm);
        let op = crate::native::NativeOp::FillCollection;
        return enter_for_of(vm, op, callee, Value::Undef, src, &[Value::Obj(id)]);
    }
    Ok(Value::Obj(id))
}

fn map_get(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = map_of::<false>(vm, &this, "get")?;
    let Some(key) = vm.lookup_map_key(&arg(args, 0)) else {
        return Ok(Value::Undef);
    };
    Ok(map_table_ref(vm, id).get(key).unwrap_or_default())
}

fn map_set(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = map_of::<false>(vm, &this, "set")?;
    let key = vm.map_key(&arg(args, 0));
    let entry_key = vm.map_entry_key(key, arg(args, 0));
    map_table(vm, id).set(key, entry_key, arg(args, 1));
    Ok(this)
}

fn set_add(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = map_of::<true>(vm, &this, "add")?;
    let key = vm.map_key(&arg(args, 0));
    let entry_key = vm.map_entry_key(key, arg(args, 0));
    set_table(vm, id).add(key, entry_key);
    Ok(this)
}

/// `Set.prototype.has`, `Map.prototype.has`, and `Map.prototype.get` (used by `sets::builtin_has` and `fast_math_of`).
pub(crate) const SET_HAS: crate::vm::NativeFn = map_has::<true>;
pub(crate) const MAP_HAS: crate::vm::NativeFn = map_has::<false>;
pub(crate) const MAP_GET: crate::vm::NativeFn = map_get;
pub(crate) const MAP_SET: crate::vm::NativeFn = map_set;
pub(crate) const SET_ADD: crate::vm::NativeFn = set_add;

fn map_has<const SET: bool>(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = map_of::<SET>(vm, &this, "has")?;
    let Some(key) = vm.lookup_map_key(&arg(args, 0)) else {
        return Ok(Value::Bool(false));
    };
    let found = if SET {
        set_table_ref(vm, id).has(key)
    } else {
        map_table_ref(vm, id).has(key)
    };
    Ok(Value::Bool(found))
}

fn map_delete<const SET: bool>(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let id = map_of::<SET>(vm, &this, "delete")?;
    let Some(key) = vm.lookup_map_key(&arg(args, 0)) else {
        return Ok(Value::Bool(false));
    };
    let deleted = if SET {
        set_table(vm, id).delete(key)
    } else {
        map_table(vm, id).delete(key)
    };
    Ok(Value::Bool(deleted))
}

fn map_clear<const SET: bool>(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    let id = map_of::<SET>(vm, &this, "clear")?;
    if SET {
        set_table(vm, id).clear();
    } else {
        map_table(vm, id).clear();
    }
    Ok(Value::Undef)
}

fn map_for_each<const SET: bool>(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    // The reference's `collectionForEach`, over `$Table("entries")`.
    fuel::method(vm);
    let id = map_of::<SET>(vm, &this, "forEach")?;
    fuel::receiver_then_loop(vm);
    let label = if SET { "Set.forEach" } else { "Map.forEach" };
    let f = super::require_callback(vm, &arg(args, 0), label)?;
    fuel::native(vm);
    fuel::native(vm);
    let op = crate::native::NativeOp::MapForEach;
    vm.enter_native(
        op,
        callee,
        Value::Obj(id),
        &[f, arg(args, 1), Value::Num(0.0)],
    )
}

/// The step of a Map's or Set's `forEach`: entries added while it runs are visited too.
pub(crate) fn map_for_each_step(
    vm: &mut Vm,
    fr: Frame,
    input: crate::native::Input,
) -> Result<crate::native::Step, Value> {
    use crate::native::{Input, Step};
    let this = fr.this_slot(vm);
    let id = this.obj().unwrap_or(0);
    // The logical position to continue from (see `OrderedMap`), exact in a slot up to 2^53.
    let mut at = fr.index(vm, 2) as u64;
    match input {
        Input::Returned(_) => fuel::step(vm),
        Input::Threw(e) => return Err(e),
        Input::Start | Input::Finished(_) => {}
    }
    let next = match &vm.heap[id as usize].kind {
        Kind::Map(m) => m.next_entry(&mut at),
        Kind::Set(s) => s.next_entry(&mut at).map(|k| (k, k)),
        _ => None,
    };
    if let Some((k, v)) = next {
        fr.set_index(vm, 2, at as usize);
        let (f, this_arg) = (fr.slot(vm, 0), fr.slot(vm, 1));
        return fr.call_slots(vm, f, this_arg, [Slot::pack(v), Slot::pack(k), this]);
    }
    vm.bytecode_builtin();
    Ok(Step::Done(Value::Undef))
}

fn map_iter<const SET: bool>(vm: &mut Vm, this: &Value, name: &str, kind: IterKind) -> Res {
    let id = map_of::<SET>(vm, this, name)?;
    let proto = vm.realm.iter_proto;
    Ok(Value::Obj(vm.alloc(Obj::new(
        Some(proto),
        Kind::MapIter {
            target: id,
            pos: 0,
            kind,
        },
    ))))
}

fn map_keys(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    map_iter::<false>(vm, &this, "keys", IterKind::Keys)
}

fn map_values<const SET: bool>(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    map_iter::<SET>(vm, &this, "values", IterKind::Values)
}

fn map_entries<const SET: bool>(vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    map_iter::<SET>(vm, &this, "entries", IterKind::Entries)
}

// ---------- iterators and generators ----------

fn iter_self(_vm: &mut Vm, this: Value, _args: &[Value], _: Id) -> Res {
    Ok(this)
}

/// A generator method called as a native (`mode` 0 for `next`, 1 for `return`, 2 for `throw`): a generator that
/// runs does so in a frame, which answers with the iterator result.
fn gen_resume(vm: &mut Vm, this: &Value, mode: u8, v: Value, callee: Id) -> Res {
    let Value::Obj(id) = *this else {
        return Err(vm.type_error("Generator method called on incompatible receiver"));
    };
    match vm.heap[id as usize].kind {
        Kind::Generator(GenState::Suspended(_)) => {}
        Kind::Generator(_) => {
            // A generator that is done or running does not run: the answer is at hand.
            if let Some((value, done)) = vm.native_resume(id, mode, v)? {
                return Ok(vm.iter_result(value, done));
            }
        }
        _ => return Err(vm.type_error("Generator method called on incompatible receiver")),
    }
    let op = crate::native::NativeOp::Collections;
    let slots = [Value::Obj(id), Value::Num(mode as f64), v];
    vm.enter_native_sub(op, super::sets::GEN_RESUME, callee, Value::Undef, &slots)
}

/// `Vm::native_resume` for the frame `fr` on top, with what the generator throws and does not catch coming back to
/// the frame as `Input::Threw`. A `return` or `throw` request unwinds while the frame's step runs, which must not
/// carry the throw past the frame: when the frame is the base of a run, that would unwind the frames below it twice.
pub(crate) fn resume_catching(
    vm: &mut Vm,
    fr: Frame,
    g: Id,
    mode: u8,
    v: Value,
) -> Result<Option<(Value, bool)>, Value> {
    let sp = (vm.stack.len() - fr.base()) as u32;
    vm.handlers_mut().push(crate::vm::Handler {
        pc: crate::native::THREW as u32,
        sp,
    });
    let r = vm.native_resume(g, mode, v);
    if !matches!(r, Ok(None)) {
        vm.handlers_mut().pop();
    }
    r
}

/// The step of a generator method's frame: resumes the generator, then answers with what it yielded or returned.
pub(crate) fn gen_resume_step(vm: &mut Vm, fr: Frame, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let g = fr.slot(vm, 0).obj().unwrap_or(0);
            let (mode, v) = (fr.index(vm, 1) as u8, fr.get(vm, 2));
            match resume_catching(vm, fr, g, mode, v)? {
                None => Ok(Step::Pushed),
                Some((value, done)) => Ok(Step::Done(vm.iter_result(value, done))),
            }
        }
        Input::Returned(r) => Ok(Step::Done(vm.iter_result(r.get(), false))),
        Input::Finished(r) => Ok(Step::Done(vm.iter_result(r.get(), true))),
        Input::Threw(e) => Err(e),
    }
}

pub(crate) fn gen_next(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    gen_resume(vm, &this, 0, arg(args, 0), callee)
}

fn gen_return(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    gen_resume(vm, &this, 1, arg(args, 0), callee)
}

fn gen_throw(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    gen_resume(vm, &this, 2, arg(args, 0), callee)
}

// ---------- Promise ----------

fn promise_ctor(vm: &mut Vm, this: Value, args: &[Value], callee: Id) -> Res {
    if !matches!(this, Value::Uninit) {
        return Err(vm.type_error("Promise constructor cannot be invoked without 'new'"));
    }
    let executor = arg(args, 0);
    #[cfg(feature = "labels")]
    let executor = vm.labeled_callable(executor)?;
    if !super::supported_callback(vm, &executor) {
        if vm.type_of(&executor) == "function" {
            return Err(vm.type_error(
                "new Promise(...) cannot use this callable as an executor; wrap it in an arrow function, e.g. (resolve, reject) => fn(resolve, reject).",
            ));
        }
        return Err(vm.type_error(
            "new Promise(...) expects an executor function (e.g. new Promise((resolve, reject) => { ... })).",
        ));
    }
    let p = vm.new_promise();
    let (res, rej) = vm.create_resolvers(p);
    let kind = crate::promise::EXECUTOR;
    crate::promise::enter_settle(
        vm,
        Value::Obj(callee),
        kind,
        Value::Obj(p),
        rej,
        Value::Undef,
        executor,
        Value::Undef,
        &[res, rej],
    )
}

fn promise_resolve(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    Ok(Value::Obj(vm.promise_resolve(arg(args, 0))))
}

fn promise_reject(vm: &mut Vm, _this: Value, args: &[Value], _: Id) -> Res {
    let p = vm.new_promise();
    // A new throw, at this call.
    vm.thrown = None;
    vm.reject(p, arg(args, 0));
    Ok(Value::Obj(p))
}

// The Promise statics share their implementation and diagnostics.
const ALL: u8 = 0;
const ALL_SETTLED: u8 = 1;
const ANY: u8 = 2;
const RACE: u8 = 3;
const COMBINATOR_NAMES: [&str; 4] = ["all", "allSettled", "any", "race"];

/// Register each member before advancing the iterator. Only a protected dense
/// array has a known length and no guest code between elements.
fn promise_combinator<const K: u8>(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    #[cfg(feature = "labels")]
    let (items, iter_set) = {
        let items = arg(args, 0);
        if items.is_lbl() {
            let (inner, set) = vm.unlabel(&items);
            if vm.is_iterable(&inner) {
                match vm.decide(crate::labels::DecisionKind::Iterate, set, None) {
                    Ok(_) => (inner, set),
                    Err(e) if vm.fatal.is_some() => return Err(e),
                    Err(e) => return Ok(rejected(vm, e)),
                }
            } else {
                (inner, 0)
            }
        } else {
            (items, 0)
        }
    };
    #[cfg(not(feature = "labels"))]
    let items = arg(args, 0);
    if !vm.is_iterable(&items) {
        let d = vm.describe_data(&items);
        let name = COMBINATOR_NAMES[K as usize];
        let e = vm.type_error(&format!(
            "Promise.{name} expects a synchronous iterable, received {d}."
        ));
        return Ok(rejected(vm, e));
    }
    // The reference adds the items in its internal `$vmCombine`, a back-edge each, after its own call.
    fuel::native(vm);
    #[cfg(feature = "labels")]
    if iter_set != 0 {
        // The label wrapper around this call or its `COMBINE` frame relabels the returned promise, and `await`,
        // `then`, `catch` and `finally` on a labeled promise relabel what it settles to.
        vm.label_seen(iter_set);
    }
    let kind = match K {
        ALL => CombKind::All,
        ALL_SETTLED => CombKind::AllSettled,
        ANY => CombKind::Any,
        _ => CombKind::Race,
    };
    let result = vm.new_promise();
    if let Value::Obj(id) = items
        && let Kind::Array(values) = &vm.heap[id as usize].kind
        && vm.heap[id as usize].flags & SPARSE == 0
        && vm.array_walked(id)
    {
        let n = values.len();
        if n == 0 {
            finish_empty(vm, result, kind);
        } else {
            let comb = combination(vm, result, kind, Some(n));
            // Keep the iterator allocation and back-edge fuel of the prelude walk.
            let it = vm.get_iterator(&items)?;
            let next = vm.record_next_of(&items, &it)?;
            let mut index = 0;
            while let Some(item) = vm.iter_step_with(&it, next)? {
                #[cfg(feature = "labels")]
                let item = label_thenable(vm, item, iter_set);
                subscribe(vm, comb, index, item);
                index += 1;
                fuel::step(vm);
            }
        }
        vm.bytecode_builtin();
        let p = Value::Obj(result);
        #[cfg(feature = "labels")]
        let p = vm.relabel(p, iter_set);
        return Ok(p);
    }
    let collect = vm.native_data(callee);
    let op = crate::native::NativeOp::Collections;
    let comb = combination(vm, result, kind, None);
    let slots = [collect, items, Value::Obj(comb)];
    vm.enter_native_sub(op, super::sets::COMBINE, callee, Value::Undef, &slots)
}

/// The iterator and its caller share one control object. The existing world
/// trail copies it even when the program shares ordinary objects across shots.
fn combination(vm: &mut Vm, promise: Id, kind: CombKind, length: Option<usize>) -> Id {
    let n = length.unwrap_or(0);
    let proto = vm.realm.object_proto;
    vm.alloc(Obj::new(
        Some(proto),
        Kind::Combinator(Box::new(Combinator {
            kind,
            promise,
            values: if kind == CombKind::Race {
                Vec::new()
            } else {
                vec![Value::Undef; n]
            },
            remaining: length.unwrap_or(1),
            decided: false,
        })),
    ))
}

#[inline]
fn subscribe(vm: &mut Vm, comb: Id, index: u32, item: Value) {
    let p = vm.promise_resolve(item);
    vm.perform_then(p, Reaction::Comb { comb, index });
}

fn finish_empty(vm: &mut Vm, promise: Id, kind: CombKind) {
    if kind == CombKind::Race {
        let e = vm.type_error(
            "Promise.race([]) would never settle; provide at least one promise or value.",
        );
        locate_call(vm, &e);
        vm.reject(promise, e);
    } else {
        vm.complete_combination(promise, kind, Vec::new(), None);
    }
}

/// Iteration failures reject the original result. Already subscribed inputs
/// still get their jobs, including those that call a thenable's method.
pub(crate) fn combine_step(vm: &mut Vm, fr: Frame, input: Input) -> Result<Step, Value> {
    let comb = fr.slot(vm, 2);
    if matches!(input, Input::Start) {
        let (collect, items) = (fr.slot(vm, 0), fr.slot(vm, 1));
        #[cfg(feature = "labels")]
        let labels = Slot::index(vm.label_mode_labels() as usize);
        #[cfg(not(feature = "labels"))]
        let labels = Slot::UNDEF;
        return Ok(fr.catching_list(
            vm,
            collect,
            Slot::UNDEF,
            &[items, comb, labels],
            Step::CallUncounted,
        ));
    }
    let Some(id) = comb.obj() else {
        return Err(vm.type_error("Invalid promise combination."));
    };
    let Kind::Combinator(c) = &mut vm.heap[id as usize].kind else {
        return Err(vm.type_error("Invalid promise combination."));
    };
    let promise = c.promise;
    match input {
        Input::Returned(_) => {
            // Release the iteration's own count only after the final next().
            c.remaining = c.remaining.saturating_sub(1);
            if !c.decided && c.remaining == 0 {
                c.decided = true;
                let kind = c.kind;
                let values = std::mem::take(&mut c.values);
                if values.is_empty() {
                    finish_empty(vm, promise, kind);
                } else {
                    vm.complete_combination(promise, kind, values, None);
                }
            }
            vm.bytecode_builtin();
        }
        Input::Threw(e) if vm.fatal.is_some() => return Err(e),
        Input::Threw(e) if !c.decided => {
            c.decided = true;
            locate_call(vm, &e);
            vm.reject(promise, e);
        }
        _ => {}
    }
    Ok(Step::Done(Value::Obj(promise)))
}

/// A potential thenable takes the iterable's labels. Native promises and
/// primitives stay unwrapped to keep the same job order as an unlabeled call.
#[cfg(feature = "labels")]
fn label_thenable(vm: &mut Vm, item: Value, set: u32) -> Value {
    if set != 0 {
        let raw = vm.see_through(item);
        if matches!(raw, Value::Obj(_)) && vm.as_promise(&raw).is_none() {
            return vm.relabel(item, set);
        }
    }
    item
}

/// The step of `Array.fromAsync` over the prelude function it builds: calls the function with its (unlabeled)
/// arguments and settles the promise it returns, relabeled as the source was.
#[cfg(feature = "labels")]
pub(crate) fn from_async_step(vm: &mut Vm, fr: Frame, input: Input) -> Result<Step, Value> {
    match input {
        Input::Start => {
            let (f, this, argc) = (fr.slot(vm, 0), fr.slot(vm, 1), fr.index(vm, 3));
            let at = fr.base() + 4;
            let Some(slice) = vm.stack.get(at..at + argc) else {
                return Err(vm.type_error("Invalid Array.fromAsync frame."));
            };
            let args: Vec<_> = slice.to_vec();
            vm.stack.extend_from_slice(&[f, this]);
            vm.stack.extend_from_slice(&args);
            vm.native_call(argc)
        }
        Input::Returned(r) => {
            let set = fr.index(vm, 2) as u32;
            let v = r.get();
            if set == 0 {
                return Ok(Step::Done(v));
            }
            if let Some(q) = vm.as_promise(&v) {
                let p = vm.new_promise();
                vm.perform_then(q, Reaction::Relabel { target: p, set });
                return Ok(Step::Done(Value::Obj(p)));
            }
            Ok(Step::Done(vm.relabel(v, set)))
        }
        Input::Threw(e) => Err(e),
        Input::Finished(_) => Ok(Step::Done(Value::Undef)),
    }
}

/// The caller catches failures of opening, stepping and closing the iterator.
fn collect_items(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let op = crate::native::NativeOp::Collections;
    let sub = super::sets::COLLECT;
    // Keep the iterable's labels as a labeled value in the suspended frame.
    #[cfg(feature = "labels")]
    let labels = vm.relabel(Value::Undef, arg(args, 2).as_num() as u32);
    #[cfg(not(feature = "labels"))]
    let labels = Value::Undef;
    enter_for_of_sub(
        vm,
        op,
        sub,
        callee,
        Value::Undef,
        arg(args, 0),
        &[arg(args, 1), labels],
    )
}

pub(crate) struct Collect;

impl ForOf for Collect {
    fn item(vm: &mut Vm, fr: Frame, x: Value) -> Result<Flow, Value> {
        let Some(comb) = fr.slot(vm, FOR_OF_SLOTS).obj() else {
            return Err(vm.type_error("Invalid promise combination."));
        };
        let Kind::Combinator(c) = &mut vm.heap[comb as usize].kind else {
            return Err(vm.type_error("Invalid promise combination."));
        };
        let index = if c.kind == CombKind::Race {
            // A race needs no per-item result storage.
            c.remaining.saturating_sub(1)
        } else {
            c.values.push(Value::Undef);
            c.values.len() - 1
        };
        c.remaining = c.remaining.saturating_add(1);
        #[cfg(feature = "labels")]
        let x = label_thenable(vm, x, vm.set_of(&fr.get(vm, FOR_OF_SLOTS + 1)));
        subscribe(vm, comb, index as u32, x);
        Ok(Flow::Next)
    }

    fn finish(_vm: &mut Vm, _fr: Frame) -> Res {
        Ok(Value::Undef)
    }
}

fn rejected(vm: &mut Vm, e: Value) -> Value {
    locate_call(vm, &e);
    let p = vm.new_promise();
    vm.reject(p, e);
    Value::Obj(p)
}

/// Points a failure a combinator rejects with at the combinator's call, as the reference's would be when thrown.
fn locate_call(vm: &mut Vm, e: &Value) {
    if let Value::Obj(id) = *e
        && let Some(caller) = vm
            .frames
            .iter()
            .rev()
            .find(|f| !matches!(f.kind, crate::vm::FrameKind::Native(..)))
        && let Kind::Error(Some(f)) = &mut vm.heap[id as usize].kind
        && f.offset.is_none()
        && let Some(offset) = caller
            .func
            .meta
            .pos
            .get(caller.pc.saturating_sub(1))
            .copied()
    {
        f.offset = Some(offset);
        f.source = caller.func.source();
    }
}

fn promise_with_resolvers(vm: &mut Vm, _this: Value, _args: &[Value], _: Id) -> Res {
    let p = vm.new_promise();
    let (res, rej) = vm.create_resolvers(p);
    let o = vm.new_object();
    let (pk, rk, jk) = (
        vm.atoms.intern_static("promise"),
        vm.atoms.intern_static("resolve"),
        vm.atoms.intern_static("reject"),
    );
    vm.define(o, pk, Value::Obj(p));
    vm.define(o, rk, res);
    vm.define(o, jk, rej);
    Ok(Value::Obj(o))
}

fn promise_try(vm: &mut Vm, _this: Value, args: &[Value], callee: Id) -> Res {
    let f = arg(args, 0);
    let p = vm.new_promise();
    #[cfg(feature = "labels")]
    let f = if f.is_lbl() {
        let (inner, set) = vm.unlabel(&f);
        if vm.is_callable(&inner) {
            match vm.decide(crate::labels::DecisionKind::Callee, set, None) {
                Ok(_) => {}
                Err(e) if vm.fatal.is_some() => return Err(e),
                Err(e) => {
                    vm.locate_native(&e, vm.frames.len());
                    vm.reject(p, e);
                    return Ok(Value::Obj(p));
                }
            }
        }
        inner
    } else {
        f
    };
    if !vm.is_callable(&f) {
        let d = vm.describe_data(&f);
        let e = vm.type_error(&format!("Promise.try expects a function, received {d}."));
        // Located at the call, as a throw from it would be.
        vm.locate_native(&e, vm.frames.len());
        vm.reject(p, e);
        return Ok(Value::Obj(p));
    }
    let rest = if args.is_empty() { &[][..] } else { &args[1..] };
    // The reference's native returns before the callback runs, which a call from bytecode spent its fifty on.
    let counted = vm.host.meter.counted;
    if counted {
        fuel::native(vm);
    }
    // The frame ends the call as a bytecode built-in's when the call was counted.
    let (u, c) = (Value::Undef, Value::Num(counted as u8 as f64));
    crate::promise::enter_settle(
        vm,
        Value::Obj(callee),
        crate::promise::TRY,
        Value::Obj(p),
        u,
        c,
        f,
        u,
        rest,
    )
}

fn this_promise(vm: &mut Vm, this: &Value, method: &str) -> Result<Id, Value> {
    match vm.as_promise(this) {
        Some(p) => Ok(p),
        None => Err(super::incompatible(
            vm,
            &format!("Promise.prototype.{method}"),
            this,
        )),
    }
}

fn promise_then(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let p = this_promise(vm, &this, "then")?;
    let on_ful = reaction_handler(vm, arg(args, 0), "then")?;
    let on_rej = reaction_handler(vm, arg(args, 1), "then")?;
    // Validate the handlers before relabeling the promise: a refusal here leaves no orphan rejection behind.
    #[cfg(feature = "labels")]
    let p = vm.reacting_promise(p);
    let derived = vm.new_promise();
    vm.perform_then(
        p,
        Reaction::Then {
            on_ful: Slot::pack(on_ful),
            on_rej: Slot::pack(on_rej),
            derived,
        },
    );
    Ok(Value::Obj(derived))
}

fn promise_catch(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let p = this_promise(vm, &this, "catch")?;
    let on_rej = reaction_handler(vm, arg(args, 0), "catch")?;
    #[cfg(feature = "labels")]
    let p = vm.reacting_promise(p);
    let derived = vm.new_promise();
    vm.perform_then(
        p,
        Reaction::Then {
            on_ful: Slot::UNDEF,
            on_rej: Slot::pack(on_rej),
            derived,
        },
    );
    Ok(Value::Obj(derived))
}

/// A reaction's handler as the reference's `reactionHandler` takes it: a function a callback site admits, nothing
/// for anything that isn't a function, and a TypeError for a function it doesn't admit.
fn reaction_handler(vm: &mut Vm, f: Value, method: &str) -> Res {
    #[cfg(feature = "labels")]
    let f = vm.labeled_callable(f)?;
    if super::supported_callback(vm, &f) {
        return Ok(f);
    }
    if vm.type_of(&f) == "function" {
        let name = format!("Promise.prototype.{method}");
        return Err(super::unsupported_callable(
            vm,
            &name,
            "handler",
            "(value) => fn(value)",
        ));
    }
    Ok(Value::Undef)
}

fn promise_finally(vm: &mut Vm, this: Value, args: &[Value], _: Id) -> Res {
    let p = this_promise(vm, &this, "finally")?;
    let cleanup = reaction_handler(vm, arg(args, 0), "finally")?;
    #[cfg(feature = "labels")]
    let p = vm.reacting_promise(p);
    let derived = vm.new_promise();
    if vm.is_callable(&cleanup) {
        vm.perform_then(
            p,
            Reaction::Finally {
                cleanup: Slot::pack(cleanup),
                derived,
            },
        );
    } else {
        vm.perform_then(p, Reaction::Resolve(derived));
    }
    Ok(Value::Obj(derived))
}
