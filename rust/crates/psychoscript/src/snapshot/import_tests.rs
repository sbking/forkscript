//! Exercise the real donor, staging decoder and recipient. A refusal must
//! leave even a running collector and an already-armed sibling untouched.
use super::*;
use crate::{Program, ProgramOptions, Runtime};

const KEY: &[u8] = b"portable-import-regression";
const SOURCE: &str = r#"
    const Gate = Fx.op("Gate")
    let leak
    const k = Fx.handle(() => {
        const box = { n: 42, label: "captured", list: [1, 2, 3, 4, 5] }
        leak = box
        let x = 3
        const next = () => ++x
        const v = Fx.perform(Gate, 0)
        return [v, box.n, next(), box.label, box.list[4]]
    }, { [Gate](_, k) { return k } })
    leak.n = 77
    return { probe: () => [leak.n, k.resume(11)] }
"#;

fn recipient() -> Program {
    let rt = Runtime::make().continuation_key(KEY);
    let (session, outcome) = rt.session(SOURCE, &ProgramOptions::new());
    assert!(outcome.result.is_ok(), "{outcome:?}");
    Program::restore_session(&rt, &session.save().unwrap()).unwrap()
}

fn donor(all_groups: bool, prelude: bool) -> Vec<u8> {
    let mut program = recipient();
    let vm = program.session_vm().unwrap();
    if all_groups {
        for bit in 0..16 {
            let mask = 1 << bit;
            if crate::builtins::lazy_mask() & mask != 0 {
                crate::builtins::ensure(vm, mask);
            }
        }
        assert!(std_slots(vm).iter().all(|id| *id != 0));
    }
    if prelude {
        assert!(crate::builtins::array::ensure_from_async_live(vm));
    }
    let id = vm
        .heap
        .iter()
        .position(|o| matches!(&o.kind, Kind::Continuation(c) if c.saved.is_some()))
        .unwrap();
    serialize_continuation(vm, id as Id).unwrap_or_else(|_| panic!("donor did not serialize"))
}

fn edited(bytes: &[u8], change: impl FnOnce(&mut J)) -> Vec<u8> {
    let domain = crate::seal::GUEST_CONTINUATION_DOMAIN;
    let payload = crate::seal::open_sealed(KEY, domain, bytes).unwrap();
    let mut j: J = serde_json::from_slice(&payload).unwrap();
    change(&mut j);
    crate::seal::seal_with_nonce(KEY, domain, &serde_json::to_vec(&j).unwrap(), &[7; 16])
}

fn observe(vm: &Vm) -> J {
    let snap = capture(
        vm,
        &Capture {
            code: &vm.source.text,
            typescript: false,
            active: Default::default(),
            carried: Default::default(),
        },
    )
    .unwrap_or_else(|_| panic!("recipient no longer saves"));
    let exported = vm
        .session
        .as_ref()
        .unwrap()
        .exports
        .as_ref()
        .unwrap()
        .as_obj()
        .unwrap();
    json!({
        "state": snap.0["state"],
        "world":vm.heap.world,
        "objectId": vm.object_id(exported).unwrap(),
        "slots": [vm.heap.len(), vm.gc.free_len(), vm.atoms.live_len(), vm.cells.len(), vm.coroutines.len(),vm.heap.worlds.as_ref().unwrap().armed as usize],
        "tables": [vm.protos.len(),vm.consts.len(),vm.globals.len(),vm.global_names.len(),vm.global_map.len()],
        "meter":vm.meter_state(), "steps":vm.host.meter.steps,
        "gc":[vm.gc_cycles(),vm.gc_grey_len_for_test() as u64],
        "stops":[vm.fatal.is_some(),vm.suspend_wanted,vm.gc_pending()],
        "logicalBytes": crate::heap::measure(vm),
    })
}

fn refused(vm: &mut Vm, bytes: &[u8], why: &str) {
    let before = observe(vm);
    let err = deserialize_continuation(vm, bytes)
        .err()
        .unwrap_or_else(|| panic!("expected refusal containing {why}"));
    assert!(err.contains(why), "expected {why}, got {err}");
    let after = observe(vm);
    for (field, v) in before.as_object().unwrap() {
        assert!(after[field] == *v, "refused import changed {field}: {err}");
    }
}

#[test]
fn imports_preflight_and_roll_back_at_exact_recipient_limits() {
    let bytes = donor(true, true);
    let mut program = recipient();
    let vm = program.session_vm().unwrap();
    let id = deserialize_continuation(vm, &bytes).unwrap();
    assert!(has_from_async_compiled(vm));
    assert_eq!(vm.realm.std.loaded, crate::builtins::lazy_mask());
    let objects = vm.heap.len() - vm.gc.free_len();
    let strings = vm.atoms.live_len();
    let heap = crate::heap::measure_with_root(vm, Some(id));
    eprintln!("import cutoffs: objects={objects} strings={strings} heap={heap}");
    for (why, n) in [
        ("object limit", objects as u64),
        ("string limit", strings as u64),
        ("heap limit", heap),
        ("array length", 5),
    ] {
        for limit in [n - 1, n, n + 1] {
            let mut program = recipient();
            let vm = program.session_vm().unwrap();
            match why {
                "object limit" => vm.gc.max_objects = limit as u32,
                "string limit" => vm.gc.max_strings = limit as u32,
                "heap limit" => {
                    vm.enter_heap_limit(Some(limit));
                }
                _ => vm.gc.max_array_len = limit as u32,
            }
            if limit < n {
                refused(vm, &bytes, why);
                vm.gc_start_for_test();
                refused(vm, &bytes, why);
            } else {
                let imported = deserialize_continuation(vm, &bytes).unwrap();
                assert!(matches!(
                    vm.heap[imported as usize].kind,
                    Kind::Continuation(_)
                ));
            }
        }
    }
}

