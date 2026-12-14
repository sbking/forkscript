//! Copy-on-write isolation of multi-shot continuations under the VM's fast paths: the inline caches, recycled call
//! frames, Map and Set writes that skip the collector's barrier, typed-array and DataView storage, `contained` copies
//! and WeakMap before-images under collection, strings appended in place, superinstructions, precompiled modules, and
//! sessions driven from the host. Each program forks mid-loop or mid-call, lets the shots mutate differently, and has
//! the handler write to the captured objects between shots through the same hot paths, so a fast path that skips the
//! trail shows up as one shot seeing another's (or the handler's) writes. Every `case_` runs blocking and as a future;
//! `cow_cases_in_round_trip_mode` and `cow_cases_under_gc_stress` run them all again in a child process with the run
//! saved and restored at every stop, and with the collector running all the time.

#![cfg(feature = "compiler")]

mod support;

use std::process::Command;

use forkscript::{
    CompiledModule, Data, HostFunction, HostValue, ProgramOptions, Runtime, from_bytes, to_bytes,
};
use serde_json::{Value as Json, json};

fn case(name: &str, code: &str, expected: Json) {
    support::check(&Runtime::make(), name, code, Ok(expected), &[]);
}

/// A handler clause that resumes `k` once per option and concatenates the answers (each wrapped by `return`), then
/// runs `between()` (defined by the case) after each shot.
const CHOOSE_ALL: &str = r#"
  return(v) { return [v] },
  [Choose](opts, k) {
    const out = []
    for (const o of opts) { out.push(...k.resume(o)); between() }
    return out
  },
"#;

fn with_choose(body: &str) -> String {
    format!(
        "const Choose = Fx.op(\"Choose\")\n{}",
        body.replace("CHOOSE_ALL", CHOOSE_ALL)
    )
}

/// A hot `SetProp` site (its slot-hint cache warmed for a thousand iterations on objects of the same shape) keeps
/// writing after the fork: each shot writes its own copy, shots that add properties move their copy to another shape
/// while the cached site keeps running, and the handler writes the captured original through the same warm site
/// between shots. Objects made before `Fx.handle` are shared by the shots.
#[test]
fn case_hot_set_prop_cache_forked_mid_loop() {
    case(
        "set prop cache",
        &with_choose(
            r#"
              function bump(p) { p.n = p.n + 1 }
              const warm = []
              for (let i = 0; i < 64; i++) warm.push({ n: 0, x: i })
              for (let r = 0; r < 1000; r++) bump(warm[r & 63])
              const shared = { x: 0 }
              let leaked
              const between = () => { for (let j = 0; j < 500; j++) { bump(leaked); leaked.x = leaked.x + 1 } }
              const shots = Fx.handle(() => {
                const o = { n: 0, x: 0, y: 0 }
                leaked = o
                let pick = 0
                for (let i = 0; i < 3000; i++) {
                  o.x = o.x + 1
                  bump(o)
                  shared.x = shared.x + 1
                  if (i === 1000) pick = Fx.perform(Choose, [1, 2, 3])
                  o.y = o.y + pick
                  if (i > 1000 && pick === 2) o["b" + (i % 3)] = i
                }
                return [o.n, o.x, o.y, Object.keys(o).join()]
              }, { CHOOSE_ALL })
              return { shots, shared: shared.x, leaked: [leaked.n, leaked.x, leaked.y] }
            "#,
        ),
        json!({
            "shots": [
                [3000, 3000, 2000, "n,x,y"],
                [3000, 3000, 4000, "n,x,y,b2,b0,b1"],
                [3000, 3000, 6000, "n,x,y"],
            ],
            "shared": 6998,
            "leaked": [2501, 2501, 0],
        }),
    );
}

/// Captures deep in a recursion and in the middle of a hot call loop, so the frames a shot copies were recycled from
/// (and go back to) the VM's spare frames while the handler runs call-heavy code between shots.
#[test]
fn case_recycled_frames_deep_recursion_and_hot_call_loops() {
    case(
        "recycled frames",
        &with_choose(
            r#"
              function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2) }
              const between = () => fib(16)
              function deep(n, acc) {
                if (n === 0) return acc * 10 + Fx.perform(Choose, [1, 2, 3]) + fib(12)
                const local = n * 2
                const r = deep(n - 1, acc + 1)
                return r + local - n * 2
              }
              const deepShots = Fx.handle(() => deep(200, 0), { CHOOSE_ALL })
              function step(i, acc) { return i === 500 ? acc + Fx.perform(Choose, [10, 20]) : acc + (i & 3) }
              const loopShots = Fx.handle(() => {
                let acc = 0
                for (let i = 0; i < 1000; i++) acc = step(i, acc)
                return acc + fib(10)
              }, { CHOOSE_ALL })
              return { deepShots, loopShots }
            "#,
        ),
        json!({
            "deepShots": [2145, 2146, 2147],
            "loopShots": [1565, 1575],
        }),
    );
}

