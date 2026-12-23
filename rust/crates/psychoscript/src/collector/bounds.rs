//! Independent counts of the data actually visited, including reference-free
//! slots. These counters never consult the marker's budget or charge functions.
use super::*;
use crate::object::{AsyncGen, AsyncPhase, AsyncRequest, GenState, MapKey, OrderedMap, Props};
use crate::vm::{Frame, FrameKind, NO_YIELD, SavedFrame};
use std::cell::Cell;

#[derive(Default, Clone, Copy, Debug)]
struct Visits {
    refs: usize,
    slots: usize,
    grey: usize,
    pending: usize,
    images: usize,
}
thread_local! {
    static COUNTS: Cell<Visits> = Cell::default();
}

fn record(f: impl FnOnce(&mut Visits)) {
    COUNTS.with(|counts| {
        let mut v = counts.get();
        f(&mut v);
        counts.set(v);
    });
}

pub(crate) fn slots(n: usize) {
    record(|v| v.slots += n);
}

pub(super) fn edge() {
    record(|v| v.refs += 1);
}

pub(super) fn grey() {
    record(|v| v.grey += 1);
}

pub(super) fn image() {
    record(|v| v.images += 1);
}

pub(super) fn pending() {
    record(|v| v.pending += 1);
}

fn read() -> Visits {
    COUNTS.with(Cell::take)
}

fn marker_step(vm: &mut Vm, budget: usize, used: usize) -> (usize, Visits) {
    read();
    let charged = vm.with_marker(|m| {
        m.work = used;
        m.propagate(budget);
        m.work
    });
    (charged, read())
}

fn empty_frame(vm: &Vm) -> Box<Frame> {
    Box::new(Frame {
        func: vm.native_proto.clone(),
        pc: 0,
        base: 0,
        upvals: Arc::default(),
        hbase: 0,
        extra: Box::default(),
        argc: 0,
        kind: FrameKind::Normal,
        is_base: false,
        yield_pc: NO_YIELD,
        depth: 0,
    })
}

fn saved(vm: &Vm) -> Box<SavedFrame> {
    Box::new(SavedFrame {
        frame: Some(empty_frame(vm)),
        stack: Vec::new(),
        handlers: Vec::new(),
        started: true,
        above: Vec::new(),
        splits: Vec::new(),
        #[cfg(feature = "labels")]
        label_frames: Box::default(),
    })
}

const BOUND: usize = 73_728;
const WIDE: usize = 100_000;

#[test]
fn finding_a_generator_steps() {
    let mut peak = 0;
    for field in [
        "extras",
        "upvalues",
        "empty frames",
        "stack",
        "primitives",
        "requests",
    ] {
        let mut vm = tests::test_vm();
        let kept = vm.alloc(Obj::new(None, Kind::Ordinary));
        let mut s = saved(&vm);
        let f = s.frame.as_mut().unwrap();
        let value = Value::Obj(kept);
        match field {
            "extras" => f.extra = vec![value; WIDE].into(),
            "upvalues" => {
                let cell = vm.cells.len() as u32;
                vm.cells.push(Slot::pack(value));
                f.upvals = vec![cell; WIDE].into();
            }
            "empty frames" => {
                s.above = vec![empty_frame(&vm); WIDE];
                s.above.last_mut().unwrap().extra = vec![value].into();
            }
            "stack" => s.stack = vec![Slot::pack(value); WIDE],
            "primitives" => {
                s.stack = vec![Slot::pack(Value::Num(1.5)); WIDE];
                *s.stack.last_mut().unwrap() = Slot::pack(value);
            }
            _ => {}
        }
        let kind = if field == "requests" {
            Kind::AsyncGenerator(Box::new(AsyncGen {
                shared: None,
                state: GenState::Running(s),
                phase: AsyncPhase::Executing,
                queue: vec![
                    AsyncRequest {
                        ticket: kept,
                        kind: 0,
                        value,
                        promise: kept
                    };
                    WIDE
                ]
                .into(),
            }))
        } else {
            Kind::Generator(GenState::Suspended(s))
        };
        let id = vm.alloc(Obj::new(None, kind));
        vm.push(Value::Obj(id));
        for budget in [32_768, 65_536] {
            vm.gc_start_for_test();
            assert_eq!(vm.heap.marks.grey.last(), Some(&id));
            let mut scanned = 0;
            let mut max_visit = 0;
            let mut max_charge = 0;
            for _ in 0..10_000_000 {
                let (charged, v) = marker_step(&mut vm, budget, 0);
                scanned += v.slots;
                max_visit = max_visit.max(v.grey + v.slots + v.refs);
                max_charge = max_charge.max(charged);
                peak = peak.max(max_visit).max(charged);
                if vm.heap.marks.color.get_at(id as usize) == BLACK {
                    break;
                }
            }
            eprintln!("{field} {budget} slots={scanned} visits={max_visit} charged={max_charge}");
            assert!(scanned >= WIDE);
            assert_eq!(vm.heap.marks.color.get_at(id as usize), BLACK);
            vm.gc_finish_cycle();
            assert_ne!(vm.heap.marks.color.get_at(kept as usize), FREE);
        }
    }
    assert!(peak <= BOUND, "generator visit peak {peak} exceeds {BOUND}");
}