#[test]
fn malformed_and_incompatible_guests_never_change_the_recipient() {
    let mut program = recipient();
    let vm = program.session_vm().unwrap();
    let good = donor(true, false);
    let previous = edited(&good, |j| j["version"] = json!(5));
    refused(vm, &previous, "Invalid continuation");
    for key in ["version", "build", "program", "loaded", "root", "code"] {
        let bad = edited(&good, |j| j[key] = json!(u64::MAX));
        refused(vm, &bad, "Invalid continuation");
    }
    // The numerical handler index also fits the eager image. A tagged
    // reference must never validate as the unrelated local record.
    let wrong_table = edited(&good, |j| {
        let root = j["root"].as_u64().unwrap() as usize;
        let kind = &mut j["objs"][root][1][3];
        assert!(kind[2].as_u64().unwrap() < natives().core_heap as u64);
        kind[2] = json!(["b", kind[2]]);
    });
    refused(vm, &wrong_table, "handler is invalid");
    // Authenticated bytes still need the same logical checks as ordinary
    // snapshots. Neither a narrowing cast nor fix-up during install can repair them.
    for (index, bad_value) in [(1, json!([])), (2, json!([[0, u32::MAX]]))] {
        let bad = edited(&good, |j| {
            let root = j["root"].as_u64().unwrap() as usize;
            j["objs"][root][1][3][1][index] = bad_value;
        });
        refused(vm, &bad, "out of range");
    }
    let bad_yield = edited(&good, |j| {
        let root = j["root"].as_u64().unwrap() as usize;
        j["objs"][root][1][3][1][0][9] = json!(u32::MAX - 1);
    });
    refused(vm, &bad_yield, "yield point");
    let bad_proto = edited(&good, |j| {
        let root = j["root"].as_u64().unwrap() as usize;
        j["objs"][root][1][0] = json!(root);
    });
    refused(vm, &bad_proto, "prototype forms a cycle");
    let high_flags = edited(&good, |j| {
        let root = j["root"].as_u64().unwrap() as usize;
        let flags = &mut j["objs"][root][1][3][8];
        *flags = json!(flags.as_u64().unwrap() + 256);
    });
    refused(vm, &high_flags, "out of range");
    let unlisted = edited(&good, |j| {
        let owner = j["root"].clone();
        j["coroutines"]
            .as_array_mut()
            .unwrap()
            .push(json!([null, null, owner, null]));
    });
    refused(vm, &unlisted, "owner");
    let duplicate = edited(&good, |j| {
        let names = j["atoms"].as_array_mut().unwrap();
        names.push(names[0].clone());
    });
    refused(vm, &duplicate, "atom appears twice");
    for pos in [0, 8, 24, good.len() - 1] {
        let mut bad = good.clone();
        bad[pos] ^= 1;
        refused(vm, &bad, "Invalid continuation");
    }
    let cyclic = edited(&good, |j| {
        let mut image = j["objs"][j["root"].as_u64().unwrap() as usize][1].clone();
        image[3][9] = json!([[[0, 0]], [], false]);
        j["trailImgs"] = json!([image]);
    });
    refused(vm, &cyclic, "cycle");
    let id = deserialize_continuation(vm, &good).unwrap();
    assert!(matches!(vm.heap[id as usize].kind, Kind::Continuation(_)));
}

#[test]
fn refusal_during_lazy_setup_keeps_reused_slots_and_armed_trails() {
    let bytes = donor(true, true);
    let payload =
        crate::seal::open_sealed(KEY, crate::seal::GUEST_CONTINUATION_DOMAIN, &bytes).unwrap();
    let doc: J = serde_json::from_slice(&payload).unwrap();
    assert_eq!(doc["version"], 6);
    let mut program = recipient();
    let vm = program.session_vm().unwrap();
    vm.gc_collect_full();
    assert!(vm.gc.free_len() > 0, "recipient must have holes");
    // Exactly enough space for the explicit payload. Lazy installation will
    // exhaust the allowance, including previously free slots.
    let objects = vm.gc.max_objects;
    let strings = vm.gc.max_strings;
    vm.gc.max_objects =
        (vm.heap.len() - vm.gc.free_len() + doc["objs"].as_array().unwrap().len()) as u32;
    refused(vm, &bytes, "object limit");
    vm.gc.max_objects = objects;
    vm.gc.max_strings = (vm.atoms.live_len() + doc["strings"].as_array().unwrap().len()) as u32;
    refused(vm, &bytes, "string limit");
    vm.gc.max_strings = strings;
    vm.gc_collect_full();
    let mut restored = Runtime::make()
        .continuation_key(KEY)
        .restore_session(&program.save_session().unwrap())
        .unwrap();
    assert_eq!(
        restored.call("probe", &[]).json().unwrap(),
        json!([77, [11, 42, 4, "captured", 5]])
    );
}
