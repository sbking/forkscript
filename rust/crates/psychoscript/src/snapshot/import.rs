//! Recipient-only work for portable imports. No guest code, host callbacks,
//! collection steps or externally visible heap measurements run while staged.
use super::*;

/// Only live continuations own coroutine slots. Historical images may describe
/// the same slots at other points in time without competing for ownership.
pub(super) fn check_coroutines(dec: &ContDec<'_>, objects: &[Obj], records: &[J]) -> R<()> {
    let mut owners = vec![None; records.len()];
    for (i, obj) in objects.iter().enumerate() {
        if let Kind::Continuation(c) = &obj.kind {
            for &(cid, pid) in &c.asyncs {
                let slot = owners
                    .get_mut(cid as usize)
                    .ok_or_else(|| invalid("a coroutine index is out of bounds."))?;
                if slot.replace((i as Id, pid)).is_some() {
                    return Err(invalid("a coroutine has more than one owner."));
                }
            }
        }
    }
    for (record, expected) in records.iter().zip(owners) {
        let saved = match at(record, 0)? {
            J::Null => None,
            j => Some(dec.saved(j)?),
        };
        let promise = dec.opt_id(at(record, 1)?)?;
        let owner = dec.opt_id(at(record, 2)?)?;
        let env = dec.opt_id(at(record, 3)?)?;
        check_coroutine_links(saved.as_deref(), promise, env, objects).map_err(invalid)?;
        if owner != expected.map(|(id, _)| id)
            || expected.is_some_and(|(_, pid)| promise != Some(pid))
        {
            return Err(invalid(
                "a coroutine's owner or promise disagrees with its continuation.",
            ));
        }
    }
    Ok(())
}

pub(super) fn check_coroutine_links(
    saved: Option<&SavedFrame>,
    promise: Option<Id>,
    env: Option<Id>,
    objects: &[Obj],
) -> Result<(), &'static str> {
    if let Some(saved) = saved {
        validate_saved_markers(saved, objects)?;
    }
    let kind = |id: Id| objects.get(id as usize).map(|o| &o.kind);
    if promise.is_some_and(|id| !matches!(kind(id), Some(Kind::Promise(_)))) {
        return Err("a coroutine's promise is not a Promise.");
    }
    if env.is_some_and(|id| !matches!(kind(id), Some(Kind::HandlerEnv(_)))) {
        return Err("a coroutine's handler env is not a HandlerEnv.");
    }
    Ok(())
}

pub(super) fn check_counts(vm: &Vm, objects: usize, strings: usize) -> Result<(), &'static str> {
    if vm
        .heap
        .len()
        .saturating_sub(vm.gc.free_len())
        .saturating_add(objects)
        > vm.gc.max_objects as usize
    {
        return Err("recipient object limit exceeded.");
    }
    if vm.atoms.live_len().saturating_add(strings) > vm.gc.max_strings as usize {
        return Err("recipient string limit exceeded.");
    }
    if let Some((kind, _)) = &vm.fatal {
        return Err(match kind {
            DiagnosticKind::StringLimitExceeded => "recipient string limit exceeded.",
            DiagnosticKind::ObjectLimitExceeded => "recipient object limit exceeded.",
            _ => "recipient is stopped.",
        });
    }
    Ok(())
}

pub(super) fn check_capacity(
    vm: &Vm,
    worlds: usize,
    cells: usize,
    coros: usize,
) -> Result<(), &'static str> {
    let world_count = vm
        .heap
        .worlds
        .as_deref()
        .map_or(1, |w| w.parent.len() - w.free.len());
    for (used, more) in [
        (world_count, worlds),
        (vm.cells.len(), cells),
        (vm.coroutines.len(), coros),
    ] {
        if used
            .checked_add(more)
            .is_none_or(|n| n >= u32::MAX as usize)
        {
            return Err("recipient table capacity exceeded.");
        }
    }
    Ok(())
}

pub(super) fn check_size(
    obj: &Obj,
    limit: usize,
    length: Option<Atom>,
    shapes: &crate::shape::ShapeTable,
    storage_len: impl Fn(Id) -> Option<usize>,
) -> Result<(), &'static str> {
    match &obj.kind {
        Kind::Array(items) | Kind::Arguments(items) if items.len() > limit => {
            return Err("recipient array length limit exceeded.");
        }
        Kind::Array(_) if obj.flags & SPARSE != 0 => {
            let Some(Value::Num(n)) = length.and_then(|key| obj.props.get(key, shapes)) else {
                return Err("a sparse array has no length.");
            };
            if n.fract() != 0.0 || n < 0.0 || n > limit as f64 {
                return Err("recipient array length limit exceeded.");
            }
        }
        Kind::Storage(bytes) if bytes.len() > limit.saturating_mul(8) => {
            return Err("recipient array buffer length limit exceeded.");
        }
        Kind::Bytes(view) => {
            let Some(bytes) = storage_len(view.store) else {
                return Err("a view does not reference storage.");
            };
            let width = view.elem.size();
            if view.elem.has_elements() && view.len > limit {
                return Err("recipient typed array length limit exceeded.");
            }
            if !view.start.is_multiple_of(width)
                || view
                    .len
                    .checked_mul(width)
                    .and_then(|n| n.checked_add(view.start))
                    .is_none_or(|end| end > bytes)
            {
                return Err("a view exceeds its storage.");
            }
        }
        _ => {}
    }
    Ok(())
}