fn dense(vm: &mut Vm, n: usize, map: bool) -> Id {
    let mut obj = Obj::new(None, Kind::Ordinary);
    let mut table = OrderedMap::default();
    for i in 0..n {
        let id = vm.alloc(Obj::new(None, Kind::Ordinary));
        if map {
            table.set(MapKey::Obj(id), Value::Obj(id), Value::Obj(id));
        } else {
            let a = vm.atoms.intern(&format!("dense_key_{i}"));
            obj.props
                .push_new(a, Value::Obj(id), 0, &mut vm.heap.shapes);
        }
    }
    if map {
        obj.kind = Kind::Map(Box::new(table));
    } else {
        assert!(matches!(obj.props, Props::Dict(_)));
    }
    vm.alloc(obj)
}

#[test]
fn finding_b_dense_last_chunk() {
    let mut peak = 0;
    for map in [false, true] {
        for n in [4095, 4096, 4097, WIDE] {
            let mut vm = tests::test_vm();
            let id = dense(&mut vm, n, map);
            vm.push(Value::Obj(id));
            for budget in [32_768, 65_536] {
                for room in [1, 2, 3, 4095, 8191] {
                    vm.gc_start_for_test();
                    assert_eq!(vm.heap.marks.grey.last(), Some(&id));
                    // The grey dequeue takes the last unit before the target range.
                    let used = budget - room - 1;
                    let (charged, v) = marker_step(&mut vm, budget, used);
                    let actual = used + v.grey + v.slots + v.refs;
                    eprintln!(
                        "map={map} n={n} budget={budget} room={room} {v:?} visits={actual} charged={charged}"
                    );
                    assert!(
                        v.slots > 0 && v.refs >= 2 * v.slots,
                        "target range not visited"
                    );
                    peak = peak.max(actual).max(charged);
                    vm.gc_finish_cycle();
                }
            }
        }
    }
    assert!(peak <= BOUND, "dense chunk peak {peak} exceeds {BOUND}");
}

#[test]
fn pending_and_black_pops_each_consume_work_even_at_high_debt() {
    for pending in [true, false] {
        for debt in [0, 1, 255, 256, 257, 511, 512, 513, 100_000] {
            let mut vm = tests::test_vm();
            let id = vm.realm.object_proto;
            vm.gc_start_for_test();
            vm.heap.marks.color.set(id as usize, BLACK);
            if pending {
                vm.heap.marks.pending.resize(WIDE, Ref::Obj(id));
            } else {
                vm.heap.marks.grey.extend(std::iter::repeat_n(id, WIDE));
            }
            vm.gc.debt = debt;
            vm.atoms.gc.debt = 0;
            let budget = (debt * 128).clamp(if stress() { 64 } else { 32_768 }, 65_536);
            read();
            vm.gc_step();
            let v = read();
            let actual = v.refs + v.pending + v.grey + v.slots;
            let taken = if pending { v.pending } else { v.grey };
            assert_eq!(actual, vm.gc.step_work, "uncharged queue pop: {v:?}");
            assert_eq!(taken, if pending { budget / 2 } else { budget });
            assert!(actual <= BOUND && vm.heap.marking());
            vm.gc_finish_cycle();
            assert!(vm.heap.marks.pending.is_empty() && vm.heap.marks.grey.is_empty());
        }
    }
}