/// Map and Set writes (which skip the collector's barrier when it is not marking) still keep the capture-time
/// entries for later shots: each shot deletes and adds its own entries, and the handler clears the originals.
#[test]
fn case_map_and_set_across_shots() {
    case(
        "map and set",
        &with_choose(
            r#"
              let leakM, leakS
              const between = () => {
                leakM.clear(); leakM.set("z", 1); leakS.delete(5)
                for (let j = 0; j < 3000; j++) [j, { j }]
              }
              const shots = Fx.handle(() => {
                const m = new Map()
                const s = new Set()
                for (let i = 0; i < 200; i++) { m.set("k" + i, { i }); s.add(i) }
                leakM = m
                leakS = s
                const p = Fx.perform(Choose, [1, 2, 3])
                for (let i = 0; i < 50 * p; i++) {
                  m.delete("k" + i); s.delete(i)
                  m.set("n" + p + "_" + i, i); s.add(1000 + i)
                }
                return [m.size, s.size, m.has("k0"), s.has(5), m.get("k199").i, [...s].pop(), [...m.keys()].pop()]
              }, { CHOOSE_ALL })
              return { shots, after: [leakM.size, leakS.size, leakS.has(5)] }
            "#,
        ),
        json!({
            "shots": [
                [200, 200, false, false, 199, 1049, "n1_49"],
                [200, 200, false, false, 199, 1099, "n2_99"],
                [200, 200, false, false, 199, 1149, "n3_149"],
            ],
            "after": [1, 199, false],
        }),
    );
}

/// Typed-array and DataView storage: indexed writes in a hot loop, `fill`, `set`, `sort`, `reverse`, `setInt32` and
/// `setFloat64` in the shots, and the handler overwriting the captured storage between shots.
#[test]
fn case_typed_arrays_and_data_views_across_shots() {
    case(
        "typed storage",
        &with_choose(
            r#"
              let leakT, leakF, leakD
              const between = () => {
                leakT.fill(-1); leakT.set([5, 5]); leakT[3] = 77
                leakF.fill(-2)
                leakD.setInt32(0, -99); leakD.setFloat64(8, -1)
              }
              const shots = Fx.handle(() => {
                const t = new Int32Array(16)
                for (let i = 0; i < 16; i++) t[i] = i
                const f = new Float64Array(6)
                f.fill(2.5)
                const d = new DataView(new ArrayBuffer(16))
                d.setInt32(0, 7)
                d.setFloat64(8, 1.5)
                leakT = t; leakF = f; leakD = d
                const p = Fx.perform(Choose, [1, 2, 3])
                for (let w = 0; w < 1000; w++) t[w & 15] = t[w & 15] + p
                if (p === 2) { t.sort((a, b) => b - a); f.set([9, 9], 3) }
                if (p === 3) { t.reverse(); f.fill(p) }
                d.setInt32(0, d.getInt32(0) * p)
                d.setFloat64(8, d.getFloat64(8) + p)
                return [t[0], t[7], t[8], t[15], Array.from(f).join(), d.getInt32(0), d.getFloat64(8)]
              }, { CHOOSE_ALL })
              return { shots, after: [leakT[0], leakT[3], leakF[0], leakD.getInt32(0)] }
            "#,
        ),
        json!({
            "shots": [
                [63, 70, 70, 77, "2.5,2.5,2.5,2.5,2.5,2.5", 7, 2.5],
                [139, 133, 132, 126, "2.5,2.5,2.5,9,9,2.5", 14, 3.5],
                [201, 194, 196, 189, "3,3,3,3,3,3", 21, 4.5],
            ],
            "after": [5, 77, -2, -99],
        }),
    );
}