/// A few lazy groups add members to eager constructors. Do not let setup
/// follow a guest accessor or mutate an object substituted for a constructor.
pub(super) fn check_holders(vm: &Vm, missing: u16, prelude: bool) -> Result<(), &'static str> {
    use crate::builtins::{LAZY_COLLECTIONS, LAZY_CONSOLE, LAZY_FROM_ASYNC, LAZY_SYMBOLS};
    let image = crate::builtins::image();
    let key = vm.names.constructor;
    for (needed, id) in [
        (missing & LAZY_COLLECTIONS != 0, vm.realm.map_proto),
        (
            missing & (LAZY_COLLECTIONS | LAZY_SYMBOLS) != 0,
            vm.realm.object_proto,
        ),
        (missing & LAZY_SYMBOLS != 0, vm.realm.symbol_proto),
        (
            prelude || missing & LAZY_FROM_ASYNC != 0,
            vm.realm.array_proto,
        ),
    ] {
        if !needed {
            continue;
        }
        let current = vm.heap[id as usize].props.prop(key, &vm.heap.shapes);
        let original = image.heap[id as usize].props.get(key, &image.heap.shapes);
        if !current.is_some_and(|p| {
            p.flags & ACCESSOR == 0
                && p.value().as_obj().is_some()
                && p.value().as_obj() == original.and_then(|v| v.as_obj())
        }) {
            return Err("a lazy built-in's constructor was replaced.");
        }
    }
    if missing & LAZY_CONSOLE != 0 {
        let key = vm.atoms.lookup("console").ok_or("missing console.")?;
        if vm.global_map.get(&key).and_then(|v| v.as_obj())
            != image.global_map.get(&key).and_then(|v| v.as_obj())
        {
            return Err("the console built-in was replaced.");
        }
    }
    Ok(())
}

/// Heap writes are journaled by slot. Auxiliary arenas can reuse holes and
/// change their GC cursors, so save those as a unit. Code and coroutines only
/// append. A successful import keeps the current collector phase and barriers.
pub(super) fn transaction(
    vm: &mut Vm,
    materialize: impl FnOnce(&mut Vm) -> Result<Id, String>,
) -> Result<Id, String> {
    let realm = vm.realm.clone();
    let atoms = vm.atoms.clone();
    let bigints = vm.bigints.clone();
    let cells = vm.cells.clone();
    let globals = vm.global_map.clone();
    let loaded = vm.loaded_code.clone();
    let regexps = vm.regexp_cache.clone();
    let gc = vm.gc.clone();
    let meter = vm.heap_meter.clone();
    let budget = vm.meter_state();
    let steps = vm.host.meter.steps;
    let suspend = vm.suspend_wanted;
    let fatal_site = vm.fatal_site;
    let lazy = vm.lazy_builtins.len();
    let lengths = (
        vm.protos.len(),
        vm.consts.len(),
        vm.globals.len(),
        vm.global_names.len(),
        vm.coroutines.len(),
    );
    #[cfg(feature = "labels")]
    let classes = vm
        .labels
        .as_ref()
        .map(|l| (l.classes.borrow().clone(), l.names.borrow().clone()));
    if vm.heap.worlds.is_none() {
        vm.unbuild_all();
    }
    let heap = vm.heap.begin_import();
    let result = materialize(vm).and_then(|root| {
        check_counts(vm, 0, 0).map_err(|e| format!("Invalid continuation: {e}"))?;
        if let Some(meter) = vm.heap_meter.as_deref() {
            let bytes = crate::heap::measure_with_root(vm, Some(root));
            if meter.limit.is_some_and(|limit| bytes > limit) {
                return Err("Invalid continuation: recipient heap limit exceeded.".into());
            }
            vm.record_heap_measurement(bytes);
        }
        Ok(root)
    });
    vm.heap.end_import(heap, result.is_ok());
    if result.is_err() {
        vm.realm = realm;
        vm.atoms = atoms;
        vm.bigints = bigints;
        vm.cells = cells;
        vm.global_map = globals;
        vm.loaded_code = loaded;
        vm.regexp_cache = regexps;
        vm.gc = gc;
        vm.heap_meter = meter;
        vm.set_meter_state(budget);
        vm.host.meter.steps = steps;
        vm.suspend_wanted = suspend;
        vm.fatal = None;
        vm.fatal_site = fatal_site;
        vm.lazy_builtins.truncate(lazy);
        vm.protos.truncate(lengths.0);
        vm.consts.truncate(lengths.1);
        vm.globals.truncate(lengths.2);
        vm.global_names.truncate(lengths.3);
        vm.coroutines.truncate(lengths.4);
        #[cfg(feature = "labels")]
        if let (Some(l), Some((classes, names))) = (&vm.labels, classes) {
            l.classes.replace(classes);
            l.names.replace(names);
        }
    }
    result
}