/// Exercise all residual budgets in the dedicated long matrix. Reuse the
/// same marked children; both already-grey and newly-grey edges cost a visit.
#[test]
fn dense_range_for_every_remaining_budget() {
    for room in 1..=8191 {
        let n = trace::count(room, 3);
        assert!((1..=1365).contains(&n) && n * 3 <= room.max(3));
    }
    if std::env::var_os("FORKSCRIPT_GC_BOUND_SWEEP").is_none() {
        return;
    }
    let mut cases = 0;
    let mut peak = 0;
    for map in [false, true] {
        for n in [4095, 4096, 4097, WIDE] {
            let mut vm = tests::test_vm();
            let id = dense(&mut vm, n, map);
            vm.push(Value::Obj(id));
            vm.gc_start_for_test();
            vm.with_marker(|m| {
                for budget in [32_768, 65_536] {
                    for room in 1..=8191 {
                        m.marks.resume = None;
                        m.marks.grey.push(id);
                        m.marks.color.set(id as usize, GREY);
                        let used = budget - room - 1;
                        m.work = used;
                        read();
                        m.propagate(budget);
                        let v = read();
                        let actual = used + v.slots + v.refs + v.grey;
                        assert!(v.slots > 0 && v.refs == 2 * v.slots);
                        assert!(
                            actual <= BOUND && m.work == actual,
                            "map={map} n={n} budget={budget} room={room} actual={actual}"
                        );
                        peak = peak.max(actual);
                        cases += 1;
                    }
                }
            });
        }
    }
    assert_eq!(cases, 131_056);
    eprintln!(
        "actual final ranges {cases}, peak {peak}, stress={}",
        stress()
    );
}

#[test]
fn generator_finished_between_steps_preserves_the_old_tail_for_one_cycle() {
    for running in [false, true] {
        let mut vm = tests::test_vm();
        let tail = vm.alloc(Obj::new(None, Kind::Ordinary));
        let mut s = saved(&vm);
        s.stack = vec![Slot::UNDEF; WIDE];
        s.stack.push(Slot::pack(Value::Obj(tail)));
        let state = if running {
            GenState::Running(s)
        } else {
            GenState::Suspended(s)
        };
        let id = vm.alloc(Obj::new(None, Kind::Generator(state)));
        vm.push(Value::Obj(id));
        vm.gc_start_for_test();
        let (_, v) = marker_step(&mut vm, 64, 0);
        assert!(v.slots > 0 && v.slots < WIDE);
        assert_eq!(vm.heap.marks.color.get_at(tail as usize), WHITE);
        read();
        vm.heap[id as usize].kind = Kind::Generator(GenState::Done);
        let barrier = read();
        assert!(barrier.slots >= WIDE - v.slots);
        eprintln!("generator mutation read {} remaining slots", barrier.slots);
        vm.gc_finish_cycle();
        assert_ne!(vm.heap.marks.color.get_at(tail as usize), FREE);
        vm.gc_collect_full();
        assert!(vm.gc_is_doomed(Value::Obj(tail)));
    }
}

#[test]
fn settle_wide_reactions_and_resume_conversion_between_steps() {
    use crate::cross::{Cross, Step, Visit, Waiting};
    use crate::object::{PromiseData, PromiseState, ReactionList};
    use crate::vm::Reaction;
    for promise in [false, true] {
        let mut vm = tests::test_vm();
        let tail = vm.alloc(Obj::new(None, Kind::Ordinary));
        let obj = if promise {
            let mut list = vec![Reaction::Program; WIDE];
            list.push(Reaction::Resolve(tail));
            Kind::Promise(Box::new(PromiseData {
                reactions: PromiseState::PendingMany(Box::new(ReactionList(list))),
                site: None,
                thrown: None,
            }))
        } else {
            let mut names = vec![Value::Undef; WIDE];
            names.push(Value::Obj(tail));
            Kind::Cross(Box::new(Cross {
                roots: Vec::new(),
                crossed: Vec::new(),
                ancestors: Vec::new(),
                stack: vec![Visit {
                    holder: Value::Undef,
                    key: Value::Undef,
                    depth: 0,
                    step: Step::Object {
                        target: Value::Undef,
                        out: vm.realm.object_proto,
                        names,
                        i: 0,
                    },
                }],
                waiting: Waiting::Value,
                owed: false,
            }))
        };
        let id = vm.alloc(Obj::new(None, obj));
        vm.push(Value::Obj(id));
        vm.gc_start_for_test();
        let (_, v) = marker_step(&mut vm, 64, 0);
        assert!(v.slots > 0 && v.slots < WIDE);
        assert_eq!(vm.heap.marks.color.get_at(tail as usize), WHITE);
        match &mut vm.heap[id as usize].kind {
            Kind::Cross(c) => c.stack.clear(),
            Kind::Promise(p) => p.reactions = PromiseState::Fulfilled(Slot::UNDEF),
            _ => unreachable!(),
        }
        vm.gc_finish_cycle();
        assert_ne!(vm.heap.marks.color.get_at(tail as usize), FREE);
        vm.gc_collect_full();
        assert!(vm.gc_is_doomed(Value::Obj(tail)));
    }
}