/// Object graphs with shared (diamond) references, copied per shot (each copy `contained`, with a fresh JSON visit
/// stamp, and sharing kept within the shot), and a WeakMap whose keys the handler drops between shots: its
/// before-image keeps the capture-time entries alive across collections.
#[test]
fn case_contained_graphs_and_weak_map_before_images() {
    case(
        "graphs and weak maps",
        &with_choose(
            r#"
              let leakW, leakKeys
              const between = () => {
                for (const k of leakKeys) leakW.delete(k)
                leakKeys.length = 0
                for (let j = 0; j < 20000; j++) [j, { j }]
              }
              const shots = Fx.handle(() => {
                const wm = new WeakMap()
                const keys = []
                for (let i = 0; i < 50; i++) {
                  const k = { i }
                  const leaf = [i]
                  const a = { k, tree: { i, leaf }, again: k, leaves: [leaf, leaf] }
                  keys.push(k)
                  wm.set(k, a)
                }
                leakW = wm
                leakKeys = keys
                const p = Fx.perform(Choose, [1, 2, 3])
                for (let j = 0; j < 20000; j++) [j, { j }]
                if (p === 2) wm.delete(keys[0])
                let sum = 0
                for (const k of keys) { const v = wm.get(k); sum += v ? v.k.i : -1000 }
                const a = wm.get(keys[1])
                a.leaves[0].push(p)
                const shared = a.k === a.again && a.k === keys[1] && a.tree.leaf === a.leaves[1]
                return [sum, wm.has(keys[0]), keys.length, JSON.stringify(a), shared]
              }, { CHOOSE_ALL })
              return { shots, after: leakKeys.length }
            "#,
        ),
        json!({
            "shots": [
                [1225, true, 50, r#"{"k":{"i":1},"tree":{"i":1,"leaf":[1,1]},"again":{"i":1},"leaves":[[1,1],[1,1]]}"#, true],
                [225, false, 50, r#"{"k":{"i":1},"tree":{"i":1,"leaf":[1,2]},"again":{"i":1},"leaves":[[1,2],[1,2]]}"#, true],
                [1225, true, 50, r#"{"k":{"i":1},"tree":{"i":1,"leaf":[1,3]},"again":{"i":1},"leaves":[[1,3],[1,3]]}"#, true],
            ],
            "after": 0,
        }),
    );
}

/// `s += x` appends in place to a string only its local holds: a string being built when the continuation is captured
/// must not be extended in place by one shot under the next, whether it is held by the shot's own frame, by a
/// generator the handler keeps running between shots, or by a captured variable.
#[test]
fn case_strings_appended_in_place_across_shots() {
    case(
        "in-place append",
        &with_choose(
            r#"
              let leakGen, leakAdd
              const between = () => { leakGen.next("ZZZZZZZZ"); leakGen.next("ZZZZZZZZ"); leakAdd("WWWW") }
              const shots = Fx.handle(() => {
                let s = ""
                for (let i = 0; i < 100; i++) s += "a"
                function* g() {
                  let t = ""
                  for (let i = 0; i < 64; i++) t += "b"
                  while (true) { const x = yield t; t += x }
                }
                const it = g()
                it.next()
                leakGen = it
                let c = ""
                for (let i = 0; i < 30; i++) c += "c"
                const add = (x) => { c += x; return c }
                leakAdd = add
                const p = Fx.perform(Choose, ["X", "YY", "ZZZ"])
                for (let i = 0; i < 50; i++) s += p
                let last
                for (let i = 0; i < 10; i++) last = it.next(p).value
                for (let i = 0; i < 5; i++) add(p)
                return [s.length + ":" + s.slice(98, 104), last.length + ":" + last.slice(62, 68), c.length + ":" + c.slice(28)]
              }, { CHOOSE_ALL })
              return { shots, gen: leakGen.next("").value.length }
            "#,
        ),
        json!({
            "shots": [
                ["150:aaXXXX", "74:bbXXXX", "35:ccXXXXX"],
                ["200:aaYYYY", "84:bbYYYY", "40:ccYYYYYYYYYY"],
                ["250:aaZZZZ", "94:bbZZZZ", "45:ccZZZZZZZZZZZZZZZ"],
            ],
            "gen": 112,
        }),
    );
}

/// Loops compiled to superinstructions (fused multiply-adds and dot products, local increments, counted-loop footers,
/// compare-and-jump) fork mid-loop and keep running in each shot from the capture-time locals.
#[test]
fn case_superinstructions_forked_mid_loop() {
    case(
        "superinstructions",
        &with_choose(
            r#"
              const between = () => {}
              const shots = Fx.handle(() => {
                let a = 1, b = 2, c = 3, d = 4, acc = 0, s = 0, j = 0
                const n = 2000
                for (let i = 0; i < n; i++) {
                  acc = acc + b * c
                  s = a * b + c * d
                  j++
                  j += 3
                  j -= 1
                  if (i === 777) { const p = Fx.perform(Choose, [1, 2, 3]); a = p; c = p * 10 }
                  if (i < 1000) acc = acc + 1
                }
                let k = 0
                for (let i = 0; i <= 99; i++) k = k + i * a
                return [acc, s, j, k]
              }, { CHOOSE_ALL })
              return shots
            "#,
        ),
        json!([
            [30108, 42, 6000, 4950],
            [54548, 84, 6000, 9900],
            [78988, 126, 6000, 14850],
        ]),
    );
}

/// An async body forks before its first `await`, and each shot then awaits a host call (the run's cooperative
/// futures) before writing its copy.
#[test]
fn case_async_shots_await_host_calls() {
    let rt = Runtime::make().globals(|_| {
        [(
            "wait",
            HostValue::from(
                HostFunction::new_async(|_, _| async { Ok(HostValue::Number(7.0)) }).idempotent(),
            ),
        )]
    });
    support::check(
        &rt,
        "async shots",
        r#"
          const Choose = Fx.op("Choose")
          let leak
          const shots = await Fx.handle(async () => {
            const box = { n: 0, log: [] }
            leak = box
            const p = Fx.perform(Choose, [1, 2, 3])
            for (let i = 0; i < 100; i++) box.n += p
            const h = await wait()
            box.n += h
            box.log.push(p)
            return [box.n, box.log.join()]
          }, {
            [Choose](opts, k) {
              const out = []
              for (const o of opts) { out.push(k.resume(o)); leak.n = -1000; leak.log.push("handler") }
              return Promise.all(out)
            },
          })
          return { shots, leak: [leak.n, leak.log.join()] }
        "#,
        Ok(json!({
            "shots": [[107, "1"], [207, "2"], [307, "3"]],
            "leak": [-1000, "handler,handler,handler"],
        })),
        &[],
    );
}

const MODULE: &str = r#"
  const Op = Fx.op("Op")
  let calls = 0
  let k = null
  let leak = null
  function count() { calls += 1; return calls }
  return {
    capture() {
      k = Fx.handle(() => {
        let n = 0
        const box = { v: 1 }
        leak = box
        const bump = () => { n += 1; box.v *= 2; count(); return n }
        bump()
        const p = Fx.perform(Op, 0)
        for (let i = 0; i < p; i++) bump()
        return [n, box.v]
      }, { [Op](_v, kk) { return kk } })
      return calls
    },
    poke() { leak.v = 1000; return leak.v },
    shot(p) { return k.resume(p) },
    calls() { return calls },
  }
"#;

const MODULE_ENTRY: &str = r#"
  const api = loadFork()
  return {
    capture: () => api.capture(),
    poke: () => api.poke(),
    shot: (p) => api.shot(p),
    calls: () => api.calls(),
  }
"#;

fn module_runtime(module: &CompiledModule) -> Runtime {
    let m = module.clone();
    Runtime::make().globals(move |_| {
        let m = m.clone();
        vec![(
            "loadFork",
            HostValue::Function(HostFunction::direct(move |ctx, _| ctx.eval_compiled(&m))),
        )]
    })
}

/// A continuation over closures of a precompiled module (compiled from source, and decoded from its bytes) keeps
/// each shot's captured cell its own, across a session saved and restored between shots, while the module-level cell
/// stays shared.
#[test]
fn precompiled_module_closures_fork_and_relocate_their_cells() {
    let compiled = Runtime::make()
        .compile_module(MODULE, "fork.js")
        .expect("compile_module");
    let decoded = CompiledModule::from_bytes(&compiled.to_bytes()).expect("from_bytes");
    for (how, module) in [("from source", &compiled), ("from bytes", &decoded)] {
        let call = |sess: &mut forkscript::Session, name: &str, args: &[Json]| {
            let args: Vec<Data> = args.iter().cloned().map(Data::from).collect();
            sess.call(name, &args)
                .json()
                .unwrap_or_else(|e| panic!("{how}: {name}: {e:?}"))
        };
        let rt = module_runtime(module);
        let (mut sess, init) = rt.session(MODULE_ENTRY, &ProgramOptions::new());
        init.json().expect("session init");
        assert_eq!(call(&mut sess, "capture", &[]), json!(1), "{how}");
        assert_eq!(call(&mut sess, "shot", &[json!(1)]), json!([2, 4]), "{how}");
        assert_eq!(call(&mut sess, "poke", &[]), json!(1000), "{how}");
        let state = from_bytes(&to_bytes(&sess.save().expect("save"))).expect("decode");
        let rt2 = module_runtime(module);
        let mut sess2 = rt2.restore_session(&state).expect("restore_session");
        assert_eq!(
            call(&mut sess2, "shot", &[json!(2)]),
            json!([3, 8]),
            "{how}"
        );
        assert_eq!(
            call(&mut sess2, "shot", &[json!(3)]),
            json!([4, 16]),
            "{how}"
        );
        assert_eq!(call(&mut sess2, "calls", &[]), json!(7), "{how}");
        assert_eq!(call(&mut sess, "shot", &[json!(2)]), json!([3, 8]), "{how}");
    }
}

#[test]
fn precompiled_module_closures_fork_in_round_trip_mode() {
    support::in_round_trip_mode("precompiled_module_closures_fork_and_relocate_their_cells");
}

/// A live session's host entries run multi-shot handlers over hot loops in a precompiled module and keep a
/// continuation between entries, with the handler's writes in another entry and collections in between.
#[test]
fn live_session_multi_shot_across_entries() {
    let rt = Runtime::make();
    let mut session = rt
        .live_session("undefined;", &ProgramOptions::new())
        .expect("live session");
    let module = rt
        .compile_module(
            r#"
              const Choose = Fx.op("Choose")
              let kept = null
              let leak = null
              return {
                fork() {
                  const r = Fx.handle(() => {
                    const o = { n: 0 }
                    const m = new Map([["a", 1]])
                    let s = ""
                    for (let i = 0; i < 1000; i++) { o.n = o.n + 1; s += "x" }
                    const p = Fx.perform(Choose, [1, 2, 3])
                    for (let i = 0; i < 1000 * p; i++) { o.n = o.n + 1; s += "y" }
                    m.set("p", p)
                    return [o.n, s.length, [...m.values()].join()]
                  }, {
                    return(v) { return [v] },
                    [Choose](opts, k) { const out = []; for (const o of opts) out.push(...k.resume(o)); return out },
                  })
                  return JSON.stringify(r)
                },
                keep() {
                  kept = Fx.handle(() => {
                    const box = { n: 1 }
                    leak = box
                    const v = Fx.perform(Choose, 0)
                    return box.n * 100 + v
                  }, { [Choose](_v, k) { return k } })
                  return "kept"
                },
                poke() { for (let i = 0; i < 1000; i++) leak.n = leak.n + 1; return String(leak.n) },
                resume(v) { return String(kept.resume(v)) },
              }
            "#,
            "live.js",
        )
        .expect("compile_module");
    let api = session
        .enter(|ctx| {
            let api = ctx.eval_compiled(&module).expect("module");
            ctx.root(api).expect("root")
        })
        .expect("enter");
    let call = |session: &mut forkscript::LiveSession, name: &'static str, arg: Option<f64>| {
        session
            .enter(|ctx| {
                let api = ctx.get_root(api).unwrap();
                let f = ctx.get(api, name).unwrap();
                let args: Vec<_> = arg.map(forkscript::Val::num).into_iter().collect();
                let v = ctx.call(f, api, &args).unwrap_or_else(|e| {
                    panic!("{name}: {}", ctx.format_val(e));
                });
                ctx.text(v).unwrap().into_owned()
            })
            .expect("enter")
    };
    assert_eq!(
        call(&mut session, "fork", None),
        r#"[[2000,2000,"1,1"],[3000,3000,"1,2"],[4000,4000,"1,3"]]"#
    );
    assert_eq!(call(&mut session, "keep", None), "kept");
    assert_eq!(call(&mut session, "poke", None), "1001");
    session.collect_garbage();
    assert_eq!(call(&mut session, "resume", Some(5.0)), "105");
    assert_eq!(call(&mut session, "poke", None), "2001");
    session.gc_step();
    assert_eq!(call(&mut session, "resume", Some(6.0)), "106");
    assert_eq!(
        call(&mut session, "fork", None),
        r#"[[2000,2000,"1,1"],[3000,3000,"1,2"],[4000,4000,"1,3"]]"#
    );
}

/// Runs every `case_` test of this binary again in a child process with `var=1` set.
fn cases_again_with(var: &str, legacy_var: &str) {
    if std::env::var_os(var).is_some_and(|v| v == "1")
        || std::env::var_os(legacy_var).is_some_and(|v| v == "1")
    {
        return;
    }
    let exe = std::env::current_exe().expect("the test binary");
    let out = Command::new(exe)
        .args(["case_", "--test-threads=1"])
        .env(var, "1")
        .output()
        .expect("the test binary runs");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success() && stdout.contains(" 0 failed") && !stdout.contains(" 0 passed"),
        "the cases with {var}=1:\n{stdout}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn cow_cases_in_round_trip_mode() {
    cases_again_with("FORKSCRIPT_ROUNDTRIP", "PSYCHOSCRIPT_ROUNDTRIP");
}

#[test]
fn cow_cases_under_gc_stress() {
    cases_again_with("FORKSCRIPT_GC_STRESS", "PSYCHOSCRIPT_GC_STRESS");
}