fn cover(vm: &mut Vm, owner: Id) -> Id {
    let w = vm.alloc_world(0);
    vm.tag_obj(owner, w);
    let k = crate::worlds::tests::cover(vm, w);
    vm.push(Value::Obj(k));
    k
}

fn drop_trail(vm: &mut Vm, k: Id) {
    vm.heap.disarm(k);
    let Kind::Continuation(c) = &mut vm.heap[k as usize].kind else {
        panic!()
    };
    c.trail = None;
}

#[test]
fn trail_only_generator_can_be_dropped_during_an_image_scan() {
    for during in [false, true] {
        let mut vm = tests::test_vm();
        let tail = vm.alloc(Obj::new(None, Kind::Ordinary));
        let mut s = saved(&vm);
        s.stack = vec![Slot::UNDEF; WIDE];
        s.stack.push(Slot::pack(Value::Obj(tail)));
        let id = vm.alloc(Obj::new(None, Kind::Generator(GenState::Suspended(s))));
        let k = cover(&mut vm, id);
        vm.heap[id as usize].kind = Kind::Generator(GenState::Done);
        vm.gc_start_for_test();
        let mut visited = 0;
        for _ in 0..10_000 {
            let (work, v) = marker_step(&mut vm, 64, 0);
            assert!(work <= BOUND && v.slots + v.refs + v.grey <= BOUND);
            visited += v.slots;
            if visited > 1000 && !vm.heap.marks.images.is_empty() {
                break;
            }
        }
        assert!(visited > 1000 && visited < WIDE);
        assert_eq!(vm.heap.marks.color.get_at(tail as usize), WHITE);
        if during {
            drop_trail(&mut vm, k);
        }
        vm.gc_finish_cycle();
        assert_ne!(vm.heap.marks.color.get_at(tail as usize), FREE);
        if !during {
            vm.gc_collect_full();
            assert_ne!(vm.heap.marks.color.get_at(tail as usize), FREE);
            drop_trail(&mut vm, k);
        }
        vm.gc_collect_full();
        assert!(vm.gc_is_doomed(Value::Obj(tail)));
    }
}

#[test]
fn weak_image_taken_during_and_after_marking() {
    for closed in [false, true] {
        let mut vm = tests::test_vm();
        vm.heap.weak = true;
        let mut table = OrderedMap::default();
        let kept = vm.alloc(Obj::new(None, Kind::Ordinary));
        let key = vm.alloc(Obj::new(None, Kind::Ordinary));
        let value = vm.alloc(Obj::new(None, Kind::Ordinary));
        table.set(MapKey::Obj(kept), Value::Obj(kept), Value::Num(42.0));
        table.set(MapKey::Obj(key), Value::Obj(key), Value::Obj(value));
        let id = vm.alloc(Obj::new(None, Kind::WeakMap(Box::new(table))));
        vm.push(Value::Obj(kept));
        vm.push(Value::Obj(id));
        let k = cover(&mut vm, id);
        vm.gc_start_for_test();
        if closed {
            while vm.heap.marking() {
                vm.gc_mark(64);
            }
            assert!(vm.gc.reclaim.is_some());
        } else {
            // The continuation has already been scanned; the barrier is
            // responsible for reaching the new image even if no owner is grey.
            while !vm.with_marker(|m| m.propagate(64)) {}
            assert_eq!(vm.heap.marks.color.get_at(k as usize), BLACK);
        }
        assert_eq!(vm.heap.marks.color.get_at(key as usize), WHITE);
        let Kind::WeakMap(m) = &mut vm.heap[id as usize].kind else {
            panic!()
        };
        m.clear();
        vm.gc_finish_cycle();
        let Kind::Continuation(c) = &vm.heap[k as usize].kind else {
            panic!()
        };
        let image = c.trail.as_ref().unwrap().objs.get(&id).unwrap();
        let Kind::WeakMap(m) = &image.kind else {
            panic!()
        };
        assert!(m.has(MapKey::Obj(kept)));
        assert_eq!(
            m.has(MapKey::Obj(key)),
            !closed,
            "image retained a dead weak key"
        );
        for x in [key, value] {
            assert_eq!(
                vm.heap.marks.color.get_at(x as usize) == FREE,
                closed,
                "weak image lost object {x}"
            );
        }
        vm.gc_collect_full();
        if !closed {
            assert!(!vm.gc_is_doomed(Value::Obj(value)));
        }
        drop_trail(&mut vm, k);
        vm.gc_collect_full();
        assert!(vm.gc_is_doomed(Value::Obj(value)));
    }
}

#[test]
fn parked_guard_walk_is_indexed_and_preserves_the_logical_owner() {
    use crate::effects::{HandlerEnv, ResourceGuard};
    let mut vm = tests::test_vm();
    let root = vm.alloc_world(0);
    let handler = vm.alloc(Obj::new(
        None,
        Kind::HandlerEnv(Box::new(HandlerEnv {
            world: root,
            handler: vm.realm.object_proto,
            ..Default::default()
        })),
    ));
    vm.push(Value::Obj(handler));
    let name = vm.atoms.intern("guard");
    let mut g = ResourceGuard {
        name,
        flags: 0,
        on_fork: Value::Undef,
        on_suspend: Value::Undef,
        on_abort: Value::Undef,
    };
    let keep = vm.alloc(Obj::new(None, Kind::ResourceGuard(Box::new(g.clone()))));
    g.release();
    let gone = vm.alloc(Obj::new(None, Kind::ResourceGuard(Box::new(g))));
    let child = vm.alloc_world(root);
    let mut guards = vec![gone; WIDE];
    guards.push(keep);
    vm.worlds_mut().guards.insert(child, guards);
    for _ in 0..WIDE {
        vm.alloc_world(root);
    }
    vm.gc_start_for_test();
    let mut steps = 0;
    while vm.heap.marking() {
        vm.gc_mark(32_768);
        steps += 1;
        assert!(vm.gc.step_work <= BOUND && steps < 10_000);
    }
    assert!(
        steps >= 6,
        "guard slots and child edges must each cost work"
    );
    vm.gc_finish_cycle();
    assert_eq!(vm.heap.marks.color.get_at(gone as usize), FREE);
    assert_ne!(vm.heap.marks.color.get_at(keep as usize), FREE);
    assert_eq!(
        vm.worlds_mut().parent_of(child),
        root,
        "shared guard lost its owning world"
    );
    assert_eq!(vm.collect_active_guards(root, child), vec![(keep, child)]);
    vm.pop();
    vm.gc_collect_full();
    assert!(vm.gc_is_doomed(Value::Obj(keep)));
    assert!(vm.worlds_mut().guards.is_empty());
}

#[test]
fn same_width_program_replacement_invalidates_cached_code_roots() {
    let mut vm = tests::test_vm();
    let load = |vm: &mut Vm, name: &str| {
        let id = vm.atoms.alloc_str(name);
        vm.load(crate::bytecode::Program {
            protos: Vec::new(),
            consts: vec![Slot::pack(Value::Str(id))],
            bigints: Vec::new(),
            globals: Vec::new(),
            templates: Vec::new(),
            names_constructor: false,
        });
        id
    };
    let a = load(&mut vm, "first_program_constant");
    vm.gc_finish_cycle();
    let b = load(&mut vm, "second_program_constant");
    vm.gc_finish_cycle();
    assert!(vm.gc_is_doomed(Value::Str(a)));
    assert!(!vm.gc_is_doomed(Value::Str(b)));
    assert_eq!(vm.atoms.get(b), "second_program_constant");
}

#[test]
fn indivisible_large_shrinks_wait_for_explicit_trim() {
    let mut vm = tests::test_vm();
    vm.atoms.reserve_map(WIDE * 4);
    vm.stack.reserve(WIDE * 4);
    vm.stack.resize(WIDE, Slot::UNDEF);
    let before = (vm.atoms.map.capacity(), vm.stack.capacity());
    vm.gc_start_for_test();
    for _ in 0..10_000 {
        vm.gc_step();
        assert!(vm.gc.step_work <= BOUND);
        if vm.gc.phase == Phase::Idle {
            break;
        }
    }
    assert!(vm.gc.phase == Phase::Idle);
    assert_eq!((vm.atoms.map.capacity(), vm.stack.capacity()), before);
    vm.gc_trim_idle();
    assert!(vm.atoms.map.capacity() < before.0 && vm.stack.capacity() < before.1);
}

impl Visits {
    fn total(self) -> usize {
        self.refs + self.slots + self.grey + self.pending + self.images
    }
}

#[test]
fn dense_immutable_images_and_boot_properties_pay_for_keys_and_values() {
    for width in [4095, 4096, 4097, WIDE] {
        let mut vm = tests::test_vm();
        let id = dense(&mut vm, width, false);
        let mut boot = vm.heap[id as usize].clone();
        boot.props = boot.props.freeze_boot(&vm.heap.shapes);
        assert!(matches!(boot.props, Props::Boot(_)));
        let image = vm.heap[id as usize].before_image(&vm.heap.shapes);
        assert!(matches!(image.props, Props::Dict(_)));
        vm.push(Value::Obj(id));
        vm.gc_start_for_test();
        for obj in [boot, image] {
            let frozen = Arc::new(obj);
            for budget in [32_768, 65_536] {
                for room in [1, 2, 3, 4095, 8191] {
                    vm.heap.marks.images.clear();
                    vm.heap
                        .marks
                        .images
                        .push((frozen.clone(), trace::Cursor::Head));
                    let used = budget - room - 1;
                    let (work, v) = marker_step(&mut vm, budget, used);
                    assert!(
                        v.slots > 0 && v.images > 0 && v.refs == v.slots * 2,
                        "{width} {budget} {room} {v:?}"
                    );
                    assert_eq!(work, used + v.total());
                    assert!(work <= BOUND);
                }
            }
        }
        vm.gc_finish_cycle();
    }
}

#[test]
fn weak_tombstones_and_released_keys_fit_the_step_budget() {
    let mut vm = tests::test_vm();
    vm.heap.weak = true;
    let mut table = OrderedMap::default();
    let mut keys = Vec::new();
    for i in 0..WIDE {
        let k = vm.alloc(Obj::new(None, Kind::Ordinary));
        let v = vm.alloc(Obj::new(None, Kind::Ordinary));
        table.set(MapKey::Obj(k), Value::Obj(k), Value::Obj(v));
        keys.push((k, v));
        if i % 3 == 0 {
            vm.push(Value::Obj(k));
        }
    }
    for &(k, _) in keys.iter().skip(1).step_by(3) {
        table.delete(MapKey::Obj(k));
    }
    assert_eq!(table.slots().len(), WIDE);
    let id = vm.alloc(Obj::new(None, Kind::WeakMap(Box::new(table))));
    vm.push(Value::Obj(id));
    read();
    let now = std::time::Instant::now();
    vm.gc_start_for_test();
    let init = (now.elapsed(), read());
    let mut peaks = [0; 4];
    let mut steps = [0; 4];
    let mut slots = [0; 4];
    let mut elapsed = [0; 4];
    let mut saw_pending_value = false;
    for i in 0..10_000_000 {
        let phase = if vm.heap.marking() {
            if vm.heap.marks.grey.is_empty() { 1 } else { 0 }
        } else if vm.gc.phase == Phase::Mark {
            2
        } else {
            3
        };
        vm.gc.debt = [1, 255, 256, 511, 512, 513, WIDE][i % 7];
        read();
        let start = std::time::Instant::now();
        vm.gc_step();
        elapsed[phase] += start.elapsed().as_nanos();
        let v = read();
        if !saw_pending_value
            && vm.heap.marking()
            && vm.gc.weak.as_ref().is_some_and(|w| !w.parked.is_empty())
        {
            let (k, _) = keys[2];
            vm.gc_shade_value(Value::Obj(k));
            vm.push(Value::Obj(k));
            saw_pending_value = true;
        }
        slots[phase] += v.slots;
        steps[phase] += 1;
        peaks[phase] = peaks[phase].max(vm.gc.step_work.max(v.total()));
        assert!(vm.gc.step_work <= BOUND && v.total() <= BOUND);
        if vm.gc.phase == Phase::Idle {
            break;
        }
    }
    eprintln!(
        "weak cycle roots={init:?} steps={steps:?} peak={peaks:?} slots={slots:?} ns={elapsed:?}"
    );
    assert!(vm.gc.phase == Phase::Idle && saw_pending_value);
    assert!(slots[0] + slots[1] >= WIDE && slots[2] >= WIDE);
    assert!(steps[2] > 1 && steps[3] > 1);
    for (i, (k, v)) in keys.into_iter().enumerate() {
        let live = i % 3 == 0 || i == 2;
        assert_eq!(!vm.gc_is_doomed(Value::Obj(k)), live);
        assert_eq!(!vm.gc_is_doomed(Value::Obj(v)), live);
    }
}

#[test]
fn atomic_root_initialization_is_separate_from_incremental_propagation() {
    let mut vm = tests::test_vm();
    let v = vm.alloc(Obj::new(None, Kind::Ordinary));
    vm.stack.resize(WIDE, Slot::pack(Value::Obj(v)));
    read();
    let start = std::time::Instant::now();
    vm.gc_start_for_test();
    let roots = read();
    eprintln!("atomic root snapshot {roots:?} in {:?}", start.elapsed());
    assert!(roots.refs >= WIDE && vm.heap.marking());
    vm.stack.clear();
    vm.gc_finish_cycle();
    assert_ne!(vm.heap.marks.color.get_at(v as usize), FREE);
    vm.gc_collect_full();
    assert!(vm.gc_is_doomed(Value::Obj(v)));
}

#[cfg(feature = "compiler")]
#[test]
fn world_ids_are_published_only_after_disarm_and_unlink() {
    let mut vm = tests::test_vm();
    for _ in 0..1000 {
        let w = vm.alloc_world(0);
        vm.heap.world = w;
        vm.new_cell();
        crate::worlds::tests::cover(&mut vm, w);
        vm.heap.world = 0;
    }
    vm.gc_start_for_test();
    while vm.heap.marking() {
        vm.gc_mark(127);
    }
    let mut stages = Vec::new();
    let mut fresh = Vec::new();
    let mut peaks = std::collections::BTreeMap::new();
    for _ in 0..100_000 {
        let Some(r) = vm.gc.reclaim.as_deref() else {
            break;
        };
        let stage = r.stage_for_test();
        if stages.last() != Some(&stage) {
            stages.push(stage);
        }
        vm.gc_reclaim(7);
        let work = vm.gc.step_work;
        let peak = peaks.entry(stage).or_insert(0);
        *peak = work.max(*peak);
        assert!(work <= 8);
        let w = vm.heap.worlds.as_deref().unwrap();
        for &x in &w.free {
            assert_eq!(
                w.parent_of(x),
                crate::worlds::FREE_WORLD,
                "published before unlink"
            );
            assert!(!w.cover.contains_key(&x) && !w.guards.contains_key(&x));
            assert!(!w.kids[0].contains(&x));
        }
        if vm
            .gc
            .reclaim
            .as_ref()
            .is_some_and(|r| r.stage_for_test() == "Unlink")
        {
            assert_eq!(w.armed, 0);
            assert!(w.free.is_empty(), "published before Free");
        }
        if stage == "Free" && !w.free.is_empty() {
            fresh.push(vm.alloc_world(0));
        }
    }
    eprintln!("world phase peaks {peaks:?}");
    assert_eq!(
        stages,
        [
            "Objects",
            "Cells",
            "Heap",
            "Ancestors",
            "Disarm",
            "Unlink",
            "Free"
        ]
    );
    assert!(vm.gc.reclaim.is_none() && !fresh.is_empty());
    vm.gc_finish_cycle();
    for &x in &fresh {
        assert_eq!(vm.worlds_mut().parent_of(x), 0);
    }
    vm.gc_collect_full();
    let w = vm.worlds_mut();
    assert_eq!(w.free.len() + 1, w.parent.len());
    assert!(w.kids[0].is_empty());
}
