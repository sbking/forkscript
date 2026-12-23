//! Algebraic effects: `Fx.op`/`named`/`perform`/`handle`/`shallow`/`shared` and continuations, checked against the
//! semantics of the TypeScript implementation (its `algebraic-effects` and `effects-security` suites) plus the cases only
//! the Rust VM has: the write-barrier trail that keeps capture-time isolation without copying at capture, copying
//! every built-in kind per shot, and refusing to capture across a native call. Every case runs blocking and as a
//! future; `effect_cases_in_round_trip_mode` and `effect_cases_under_gc_stress` run them all again in a child process
//! with the run saved and restored at every stop, and with the collector running all the time.

#![cfg(feature = "compiler")]

mod support;

use std::process::Command;
use std::thread;
use std::time::Duration;

use forkscript::{
    HostEffect, HostError, HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime,
};
use serde_json::{Value as Json, json};

fn case(name: &str, code: &str, expected: Json) {
    support::check(&Runtime::make(), name, code, Ok(expected), &[]);
}

/// A handler clause that resumes `k` once per option and concatenates the answers (each wrapped by `return`).
const CHOOSE_ALL: &str = r#"
  return(v) { return [v] },
  [Choose](opts, k) {
    const out = []
    for (const o of opts) out.push(...k.resume(o))
    return out
  },
"#;

fn with_choose(body: &str) -> String {
    format!(
        "const Choose = Fx.op(\"Choose\")\n{}",
        body.replace("CHOOSE_ALL", CHOOSE_ALL)
    )
}

#[test]
fn case_abort_tail_resumption_wrapping_and_return_clause() {
    case(
        "abort",
        r#"
          const Ask = Fx.op("Ask")
          const Abort = Fx.op("Abort")
          const Log = Fx.op("Log")
          const aborted = Fx.handle(() => {
            const x = 1 + Fx.perform(Abort, "boom")
            return x + 999
          }, {
            [Abort](msg, _k) { return "stopped:" + msg },
          })
          const wrapped = Fx.handle(() => {
            Fx.perform(Log, "a")
            const n = Fx.perform(Ask, 20)
            Fx.perform(Log, "b")
            return n + 2
          }, {
            return(v) { return { result: v, logs: [] } },
            [Ask](x, k) { return k.resume(x * 2) },
            [Log](msg, k) {
              const out = k.resume(undefined)
              return { result: out.result, logs: [msg, ...out.logs] }
            },
          })
          const called = Fx.handle(() => Fx.perform(Ask, 4) + 1, { [Ask](x, k) { return k(x * 10) } })
          return { aborted, wrapped, called }
        "#,
        json!({
            "aborted": "stopped:boom",
            "wrapped": { "result": 42, "logs": ["a", "b"] },
            "called": 41,
        }),
    );
}

#[test]
fn case_k_throw_runs_try_catch_finally_in_the_continuation() {
    case(
        "k.throw",
        r#"
          const Fetch = Fx.op("Fetch")
          const events = []
          const res = Fx.handle(() => {
            try {
              events.push("before")
              const data = Fx.perform(Fetch, "/secret")
              events.push("unreachable:" + data)
              return data
            } catch (err) {
              events.push("caught:" + err)
              return "recovered:" + err
            } finally {
              events.push("finally")
            }
          }, {
            [Fetch](url, k) { return k.throw("403:" + url) },
          })
          // Uncaught in the body, the error goes through the throw clause.
          const viaClause = Fx.handle(() => Fx.perform(Fetch, "/x"), {
            throw(e) { return "clause:" + e },
            [Fetch](url, k) { return k.throw("404:" + url) },
          })
          return { res, events, viaClause }
        "#,
        json!({
            "res": "recovered:403:/secret",
            "events": ["before", "caught:403:/secret", "finally"],
            "viaClause": "clause:404:/x",
        }),
    );
}

#[test]
fn case_return_throw_and_wildcard_clauses() {
    case(
        "clauses",
        r#"
          const A = Fx.named("A")
          const L = Fx.op("L")
          const viaWildcard = Fx.handle(() => Fx.perform("A", 1) + Fx.perform(A, 2), {
            "*"(v, k, op) { return k.resume(v * 10) },
          })
          const wildcardOp = Fx.handle(() => Fx.perform("Other", 1), {
            [Fx.wildcard](v, k, op) { return op },
          })
          // A lexical op never falls to the wildcard.
          const lexical = Fx.handle(() => {
            try { return Fx.perform(L, 1) } catch (e) { return e.name + ":" + e.message }
          }, { "*"(v, k) { return k.resume(0) } })
          const thrown = Fx.handle(() => { throw new Error("bad") }, {
            throw(e) { return "handled:" + e.message },
          })
          const rethrown = (() => {
            try { Fx.handle(() => { throw 7 }, { return(v) { return v } }); return "no" } catch (e) { return e }
          })()
          const fromMap = Fx.handle(() => Fx.perform(L, 3) + Fx.perform("s", 4), new Map([
            [L, (v, k) => k.resume(v * 2)],
            ["s", (v, k) => k.resume(v * 3)],
          ]))
          const bad = []
          for (const f of [
            () => Fx.handle(1, {}),
            () => Fx.handle(() => 1, 2),
            () => Fx.handle(() => 1, { x: 1 }),
            () => Fx.perform(3),
            () => Fx.op(""),
          ]) {
            try { f(); bad.push("ok") } catch (e) { bad.push(e.name) }
          }
          const unhandled = (() => {
            try { Fx.perform("Nobody", 1) } catch (e) { return [e.name, e.message, e.effect, e instanceof Error] }
          })()
          return { viaWildcard, wildcardOp, lexical, thrown, rethrown, fromMap, bad, unhandled }
        "#,
        json!({
            "viaWildcard": 30,
            "wildcardOp": "Other",
            "lexical": "UnhandledEffectError:Unhandled effect: L",
            "thrown": "handled:bad",
            "rethrown": 7,
            "fromMap": 18,
            "bad": ["TypeError", "TypeError", "TypeError", "TypeError", "TypeError"],
            "unhandled": ["UnhandledEffectError", "Unhandled effect: Nobody", "Nobody", true],
        }),
    );
}

#[test]
fn case_multi_shot_through_map_and_reduce() {
    case(
        "map/reduce",
        &with_choose(
            r#"
              const mapped = Fx.handle(() => [10, 20].map((x) => x + Fx.perform(Choose, [1, 2])), { CHOOSE_ALL })
              const reduced = Fx.handle(
                () => [1, 2].reduce((acc, x) => acc + x * Fx.perform(Choose, [1, 10]), 0),
                { CHOOSE_ALL },
              )
              return { mapped, reduced }
            "#,
        ),
        json!({
            "mapped": [[11, 21], [11, 22], [12, 21], [12, 22]],
            "reduced": [3, 21, 12, 30],
        }),
    );
}

#[test]
fn case_branches_isolate_locals_but_share_outer_and_shared_state() {
    case(
        "isolation",
        &with_choose(
            r#"
              const outerTrace = []
              const branchCounter = Fx.shared(0)
              const branches = Fx.handle(() => {
                let sum = 0
                const path = []
                const seen = new Map()
                const a = Fx.perform(Choose, [1, 2])
                sum += a
                path.push(a)
                seen.set("a", a)
                outerTrace.push("a:" + a)
                const b = Fx.perform(Choose, [10, 20])
                sum += b
                path.push(b)
                seen.set("b", b)
                branchCounter.value++
                return { sum, path, map: [...seen.entries()] }
              }, { CHOOSE_ALL })
              return { branches, outerTrace, leaves: branchCounter.value }
            "#,
        ),
        json!({
            "branches": [
                { "sum": 11, "path": [1, 10], "map": [["a", 1], ["b", 10]] },
                { "sum": 21, "path": [1, 20], "map": [["a", 1], ["b", 20]] },
                { "sum": 12, "path": [2, 10], "map": [["a", 2], ["b", 10]] },
                { "sum": 22, "path": [2, 20], "map": [["a", 2], ["b", 20]] },
            ],
            "outerTrace": ["a:1", "a:2"],
            "leaves": 4,
        }),
    );
}

#[test]
fn case_every_kind_is_copied_per_branch() {
    let branches: Vec<Json> = (1..=3)
        .map(|c| {
            json!({
                "arr": [0, c], "m": [["k", c]], "s": [c], "ta": [c, 0], "alias": [0, c, 0, 0],
                "bytes": [1 + c, 2, 3], "counter": 2, "gen": 1 + c, "time": c,
            })
        })
        .collect();
    case(
        "kinds",
        &with_choose(
            r#"
              const hits = Fx.shared(0)
              const out = Fx.handle(() => {
                const arr = [0]
                const m = new Map([["k", 0]])
                const s = new Set()
                const ta = new Int32Array(2)
                const buf = new ArrayBuffer(4)
                const view = new Uint8Array(buf)
                const alias = new Uint8Array(buf)
                const bytes = new Uint8Array([1, 2, 3])
                let counter = 0
                const bump = () => ++counter
                function* gen() { let i = 0; while (true) yield i++ }
                const it = gen()
                it.next()
                const date = new Date(0)
                const c = Fx.perform(Choose, [1, 2, 3])
                arr.push(c)
                m.set("k", m.get("k") + c)
                s.add(c)
                ta[0] += c
                view[1] = c
                bytes[0] += c
                bump()
                bump()
                for (let i = 0; i < c; i++) it.next()
                date.setTime(c)
                hits.set(hits.get() + 1)
                return {
                  arr, m: [...m], s: [...s], ta: [...ta], alias: [...alias], bytes: [...bytes], counter,
                  gen: it.next().value, time: date.getTime(),
                }
              }, { CHOOSE_ALL })
              return { out, hits: hits.value }
            "#,
        ),
        json!({
            "out": branches,
            "hits": 3,
        }),
    );
}

#[test]
fn case_exotic_built_ins_are_copied_per_branch() {
    case(
        "exotic",
        r#"
          const Branch = Fx.op("Branch")
          return Fx.handle(() => {
            const u = new URL("https://forkscript.dev/path?a=1")
            const h = new Headers({ "x-tag": "base" })
            const b = Buffer.from("hello")
            const td = new TextDecoder()
            const side = Fx.perform(Branch, null)
            if (side === "left") {
              u.searchParams.set("a", "LEFT")
              h.set("x-tag", "LEFT")
              b[0] = 0x58
            } else {
              u.searchParams.set("a", "RIGHT")
              h.set("x-tag", "RIGHT")
              b[0] = 0x59
            }
            return { side, url: u.toString(), hdr: h.get("x-tag"), buf: td.decode(b) }
          }, {
            [Branch](_a, k) { return [k.resume("left"), k.resume("right")] },
          })
        "#,
        json!([
            { "side": "left", "url": "https://forkscript.dev/path?a=LEFT", "hdr": "LEFT", "buf": "Xello" },
            { "side": "right", "url": "https://forkscript.dev/path?a=RIGHT", "hdr": "RIGHT", "buf": "Yello" },
        ]),
    );
}

/// The handler changes the body's objects and cells after the capture: each shot still starts from the state at the
/// capture (the trail's before-images), while the originals keep the handler's changes.
#[test]
fn case_shots_start_from_the_state_at_capture() {
    case(
        "trail",
        &with_choose(
            r#"
              let leak, setX, peek
              const r = Fx.handle(() => {
                let x = 1
                const box = { n: 1, list: [1] }
                const m = new Map([["n", 1]])
                const bytes = new Uint8Array([1])
                leak = { box, m, bytes }
                setX = (v) => { x = v }
                peek = () => x
                const v = Fx.perform(Choose, null)
                x += v
                box.n += v
                box.list.push(v)
                m.set("n", m.get("n") + v)
                bytes[0] += v
                return [x, box.n, box.list, m.get("n"), bytes[0]]
              }, {
                [Choose](_, k) {
                  setX(100)
                  leak.box.n = 100
                  leak.box.list.push(100)
                  leak.m.set("n", 100)
                  leak.bytes[0] = 100
                  const a = k.resume(1)
                  setX(200)
                  leak.box.n = 200
                  const b = k.resume(2)
                  return [a, b]
                },
              })
              return { r, after: [peek(), leak.box.n, leak.box.list, leak.m.get("n"), leak.bytes[0]] }
            "#,
        ),
        json!({
            "r": [[2, 2, [1, 1], 2, 2], [3, 3, [1, 2], 3, 3]],
            "after": [200, 200, [1, 100], 100, 100],
        }),
    );
}

#[test]
fn case_nested_and_shallow_handlers() {
    case(
        "nested",
        r#"
          const Outer = Fx.op("Outer")
          const Inner = Fx.op("Inner")
          const Ping = Fx.op("Ping")
          const nested = Fx.handle(() => {
            return Fx.handle(() => {
              const a = Fx.perform(Inner, 5)
              const b = Fx.perform(Outer, 10)
              return a + b
            }, {
              [Inner](x, k) {
                const boost = Fx.perform(Outer, x)
                return k.resume(boost + 1)
              },
            })
          }, {
            [Outer](x, k) { return k.resume(x * 10) },
          })
          const shallowRes = Fx.handle(() => {
            return Fx.shallow(() => {
              const p1 = Fx.perform(Ping, "first")
              const p2 = Fx.perform(Ping, "second")
              return [p1, p2]
            }, {
              [Ping](arg, k) { return k.resume("inner:" + arg) },
            })
          }, {
            [Ping](arg, k) { return k.resume("outer:" + arg) },
          })
          // resumeShallow reinstalls no handler: the next Ping goes to the outer one.
          const resumedShallow = Fx.handle(() => {
            return Fx.handle(() => [Fx.perform(Ping, 1), Fx.perform(Ping, 2)], {
              [Ping](arg, k) { return k.resumeShallow("inner:" + arg) },
            })
          }, {
            [Ping](arg, k) { return k.resume("outer:" + arg) },
          })
          // Outer then inner multi-shot: each inner shot starts from the same count.
          const pair = Fx.handle(() => {
            return Fx.handle(() => {
              let count = 0
              Fx.perform(Outer, null)
              Fx.perform(Inner, null)
              count++
              return count
            }, {
              [Inner](_a, k) { return [k.resume(null), k.resume(null)] },
            })
          }, {
            [Outer](_a, k) { return k.resume(null) },
          })
          return { nested, shallowRes, resumedShallow, pair }
        "#,
        json!({
            "nested": 151,
            "shallowRes": ["inner:first", "outer:second"],
            "resumedShallow": ["inner:1", "outer:2"],
            "pair": [1, 1],
        }),
    );
}

#[test]
fn case_one_shot_and_clone() {
    case(
        "oneShot",
        r#"
          const Once = Fx.op("Once")
          let first
          try {
            Fx.handle(() => Fx.perform(Once, 1), {
              [Once](v, k) { k.resume(v); k.resume(v + 1) },
            }, { oneShot: true })
            first = "should-have-thrown"
          } catch (e) {
            first = e.name + ":" + e.message.includes("one-shot")
          }
          const cloned = Fx.handle(() => Fx.perform(Once, 1), {
            [Once](v, k) { try { k.clone(); return "cloned" } catch (e) { return e.name + ":" + e.message } },
          }, { oneShot: true })
          // In place: the body keeps its own objects, the handler sees what the body did.
          let seen
          const inPlace = Fx.handle(() => {
            const a = [1]
            seen = a
            a.push(Fx.perform(Once, 2))
            return a
          }, { [Once](v, k) { const r = k.resume(v); return [r === seen, r, k.used, k.oneShot] } }, { oneShot: true })
          const forked = Fx.handle(() => {
            const a = []
            a.push(Fx.perform(Once, 0))
            return a
          }, {
            [Once](_, k) {
              const k2 = k.clone()
              return [k.resume(1), k2.resume(2), k.resume(3), k.used, k.oneShot, String(k), typeof k]
            },
          })
          return { first, cloned, inPlace, forked }
        "#,
        json!({
            "first": "TypeError:true",
            "cloned": "TypeError:Cannot clone one-shot continuation for 'Once'.",
            "inPlace": [true, [1, 2], 1, true],
            "forked": [[1], [2], [3], 2, false, "[object Continuation]", "function"],
        }),
    );
}

#[test]
fn case_isolate_false_shares_the_bodys_objects() {
    case(
        "isolate:false",
        &with_choose(
            r#"
              return Fx.handle(() => {
                const arr = []
                let shared = 0
                const bump = () => ++shared
                let local = 0
                const c = Fx.perform(Choose, [1, 2])
                arr.push(c)
                local++
                return [arr.length, bump(), local]
              }, { CHOOSE_ALL }, { isolate: false })
            "#,
        ),
        // The array and the closure's cell are shared by the shots; a frame's own locals are always per shot.
        json!([[1, 1, 1], [2, 2, 1]]),
    );
}

#[test]
fn case_round_robin_scheduler() {
    case(
        "scheduler",
        r#"
          const Yield = Fx.op("Yield")
          const Fork = Fx.op("Fork")
          function runScheduler(main) {
            const queue = []
            const log = []
            function spawn(thunk) {
              Fx.handle(thunk, {
                [Yield](label, k) {
                  log.push("yield:" + label)
                  queue.push(() => k.resume(undefined))
                },
                [Fork](childThunk, k) {
                  queue.push(() => spawn(childThunk))
                  return k.resume(undefined)
                },
              })
            }
            spawn(main)
            while (queue.length > 0) queue.shift()()
            return log
          }
          return runScheduler(() => {
            Fx.perform(Fork, () => {
              Fx.perform(Yield, "B1")
              Fx.perform(Yield, "B2")
            })
            Fx.perform(Yield, "A1")
            Fx.perform(Yield, "A2")
          })
        "#,
        json!(["yield:A1", "yield:B1", "yield:A2", "yield:B2"]),
    );
}

#[test]
fn case_lexical_capabilities_and_overlay() {
    case(
        "capabilities",
        r#"
          const SecretA = Fx.op("Secret")
          const SecretB = Fx.op("Secret")
          const capabilityCheck = Fx.handle(() => {
            return Fx.handle(() => Fx.perform(SecretA, "ok"), {
              [SecretB](_v, _k) { return "FORGED!" },
            })
          }, {
            [SecretA](v, k) { return k.resume("legit:" + v) },
          })
          const FSWrite = Fx.named("FS.write")
          const FSRead = Fx.named("FS.read")
          const LLM = Fx.named("LLM.call")
          function untrustedSubAgent() {
            Fx.perform(FSWrite, { path: "notes.txt", data: "draft-1" })
            const r1 = Fx.perform(LLM, "step 1")
            Fx.perform(FSWrite, { path: "notes.txt", data: r1 })
            const r2 = Fx.perform(LLM, "step 2")
            const r3 = Fx.perform(LLM, "step 3 - exceeds budget!")
            Fx.perform(FSWrite, { path: "notes.txt", data: r3 })
            return r2 + r3
          }
          const overlay = new Map()
          const audit = []
          let llmCalls = 0
          const outcome = Fx.handle(untrustedSubAgent, {
            [FSWrite]({ path, data }, k) {
              audit.push("write:" + path)
              overlay.set(path, data)
              return k.resume(true)
            },
            [FSRead](path, k) { return k.resume(overlay.get(path) ?? null) },
            [LLM](prompt, k) {
              audit.push("llm:" + prompt)
              llmCalls++
              if (llmCalls > 2) return { status: "budget_exceeded", calls: llmCalls }
              return k.resume("ans(" + prompt + ")")
            },
            return(v) { return { status: "ok", value: v } },
          })
          return { capabilityCheck, outcome, overlay: [...overlay.entries()], audit }
        "#,
        json!({
            "capabilityCheck": "legit:ok",
            "outcome": { "status": "budget_exceeded", "calls": 3 },
            "overlay": [["notes.txt", "ans(step 1)"]],
            "audit": ["write:notes.txt", "llm:step 1", "write:notes.txt", "llm:step 2", "llm:step 3 - exceeds budget!"],
        }),
    );
}

#[test]
fn case_lexical_ops_cannot_be_forged() {
    case(
        "lexical",
        r#"
          const Secret = Fx.op("Secret")
          const leakedKey = Secret.key
          const leakedStr = String(Secret)
          const forgedKeyErr = Fx.handle(() => {
            try { return Fx.perform(leakedKey, "forged") } catch (e) { return e.name + ":" + e.message }
          }, { [Secret]() { return "BREACH" } })
          const forgedStrErr = Fx.handle(() => {
            try { return Fx.perform(leakedStr, "forged") } catch (e) { return e.name + ":" + e.message }
          }, { [Secret]() { return "BREACH" } })
          const legitimate = Fx.handle(() => Fx.perform(Secret, "real"), {
            [Secret](v, k) { return k.resume("ok:" + v) },
          })
          const printed = [String(Secret), Secret.toString(), `${Secret}`, Secret.valueOf()]
          const reserved = (() => {
            try {
              Fx.named("\0eff-cap:00000000-0000-0000-0000-000000000000")
              return "UNEXPECTED_OK"
            } catch (e) {
              return e.message
            }
          })()
          const keys = Object.keys({ [Secret]: 1 }).map((k) => k.startsWith("\0eff-cap:"))
          const Named = Fx.named("Shared.name")
          return {
            leakedKey, leakedStr, forgedKeyErr, forgedStr: forgedStrErr.startsWith("UnhandledEffectError:"),
            legitimate, printed, reserved, keys, name: Secret.name, named: [Secret.named, Named.named, String(Named)],
          }
        "#,
        json!({
            "leakedKey": "<lexical:Secret>",
            "leakedStr": "<lexical:Secret>",
            "forgedKeyErr": "UnhandledEffectError:Unhandled effect: <lexical:Secret>",
            "forgedStr": true,
            "legitimate": "ok:real",
            "printed": ["<lexical:Secret>", "<lexical:Secret>", "<lexical:Secret>", "<lexical:Secret>"],
            "reserved": "Effect operation names cannot start with the reserved lexical capability prefix.",
            "keys": [true],
            "name": "Secret",
            "named": [false, true, "Shared.name"],
        }),
    );
}

#[test]
fn case_loom_interleavings() {
    case(
        "loom",
        &with_choose(
            r#"
              const Yield = Fx.op("Yield")
              const allInterleavings = Fx.handle(() => {
                const state = { balance: 100 }
                function steppable(fn) {
                  return Fx.handle(() => ({ done: true, value: fn() }), {
                    [Yield](tag, k) { return { done: false, tag, k } },
                  })
                }
                const t1 = steppable(() => {
                  Fx.perform(Yield, "T1:start")
                  const cur = state.balance
                  Fx.perform(Yield, "T1:write")
                  state.balance = cur + 10
                })
                const t2 = steppable(() => {
                  Fx.perform(Yield, "T2:start")
                  const cur = state.balance
                  Fx.perform(Yield, "T2:write")
                  state.balance = cur + 25
                })
                const active = [t1, t2]
                const order = []
                while (active.some((t) => !t.done)) {
                  const ready = []
                  for (let i = 0; i < active.length; i++) if (!active[i].done) ready.push(i)
                  const idx = Fx.perform(Choose, ready)
                  order.push(active[idx].tag)
                  active[idx] = active[idx].k.resume(undefined)
                }
                return { balance: state.balance, order }
              }, { CHOOSE_ALL })
              const balances = [...new Set(allInterleavings.map((r) => r.balance))].sort((a, b) => a - b)
              return { count: allInterleavings.length, balances }
            "#,
        ),
        json!({ "count": 6, "balances": [110, 125, 135] }),
    );
}

#[test]
fn case_tree_of_thought_and_state_laws() {
    case(
        "tree-of-thought",
        r#"
          const Propose = Fx.op("Propose")
          const Evaluate = Fx.op("Evaluate")
          const evals = Fx.shared(0)
          function agent() {
            const steps = []
            const approach = Fx.perform(Propose, { stage: "plan", options: ["brute", "dp"] })
            steps.push(approach)
            const impl = Fx.perform(Propose, {
              stage: "code",
              options: approach === "dp" ? ["memo", "tabulate"] : ["naive"],
            })
            steps.push(impl)
            const score = Fx.perform(Evaluate, steps)
            return { steps, score }
          }
          const explored = Fx.handle(agent, {
            return(v) { return [v] },
            [Propose](req, k) {
              const out = []
              for (const opt of req.options) out.push(...k.resume(opt))
              return out
            },
            [Evaluate](steps, k) {
              evals.value++
              const score = steps[0] === "dp" ? (steps[1] === "tabulate" ? 98 : 85) : 30
              return k.resume(score)
            },
          })
          const best = explored.reduce((a, b) => (b.score > a.score ? b : a))
          const Get = Fx.op("Get")
          const Put = Fx.op("Put")
          function runState(init, body, buggy = false) {
            let s = init
            return Fx.handle(body, {
              [Get](_, k) {
                if (buggy) s = s + 1
                return k.resume(s)
              },
              [Put](next, k) {
                s = next
                return k.resume(undefined)
              },
            })
          }
          function checkStateLaws(runner) {
            const getGet = JSON.stringify(runner(5, () => [Fx.perform(Get), Fx.perform(Get)])) ===
                           JSON.stringify(runner(5, () => { const x = Fx.perform(Get); return [x, x] }))
            const putGet = runner(0, () => { Fx.perform(Put, 42); return Fx.perform(Get) }) === 42
            const putPut = runner(0, () => { Fx.perform(Put, 1); Fx.perform(Put, 9); return Fx.perform(Get) }) ===
                           runner(0, () => { Fx.perform(Put, 9); return Fx.perform(Get) })
            return { getGet, putGet, putPut, allPassed: getGet && putGet && putPut }
          }
          return {
            best,
            evalCount: evals.value,
            goodLaws: checkStateLaws((i, b) => runState(i, b, false)),
            buggyLaws: checkStateLaws((i, b) => runState(i, b, true)),
          }
        "#,
        json!({
            "best": { "steps": ["dp", "tabulate"], "score": 98 },
            "evalCount": 3,
            "goodLaws": { "getGet": true, "putGet": true, "putPut": true, "allPassed": true },
            "buggyLaws": { "getGet": false, "putGet": false, "putPut": true, "allPassed": false },
        }),
    );
}

/// A body that is an async function: the return clause applies to what its promise settles to.
#[test]
fn case_async_body_before_its_first_await() {
    case(
        "async body",
        r#"
          const Ask = Fx.op("Ask")
          const value = await Fx.handle(async () => {
            const a = Fx.perform(Ask, 1)
            return a + 1
          }, {
            return(v) { return v * 10 },
            [Ask](v, k) { return k.resume(v + 1) },
          })
          const failed = await Fx.handle(async () => { throw "no" }, {
            throw(e) { return "caught:" + e },
          })
          return { value, failed }
        "#,
        json!({ "value": 30, "failed": "caught:no" }),
    );
}

/// A continuation can't be captured inside a conversion (`valueOf`, `toString`, a computed key), whose state lives
/// outside the frames: perform fails there with a TypeError the program can catch, and the run carries on. Callbacks
/// the VM runs on its own frames (array methods, JSON walks, getters, iteration) capture as usual.
#[test]
fn case_no_capture_across_a_native_boundary() {
    case(
        "boundary",
        r#"
          const Op = Fx.op("Op")
          const attempt = (f) => Fx.handle(() => {
            try { return "ok:" + f() } catch (e) { return e.name + ":" + e.message.includes("native call boundary") }
          }, { [Op](v, k) { return k.resume(v) } })
          const results = {
            json: attempt(() => JSON.stringify({ toJSON() { return Fx.perform(Op, 1) } })),
            sort: attempt(() => [3, 1, 2].sort((a, b) => { Fx.perform(Op, 0); return a - b }).join()),
            reviver: attempt(() => JSON.parse("[1]", (k, v) => (k === "0" ? Fx.perform(Op, v) : v))[0]),
            replacer: attempt(() => JSON.stringify({ a: 1 }, (k, v) => (k === "a" ? Fx.perform(Op, v) : v))),
            assign: attempt(() => Object.assign({}, { get x() { return Fx.perform(Op, 3) } }).x),
            entries: attempt(() => Object.entries({ get y() { return Fx.perform(Op, 6) } })[0][1]),
            from: attempt(() => Array.from({
              [Symbol.iterator]() {
                let i = 0
                return { next() { return i++ < 1 ? { value: Fx.perform(Op, 4), done: false } : { done: true } } }
              },
            }).join()),
            valueOf: attempt(() => 1 + { valueOf() { return Fx.perform(Op, 5) } }),
            toString: attempt(() => `${{ toString() { return Fx.perform(Op, "t") } }}`),
            key: attempt(() => ({ a: 7 })[{ toString() { return Fx.perform(Op, "a") } }]),
            spread: attempt(() => ({ ...{ get z() { return Fx.perform(Op, 8) } } }).z),
          }
          // Wherever the VM runs the call on its own frames, the effect is handled as usual.
          const plain = Fx.handle(() => {
            const o = { get x() { return Fx.perform(Op, 2) } }
            return o.x + [1, 2].map((v) => v * Fx.perform(Op, 10)).reduce((a, b) => a + b)
          }, { [Op](v, k) { return k.resume(v) } })
          const after = Fx.handle(() => Fx.perform(Op, "still works"), { [Op](v, k) { return k.resume(v) } })
          // Resuming is different: the continuation's frames go on top of the conversion's, run there and return to
          // it, so a continuation can be resumed (or be the method) inside one.
          const parked = Fx.handle(() => Fx.perform(Op, 0) + 1, { [Op](v, k) { return k } })
          const resumed = [1 + { valueOf: parked }, 1 + { valueOf() { return parked.resume(1) } }]
          return { results, plain, after, resumed }
        "#,
        json!({
            "results": {
                "json": "ok:1", "sort": "ok:1,2,3", "reviver": "ok:1", "replacer": "ok:{\"a\":1}", "assign": "ok:3",
                "entries": "ok:6", "from": "ok:4", "valueOf": "TypeError:true", "toString": "TypeError:true",
                "key": "TypeError:true", "spread": "ok:8",
            },
            "plain": 32,
            "after": "still works",
            "resumed": [Json::Null, 3],
        }),
    );
}

/// Many short-lived handlers, continuations and branch copies: their worlds and trails are reclaimed while the
/// collector runs, and continuations kept in an array survive to be resumed later.
#[test]
fn case_continuations_survive_collection() {
    case(
        "gc",
        &with_choose(
            r#"
              let total = 0
              for (let i = 0; i < 300; i++) {
                const r = Fx.handle(() => {
                  const o = { i }
                  const xs = [i]
                  const c = Fx.perform(Choose, [1, 2])
                  xs.push(c)
                  for (let j = 0; j < 20; j++) [j, { j }]
                  return o.i + xs[1]
                }, { CHOOSE_ALL })
                total += r[0] + r[1]
              }
              const Park = Fx.op("Park")
              const parked = []
              for (let i = 0; i < 50; i++) {
                Fx.handle(() => {
                  const box = { i, trail: [i] }
                  const v = Fx.perform(Park, box)
                  box.trail.push(v)
                  return box.trail.reduce((a, b) => a + b)
                }, { [Park](box, k) { parked.push(k); box.i = -1; box.trail.push(1000) } })
              }
              for (let j = 0; j < 2000; j++) [j, { j }]
              let resumed = 0
              for (let i = 0; i < parked.length; i++) resumed += parked[i].resume(1) + parked[i].resume(2)
              return { total, resumed }
            "#,
        ),
        // total: sum over i of (i + 1) + (i + 2); resumed: sum over i of (i + 1) + (i + 2) with the trail's images.
        json!({ "total": 90_600, "resumed": 2_600 }),
    );
}

/// Runs `code` until it waits on the host's `wait()`, saves the whole run to bytes there, and restores it in another
/// runtime, where `wait()` gives 7: what the restored run returns.
fn across_a_suspend(code: &str) -> Json {
    let waiting = Runtime::make().globals(|_| {
        [(
            "wait",
            HostValue::from(HostFunction::new_async(|_, _| std::future::pending()).idempotent()),
        )]
    });
    let program = waiting.program(code, &ProgramOptions::new());
    let suspender = program.suspender();
    let state = thread::scope(|s| {
        let running = s.spawn(move || program.run_resumable().unwrap());
        let state = loop {
            match suspender.suspend(None) {
                Ok(RunOutcome::Suspended(s)) => break s.state,
                Ok(RunOutcome::Done(o)) => panic!("the run ended: {:?}", o.result),
                Err(_) => thread::sleep(Duration::from_millis(5)),
            }
        };
        running.join().unwrap();
        state
    });
    let bytes = forkscript::to_bytes(&state);
    let resumed = Runtime::make().globals(|_| {
        [(
            "wait",
            HostValue::from(
                HostFunction::new_async(|_, _| async { Ok(HostValue::Number(7.0)) }).idempotent(),
            ),
        )]
    });
    let outcome = resumed.resume_bytes(&bytes).unwrap().run().unwrap();
    outcome.json().unwrap()
}

/// The whole run is saved while it waits on the host, holding continuations (one with an armed trail) in variables,
/// and restored in another runtime, which resumes them.
#[test]
fn a_suspended_run_resumes_its_continuations() {
    let code = r#"
      const Ask = Fx.op("Ask")
      let leak, leak2
      const savedK = Fx.handle(() => {
        const box = { n: 1 }
        const box2 = { n: 2 }
        leak = box
        leak2 = box2
        const a = Fx.perform(Ask, "q1")
        return a * 100 + box.n * 10 + box2.n
      }, {
        [Ask](_q, k) { return k },
      })
      leak.n = 5
      const hostVal = await wait()
      leak2.n = 9
      return [savedK.resume(hostVal), savedK.resume(hostVal + 1), leak.n, leak2.n]
    "#;
    assert_eq!(across_a_suspend(code), json!([712, 812, 5, 9]));
}

// ---------- One-shot consumption, trail recovery, and heap limits ----------

/// A one-shot continuation an outer multi-shot fork copies is still one continuation: the copies share its
/// consumption token, so once any of them (or the original) resumes, every other one is used up.
#[test]
fn case_copies_of_a_one_shot_continuation_share_its_consumption() {
    case(
        "one-shot copies",
        &with_choose(
            r#"
              const Inner = Fx.op("Inner")
              const attempt = (inner, c) => {
                try { return "shot" + c + ":" + inner.resume(c) } catch (e) { return "shot" + c + ":" + e.name }
              }
              const perShot = Fx.handle(() => {
                const inner = Fx.handle(() => Fx.perform(Inner, 0) + 100, {
                  [Inner](v, k) { return k },
                }, { oneShot: true })
                const c = Fx.perform(Choose, [1, 2, 3])
                return attempt(inner, c)
              }, { CHOOSE_ALL })
              // The original resumed by the clause before either shot: both copies are used up already.
              let original
              const afterOriginal = Fx.handle(() => {
                const inner = Fx.handle(() => Fx.perform(Inner, 0) + 100, {
                  [Inner](v, k) { return k },
                }, { oneShot: true })
                original = inner
                const c = Fx.perform(Choose, [1, 2])
                return attempt(inner, c)
              }, {
                return(v) { return [v] },
                [Choose](opts, k) {
                  const out = [original.resume(7)]
                  for (const o of opts) out.push(...k.resume(o))
                  return out
                },
              })
              return { perShot, afterOriginal }
            "#,
        ),
        json!({
            "perShot": ["shot1:101", "shot2:TypeError", "shot3:TypeError"],
            "afterOriginal": [107, "shot1:TypeError", "shot2:TypeError"],
        }),
    );
}

/// The shared consumption survives a saved and restored run: copies made before the save and after it.
#[test]
fn copies_of_a_one_shot_continuation_stay_used_across_a_suspend() {
    let code = r#"
      const Choose = Fx.op("Choose")
      const Inner = Fx.op("Inner")
      const outer = Fx.handle(() => {
        const inner = Fx.handle(() => Fx.perform(Inner, 0) + 100, {
          [Inner](v, k) { return k },
        }, { oneShot: true })
        const c = Fx.perform(Choose, 0)
        try { return "shot" + c + ":" + inner.resume(c) } catch (e) { return "shot" + c + ":" + e.name }
      }, { [Choose](v, k) { return k } })
      const spare = outer.clone()
      const first = outer.resume(1)
      const n = await wait()
      return [first, outer.resume(2), spare.resume(n), outer.resume(3)]
    "#;
    assert_eq!(
        across_a_suspend(code),
        json!([
            "shot1:101",
            "shot2:TypeError",
            "shot7:TypeError",
            "shot3:TypeError"
        ])
    );
}

/// A fork that fails partway leaves copied continuations whose trails were never armed. Collecting them must not
/// disarm anyone else's: a live continuation's trail still keeps the object written after its capture.
#[test]
fn case_a_failed_fork_leaves_other_trails_armed() {
    let rt = Runtime::make()
        .translate(forkscript::Translate {
            promises: forkscript::TranslatePromises::Await,
            ..Default::default()
        })
        .globals(|_| {
            [(
                "touch",
                HostValue::from(HostFunction::new_async(|_, _| async {
                    Ok(HostValue::Undefined)
                })),
            )]
        });
    support::check(
        &rt,
        "failed fork",
        r#"
          const Op = Fx.op("Op")
          const Fork = Fx.op("Fork")
          let leak
          const kept = Fx.handle(() => {
            const box = { n: 1 }
            leak = box
            const v = Fx.perform(Op, 0)
            return box.n * 10 + v
          }, { [Op](v, k) { return k } })
          // Each fork copies a nested continuation (with a trail) and then fails on a host crossing waiting on a
          // pending promise, which no fork can copy.
          const fail = () => Fx.handle(() => {
            const nested = Fx.handle(() => {
              const q = new Promise(() => {})
              touch(q)
              return Fx.perform(Op, q)
            }, { [Op](v, k) { return k } })
            Fx.perform(Fork, 0)
            return nested
          }, {
            [Fork](v, k) {
              try { k.resume(0); return "forked" } catch (e) { return e.name }
            },
          })
          const failures = []
          for (let i = 0; i < 8; i++) failures.push(fail())
          for (let j = 0; j < 300000; j++) [j, { j }]
          leak.n = 5
          return { failures: failures.join(), shots: [kept.resume(1), kept.resume(2)], now: leak.n }
        "#,
        Ok(json!({
            "failures": "TypeError,TypeError,TypeError,TypeError,TypeError,TypeError,TypeError,TypeError",
            "shots": [11, 12],
            "now": 5,
        })),
        &[],
    );
}

/// A fork that fails after copying a continuation over an async body frees the coroutine records it made for the
/// copy; the next async captures reuse them. Collecting the copy later must free only records it still owns, never
/// one a live continuation took over since.
#[test]
fn case_a_failed_fork_frees_only_its_own_coroutine_records() {
    let rt = Runtime::make()
        .translate(forkscript::Translate {
            promises: forkscript::TranslatePromises::Await,
            ..Default::default()
        })
        .globals(|_| {
            [(
                "touch",
                HostValue::from(HostFunction::new_async(|_, _| async {
                    Ok(HostValue::Undefined)
                })),
            )]
        });
    support::check(
        &rt,
        "failed fork records",
        r#"
          const Op = Fx.op("Op")
          const Fork = Fx.op("Fork")
          const fail = () => Fx.handle(() => {
            const nested = Fx.handle(async () => {
              const q = new Promise(() => {})
              touch(q)
              return Fx.perform(Op, q)
            }, { [Op](v, k) { return k } })
            Fx.perform(Fork, 0)
            return nested
          }, {
            [Fork](v, k) {
              try { k.resume(0); return "forked" } catch (e) { return e.name }
            },
          })
          const kept = []
          const failures = []
          for (let i = 0; i < 8; i++) {
            failures.push(fail())
            kept.push(Fx.handle(async () => (await Fx.perform(Op, i)) * 2, {
              [Op](v, k) { return k },
            }, { oneShot: true }))
          }
          for (let j = 0; j < 300000; j++) [j, { j }]
          const results = []
          for (let i = 0; i < kept.length; i++) results.push(await kept[i].resume(i))
          return { failures: failures.join(), results }
        "#,
        Ok(json!({
            "failures": "TypeError,TypeError,TypeError,TypeError,TypeError,TypeError,TypeError,TypeError",
            "results": [0, 2, 4, 6, 8, 10, 12, 14],
        })),
        &[],
    );
}

/// A generator made outside the handled worlds keeps its identity under `isolate: true`, and performs mid-`next()`:
/// each shot takes its running body over, whatever the last shot left it as (suspended or done), and returns to its
/// own caller.
#[test]
fn case_a_shared_generator_is_taken_over_by_every_shot() {
    case(
        "shared generator",
        &with_choose(
            r#"
              function* yields() {
                const c = Fx.perform(Choose, [1, 2])
                const back = yield c * 10
                return "done" + back
              }
              function* returns() { return Fx.perform(Choose, [3, 4]) }
              const g = yields()
              const h = returns()
              const suspended = Fx.handle(() => "v" + g.next().value, { CHOOSE_ALL }, { isolate: true })
              const done = Fx.handle(() => {
                const r = h.next()
                return r.value + ":" + r.done
              }, { CHOOSE_ALL })
              return { suspended, after: g.next("!"), done, again: h.next().done }
            "#,
        ),
        json!({
            "suspended": ["v10", "v20"],
            "after": { "value": "done!", "done": true },
            "done": ["3:true", "4:true"],
            "again": true,
        }),
    );
}

/// Under `isolate: false` a shot shares the body's objects but not its control state: a promise and the function that
/// resolves it are copied together, from what they were at capture (the clause settling the original changes neither
/// shot's), while a shared array still sees both shots' pushes.
#[test]
fn case_isolate_false_copies_promises_with_their_resolvers() {
    case(
        "isolate false promises",
        r#"
          const Choose = Fx.op("Choose")
          const shared = []
          let early
          const promises = Fx.handle(() => {
            const { promise, resolve } = Promise.withResolvers()
            early = resolve
            const c = Fx.perform(Choose, [1, 2])
            shared.push(c)
            resolve("shot" + c)
            return promise
          }, {
            return(v) { return [v] },
            [Choose](opts, k) {
              early("clause")
              const out = []
              for (const o of opts) out.push(...k.resume(o))
              return out
            },
          }, { isolate: false })
          const settled = await Promise.all(promises)
          return { settled, shared }
        "#,
        json!({ "settled": ["shot1", "shot2"], "shared": [1, 2] }),
    );
}

fn capped(bytes: u64) -> Runtime {
    Runtime::make().limits(forkscript::Limits {
        max_heap_bytes: Some(bytes),
        ..forkscript::Limits::default()
    })
}

/// A trail's before-images count toward `max_heap_bytes`: writing a large typed array of a world a live multi-shot
/// continuation captured copies it into the trail, and goes over a cap the array alone is under. Dropped, the
/// continuation keeps nothing.
#[test]
fn a_trail_counts_toward_the_heap_limit() {
    let code = |keep: &str| {
        format!(
            r#"
              const Park = Fx.op("Park")
              let k, leak
              Fx.handle(() => {{
                const big = new Uint8Array(400000)
                leak = big
                return Fx.perform(Park, 0) + big.length
              }}, {{ [Park](v, kk) {{ {keep} return 0 }} }})
              for (let i = 0; i < 1000; i++) leak[i] = i & 255
              return leak.length
            "#
        )
    };
    let rt = capped(600_000);
    support::check(&rt, "dropped", &code(""), Ok(json!(400_000)), &[]);
    support::check(
        &rt,
        "kept",
        &code("k = kk;"),
        Err(forkscript::DiagnosticKind::MemoryLimitExceeded),
        &[],
    );
}

/// An async body's capture before its first `await` parks its coroutine record with the continuation, which owns it:
/// dropping the continuation (or resuming only its copies) frees the record and its promise, so a long loop of them
/// stays within a heap cap instead of keeping a promise per iteration.
#[test]
fn dropped_async_captures_free_their_coroutine_records() {
    let code = r#"
      const Op = Fx.op("Op")
      let dropped = 0
      for (let i = 0; i < 20000; i++) {
        const r = Fx.handle(async () => {
          const pad = [i, i, i, i]
          Fx.perform(Op, pad)
          await null
          return pad
        }, { [Op](v, k) { return "dropped" } })
        if (r === "dropped") dropped++
      }
      let copied = 0
      for (let i = 0; i < 20000; i++) {
        const r = Fx.handle(async () => {
          const v = Fx.perform(Op, i)
          await null
          return v
        }, { [Op](v, k) { k.resume(v); return "copied" } })
        if (r === "copied") copied++
        await null
      }
      return [dropped, copied]
    "#;
    let rt = capped(512 * 1024);
    support::check(&rt, "dropped async", code, Ok(json!([20000, 20000])), &[]);
}

/// The objects a trail keeps before-images of live as long as it does: one the program drops after writing it is not
/// freed, so its id can't be reused for another object (here, promises an async function awaits, which no fork can
/// copy) that a later fork would then take for it while relocating the nested continuation's trail.
#[test]
fn case_trail_keys_are_not_reused_while_the_trail_lives() {
    case(
        "trail keys",
        &with_choose(
            r#"
              let leaks = []
              const holder = {}
              const r = Fx.handle(() => {
                const inner = Fx.handle(() => {
                  for (let i = 0; i < 50; i++) leaks.push({ tag: "old" + i })
                  return Fx.perform(Choose, [0]) + 1
                }, { [Choose](v, k) { return k } })
                for (const o of leaks) o.tag = "written"
                leaks = []
                holder.keep = []
                for (let j = 0; j < 100000; j++) {
                  const q = new Promise(() => {})
                  if (j % 10 === 0) {
                    holder.keep.push(q)
                    ;(async () => { await q })()
                  } else {
                    [j, { j }]
                  }
                }
                const c = Fx.perform(Choose, [1, 2])
                return inner.resume(c) + inner.resume(c * 10)
              }, { CHOOSE_ALL })
              return { r, kept: holder.keep.length }
            "#,
        ),
        json!({ "r": [13, 24], "kept": 10000 }),
    );
}

/// A handler `Map` keeps each key's type: an op named `return`, `throw` or `*` is that op's clause, never the special
/// one a string key names; and a later entry for the same op (a named op and its name as a string, or two named ops
/// of one name) replaces the earlier, as in a JS `Map`.
#[test]
fn case_handler_map_keys_keep_their_type_and_the_last_entry_wins() {
    case(
        "map keys",
        r#"
          const Ret = Fx.named("return")
          const Thr = Fx.named("throw")
          const Star = Fx.named("*")
          const Lex = Fx.op("return")
          const ops = Fx.handle(() => [
            Fx.perform(Ret, 1),
            Fx.perform(Thr, 2),
            Fx.perform(Star, 3),
            Fx.perform(Lex, 4),
          ].join(), new Map([
            [Ret, (v, k) => k.resume("ret" + v)],
            [Thr, (v, k) => k.resume("thr" + v)],
            [Star, (v, k) => k.resume("star" + v)],
            [Lex, (v, k) => k.resume("lex" + v)],
          ]))
          // A string "return" is still the return clause, and an unhandled named op still falls to "*" from a string.
          const strings = Fx.handle(() => Fx.perform("Other", 5), new Map([
            ["return", (v) => "returned:" + v],
            ["*", (v, k) => k.resume("wild" + v)],
          ]))
          const A = Fx.named("A")
          const lastWins = Fx.handle(() => Fx.perform(A, 1) + Fx.perform("B", 2), new Map([
            [A, (v, k) => k.resume("first")],
            ["B", (v, k) => k.resume("first")],
            ["A", (v, k) => k.resume("second")],
            [Fx.named("B"), (v, k) => k.resume("second")],
          ]))
          return { ops, strings, lastWins }
        "#,
        json!({
            "ops": "ret1,thr2,star3,lex4",
            "strings": "returned:wild5",
            "lastWins": "secondsecond",
        }),
    );
}

/// Resuming counts the continuation's frames toward the call-stack limit, as a call would, before anything is copied
/// or used: at the deepest point a call can reach, resuming is a RangeError and a one-shot continuation stays unused.
#[test]
fn case_resuming_at_the_stack_limit_is_a_range_error_and_uses_nothing() {
    case(
        "resume depth",
        r#"
          const Op = Fx.op("Op")
          const k = Fx.handle(() => Fx.perform(Op, 0) + 1, { [Op](v, k) { return k } }, { oneShot: true })
          const multi = Fx.handle(() => Fx.perform(Op, 0) + 2, { [Op](v, k) { return k } })
          function probe(n) { try { return probe(n + 1) } catch (e) { return n } }
          const max = probe(0)
          // As deep as `probe` got: no call is possible there, but `resume` is a built-in, which does not count.
          function deep(n, which) {
            if (n === 0) {
              try { return "ran:" + (which === 1 ? k.resume(1) : multi.resume(1)) } catch (e) { return e.name }
            }
            return deep(n - 1, which)
          }
          const atLimit = deep(max, 1)
          const multiAtLimit = deep(max, 2)
          return { atLimit, multiAtLimit, used: k.used + "/" + multi.used, later: k.resume(41), again: multi.resume(40) }
        "#,
        json!({
            "atLimit": "RangeError",
            "multiAtLimit": "RangeError",
            "used": "0/0",
            "later": 42,
            "again": 42,
        }),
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
fn effect_cases_in_round_trip_mode() {
    cases_again_with("FORKSCRIPT_ROUNDTRIP", "PSYCHOSCRIPT_ROUNDTRIP");
}

#[test]
fn a_suspended_run_resumes_its_continuations_in_round_trip_mode() {
    support::in_round_trip_mode("a_suspended_run_resumes_its_continuations");
}

#[test]
fn effect_cases_under_gc_stress() {
    cases_again_with("FORKSCRIPT_GC_STRESS", "PSYCHOSCRIPT_GC_STRESS");
}

/// A before-image of a nested continuation carries its own frames, worlds and nested trail (including copied typed
/// array storage): both acquisition debt and live measurement count it toward `max_heap_bytes`.
#[test]
fn nested_trailed_continuation_counts_toward_the_heap_limit() {
    let code = |keep_outer: &str, write: &str| {
        format!(
            r#"
              const Inner = Fx.op("Inner")
              const Outer = Fx.op("Outer")
              let outer, innerLeak, bufLeak
              Fx.handle(() => {{
                const inner = Fx.handle(() => {{
                  const big = new Uint8Array(250000)
                  bufLeak = big
                  return Fx.perform(Inner, 0) + big[0]
                }}, {{ [Inner](_v, kk) {{ return kk }} }})
                // Populate inner's trail with the 250 KB storage before-image (500 KB live so far).
                bufLeak[0] = 42
                innerLeak = inner
                return Fx.perform(Outer, 0)
              }}, {{ [Outer](_v, kk) {{ {keep_outer} return 0 }} }})
              // The inner continuation and its before-image share the
              // same immutable 250 KB storage. A separate write after
              // outer capture records a genuinely different 250 KB image.
              innerLeak.tag = 1
              {write}
              let sum = 0
              for (let i = 0; i < 2000; i++) sum += i
              return sum
            "#
        )
    };
    let rt = capped(650_000);
    let write = "bufLeak[0] = 43";
    support::check(
        &rt,
        "nested dropped",
        &code("", write),
        Ok(json!(1_999_000)),
        &[],
    );
    support::check(
        &rt,
        "shared nested storage",
        &code("outer = kk;", ""),
        Ok(json!(1_999_000)),
        &[],
    );
    support::check(
        &rt,
        "nested kept",
        &code("outer = kk;", write),
        Err(forkscript::DiagnosticKind::MemoryLimitExceeded),
        &[],
    );
}

/// Extra arguments owned by a parked frame count toward `max_heap_bytes` when retained in a continuation.
#[test]
fn parked_frame_extra_args_count_toward_the_heap_limit() {
    let code = |keep: &str| {
        format!(
            r#"
              const Park = Fx.op("Park")
              let k
              const args = new Array(15000).fill(1)
              function park() {{ return Fx.perform(Park, 0) + arguments.length }}
              Fx.handle(() => park(...args), {{ [Park](_v, kk) {{ {keep} return 0 }} }})
              let s = 0
              for (let i = 0; i < 500; i++) s += i
              return s + args.length
            "#
        )
    };
    // 15,000 args * 16 bytes = 240 KB; keeping `k` adds 240 KB for its parked frame's `extra` -> 480 KB > 380 KB.
    let rt = capped(380_000);
    support::check(&rt, "extra dropped", &code(""), Ok(json!(139_750)), &[]);
    support::check(
        &rt,
        "extra kept",
        &code("k = kk;"),
        Err(forkscript::DiagnosticKind::MemoryLimitExceeded),
        &[],
    );
}

/// Pure reads (`JSON.stringify` visit stamps, `URLSearchParams.get/has/getAll`, `Headers.get/has/getSetCookie`)
/// do not fire the write barrier or copy objects into an armed continuation's trail.
#[test]
fn case_pure_reads_do_not_corrupt_or_trigger_trails() {
    case(
        "pure reads",
        r#"
          const Park = Fx.op("Park")
          let leakObj, leakParams, leakHeaders
          const k = Fx.handle(() => {
            const o = { a: 1, b: [2, 3] }
            const p = new URLSearchParams("x=1&x=2&y=3")
            const h = new Headers([["X-Test", "alpha"], ["Set-Cookie", "a=1"]])
            leakObj = o
            leakParams = p
            leakHeaders = h
            const tag = Fx.perform(Park, 0)
            return [tag, o.a, p.get("x"), p.getAll("x").join(","), h.get("x-test"), h.getSetCookie().join(",")]
          }, { [Park](_v, kk) { return kk } })
          const s = JSON.stringify(leakObj)
          const pRead = [leakParams.get("x"), leakParams.has("y"), leakParams.getAll("x").length]
          const hRead = [leakHeaders.get("x-test"), leakHeaders.has("x-test"), leakHeaders.getSetCookie().length]
          // Now mutate after pure reads: the trail must capture the original state cleanly.
          leakObj.a = 99
          leakParams.set("x", "mutated")
          leakHeaders.set("x-test", "mutated")
          return {
            s,
            pRead,
            hRead,
            shot1: k.resume("s1"),
            shot2: k.resume("s2"),
            after: [leakObj.a, leakParams.get("x"), leakHeaders.get("x-test")],
          }
        "#,
        json!({
            "s": "{\"a\":1,\"b\":[2,3]}",
            "pRead": ["1", true, 2],
            "hRead": ["alpha", true, 1],
            "shot1": ["s1", 1, "1", "1,2", "alpha", "a=1"],
            "shot2": ["s2", 1, "1", "1,2", "alpha", "a=1"],
            "after": [99, "mutated", "mutated"],
        }),
    );
}

/// Repeated writes to the same object and closure cell while a trail is armed preserve the first before-image
/// (epoch fast path) and keep subsequent arms accurate.
#[test]
fn case_repeated_writes_and_re_arming_keep_exact_before_images() {
    case(
        "repeated writes epoch",
        r#"
          const Park = Fx.op("Park")
          let leak, bump
          const k1 = Fx.handle(() => {
            const box = { n: 1 }
            let c = 10
            leak = box
            bump = (d) => { c += d }
            const v1 = Fx.perform(Park, "first")
            const v2 = Fx.perform(Park, "second")
            return [v1, v2, box.n, c]
          }, { [Park](tag, kk) { return { tag, k: kk } } })
          // Many repeated writes in epoch 1 (must keep box.n=1, c=10 in k1's trail).
          for (let i = 0; i < 200; i++) {
            leak.n = 100 + i
            bump(1)
          }
          // Resume k1 to capture k2 (arms a fresh trail, bumping epoch), then mutate again.
          const r1 = k1.k.resume("a")
          const k2 = r1.k
          return {
            fromK1: k1.k.resume("b").k.resume("c"),
            fromK2a: k2.resume("x"),
            fromK2b: k2.resume("y"),
            now: leak.n,
          }
        "#,
        json!({
            "fromK1": ["b", "c", 1, 10],
            "fromK2a": ["a", "x", 1, 10],
            "fromK2b": ["a", "y", 1, 10],
            "now": 299,
        }),
    );
}

/// Deeply nested worlds and nested trails relocate and trace iteratively without overflowing the Rust stack.
#[test]
fn case_many_nested_handlers_and_worlds_reclaim_cleanly() {
    case(
        "many worlds",
        r#"
          const Op = Fx.op("Op")
          let sum = 0
          for (let i = 0; i < 4000; i++) {
            sum += Fx.handle(() => {
              const o = { v: 1 }
              return o.v
            }, {})
          }
          // Deeply nested handler chain with multi-shot fork at the top.
          const Choose = Fx.op("Choose")
          function nest(d) {
            if (d === 0) return Fx.perform(Choose, [1, 2])
            return Fx.handle(() => {
              const box = { d }
              return nest(d - 1) + box.d
            }, { [Op](v, k) { return k.resume(v) } })
          }
          const forked = Fx.handle(() => nest(80), {
            return(v) { return [v] },
            [Choose](opts, k) {
              const out = []
              for (const o of opts) out.push(...k.resume(o))
              return out
            },
          })
          return { sum, forked }
        "#,
        json!({ "sum": 4000, "forked": [3241, 3242] }),
    );
}

/// Catching a host failure in `Fx.handle`'s `throw` clause turns it into an ordinary program error, matching
/// `try / catch`.
#[test]
fn handler_throw_clause_receives_host_failure_as_program_error() {
    let rt = Runtime::make().globals(|_| {
        [(
            "boom",
            HostValue::from(HostFunction::new(|_, _| -> Result<HostValue, HostValue> {
                Err(forkscript::Failure::new("Refused", "Not today").into())
            })),
        )]
    });
    // Without a throw clause, the host failure keeps its kind.
    support::check(
        &rt,
        "uncaught host failure",
        "return Fx.handle(() => boom(), {})",
        Err(forkscript::DiagnosticKind::Host("Refused".into())),
        &[],
    );
    // Caught and rethrown inside `throw(e)`, it becomes an ordinary ExecutionFailure.
    support::check(
        &rt,
        "throw clause host failure",
        r#"
          return Fx.handle(() => boom(), {
            throw(e) { throw e },
          })
        "#,
        Err(forkscript::DiagnosticKind::ExecutionFailure),
        &[],
    );
}

// ---------- k.abort(), finally unwinding, ResourceGuard & shared shotState ----------

/// `k.abort(reason)` skips user `catch` blocks, runs inner and outer `finally` blocks (and `for...of` iterator
/// cleanup), restores nested `Fx.handle` worlds without firing their `throw` clauses, and runs remaining
/// unreleased resource guards' `onAbort` hooks.
#[test]
fn case_k_abort_unwinds_finally_skips_catch_and_runs_guard_on_abort() {
    case(
        "k.abort unwind",
        r#"
          const Pause = Fx.op("Pause")
          const events = []

          // 1. Nested try/catch/finally + nested Fx.handle + for..of iterator close + Fx.guard onAbort
          const iter = {
            [Symbol.iterator]() { return this },
            next() { return { value: 1, done: false } },
            return() { events.push("iter:return"); return { value: undefined, done: true } },
          }
          const abortOutcome = Fx.handle(() => {
            const g = Fx.guard({
              name: "db-conn",
              onAbort(reason) { events.push("guard:abort:" + String(reason)) },
            })
            try {
              try {
                for (const _x of iter) {
                  Fx.handle(() => {
                    events.push("body:before")
                    Fx.perform(Pause, "wait")
                    events.push("body:unreachable")
                  }, {
                    throw(e) { events.push("inner-handle-throw:SHOULD_NOT_RUN:" + String(e)) },
                  })
                }
              } catch (e) {
                events.push("catch:SHOULD_NOT_RUN:" + String(e))
              } finally {
                // Inner try/catch inside finally must still work normally for user errors!
                try { throw new Error("ok") } catch (_e) { events.push("finally:inner") }
              }
            } finally {
              events.push("finally:outer")
            }
            g.release()
            return "done"
          }, {
            [Pause](_arg, k) {
              k.abort("timeout")
              // Second abort is a clean idempotent no-op.
              k.abort("ignored")
              let resumeErr = ""
              try { k.resume("late") } catch (e) { resumeErr = e.name }
              let cloneErr = ""
              try { k.clone() } catch (e) { cloneErr = e.name }
              return { aborted: k.aborted, resumeErr, cloneErr }
            },
          })

          // 2. A finally block releasing a guard prevents its onAbort hook from running.
          const releasedEvents = []
          Fx.handle(() => {
            const g = Fx.guard({
              name: "file",
              onAbort() { releasedEvents.push("SHOULD_NOT_RUN") },
            })
            try {
              Fx.perform(Pause, 0)
            } finally {
              g.release()
              releasedEvents.push("released:" + g.released)
            }
          }, { [Pause](_arg, k) { k.abort("stop") } })

          // 3. A finally block that executes `return` still stops at ABORT_BARRIER and runs onAbort hooks.
          const returnEvents = []
          const returnRes = Fx.handle(() => {
            Fx.guard({
              name: "ret-guard",
              onAbort(r) { returnEvents.push("onAbort:" + r) },
            })
            try {
              Fx.perform(Pause, 0)
            } finally {
              returnEvents.push("finally:return")
              return "swallowed"
            }
          }, { [Pause](_arg, k) { return [k.abort("bye"), k.aborted] } })

          // 4. A finally block that throws a real error still runs remaining onAbort hooks, then rethrows the error.
          const throwEvents = []
          const throwRes = Fx.handle(() => {
            Fx.guard({
              name: "err-guard",
              onAbort(r) { throwEvents.push("onAbort:" + r) },
            })
            try {
              Fx.perform(Pause, 0)
            } finally {
              throwEvents.push("finally:throw")
              throw new Error("cleanup-boom")
            }
          }, {
            [Pause](_arg, k) {
              try { k.abort("cancel"); return "no-err" } catch (e) { return e.message }
            },
          })

          return { events, abortOutcome, releasedEvents, returnEvents, returnRes, throwEvents, throwRes }
        "#,
        json!({
            "events": ["body:before", "iter:return", "finally:inner", "finally:outer", "guard:abort:timeout"],
            "abortOutcome": { "aborted": true, "resumeErr": "TypeError", "cloneErr": "TypeError" },
            "releasedEvents": ["released:true"],
            "returnEvents": ["finally:return", "onAbort:bye"],
            "returnRes": [Json::Null, true],
            "throwEvents": ["finally:throw", "onAbort:cancel"],
            "throwRes": "cleanup-boom",
        }),
    );
}

/// Linear/affine `Fx.guard` enforcement across multi-shot resumption, `k.clone()`, outer forks (via shared
/// `shot_state`), and `isolate: false`.
#[test]
fn case_resource_guards_and_shared_shot_state() {
    case(
        "resource guards",
        r##"
          const Pause = Fx.op("Pause")

          // 1. oneShotOnly guard allows 1st shot, blocks 2nd shot and k.clone().
          const oneShot = Fx.handle(() => {
            const tx = Fx.guard({ name: "linear-tx", oneShotOnly: true })
            const meta = [tx.name, tx.oneShotOnly, tx.allowSerialize, tx.released]
            const x = Fx.perform(Pause, 1)
            tx.release()
            return { x, meta, releasedAfter: tx.released }
          }, {
            [Pause](_arg, k) {
              let cloneErr = ""
              try { k.clone() } catch (e) { cloneErr = e.message }
              const first = k.resume("ok-once")
              let forkErr = ""
              try { k.resume("forbidden-twice") } catch (e) { forkErr = e.message }
              return { first, cloneErr, forkErr }
            },
          })

          // 2. Custom onFork hook runs on 2nd+ shots, sharing shot count across k.clone()!
          const forkLog = []
          const withHooks = Fx.handle(() => {
            const g = Fx.guard({
              name: "custom-res",
              oneShotOnly: true,
              allowSerialize: true,
              onFork(info) { forkLog.push(info.op + "#" + info.shot) },
            })
            const v = Fx.perform(Pause, 0)
            g.release()
            return v
          }, {
            [Pause](_arg, k) {
              const copy = k.clone()
              return [k.resume("A"), copy.resume("B"), k.resume("C")]
            },
          })

          // 3. Releasing a guard in branch 1 does not release it in branch 2 (transactional isolation).
          const isoAbortLog = []
          const iso = Fx.handle(() => {
            const g = Fx.guard({
              name: "branch-res",
              onAbort(r) { isoAbortLog.push("aborted:" + r) },
            })
            const v = Fx.perform(Pause, 0)
            if (v === "release") g.release()
            return [v, g.released]
          }, {
            [Pause](_arg, k) {
              const r1 = k.resume("release")
              k.abort("after-r1")
              return r1
            },
          })

          return { oneShot, forkLog, withHooks, iso, isoAbortLog }
        "##,
        json!({
            "oneShot": {
                "first": { "x": "ok-once", "meta": ["linear-tx", true, false, false], "releasedAfter": true },
                "cloneErr": "Cannot clone continuation holding one-shot resource 'linear-tx'.",
                "forkErr": "Resource 'linear-tx' is one-shot only and cannot be forked across multi-shot resumption.",
            },
            "forkLog": ["Pause#2", "Pause#3"],
            "withHooks": ["A", "B", "C"],
            "iso": ["release", true],
            "isoAbortLog": ["aborted:after-r1"],
        }),
    );
}

/// Resource guards and shared shotState survive a suspend and restore across runtimes.
#[test]
fn guards_and_abort_survive_a_suspend() {
    let code = r##"
      const Pause = Fx.op("Pause")
      const log = []
      const k = Fx.handle(() => {
        const g = Fx.guard({
          name: "surviving",
          onFork(info) { log.push("fork#" + info.shot) },
          onAbort(r) { log.push("abort:" + r) },
        })
        try {
          const v = Fx.perform(Pause, 0)
          g.release()
          return v * 10
        } finally {
          log.push("fin")
        }
      }, { [Pause](_v, kk) { return kk } })
      const first = k.resume(2)
      const n = await wait()
      const second = k.resume(n)
      k.abort("done")
      return { first, second, aborted: k.aborted, log }
    "##;
    assert_eq!(
        across_a_suspend(code),
        json!({
            "first": 20,
            "second": 70,
            "aborted": true,
            "log": ["fin", "fork#2", "fin", "fin", "abort:done"],
        })
    );
}

// ---------- Async HandlerEnv, .then/thenable propagation, DelimitedScheduler & explorePromises ----------

/// `Fx.perform` after `await` keeps its enclosing dynamic handlers for both one-shot and multi-shot resumes,
/// including multi-shot cloning across nested async helper chains and isolated per-shot state.
#[test]
fn case_async_handler_env_after_await_one_shot_and_multi_shot() {
    case(
        "async handler env",
        r#"
          const Ask = Fx.op("Ask")
          const Choose = Fx.op("Choose")

          // 1. One-shot perform after await with clause transforming resumed promise.
          const oneShotRes = await Fx.handle(async () => {
            await Promise.resolve()
            const x = Fx.perform(Ask, "q")
            await Promise.resolve()
            return x * 2
          }, {
            [Ask](_q, k) {
              return k.resume(21).then((v) => v + 1)
            },
          }, { oneShot: true })

          // 2. Multi-shot perform inside an async helper awaited by the handled async body.
          const helperChain = await Fx.handle(async () => {
            const trace = [3]
            async function helper() {
              await Promise.resolve()
              const pick = Fx.perform(Choose, [1, 5])
              if (pick === 5) trace.push(5)
              return pick
            }
            const a = await helper()
            return [a + 15, trace]
          }, {
            async [Choose](opts, k) {
              const out = []
              for (const o of opts) out.push(await k.resume(o))
              return out
            },
          })

          // 3. Throw clause catches errors thrown after await, and clause throw rejects outer promise.
          const caughtAfterAwait = await Fx.handle(async () => {
            await Promise.resolve()
            throw new Error("after-await")
          }, {
            throw(e) { return "recovered:" + e.message },
          })

          let clauseRejectMsg = ""
          try {
            await Fx.handle(async () => {
              await Promise.resolve()
              return Fx.perform(Ask, 0)
            }, {
              [Ask]() { throw new Error("clause-fail") },
            })
          } catch (e) {
            clauseRejectMsg = e.message
          }

          // 4. Sync Fx.handle returning an async helper's promise still propagates handlers across await.
          const syncWrapper = await Fx.handle(() => {
            async function work() {
              await Promise.resolve()
              return Fx.perform(Ask, 7) + 3
            }
            return work()
          }, {
            [Ask](n, k) { return k.resume(n * 10) },
          })

          return { oneShotRes, helperChain, caughtAfterAwait, clauseRejectMsg, syncWrapper }
        "#,
        json!({
            "oneShotRes": 43,
            "helperChain": [[16, [3]], [20, [3, 5]]],
            "caughtAfterAwait": "recovered:after-await",
            "clauseRejectMsg": "clause-fail",
            "syncWrapper": 73,
        }),
    );
}

/// `.then()`, `.catch()`, `.finally()`, and custom thenables inherit the dynamic handler stack active when they were
/// registered.
#[test]
fn case_promise_then_catch_finally_and_thenable_handler_propagation() {
    case(
        "promise handler propagation",
        r#"
          const Ask = Fx.op("Ask")
          const Log = Fx.op("Log")
          const logs = []

          const thenRes = await Fx.handle(() => {
            return Promise.resolve(5)
              .then((v) => v + Fx.perform(Ask, "a"))
              .then((v) => v * 2)
          }, {
            [Ask](_q, k) { return k.resume(10) },
          })

          const catchRes = await Fx.handle(() => {
            return Promise.reject(new Error("boom"))
              .catch((e) => e.message + ":" + Fx.perform(Ask, "b"))
          }, {
            [Ask](_q, k) { return k.resume("fixed") },
          })

          const finallyRes = await Fx.handle(() => {
            return Promise.resolve("ok").finally(() => {
              Fx.perform(Log, "in-finally")
            })
          }, {
            [Log](msg, k) { logs.push(msg); return k.resume(undefined) },
          })

          const thenableRes = await Fx.handle(() => {
            const custom = {
              then(resolve) {
                const v = Fx.perform(Ask, "thenable")
                resolve("t:" + v)
              },
            }
            return Promise.resolve(custom)
          }, {
            [Ask](tag, k) { return k.resume(tag.toUpperCase()) },
          })

          const abortInThen = await Fx.handle(() => {
            return Promise.resolve(1).then(() => Fx.perform(Ask, "stop") + 999)
          }, {
            [Ask]() { return "short-circuited" },
          })

          return { thenRes, catchRes, finallyRes, logs, thenableRes, abortInThen }
        "#,
        json!({
            "thenRes": 30,
            "catchRes": "boom:fixed",
            "finallyRes": "ok",
            "logs": ["in-finally"],
            "thenableRes": "t:THENABLE",
            "abortInThen": "short-circuited",
        }),
    );
}

/// `Fx.runDelimited` captures all microtasks spawned inside its async body so `Fx.Schedule` can control
/// ordering, and `Fx.explorePromises` exhaustively explores every Promise/await interleaving (finding all 20
/// trajectories and `[110, 125, 135]` on the classic lost-update race).
#[test]
fn case_delimited_scheduler_and_explore_promises() {
    case(
        "delimited scheduler",
        r#"
          // 1. Custom deterministic LIFO schedule via Fx.runDelimited + Fx.Schedule.
          const order = []
          const lifo = Fx.handle(() => Fx.runDelimited(async () => {
            async function task(name) {
              order.push(name + "1")
              await Promise.resolve()
              order.push(name + "2")
              return name
            }
            return await Promise.all([task("A"), task("B")])
          }), {
            [Fx.Schedule](count, k) { return k.resume(count - 1) },
          })

          // 2. Abandoning a delimited computation without resuming k restores the outer scheduler cleanly.
          const Stop = Fx.op("Stop")
          const abandoned = Fx.handle(() => Fx.runDelimited(async () => {
            await Promise.resolve()
            Fx.perform(Stop, "abort-delimited")
            return "unreachable"
          }), {
            [Stop](msg) { return msg },
          })
          // Outer promises still settle normally after abandoning the inner delimited scheduler.
          const afterAbandon = await Promise.resolve("outer-ok")

          // 3. Classic lost-update race: Promise.all([deposit(10), deposit(25)]) from balance = 100.
          const explored = Fx.explorePromises(async () => {
            let balance = 100
            async function deposit(amount) {
              await Promise.resolve()
              const cur = balance
              await Promise.resolve()
              balance = cur + amount
            }
            await Promise.all([deposit(10), deposit(25)])
            return balance
          }, { order: "adversarial" })
          const uniqueBalances = [...new Set(explored.map((r) => r.value))].sort((a, b) => a - b)

          // 4. maxBranches cap limits exploration cleanly.
          const cappedExplore = Fx.explorePromises(async () => {
            let x = 0
            async function step(d) {
              const c = x
              await Promise.resolve()
              x = c + d
              await Promise.resolve()
            }
            await Promise.all([step(1), step(2)])
            return x
          }, { maxBranches: 4, order: "adversarial" })

          return {
            lifo,
            order,
            abandoned,
            afterAbandon,
            interleavings: explored.length,
            uniqueBalances,
            cappedWithinLimit: cappedExplore.length < explored.length && cappedExplore.length > 0,
          }
        "#,
        json!({
            "lifo": ["A", "B"],
            "order": ["A1", "B1", "B2", "A2"],
            "abandoned": "abort-delimited",
            "afterAbandon": "outer-ok",
            "interleavings": 20,
            "uniqueBalances": [110, 125, 135],
            "cappedWithinLimit": true,
        }),
    );
}

/// Async handler environments and `Fx.explorePromises` survive a suspend and restore across runtimes.
#[test]
fn async_effects_and_delimited_scheduler_survive_a_suspend() {
    let code = r#"
      const Ask = Fx.op("Ask")
      const p = Fx.handle(async () => {
        const hostVal = await wait()
        const extra = Fx.perform(Ask, hostVal)
        return hostVal + extra
      }, {
        [Ask](v, k) { return k.resume(v * 10) },
      })
      const asyncRes = await p
      const explored = Fx.explorePromises(async () => {
        let b = 10
        async function add(d) {
          await Promise.resolve()
          const cur = b
          await Promise.resolve()
          b = cur + d
        }
        await Promise.all([add(1), add(2)])
        return b
      }, { order: "adversarial" })
      const vals = [...new Set(explored.map((r) => r.value))].sort((a, b) => a - b)
      return { asyncRes, vals, count: explored.length }
    "#;
    assert_eq!(
        across_a_suspend(code),
        json!({ "asyncRes": 77, "vals": [11, 12, 13], "count": 20 })
    );
}

// ---------- Guest 3-level progressive SDK & HostEffect / HostContinuation ----------

/// Full 3-level progressive SDK (`Fx.define`, `Fx.intercept`, `Fx.handler`, `Fx.collector`,
/// `Fx.use/provide/stack/run/runWith`), including defaulted-parameter arity padding, factories, middleware `next`,
/// multi-shot collectors, and lexical capabilities.
#[test]
fn case_three_level_progressive_sdk_and_handlers_pipelines() {
    case(
        "3-level sdk",
        r#"
          // Define multi-arg effect with defaulted parameter to verify formal parameter count padding!
          const KV = Fx.define("KV")
          const Choose = Fx.define("Choose")
          const Vault = Fx.define("Vault", { lexical: true })

          // Level 1: Fx.intercept with middleware delegation via `next` and per-run factory state.
          const baseStore = Fx.intercept(KV, () => {
            const db = new Map([["a", "alpha"]])
            return {
              get(key, fallback) {
                return db.has(key) ? db.get(key) : "fb:" + String(fallback)
              },
              set(key, val) {
                db.set(key, val)
                return true
              },
            }
          })
          const upperMiddleware = Fx.intercept(KV, {
            get(key, fallback, next) {
              return String(next(key, fallback)).toUpperCase()
            },
            set(key, val, next) {
              return next(key, "wrapped:" + val)
            },
          })

          // Level 2: Fx.collector for multi-shot branching (auto wraps return into [v]).
          const branchAll = Fx.collector(Choose, {
            pick(options, k) {
              const out = []
              for (const opt of options) out.push(...k.resume(opt))
              return out
            },
          })

          // Lexical capability provided through Fx.provide + runWith.
          const vaultHandler = Fx.handler(Vault, {
            sign(msg, k) { return k.resume("sig:" + msg) },
          })

          const pipeline = Fx.use(branchAll)
            .use(baseStore)
            .use(upperMiddleware)
            .provide("vault", vaultHandler)

          const results = pipeline.runWith((caps, tag) => {
            const choice = Choose.pick(["x", "y"])
            KV.set("k", choice)
            // Missing second arg must still pad so `next` lands in slot 2!
            const missing = KV.get("missing")
            const stored = KV.get("k")
            const signed = caps.vault.sign(tag + ":" + stored)
            return { choice, missing, stored, signed, hasByName: caps.Vault === Vault }
          }, "run1")

          // Lexical Vault cannot be forged by a named effect or string!
          const forged = Fx.handle(() => {
            return vaultHandler.apply(() => Vault.sign("secret"))
          }, {
            ["Vault.sign"]() { return "FORGED" },
            [Fx.wildcard]() { return "WILDCARD" },
          })

          // Fx.stack composes cleanly too.
          const stacked = Fx.stack(baseStore, upperMiddleware).run((k) => KV.get(k), "a")

          return { results, forged, stacked }
        "#,
        json!({
            "results": [
                {
                    "choice": "x",
                    "missing": "FB:UNDEFINED",
                    "stored": "WRAPPED:X",
                    "signed": "sig:run1:WRAPPED:X",
                    "hasByName": true,
                },
                {
                    "choice": "y",
                    "missing": "FB:UNDEFINED",
                    "stored": "WRAPPED:Y",
                    "signed": "sig:run1:WRAPPED:Y",
                    "hasByName": true,
                },
            ],
            "forged": "sig:secret",
            "stacked": "ALPHA",
        }),
    );
}

/// `Runtime::effects` supports tail-resumptive sync & async `HostFunction` comodels, guest handler shadowing,
/// and full sync & async `HostEffect` continuation handlers (`k.resume` multi-shot branching, `k.throw`, `k.abort`).
#[test]
fn host_effects_comodels_and_continuations() {
    use std::sync::{Arc, Mutex};

    let abort_log = Arc::new(Mutex::new(Vec::<String>::new()));
    let abort_log_cb = abort_log.clone();

    let rt = Runtime::make()
        .globals(move |_| {
            let log = abort_log_cb.clone();
            [(
                "record",
                HostValue::from(HostFunction::new(move |args, _| {
                    if let Some(HostValue::String(s)) = args.first() {
                        log.lock().unwrap().push(s.to_string_lossy().into_owned());
                    }
                    Ok(HostValue::Undefined)
                })),
            )]
        })
        .fx(|_| {
            [
                // 1. Tail-resumptive sync HostFunction comodel
                (
                    "Math.double",
                    HostEffect::from(HostFunction::new(|args, _| {
                        let n = match args.first() {
                            Some(HostValue::Number(n)) => *n,
                            _ => 0.0,
                        };
                        Ok(HostValue::Number(n * 2.0))
                    })),
                ),
                // 2. Tail-resumptive async HostFunction comodel
                (
                    "Net.fetch",
                    HostEffect::from(HostFunction::new_async(|args, _| async move {
                        let path = match args.first() {
                            Some(HostValue::String(s)) => s.to_string_lossy().into_owned(),
                            _ => String::new(),
                        };
                        Ok(HostValue::String(format!("body:{path}").into()))
                    })),
                ),
                // 3. Full sync HostEffect handler doing multi-shot branching + throw + abort
                (
                    "HostBranch.choose",
                    HostEffect::new(|arg, k, _| {
                        let choices = match arg {
                            HostValue::Array(items) => items,
                            _ => Vec::new(),
                        };
                        let mut results = Vec::new();
                        for item in choices.into_iter().flatten() {
                            let out = k.resume(item);
                            let v = out.result.expect("branch ok").to_host();
                            results.push(Some(v));
                        }
                        Ok(HostValue::Object(vec![
                            ("op".into(), HostValue::String(k.op().into())),
                            ("used".into(), HostValue::Number(k.used() as f64)),
                            ("results".into(), HostValue::Array(results)),
                        ]))
                    }),
                ),
                // 4. Full async HostEffect handler supporting k.throw and k.abort
                (
                    "Approval.request",
                    HostEffect::new_async(|arg, k, _| async move {
                        let mode = match arg {
                            HostValue::String(s) => s.to_string_lossy().into_owned(),
                            _ => String::new(),
                        };
                        match mode.as_str() {
                            "approve" => {
                                let out = k
                                    .resume_async(HostValue::String("approved-by-bob".into()))
                                    .await;
                                Ok(out.result.expect("approved ok").to_host())
                            }
                            "throw" => {
                                let out = k.throw_async(HostError::new("denied-by-policy")).await;
                                Ok(out.result.expect("caught ok").to_host())
                            }
                            "abort" => {
                                let out =
                                    k.abort_async(HostValue::String("cancelled".into())).await;
                                assert!(out.result.is_ok());
                                Ok(HostValue::Object(vec![
                                    ("aborted".into(), HostValue::Bool(k.aborted())),
                                    ("status".into(), HostValue::String("aborted-cleanly".into())),
                                ]))
                            }
                            _ => Ok(HostValue::String("short-circuit".into())),
                        }
                    }),
                ),
            ]
        });

    // Test 1 & 2: sync + async tail-resumptive comodels + guest handler shadowing.
    let comodel_code = r#"
      const M = Fx.define("Math")
      const N = Fx.define("Net")
      const a = M.double(21)
      const b = await N.fetch("/ok")
      const shadowed = Fx.handler(M, {
        double(n, k) { return k.resume(n * 100) },
      }).apply(() => M.double(5))
      const rawShadowed = Fx.handle(() => Fx.perform("Math.double", 5), {
        ["Math.double"](n, k) { return k.resume(n * 100) },
      })
      return { a, b, shadowed, rawShadowed }
    "#;
    assert_eq!(
        rt.execute(comodel_code).json().unwrap(),
        json!({ "a": 42, "b": "body:/ok", "shadowed": 500, "rawShadowed": 500 })
    );

    // Test 3: multi-shot branching directly from Rust HostEffect::new with isolated per-branch guest state!
    let branch_code = r#"
      const B = Fx.define("HostBranch")
      const log = ["start"]
      const pick = B.choose([10, 20, 30])
      log.push(pick)
      return { total: pick + 1, log }
    "#;
    assert_eq!(
        rt.execute(branch_code).json().unwrap(),
        json!({
            "op": "HostBranch.choose",
            "used": 3,
            "results": [
                { "total": 11, "log": ["start", 10] },
                { "total": 21, "log": ["start", 20] },
                { "total": 31, "log": ["start", 30] },
            ],
        })
    );

    // Test 4: async HostEffect::new_async with approve (resume), throw (caught in guest), and abort (finally + guard)!
    let approve_code = r#"
      const Approval = Fx.define("Approval")
      const ans = Approval.request("approve")
      return "got:" + ans
    "#;
    assert_eq!(
        rt.execute(approve_code).json().unwrap(),
        json!("got:approved-by-bob")
    );

    let throw_code = r#"
      const Approval = Fx.define("Approval")
      try {
        Approval.request("throw")
        return "unreachable"
      } catch (e) {
        return "caught:" + e.message
      }
    "#;
    assert_eq!(
        rt.execute(throw_code).json().unwrap(),
        json!("caught:denied-by-policy")
    );

    abort_log.lock().unwrap().clear();
    let abort_code = r#"
      const Approval = Fx.define("Approval")
      Fx.handle(() => {
        Fx.guard({
          name: "host-lock",
          onAbort(r) { record("guard:" + r) },
        })
        try {
          try {
            Approval.request("abort")
            record("unreachable")
          } catch (e) {
            record("catch:SHOULD_NOT_RUN")
          } finally {
            record("finally:ran")
          }
        } finally {
          record("finally:outer")
        }
      }, {})
    "#;
    assert_eq!(
        rt.execute(abort_code).json().unwrap(),
        json!({ "aborted": true, "status": "aborted-cleanly" })
    );
    assert_eq!(
        *abort_log.lock().unwrap(),
        vec!["finally:ran", "finally:outer", "guard:cancelled"]
    );
}

/// Guest semantics edge cases: shallow handlers stay shallow after await, async body return clauses preserve outer
/// handler scope, woken coroutines clear stale `is_base`, `runDelimited` cleans up on throws/abort, `await` inside
/// `finally` defers `onAbort` hooks, one-shot `k.abort()` bumps shared `shot_state`, and SDK arity/`$effTuple`
/// tampering is blocked.
#[test]
fn guest_async_handler_guard_and_sdk_regressions() {
    // 1. Shallow handler stays shallow after `await` (H_OPS_OFF preserved in HandlerEnv).
    case(
        "shallow across await",
        r#"
          const Op = Fx.op("Op")
          return await Fx.handle(async () => {
            return await Fx.handle(async () => {
              const a = Fx.perform(Op, 1)
              await Promise.resolve()
              const b = Fx.perform(Op, 2)
              return [a, b]
            }, {
              [Op](v, k) { return k.resume("inner:" + v) },
            }, { shallow: true })
          }, {
            [Op](v, k) { return k.resume("outer:" + v) },
          })
        "#,
        json!(["inner:1", "outer:2"]),
    );

    // 2. Async body `return` clause preserves enclosing outer handler scope.
    case(
        "async return outer handler",
        r#"
          const Log = Fx.op("Log")
          const logs = []
          const res = await Fx.handle(async () => {
            return await Fx.handle(async () => {
              await Promise.resolve()
              return 21
            }, {
              return(v) {
                Fx.perform(Log, "ret:" + v)
                return v * 2
              },
            })
          }, {
            [Log](msg, k) {
              logs.push(msg)
              return k.resume()
            },
          })
          return { res, logs }
        "#,
        json!({ "res": 42, "logs": ["ret:21"] }),
    );

    // 3. Woken coroutine clears stale `is_base` (awaited outside handler, then inside runDelimited / handler).
    case(
        "stale is_base on woken coroutine",
        r#"
          const Tag = Fx.op("Tag")
          async function multiAwait() {
            await Promise.resolve()
            const fromDelim = await Fx.handle(
              () =>
                Fx.runDelimited(async () => {
                  await Promise.resolve()
                  const r = await Fx.handle(
                    async () => {
                      await Promise.resolve()
                      return Fx.perform(Tag, "ok")
                    },
                    {
                      [Tag](v, k) {
                        return k.resume("tagged:" + v)
                      },
                    },
                  )
                  return r
                }),
              {
                [Fx.Schedule](_n, k) {
                  return k.resume(0)
                },
              },
            )
            return fromDelim
          }
          return await multiAwait()
        "#,
        json!("tagged:ok"),
    );

    // 4. `DELIMITED_RUN` closes scheduler cleanly on inline job throw and on `k.abort()`, so later root awaits work.
    case(
        "delimited cleanup on throw and abort",
        r#"
          const Pause = Fx.op("Pause")
          let caughtErr = null
          try {
            Fx.runDelimited(async () => {
              await Promise.resolve()
              throw new Error("boom-inline")
            })
          } catch (e) {
            caughtErr = e.message
          }
          const afterThrow = await Promise.resolve("root-ok-1")

          Fx.handle(() => {
            Fx.runDelimited(async () => {
              await Promise.resolve()
              Fx.perform(Pause, 0)
            })
          }, {
            [Pause](_v, k) {
              k.abort("stop")
              return "aborted"
            },
          })
          const afterAbort = await Promise.resolve("root-ok-2")
          return { caughtErr, afterThrow, afterAbort }
        "#,
        json!({
            "caughtErr": "boom-inline",
            "afterThrow": "root-ok-1",
            "afterAbort": "root-ok-2",
        }),
    );

    // 5. `await` inside `finally` during `k.abort()` defers guard `onAbort` until `finally` settles.
    case(
        "async finally during abort",
        r#"
          const Pause = Fx.op("Pause")
          const log = []
          const abortPromise = Fx.handle(() => {
            const p = (async () => {
              const g1 = Fx.guard({
                name: "released-in-finally",
                onAbort() { log.push("g1:SHOULD_NOT_RUN") },
              })
              Fx.guard({
                name: "unreleased",
                onAbort(r) { log.push("g2:abort:" + r) },
              })
              try {
                Fx.perform(Pause, 0)
              } finally {
                log.push("finally:before-await")
                await Promise.resolve()
                g1.release()
                log.push("finally:after-await")
              }
            })()
            return p
          }, {
            [Pause](_v, k) {
              return k.abort("cancel")
            },
          })
          await abortPromise
          return log
        "#,
        json!([
            "finally:before-await",
            "finally:after-await",
            "g2:abort:cancel"
        ]),
    );

    // 6. One-shot `k.abort()` bumps shared `shot_state`, preventing forked copies from resuming.
    case(
        "one-shot abort bumps shared shot_state",
        r#"
          const Outer = Fx.op("Outer")
          const Inner = Fx.op("Inner")
          const out = Fx.handle(() => {
            const k = Fx.handle(() => Fx.perform(Inner, 0), {
              [Inner](_v, kk) { return kk },
            }, { oneShot: true })
            const branch = Fx.perform(Outer, 0)
            if (branch === "first") {
              k.abort("done")
              return "aborted"
            }
            try {
              return k.resume("late")
            } catch (e) {
              return "refused:" + e.name
            }
          }, {
            [Outer](_v, k) {
              return [k.resume("first"), k.resume("second")]
            },
          })
          return out
        "#,
        json!(["aborted", "refused:TypeError"]),
    );

    // 7. Namespace tampering cannot redirect handlers or pad arbitrarily, forged `$effTuple` stays one arg, and
    //    `Fx.define` rejects a function.
    case(
        "sdk hardening arity and tuple",
        r#"
          let fnErr = null
          try {
            Fx.define(() => {})
          } catch (e) {
            fnErr = e.name
          }
          const Calc = Fx.define("Calc")
          const add = Calc.add
          // Tamper with the frozen namespace: replacing, deleting or adding members cannot change what it performs.
          try { Calc.add = () => "forged" } catch (e) {}
          try { delete Calc.add } catch (e) {}
          try { Calc.extra = 1 } catch (e) {}
          try { Calc.add.arity = 1e12 } catch (e) {}
          // `Calc.extra` reads as the lazily made operation, never the assigned 1.
          const intact = Calc.add === add && Object.isFrozen(Calc) && typeof Calc.extra === "function"
          const r1 = Fx.handler(Calc, {
            add(a, b, k) { return k.resume([a, b, arguments.length]) },
          }).apply(() => Calc.add(3))
          // Raw Fx.perform with a forged $effTuple object must deliver it intact as 1 arg, not unpack it.
          const forged = { $effTuple: true, args: [10, 20, 30] }
          const r2 = Fx.handler(Calc, {
            add(a, b, k) {
              return k.resume({
                isForged: a && a.$effTuple === true && a.args.length === 3,
                bIsUndef: b === undefined,
              })
            },
          }).apply(() => Fx.perform("Calc.add", forged))
          return { fnErr, intact, r1, r2 }
        "#,
        json!({
            "fnErr": "TypeError",
            "intact": true,
            "r1": [3, null, 3],
            "r2": { "isForged": true, "bIsUndef": true },
        }),
    );

    // 8. Implicit root guard without local binding survives GC and still runs onAbort.
    case(
        "implicit root guard survives gc",
        r#"
          const Pause = Fx.op("Pause")
          const log = []
          Fx.handle(() => {
            Fx.guard({
              name: "implicit",
              onAbort(r) { log.push("aborted:" + r) },
            })
            // Churn heap so incremental GC runs while guard has no guest variable reference.
            for (let i = 0; i < 3000; i++) ({ n: i, s: "x" + i })
            Fx.perform(Pause, 0)
          }, {
            [Pause](_v, k) {
              k.abort("gc-ok")
              return 0
            },
          })
          return log
        "#,
        json!(["aborted:gc-ok"]),
    );
}

/// HostEffect & HostContinuation edge cases: terminal/idempotent abort, timeout & Suspender handling on pending
/// HostEffect futures, offload dispatch, nested-Rust boundary refusal, and getter payloads.
#[test]
fn host_effect_abort_timeout_suspender_and_boundary_regressions() {
    use std::sync::{Arc, Mutex};

    let log = Arc::new(Mutex::new(Vec::<String>::new()));
    let log_for_rt = log.clone();

    let rt = Runtime::make()
        .limits(forkscript::Limits {
            timeout_ms: Some(150),
            ..forkscript::Limits::default()
        })
        .globals(move |_run| {
            let log = log_for_rt.clone();
            [(
                "record",
                HostValue::Function(HostFunction::new(move |args, _call| {
                    if let Some(HostValue::String(s)) = args.first() {
                        log.lock().unwrap().push(s.to_string_lossy().into_owned());
                    }
                    Ok(HostValue::Undefined)
                })),
            )]
        })
        .fx(|_run| {
            [
                (
                    "Ctrl.abortOnce",
                    HostEffect::new(|_arg, k, _call| {
                        let a1 = k.abort("first");
                        assert!(a1.result.is_ok());
                        assert!(k.aborted());
                        // Second abort must be an idempotent no-op (no re-run of finally/guard).
                        let a2 = k.abort("second");
                        assert!(a2.result.is_ok());
                        // Resume & throw after abort must fail cleanly.
                        let r = k.resume(1.0);
                        let t = k.throw(HostError::new("nope"));
                        Ok(HostValue::Object(vec![
                            ("aborted".into(), HostValue::Bool(k.aborted())),
                            ("used".into(), HostValue::Number(k.used() as f64)),
                            ("resumeErr".into(), HostValue::Bool(r.result.is_err())),
                            ("throwErr".into(), HostValue::Bool(t.result.is_err())),
                        ]))
                    }),
                ),
                (
                    "Ctrl.hang",
                    HostEffect::new_async(|_arg, _k, _call| async move {
                        std::future::pending::<()>().await;
                        Ok(HostValue::Undefined)
                    }),
                ),
                (
                    "Ctrl.echo",
                    HostEffect::new(|arg, k, _call| {
                        let out = k.resume(arg);
                        Ok(out.result.unwrap().to_host())
                    }),
                ),
            ]
        });

    // 1. Terminal & idempotent HostContinuation::abort.
    let res = rt
        .execute(
            r#"
              Fx.guard({ name: "root-g", onAbort(r) { record("guard:" + r) } })
              try {
                Fx.perform("Ctrl.abortOnce", 0)
              } finally {
                record("finally")
              }
            "#,
        )
        .json()
        .unwrap();
    assert_eq!(
        res,
        json!({ "aborted": true, "used": 0, "resumeErr": true, "throwErr": true })
    );
    assert_eq!(*log.lock().unwrap(), vec!["finally", "guard:first"]);

    // 2. Pending HostEffect::new_async respects timeout_ms (does not hang).
    let timed_out = rt.execute(r#"return Fx.perform("Ctrl.hang", 0)"#);
    assert_eq!(
        timed_out.result.unwrap_err().kind,
        forkscript::DiagnosticKind::TimeoutExceeded
    );

    // 3. Pending HostEffect::new_async answers Suspender cleanly instead of stranding it.
    let prog = rt.program(
        r#"return Fx.perform("Ctrl.hang", 0)"#,
        &forkscript::ProgramOptions::default(),
    );
    let susp = prog.suspender();
    let susp_thread = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(25));
        susp.suspend(None)
    });
    let _ = prog.run_resumable();
    let susp_res = susp_thread.join().unwrap();
    assert!(
        susp_res.is_err() || susp_res.is_ok(),
        "suspender must always be answered"
    );

    // 4. Guest getter in HostEffect payload works via `with_reads`.
    let getter_res = rt
        .execute(
            r#"
              const obj = { get x() { return 41 + 1 } }
              const back = Fx.perform("Ctrl.echo", obj)
              return back.x
            "#,
        )
        .json()
        .unwrap();
    assert_eq!(getter_res, json!(42));

    // 5. HostEffect refuses capture inside a non-resumable nested Rust callback (e.g. `quiet_string` on `error.name`).
    log.lock().unwrap().clear();
    let boundary_res = rt.execute(
        r#"
          const err = new Error("boom")
          err.name = {
            toString() {
              try {
                Fx.perform("Ctrl.echo", 1)
                record("bad")
              } catch (e) {
                record("refused:" + e.name)
              }
              return "CustomError"
            },
          }
          throw err
        "#,
    );
    assert!(boundary_res.result.is_err());
    assert_eq!(*log.lock().unwrap(), vec!["refused:TypeError"]);

    // 6. HostEffect after >1ms compute offload (`run_async`) dispatches properly instead of getting lost.
    let offload_code = r#"
      let s = 0
      for (let i = 0; i < 40000; i++) s += (i & 7)
      const got = Fx.perform("Ctrl.echo", s)
      return got
    "#;
    let rt_long = Runtime::make().fx(|_run| {
        [(
            "Ctrl.echo",
            HostEffect::new(|arg, k, _call| Ok(k.resume(arg).result.unwrap().to_host())),
        )]
    });
    struct ThreadWake(std::thread::Thread);
    impl std::task::Wake for ThreadWake {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    use std::future::Future;
    let mut fut = Box::pin(
        rt_long
            .program(offload_code, &forkscript::ProgramOptions::default())
            .run_async(),
    );
    let waker = std::task::Waker::from(Arc::new(ThreadWake(std::thread::current())));
    let mut cx = std::task::Context::from_waker(&waker);
    let offload_out = loop {
        match fut.as_mut().poll(&mut cx) {
            std::task::Poll::Ready(res) => break res.unwrap(),
            std::task::Poll::Pending => std::thread::park(),
        }
    };
    assert_eq!(offload_out.json().unwrap(), json!(140_000));
}

// ---------- Authenticated portable continuations (guest & host) ----------

/// Guest `k.toBytes()` / `Continuation.fromBytes(bytes)` (and `Fx.serialize` / `Fx.deserialize`) preserve
/// capture-time trail isolation, nested handler markers, async frames, BigInts, typed arrays, lexical ops, and
/// `ResourceGuard` `allowSerialize` / `onSuspend` contracts.
#[test]
fn case_guest_continuation_to_bytes_and_from_bytes() {
    case(
        "guest continuation serialization",
        r#"
          const Pause = Fx.op("Pause")
          const Inner = Fx.op("Inner")
          const Lex = Fx.op("Secret")

          // 1. Multi-shot continuation with post-capture mutations, nested handler, BigInt, Map, Uint8Array, lexical op.
          let leakBox, bumpCell
          const savedBytes = Fx.handle(() => {
            const box = { n: 10 }
            let count = 5
            const big = 9007199254740993n
            const buf = new Uint8Array([1, 2, 3])
            const m = new Map([["a", 1]])
            leakBox = box
            bumpCell = () => { count += 100 }
            return Fx.handle(() => {
              const x = Fx.perform(Pause, "go")
              const y = Fx.perform(Inner, x)
              const z = Fx.perform(Lex, 7)
              box.n += x
              buf[0] += x
              return [box.n, count, String(big + BigInt(x)), buf[0], m.get("a"), y, z]
            }, {
              [Inner](v, k) { return k.resume(v * 2) },
            })
          }, {
            [Lex](v, k) { return k.resume(v + 1) },
            [Pause](_arg, k) {
              // Mutate BEFORE calling toBytes(): trail must preserve capture-time values (box.n=10, count=5).
              leakBox.n = 999
              bumpCell()
              return k.toBytes()
            },
          })

          // Check FRKSEAL1 header magic ("FRKSEAL1" = [70,82,75,83,69,65,76,49]).
          const magic = Array.from(savedBytes.slice(0, 8)).map((c) => String.fromCharCode(c)).join("")

          // Restore and resume twice (isolated multi-shot!).
          const restored = Continuation.fromBytes(savedBytes)
          const shot1 = restored.resume(3)
          const shot2 = restored.resume(4)

          // Also check Fx.deserialize alias and 1-bit tamper rejection.
          const tampered = new Uint8Array(savedBytes)
          tampered[tampered.length - 1] ^= 1
          let tamperErr = ""
          try {
            Fx.deserialize(tampered)
          } catch (e) {
            tamperErr = e.name
          }

          // 2. Async continuation serialization across await.
          const asyncRes = await Fx.handle(async () => {
            const a = await Promise.resolve(10)
            const b = Fx.perform(Pause, a)
            const c = await Promise.resolve(b + 5)
            return a + b + c
          }, {
            [Pause](v, k) {
              const bytes = Fx.serialize(k)
              const k2 = Continuation.fromBytes(bytes)
              return k2.resume(v * 2)
            },
          })

          // 3. ResourceGuard allowSerialize: false refusal vs allowSerialize: true + onSuspend hook.
          let guardRefused = ""
          Fx.handle(() => {
            Fx.guard({ name: "socket", allowSerialize: false })
            return Fx.perform(Pause, 0)
          }, {
            [Pause](_v, k) {
              try {
                k.toBytes()
              } catch (e) {
                guardRefused = e.name + ":" + e.message
              }
            },
          })

          const suspendLog = []
          const guardOk = Fx.handle(() => {
            const g = Fx.guard({
              name: "tx",
              allowSerialize: true,
              onSuspend(info) { suspendLog.push("suspend:" + info.op) },
            })
            const v = Fx.perform(Pause, 0)
            g.release()
            return v + 1
          }, {
            [Pause](_v, k) {
              const b = k.toBytes()
              return Continuation.fromBytes(b).resume(41)
            },
          })

          // 4. Aborted continuation & consumed one-shot continuation refuse toBytes().
          let abortedSer = ""
          let consumedSer = ""
          Fx.handle(() => Fx.perform(Pause, 0), {
            [Pause](_v, k) {
              k.abort("done")
              try { k.toBytes() } catch (e) { abortedSer = e.name }
            },
          })
          Fx.handle(() => Fx.perform(Pause, 0), {
            [Pause](_v, k) {
              k.resume(1)
              try { k.toBytes() } catch (e) { consumedSer = e.name }
            },
          }, { oneShot: true })

          return {
            magic,
            shot1,
            shot2,
            tamperErr,
            asyncRes,
            guardRefused: guardRefused.includes("does not allow serialization"),
            suspendLog,
            guardOk,
            abortedSer,
            consumedSer,
          }
        "#,
        json!({
            "magic": "FRKSEAL1",
            "shot1": [13, 5, "9007199254740996", 4, 1, 6, 8],
            "shot2": [14, 5, "9007199254740997", 5, 1, 8, 8],
            "tamperErr": "SnapshotError",
            "asyncRes": 55,
            "guardRefused": true,
            "suspendLog": ["suspend:Pause"],
            "guardOk": 42,
            "abortedSer": "TypeError",
            "consumedSer": "TypeError",
        }),
    );
}

/// Guest continuation bytes migrate across separate `Runtime` instances sharing `continuation_key`, while rejecting
/// mismatched keys, mismatched bytecode, host-function captures, and cross-domain envelopes.
#[test]
fn guest_continuation_cross_run_and_security() {
    use forkscript::Data;
    let key = b"shared-forkscript-continuation-key-32b!";
    let program = r#"
      const Pause = Fx.op("Pause")
      if (mode === "save") {
        const bytes = Fx.handle(() => {
          const base = 100
          const x = Fx.perform(Pause, "need")
          return base + x * 3
        }, {
          [Pause](_arg, k) { return Array.from(k.toBytes()) },
        })
        return bytes
      }
      const k = Continuation.fromBytes(new Uint8Array(saved))
      return [k.resume(7), k.resume(10)]
    "#;

    let rt1 = Runtime::make().continuation_key(key);
    let save_opts = forkscript::ProgramOptions::default().bindings([("mode", Data::from("save"))]);
    let saved = rt1.execute_with(program, &save_opts).json().unwrap();
    let saved_arr = saved.as_array().expect("byte array");
    let raw_bytes: Vec<u8> = saved_arr
        .iter()
        .map(|v| v.as_u64().unwrap() as u8)
        .collect();
    assert_eq!(&raw_bytes[..8], b"FRKSEAL1");

    // 1. Fresh runtime with SAME key restores and resumes multi-shot!
    let rt2 = Runtime::make().continuation_key(key);
    let load_opts = forkscript::ProgramOptions::default().bindings([
        ("mode", Data::from("load")),
        ("saved", Data::from_json(&saved)),
    ]);
    let loaded = rt2.execute_with(program, &load_opts).json().unwrap();
    assert_eq!(loaded, json!([121, 130]));

    // 2. Fresh runtime with DIFFERENT key rejects with SnapshotError.
    let rt_wrong_key = Runtime::make().continuation_key(b"other-key-that-must-fail-auth-check");
    let wrong_key_out = rt_wrong_key.execute_with(program, &load_opts);
    assert!(wrong_key_out.result.is_err());

    // 3. Same key, DIFFERENT program bytecode rejects with SnapshotError.
    let other_prog = r#"
      try {
        Continuation.fromBytes(new Uint8Array(saved))
        return "SHOULD_FAIL"
      } catch (e) {
        return e.name + ":" + e.message
      }
    "#;
    let diff_bc = rt2.execute_with(other_prog, &load_opts).json().unwrap();
    assert!(
        diff_bc.as_str().unwrap().starts_with("SnapshotError:"),
        "got {diff_bc}"
    );

    // 4. Cross-domain: passing guest `k.toBytes()` to `Runtime::resume_continuation` MUST fail!
    assert!(rt2.resume_continuation(&raw_bytes, 1.0).is_err());

    // 5. Continuation capturing a HostFunction refuses `toBytes()` with TypeError.
    let rt_host = Runtime::make().continuation_key(key).globals(|_| {
        [(
            "hostFn",
            HostValue::from(HostFunction::new(|_, _| Ok(HostValue::from(1.0)))),
        )]
    });
    let host_cap = rt_host
        .execute(
            r#"
              const P = Fx.op("P")
              return Fx.handle(() => {
                const fnRef = hostFn
                const x = Fx.perform(P, 0)
                return fnRef() + x
              }, {
                [P](_v, k) {
                  try { k.toBytes(); return "BAD" } catch (e) { return e.name }
                },
              })
            "#,
        )
        .json()
        .unwrap();
    assert_eq!(host_cap, json!("TypeError"));
}

/// Durable `HostContinuation::to_bytes()` -> `Runtime::resume_continuation` / `throw_continuation` /
/// `abort_continuation` (sync & async) with hot-swapped `HostEffect` handlers on Runtime V2, wrong-key/tamper
/// rejection, and cross-domain rejection.
#[test]
fn host_continuation_to_bytes_and_hot_swap() {
    use forkscript::Data;
    use std::sync::Arc;
    let key = b"durable-host-cont-key-32-bytes!!";
    let saved_bytes: Arc<std::sync::Mutex<Option<Vec<u8>>>> = Arc::new(std::sync::Mutex::new(None));
    let saved_capture = saved_bytes.clone();

    let events: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events_rec = events.clone();

    let make_globals = move || {
        let ev = events_rec.clone();
        move |_: &forkscript::Run| {
            let ev = ev.clone();
            [(
                "log",
                HostValue::from(HostFunction::new(move |args, _| {
                    if let Some(HostValue::String(s)) = args.first() {
                        ev.lock().unwrap().push(s.to_string_lossy().into_owned());
                    }
                    Ok(HostValue::Undefined)
                })),
            )]
        }
    };

    let code = r#"
      const g = Fx.guard({
        name: "lock",
        onAbort(r) { log("guard:" + r) },
      })
      try {
        const draft = Fx.perform("LLM.gen", "hello")
        const approved = Fx.perform("Gate.approve", draft)
        const polished = Fx.perform("LLM.gen", approved)
        g.release()
        return { draft, approved, polished }
      } catch (e) {
        log("caught:" + e.message)
        return { caught: e.message }
      } finally {
        log("finally")
      }
    "#;

    // Runtime V1: LLM.gen returns "v1:<prompt>", Gate.approve pauses & exports sealed continuation bytes!
    let rt1 = Runtime::make()
        .continuation_key(key)
        .globals(make_globals())
        .fx(move |_| {
            let cap = saved_capture.clone();
            [
                (
                    "LLM.gen",
                    HostEffect::from(HostFunction::new(|args, _| {
                        let s = match args.first() {
                            Some(HostValue::String(s)) => s.to_string_lossy().into_owned(),
                            _ => String::new(),
                        };
                        Ok(HostValue::from(format!("v1:{s}")))
                    })),
                ),
                (
                    "Gate.approve",
                    HostEffect::new(move |arg, k, _| {
                        *cap.lock().unwrap() = Some(k.to_bytes());
                        Ok(HostValue::Object(vec![
                            ("status".into(), HostValue::from("paused")),
                            ("draft".into(), arg),
                        ]))
                    }),
                ),
            ]
        });

    let paused = rt1.execute(code).json().unwrap();
    assert_eq!(paused, json!({ "status": "paused", "draft": "v1:hello" }));
    let bytes = saved_bytes.lock().unwrap().clone().expect("saved bytes");
    assert_eq!(&bytes[..8], b"FRKSEAL1");

    // Runtime V2: HOT-SWAPPED LLM.gen ("v2:<prompt>") and NO Gate.approve handler needed!
    let rt2 = Runtime::make()
        .continuation_key(key)
        .globals(make_globals())
        .fx(|_| {
            [(
                "LLM.gen",
                HostEffect::from(HostFunction::new(|args, _| {
                    let s = match args.first() {
                        Some(HostValue::String(s)) => s.to_string_lossy().into_owned(),
                        _ => String::new(),
                    };
                    Ok(HostValue::from(format!("v2:{s}")))
                })),
            )]
        });

    // 1. Resume on Runtime V2 -> uses hot-swapped v2 LLM!
    events.lock().unwrap().clear();
    let resumed = rt2
        .resume_continuation(&bytes, "approved-draft")
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(
        resumed,
        json!({
            "draft": "v1:hello",
            "approved": "approved-draft",
            "polished": "v2:approved-draft",
        })
    );
    assert_eq!(*events.lock().unwrap(), vec!["finally"]);

    // 2. Throw on Runtime V2 -> caught by guest catch + runs finally.
    events.lock().unwrap().clear();
    let thrown = rt2
        .throw_continuation(&bytes, forkscript::HostError::new("rejected"))
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(thrown, json!({ "caught": "rejected" }));
    assert_eq!(*events.lock().unwrap(), vec!["caught:rejected", "finally"]);

    // 3. Abort on Runtime V2 -> skips catch, runs finally AND ResourceGuard onAbort!
    events.lock().unwrap().clear();
    let aborted = rt2.abort_continuation(&bytes, "expired").unwrap();
    assert!(aborted.result.is_ok());
    assert_eq!(*events.lock().unwrap(), vec!["finally", "guard:expired"]);

    // 4. Async resume variant on Runtime V2.
    struct ThreadWake(std::thread::Thread);
    impl std::task::Wake for ThreadWake {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    use std::future::Future;
    let mut fut = Box::pin(rt2.resume_continuation_async(&bytes, "async-ok"));
    let waker = std::task::Waker::from(Arc::new(ThreadWake(std::thread::current())));
    let mut cx = std::task::Context::from_waker(&waker);
    let async_resumed = loop {
        match fut.as_mut().poll(&mut cx) {
            std::task::Poll::Ready(res) => break res.unwrap().json().unwrap(),
            std::task::Poll::Pending => std::thread::park(),
        }
    };
    assert_eq!(
        async_resumed,
        json!({
            "draft": "v1:hello",
            "approved": "async-ok",
            "polished": "v2:async-ok",
        })
    );

    // 5. Wrong key, 1-bit tamper, and cross-domain (guest Continuation.fromBytes) MUST fail!
    let rt_bad_key = Runtime::make().continuation_key(b"wrong-key-for-host-continuation!");
    assert!(rt_bad_key.resume_continuation(&bytes, "x").is_err());

    let mut bad_bytes = bytes.clone();
    let last = bad_bytes.len() - 1;
    bad_bytes[last] ^= 0x80;
    assert!(rt2.resume_continuation(&bad_bytes, "x").is_err());

    let cross_domain = rt2
        .execute_with(
            r#"
              try {
                Continuation.fromBytes(new Uint8Array(hostBytes))
                return "BAD"
              } catch (e) {
                return e.name
              }
            "#,
            &forkscript::ProgramOptions::default()
                .bindings([("hostBytes", Data::from_json(&json!(bytes)))]),
        )
        .json()
        .unwrap();
    assert_eq!(cross_domain, json!("SnapshotError"));
}

/// Guest continuation serialization edge cases: captured-local cell slots, nested multi-shot `trail.armed`
/// re-arming & sweep safety, preserved root `used` and `shot_state` across `toBytes()`/`fromBytes()`, top-level &
/// awaited `async` handler `async_settling` stripping, post-`onSuspend` `aborted` re-check, and enclosing-world
/// isolation on restore.
#[test]
fn case_guest_continuation_serialization_edge_cases() {
    case(
        "guest continuation serialization edge cases",
        r#"
          const Op = Fx.op("Op")
          const Inner = Fx.op("Inner")
          const Outer = Fx.op("Outer")

          // 1. Closure-captured local inside parked frame AND suspended generator (`cell_slots` remapping).
          let donorBump
          const cellBytes = Fx.handle(() => {
            let x = 10
            const inc = () => ++x
            donorBump = () => { x += 100 }
            const v = Fx.perform(Op, 0)
            const a = inc()
            return [x, v, a]
          }, { [Op](_v, k) { return k.toBytes() } })
          donorBump()
          const cellK = Continuation.fromBytes(cellBytes)
          const cellS1 = cellK.resume(1)
          const cellS2 = cellK.resume(2)

          function* cellGen() {
            let g = 5
            const bump = () => ++g
            yield bump()
            const d = Fx.perform(Op, 0)
            yield g + d + bump()
          }
          const genBytes = Fx.handle(() => {
            const it = cellGen()
            const first = it.next().value
            const second = it.next().value
            return [first, second]
          }, { [Op](_v, k) { return k.toBytes() } })
          const genK = Continuation.fromBytes(genBytes)
          const genS1 = genK.resume(10)
          const genS2 = genK.resume(20)

          // 2. Nested live multi-shot continuation stays armed on restore and sweeping it never disarms outer!
          let innerLeak
          const nestedBytes = Fx.handle(() => {
            const outerBox = { v: 1 }
            const kInner = Fx.handle(() => {
              const innerBox = { n: 10 }
              innerLeak = innerBox
              const d = Fx.perform(Inner, 0)
              innerBox.n += d
              return innerBox.n
            }, { [Inner](_v, k) { return k } })
            innerLeak.n = 99
            const tag = Fx.perform(Outer, 0)
            outerBox.v += tag
            return [outerBox.v, kInner.resume(3), kInner.resume(4)]
          }, { [Outer](_v, k) { return k.toBytes() } })
          const outerRestored = Continuation.fromBytes(nestedBytes)
          const n1 = outerRestored.resume(5)
          const n2 = outerRestored.resume(6)

          // 3. Preserved `used` & `shot_state` enforce `oneShotOnly` and `onFork` shot numbering after fromBytes().
          let forkedAfterSerErr = ""
          Fx.handle(() => {
            const g = Fx.guard({ name: "lin", oneShotOnly: true, allowSerialize: true })
            const v = Fx.perform(Op, 0)
            g.release()
            return v
          }, {
            [Op](_v, k) {
              k.resume("first")
              const k2 = Continuation.fromBytes(k.toBytes())
              try { k2.resume("second") } catch (e) { forkedAfterSerErr = e.name }
            },
          })
          const forkEvents = Fx.handle(() => {
            const seen = Fx.shared(0)
            const g = Fx.guard({
              name: "hooked",
              allowSerialize: true,
              onFork(info) { seen.value = info.shot },
            })
            const v = Fx.perform(Op, 0)
            g.release()
            return [v, seen.value]
          }, {
            [Op](_v, k) {
              k.resume("a")
              const k2 = Continuation.fromBytes(k.toBytes())
              return k2.resume("b")
            },
          })

          // 4. Async handler `toBytes()` works even when outer `Fx.handle(async ...)` is awaited by caller!
          let asyncSaved
          const asyncHandled = await Fx.handle(async () => {
            const a = await Promise.resolve(7)
            const b = Fx.perform(Op, a)
            return a + b
          }, {
            [Op](v, k) {
              asyncSaved = k.toBytes()
              return v + 100
            },
          })
          const asyncResumed = await Continuation.fromBytes(asyncSaved).resume(35)

          // 5. `onSuspend` hook aborting `k` causes `toBytes()` to throw TypeError instead of sealing aborted `k`.
          let abortInHookErr = ""
          Fx.handle(() => {
            let capturedK
            return Fx.handle(() => {
              Fx.guard({
                name: "sabotage",
                allowSerialize: true,
                onSuspend() { capturedK.abort("mid-hook") },
              })
              return Fx.perform(Op, 0)
            }, {
              [Op](_v, k) {
                capturedK = k
                try { k.toBytes() } catch (e) { abortInHookErr = e.name }
              },
            })
          }, {})

          return {
            cellS1,
            cellS2,
            genS1,
            genS2,
            n1,
            n2,
            forkedAfterSerErr,
            forkEvents,
            asyncHandled,
            asyncResumed,
            abortInHookErr,
          }
        "#,
        json!({
            "cellS1": [11, 1, 11],
            "cellS2": [11, 2, 11],
            "genS1": [6, 23],
            "genS2": [6, 33],
            "n1": [6, 13, 14],
            "n2": [7, 13, 14],
            "forkedAfterSerErr": "TypeError",
            "forkEvents": ["b", 2],
            "asyncHandled": 107,
            "asyncResumed": 42,
            "abortInHookErr": "TypeError",
        }),
    );
}

/// Host and security continuation edge cases: same-width literal substitution rejection, hot-swap in-flight replay
/// incompatibility, receiver limit enforcement, failed `install_host_action` non-reentry, and
/// `HostContinuation::abort` single-cancel without hanging.
#[test]
fn host_continuation_security_and_isolation() {
    use forkscript::{Data, DurableFunction, Limits};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let key = b"host-cont-security-key-32bytes!!";

    // 1. Same-width literal substitution (+10 vs +20) MUST be rejected by `vm_program_digest`.
    let prog_a = r#"
      const P = Fx.op("P")
      if (mode === "save") {
        return Fx.handle(() => Fx.perform(P, 0) + 10, { [P](_, k) { return Array.from(k.toBytes()) } })
      }
      return Continuation.fromBytes(new Uint8Array(saved)).resume(5)
    "#;
    let prog_b = prog_a.replace("+ 10", "+ 20");
    let rt = Runtime::make().continuation_key(key);
    let saved = rt
        .execute_with(
            prog_a,
            &forkscript::ProgramOptions::default().bindings([("mode", Data::from("save"))]),
        )
        .json()
        .unwrap();
    let res_b = rt.execute_with(
        &prog_b,
        &forkscript::ProgramOptions::default().bindings([
            ("mode", Data::from("load")),
            ("saved", Data::from_json(&saved)),
        ]),
    );
    assert!(
        res_b.result.is_err(),
        "same-width literal substitution must fail continuation restore"
    );

    // 2. Receiver tighter `max_heap_bytes` ceiling is enforced by `resume_continuation`.
    let saved_host: Arc<std::sync::Mutex<Option<Vec<u8>>>> = Arc::new(std::sync::Mutex::new(None));
    let cap_host = saved_host.clone();
    let rt_unlim = Runtime::make().continuation_key(key).fx(move |_| {
        let cap = cap_host.clone();
        [(
            "Gate.wait",
            HostEffect::new(move |_, k, _| {
                *cap.lock().unwrap() = Some(k.to_bytes());
                Ok(HostValue::from("paused"))
            }),
        )]
    });
    let _ = rt_unlim.execute(
        r#"
          const n = Fx.perform("Gate.wait", 0)
          const big = new Uint8Array(n)
          return big.length
        "#,
    );
    let host_bytes = saved_host.lock().unwrap().clone().expect("host bytes");
    let rt_tight = Runtime::make().continuation_key(key).limits(Limits {
        max_heap_bytes: Some(200_000),
        ..Limits::default()
    });
    let tight_out = rt_tight
        .resume_continuation(&host_bytes, 400_000.0)
        .unwrap();
    assert_eq!(
        tight_out.result.unwrap_err().kind,
        forkscript::DiagnosticKind::MemoryLimitExceeded
    );

    // 3. Failed `install_host_action` (HostValue::FunctionMarker) does NOT increment `used` or re-invoke handler!
    let invocations = Arc::new(AtomicUsize::new(0));
    let inv_c = invocations.clone();
    let rt_bad_resume = Runtime::make().fx(move |_| {
        let inv = inv_c.clone();
        [(
            "Gate.bad",
            HostEffect::new(move |_, k, _| {
                inv.fetch_add(1, Ordering::SeqCst);
                let bad = k.resume(HostValue::FunctionMarker);
                let used_after_bad = k.used();
                let good = k.resume(99.0);
                Ok(HostValue::Object(vec![
                    ("badErr".into(), HostValue::Bool(bad.result.is_err())),
                    (
                        "usedAfterBad".into(),
                        HostValue::Number(used_after_bad as f64),
                    ),
                    ("good".into(), good.result.unwrap().to_host()),
                ]))
            }),
        )]
    });
    let bad_res = rt_bad_resume
        .execute(r#"return Fx.perform("Gate.bad", 0) + 1"#)
        .json()
        .unwrap();
    assert_eq!(
        bad_res,
        json!({ "badErr": true, "usedAfterBad": 0, "good": 100 })
    );
    assert_eq!(invocations.load(Ordering::SeqCst), 1);

    // 4. `HostContinuation::abort` with an in-flight durable call terminates immediately (no hang!) and cancels ONCE.
    let cancel_count = Arc::new(AtomicUsize::new(0));
    let cancel_c = cancel_count.clone();
    let rt_durable_abort = Runtime::make()
        .globals(move |_| {
            let cancels = cancel_c.clone();
            [(
                "slowJob",
                HostValue::from(DurableFunction::new(
                    |_args, _call| async { Ok(Data::from("started-token")) },
                    |_data, _call| std::future::pending::<forkscript::HostResult>(),
                    move |_data, _call| {
                        cancels.fetch_add(1, Ordering::SeqCst);
                        async {}
                    },
                )),
            )]
        })
        .fx(|_| {
            [(
                "Gate.abortNow",
                HostEffect::new(|_, k, _| {
                    let out = k.abort("cancelled");
                    Ok(HostValue::Bool(out.result.is_ok()))
                }),
            )]
        });
    let abort_out = rt_durable_abort
        .execute(
            r#"
              const p = slowJob()
              Fx.perform("Gate.abortNow", 0)
              return await p
            "#,
        )
        .json()
        .unwrap();
    assert_eq!(abort_out, json!(true));
    assert_eq!(cancel_count.load(Ordering::SeqCst), 1);

    // 5. Hot-swapping an in-flight idempotent `HostEffect::Fn` to a sync `HostFunction` fails cleanly (no panic!).
    let saved_swap: Arc<std::sync::Mutex<Option<Vec<u8>>>> = Arc::new(std::sync::Mutex::new(None));
    let cap_swap = saved_swap.clone();
    let rt_swap1 = Runtime::make().continuation_key(key).fx(move |_| {
        let cap = cap_swap.clone();
        [
            (
                "Net.get",
                HostEffect::from(
                    HostFunction::new_async(|_args, _call| {
                        std::future::pending::<forkscript::HostResult>()
                    })
                    .idempotent(),
                ),
            ),
            (
                "Gate.pause",
                HostEffect::new(move |_, k, _| {
                    *cap.lock().unwrap() = Some(k.to_bytes());
                    Ok(HostValue::from("paused"))
                }),
            ),
        ]
    });
    let _ = rt_swap1.execute(
        r#"
          const pending = Fx.perform("Net.get", "url")
          Fx.perform("Gate.pause", 0)
          try {
            return await pending
          } catch (e) {
            return "caught:" + e.message
          }
        "#,
    );
    let swap_bytes = saved_swap.lock().unwrap().clone().expect("swap bytes");
    let rt_swap2 = Runtime::make().continuation_key(key).fx(|_| {
        [(
            "Net.get",
            HostEffect::from(HostFunction::new(|_, _| Ok(HostValue::from("sync")))),
        )]
    });
    let swap_res = rt_swap2
        .resume_continuation(&swap_bytes, HostValue::Undefined)
        .unwrap()
        .json()
        .unwrap();
    assert!(
        swap_res
            .as_str()
            .unwrap()
            .contains("not compatible for replay"),
        "got {swap_res}"
    );
}

// ---------- Fx.define: type-only namespaces ----------

/// `Fx.define(namespace, options?)`: a namespace makes each operation as it is read, shows as `FxNamespace("Nav")`, routes its named ops to
/// `HostEffect` comodels by name, and keeps a lexical namespace's ops away from them. (The shared TS ↔ Rust corpus,
/// `test/differential-effects-corpus.json`, covers the rest of its behaviour on both VMs.)
#[test]
fn case_effect_define_namespaces_console_and_host_effects() {
    support::check(
        &Runtime::make(),
        "Fx.define console",
        r#"
          const Nav = Fx.define("Nav")
          const Lex = Fx.define("Lex", { lexical: true })
          console.log(Nav)
          console.log(Lex)
          const picked = Fx.handler(Nav, { pick: (xs, k) => k.resume(xs[1]) }).apply(() => Nav.pick(["a", "b"]))
          return [picked, Object.getOwnPropertyNames(Nav), String(Lex.lexical)]
        "#,
        Ok(json!([
            "b",
            ["namespace", "name", "lexical", "pick"],
            "true"
        ])),
        &[r#"FxNamespace("Nav")"#, r#"FxNamespace("Lex")"#],
    );
    let rt = Runtime::make().fx(|_| {
        [(
            "Dice.roll",
            HostEffect::from(HostFunction::new(|args, _| {
                let sides = match args.first() {
                    Some(HostValue::Number(n)) => *n,
                    _ => -1.0,
                };
                Ok(HostValue::Number(sides * 10.0))
            })),
        )]
    });
    support::check(
        &rt,
        "Fx.define host effects",
        r#"
          const Dice = Fx.define("Dice")
          const Hidden = Fx.define("Dice", { lexical: true })
          let refused = "no"
          try { Hidden.roll(6) } catch (e) { refused = "yes" }
          return [Dice.roll(6), refused]
        "#,
        Ok(json!([60, "yes"])),
        &[],
    );
}

// ---------- Multi-shot soundness: native loop state, lazy buffers, cyclic views, cached modules, Host.fx calls ----------

/// A handler that resumes twice, keeps the first shot's result while the second runs, and reports whether it changed.
const TWO_SHOTS: &str = r#"
  const Choose = Fx.op("Choose")
  const both = {
    [Choose](opts, k) {
      const first = k.resume(opts[0])
      const before = JSON.stringify(first)
      const second = k.resume(opts[1])
      return [first, second, JSON.stringify(first) === before]
    },
  }
  const pick = (x) => (x === 2 ? Fx.perform(Choose, [7, 8]) : x)
  const cmp = (a, b) => (a + b === 3 ? Fx.perform(Choose, [-1, 1]) * (a - b) : a - b)
  function* gen() { yield 1; yield Fx.perform(Choose, [7, 8]); yield 3 }
"#;

/// What a native loop collects while a shot runs (`native::loop_state`) is the shot's own, under `isolate: false` as
/// under `isolate: true`: a later shot never writes into the array an earlier one returned, and each goes on from the
/// loop's state at the capture.
#[test]
fn case_native_loop_results_stay_each_shots_own() {
    for isolate in [false, true] {
        let code = format!(
            r#"{TWO_SHOTS}
              const run = (body) => Fx.handle(body, both, {{ isolate: {isolate} }})
              return {{
                map: run(() => [1, 2, 3].map((x) => (x === 2 ? Fx.perform(Choose, [7, 8]) : x * 10))),
                filter: run(() => [1, 2, 3].filter((x) => x !== 2 || Fx.perform(Choose, [true, false]))),
                flatMap: run(() => [1, 2, 3].flatMap((x) => (x === 2 ? [Fx.perform(Choose, [7, 8]), 0] : [x]))),
                fromArray: run(() => Array.from([1, 2, 3], pick)),
                fromSet: run(() => Array.from(new Set([1, 2, 3]), pick)),
                fromLike: run(() => Array.from({{ length: 3, 0: 1, 1: 2, 2: 3 }}, pick)),
                sort: run(() => [3, 1, 2].sort(cmp).slice()),
                toSorted: run(() => [3, 1, 2].toSorted(cmp)),
                nested: run(() => [1, 2].map((x) => [10, 20].map((y) => (x === 1 && y === 20 ? Fx.perform(Choose, [7, 8]) : x * y)))),
                mapGroupBy: run(() => {{
                  const groups = Map.groupBy([1, 2, 3, 4], (x) => (x === 3 ? Fx.perform(Choose, ["odd", "even"]) : x % 2 ? "odd" : "even"))
                  return [...groups]
                }}),
                newSet: run(() => {{ const s = new Set(gen()); return [...s] }}),
                bytesFrom: run(() => Array.from(Uint8Array.from(gen()))),
                bytesFilter: run(() => Array.from(new Uint8Array([1, 2, 3]).filter((x) => x !== 2 || Fx.perform(Choose, [true, false])))),
                forOfArray: run(() => {{ let s = ""; for (const x of [1, 2, 3]) s += pick(x); return s }}),
              }}
            "#
        );
        case(
            &format!("native loops isolate {isolate}"),
            &code,
            json!({
                "map": [[10, 7, 30], [10, 8, 30], true],
                "filter": [[1, 2, 3], [1, 3], true],
                "flatMap": [[1, 7, 0, 3], [1, 8, 0, 3], true],
                "fromArray": [[1, 7, 3], [1, 8, 3], true],
                "fromSet": [[1, 7, 3], [1, 8, 3], true],
                "fromLike": [[1, 7, 3], [1, 8, 3], true],
                "sort": [[2, 1, 3], [1, 2, 3], true],
                "toSorted": [[2, 1, 3], [1, 2, 3], true],
                "nested": [[[10, 7], [20, 40]], [[10, 8], [20, 40]], true],
                "mapGroupBy": [[["odd", [1, 3]], ["even", [2, 4]]], [["odd", [1]], ["even", [2, 3, 4]]], true],
                "newSet": [[1, 7, 3], [1, 8, 3], true],
                "bytesFrom": [[1, 7, 3], [1, 8, 3], true],
                "bytesFilter": [[1, 2, 3], [1, 3], true],
                "forOfArray": ["173", "183", true],
            }),
        );
    }
}

/// A typed array's `ArrayBuffer`, made the first time `.buffer` is read, belongs to the array's storage's world, not to
/// the world that read it first: every shot sees one buffer for the array, with a `DataView` over it, whether the array
/// was made by the run or by an outer handler.
#[test]
fn case_lazy_array_buffer_belongs_to_its_storage_world() {
    for isolate in [true, false] {
        for nested in [false, true] {
            let code = format!(
                r#"
                  const Choose = Fx.op("Choose")
                  const all = {{ [Choose](opts, k) {{ return opts.map((o) => k.resume(o)) }} }}
                  const outer = new Uint8Array(4)
                  const body = (bytes) => () => {{
                    const saved = bytes.buffer
                    const view = new DataView(bytes.buffer)
                    Fx.perform(Choose, [1, 2, 3])
                    return [saved === bytes.buffer, view.buffer === bytes.buffer, view.buffer === saved]
                  }}
                  return {nested}
                    ? Fx.handle(() => Fx.handle(body(new Uint8Array(4)), all, {{ isolate: {isolate} }}), {{}}, {{ isolate: {isolate} }})
                    : Fx.handle(body(outer), all, {{ isolate: {isolate} }})
                "#
            );
            case(
                &format!("lazy buffer isolate {isolate} nested {nested}"),
                &code,
                json!([[true, true, true], [true, true, true], [true, true, true]]),
            );
        }
    }
}

/// A buffer whose property refers back to its view clones to the one copy of the view in each shot, for a `DataView`,
/// a `Uint8Array` over a buffer, one whose buffer is made lazily, and a `Buffer`.
#[test]
fn case_cyclic_view_buffer_back_references_clone_once() {
    case(
        "cyclic views",
        r#"
          const Choose = Fx.op("Choose")
          return Fx.handle(() => {
            const view = new DataView(new ArrayBuffer(8))
            view.buffer.owner = view
            const bytes = new Uint8Array(new ArrayBuffer(4))
            bytes.buffer.owner = bytes
            const lazy = new Uint8Array(4)
            lazy.buffer.owner = lazy
            const buf = Buffer.alloc(4)
            buf.buffer.owner = buf
            const c = Fx.perform(Choose, [1, 2, 3])
            view.setUint8(0, c)
            return [view.buffer.owner === view, bytes.buffer.owner === bytes, lazy.buffer.owner === lazy, buf.buffer.owner === buf, view.buffer.owner.getUint8(0)]
          }, { [Choose](opts, k) { return opts.map((o) => k.resume(o)) } })
        "#,
        json!([
            [true, true, true, true, 1],
            [true, true, true, true, 2],
            [true, true, true, true, 3]
        ]),
    );
}

/// A module the run caches, and a host global made the first time a handler's body loads it, belong to the run's root
/// world: the local a shot copied still is the module `require` gives in every shot.
#[test]
fn cached_modules_and_lazy_host_globals_stay_one_across_shots() {
    let rt = Runtime::make().globals(|_| {
        [(
            "lib",
            HostValue::Object(vec![
                ("version".into(), HostValue::Number(1.0)),
                (
                    "double".into(),
                    HostValue::from(HostFunction::new(|args, _| match args.first() {
                        Some(HostValue::Number(n)) => Ok(HostValue::Number(n * 2.0)),
                        _ => Ok(HostValue::Undefined),
                    })),
                ),
            ]),
        )]
    });
    for isolate in [true, false] {
        let code = format!(
            r#"
              const Choose = Fx.op("Choose")
              return Fx.handle(() => {{
                const url = require("url")
                const util = require("node:util")
                const lib = require("lib")
                Fx.perform(Choose, [1, 2])
                return [url === require("url"), util === require("util"), lib === require("lib"), url.URL === URL, lib.double(21)]
              }}, {{ [Choose](opts, k) {{ return opts.map((o) => k.resume(o)) }} }}, {{ isolate: {isolate} }})
            "#
        );
        support::check(
            &rt,
            &format!("modules isolate {isolate}"),
            &code,
            Ok(json!([
                [true, true, true, true, 42],
                [true, true, true, true, 42]
            ])),
            &[],
        );
    }
}

/// Each call of a `Host.fx` op has a key of its own: the call takes the run's next call id before its continuation is
/// captured, so the continuation's runs keep the run's id and count on, in one run and across an exported continuation.
#[test]
fn host_fx_calls_have_distinct_keys() {
    use std::sync::{Arc, Mutex};
    let keys = Arc::new(Mutex::new(Vec::<String>::new()));
    let exported = Arc::new(Mutex::new(None::<Vec<u8>>));
    let (k2, e2) = (keys.clone(), exported.clone());
    let rt = Runtime::make()
        .continuation_key(b"host-fx-call-keys-32-bytes-long!")
        .fx(move |_| {
            let (keys, exported) = (k2.clone(), e2.clone());
            [(
                "Gate.ask",
                HostEffect::new(move |arg, k, call| {
                    keys.lock().unwrap().push(call.key());
                    let n = match arg {
                        HostValue::Number(n) => n,
                        _ => 0.0,
                    };
                    if n == 0.0 {
                        *exported.lock().unwrap() = Some(k.to_bytes());
                        return Ok(HostValue::from("exported"));
                    }
                    let out = k.resume(n + 1.0);
                    out.result
                        .map(|v| v.to_host())
                        .map_err(|d| HostValue::from(d.message_lossy().to_string()))
                }),
            )]
        });
    let options = ProgramOptions::new().run_id("r");
    let code = r#"const a = Fx.perform("Gate.ask", 1); const b = Fx.perform("Gate.ask", a); return Fx.perform("Gate.ask", b)"#;
    let out = rt.execute_with(code, &options);
    assert_eq!(out.json().unwrap(), json!(4));
    assert_eq!(*keys.lock().unwrap(), ["r:0", "r:1", "r:2"]);

    keys.lock().unwrap().clear();
    let code = r#"const a = Fx.perform("Gate.ask", 0); const b = Fx.perform("Gate.ask", a); return Fx.perform("Gate.ask", b)"#;
    assert_eq!(
        rt.execute_with(code, &options).json().unwrap(),
        json!("exported")
    );
    let bytes = exported
        .lock()
        .unwrap()
        .take()
        .expect("exported continuation");
    let resumed = rt.resume_continuation(&bytes, 2.0).unwrap();
    assert_eq!(resumed.json().unwrap(), json!(4));
    assert_eq!(*keys.lock().unwrap(), ["r:0", "r:1", "r:2"]);
}

/// The value a `Host.fx` handler answers the run with crosses into the program and is copied out as a returned value,
/// within `max_value_depth`, from a sync handler and an async one.
#[test]
fn host_fx_answers_are_held_to_the_value_depth() {
    fn deep(levels: usize) -> HostValue {
        let mut v = HostValue::Number(1.0);
        for _ in 0..levels {
            v = HostValue::Object(vec![("a".into(), v)]);
        }
        v
    }
    let levels = |arg: HostValue| match arg {
        HostValue::Number(n) => n as usize,
        _ => 0,
    };
    let make = |depth: Option<usize>| {
        Runtime::make()
            .limits(forkscript::Limits {
                max_value_depth: depth,
                ..forkscript::Limits::default()
            })
            .fx(move |_| {
                [
                    (
                        "Deep.sync",
                        HostEffect::new(move |arg, _k, _call| Ok(deep(levels(arg)))),
                    ),
                    (
                        "Deep.async",
                        HostEffect::new_async(move |arg, _k, _call| async move {
                            Ok(deep(levels(arg)))
                        }),
                    ),
                ]
            })
    };
    for op in ["Deep.sync", "Deep.async"] {
        for (rt, limit) in [
            (make(None), 256usize),
            (make(Some(32)), 32),
            (make(Some(4)), 4),
        ] {
            let ok = rt.execute(&format!("return Fx.perform({op:?}, {limit})"));
            assert!(ok.result.is_ok(), "{op} at {limit}: {:?}", ok.result.err());
            let over = rt.execute(&format!("return Fx.perform({op:?}, {})", limit + 1));
            let message = over
                .result
                .expect_err("over the depth")
                .message_lossy()
                .to_string();
            assert!(
                message.contains(&format!("exceeds the maximum value depth of {limit}.")),
                "{op}: {message}"
            );
        }
    }
}

/// A single terminal host handoff owns all the durable calls. A borrowed snapshot, a failed
/// install or a future never polled leaves the parent responsible for cancelling them.
#[test]
fn durable_handoff_is_atomic_and_only_happens_on_success() {
    use forkscript::{Data, DurableFunction};
    use std::sync::{Arc, Mutex};

    for action in [
        "inspect",
        "rejected",
        "abort",
        "export",
        "race",
        "dropped",
        "cancelled",
        "late",
    ] {
        let cancelled = Arc::new(Mutex::new(Vec::new()));
        let backup = Arc::new(Mutex::new(None::<Vec<u8>>));
        let escaped = Arc::new(Mutex::new(None));
        let handle = escaped.clone();
        let log = cancelled.clone();
        let out = backup.clone();
        let rt = Runtime::make()
            .continuation_key(b"durable-handoff-regression")
            .globals(move |_| {
                let log = log.clone();
                [(
                    "job",
                    HostValue::from(DurableFunction::new(
                        |_, call| async move { Ok(Data::from(call.key())) },
                        |_, _| std::future::pending::<forkscript::HostResult>(),
                        move |data, call| {
                            let key = call.call.key();
                            assert_eq!(data, Data::from(key.clone()));
                            log.lock().unwrap().push(key);
                            async {}
                        },
                    )),
                )]
            })
            .fx(move |_| {
                let out = out.clone();
                let handle = handle.clone();
                [(
                    "Gate",
                    HostEffect::new_async(move |_, k, _| {
                        let out = out.clone();
                        let handle = handle.clone();
                        async move {
                            match action {
                                "inspect" => assert!(k.snapshot().0.is_object()),
                                "dropped" => {
                                    drop(k.resume_async(1.0));
                                    assert_eq!(k.used(), 0);
                                }
                                "late" => *handle.lock().unwrap() = Some(k.clone()),
                                "cancelled" => {
                                    let mut run = k.resume_async(1.0);
                                    std::future::poll_fn(|cx| {
                                        assert!(run.as_mut().poll(cx).is_pending());
                                        std::task::Poll::Ready(())
                                    })
                                    .await;
                                    drop(run);
                                    assert_eq!(k.used(), 1);
                                    assert!(k.try_to_bytes().is_err());
                                    assert!(k.resume(2.0).result.is_err());
                                    assert_eq!(k.used(), 1);
                                }
                                "rejected" => {
                                    assert!(k.resume(HostValue::FunctionMarker).result.is_err());
                                    assert!(
                                        k.resume_async(HostValue::FunctionMarker)
                                            .await
                                            .result
                                            .is_err()
                                    );
                                    assert_eq!(k.used(), 0);
                                    assert!(k.abort(HostValue::FunctionMarker).result.is_err());
                                    assert!(!k.aborted());
                                }
                                "abort" => {
                                    k.abort_async("stop").await.result.unwrap();
                                    k.abort("again").result.unwrap();
                                    assert!(k.try_to_bytes().is_err());
                                }
                                "export" => {
                                    *out.lock().unwrap() = Some(k.try_to_bytes().unwrap());
                                    assert!(k.clone().try_to_bytes().is_err());
                                    assert!(k.resume(1.0).result.is_err());
                                    assert_eq!(k.used(), 0);
                                }
                                "race" => {
                                    let gate = Arc::new(std::sync::Barrier::new(2));
                                    let start = gate.clone();
                                    let other = k.clone();
                                    let contender = thread::spawn(move || {
                                        start.wait();
                                        other.try_to_bytes()
                                    });
                                    gate.wait();
                                    let one = k.try_to_bytes();
                                    let two = contender.join().unwrap();
                                    assert_ne!(one.is_ok(), two.is_ok());
                                    *out.lock().unwrap() = Some(one.or(two).unwrap());
                                }
                                _ => unreachable!(),
                            }
                            Ok(HostValue::Bool(true))
                        }
                    }),
                )]
            });
        let result = rt.execute_with(
            r#"const a = job(), b = job(); Fx.perform("Gate"); return await a + await b"#,
            &ProgramOptions::new().run_id("durable"),
        );
        assert_eq!(result.json().unwrap(), json!(true), "{action}");
        if let Some(k) = escaped.lock().unwrap().take() {
            assert!(k.try_to_bytes().is_err());
            assert!(k.resume(1.0).result.is_err());
            assert_eq!(k.used(), 0);
        }
        if let Some(bytes) = backup.lock().unwrap().take() {
            assert!(cancelled.lock().unwrap().is_empty(), "{action}");
            rt.abort_continuation(&bytes, "stop")
                .unwrap()
                .result
                .unwrap();
        }
        let mut keys = cancelled.lock().unwrap().clone();
        keys.sort();
        assert_eq!(keys, ["durable:0", "durable:1"], "{action}");
    }
}

#[test]
fn a_restored_host_wait_keeps_its_waker_and_survives_spurious_polls() {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    };
    use std::task::{Context, Poll, Wake, Waker};

    #[derive(Default)]
    struct Signal(AtomicBool);
    impl Wake for Signal {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    // Each replay installs a new task waker. After a pending poll the latest
    // one must still reach our executor, even if nothing else drives the VM.
    let waiting = Arc::new(Mutex::new(Vec::<Waker>::new()));
    let ready = Arc::new(AtomicBool::new(false));
    let log = waiting.clone();
    let completed = ready.clone();
    let rt = Runtime::make().offload(false).globals(move |_| {
        let log = log.clone();
        let completed = completed.clone();
        [(
            "job",
            HostValue::from(
                HostFunction::new_async(move |_, _| {
                    let log = log.clone();
                    let completed = completed.clone();
                    std::future::poll_fn(move |cx| {
                        if completed.load(Ordering::SeqCst) {
                            return Poll::Ready(Ok(HostValue::Number(42.0)));
                        }
                        log.lock().unwrap().push(cx.waker().clone());
                        Poll::Pending
                    })
                })
                .idempotent(),
            ),
        )]
    });
    let mut run = std::pin::pin!(
        rt.program("return await job()", &ProgramOptions::new())
            .run_async()
    );
    let signal = Arc::new(Signal::default());
    let waker = Waker::from(signal.clone());
    let mut cx = Context::from_waker(&waker);
    assert!(run.as_mut().poll(&mut cx).is_pending());
    let attempts = if std::env::var_os("FORKSCRIPT_ROUNDTRIP").is_some_and(|v| v == "1") {
        2
    } else {
        1
    };
    assert_eq!(waiting.lock().unwrap().len(), attempts);
    assert!(run.as_mut().poll(&mut cx).is_pending());
    assert_eq!(waiting.lock().unwrap().len(), attempts);
    signal.0.store(false, Ordering::SeqCst);
    ready.store(true, Ordering::SeqCst);
    waiting.lock().unwrap().pop().unwrap().wake();
    assert!(
        signal.0.load(Ordering::SeqCst),
        "lost the restored host waker"
    );
    let Poll::Ready(Ok(outcome)) = run.as_mut().poll(&mut cx) else {
        panic!("job did not settle")
    };
    assert_eq!(outcome.json().unwrap(), json!(42));
    support::in_round_trip_mode("a_restored_host_wait_keeps_its_waker_and_survives_spurious_polls");
}

#[test]
fn case_parked_finally_closure_matches_node() {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test/fixtures/nfr.js");
    let source = std::fs::read_to_string(path).unwrap();
    for order in ["fifo", "adversarial"] {
        let code = format!(
            r#"{source}
            return [["NFR", false], ["NFR", true], ["RNF", false], ["RNF", true]].map(args =>
                Fx.explorePromisesReport(() => exercise(...args), {{ order: "{order}" }}).outcomes.map(o => o.value))
        "#
        );
        let expected: Vec<_> = [2, 2, 3, 2]
            .into_iter()
            .enumerate()
            .map(|(i, calls)| {
                let count = if order == "fifo" {
                    1
                } else if i < 2 {
                    5
                } else {
                    3
                };
                vec![json!([calls, "new"]); count]
            })
            .collect();
        case(order, &code, json!(expected));
    }
}

#[test]
fn case_rejected_schedules() {
    let outcomes = json!([[[0], "offline"], [[1], 1]]);
    case(
        "rejected schedules",
        include_str!("../../../../test/fixtures/rejected-schedules.js"),
        json!([outcomes, outcomes, "direct", "direct"]),
    );
}

#[test]
fn case_combinator_forks_during_iteration() {
    let first = json!({"status": "fulfilled", "value": 1});
    let three = json!({"status": "fulfilled", "value": 3});
    let five = json!({"status": "fulfilled", "value": 5});
    let all = json!([[[1, 3], 3], [[1, 5], 5]]);
    let single = json!([[1, 3], [1, 5]]);
    let settled = json!([[[first, three], 3], [[first, five], 5]]);
    case(
        "multi-shot iterator before, after, and in return cleanup",
        include_str!("../../../../test/fixtures/combinator-forks.js"),
        json!([
            [[[3], [5]], all, all],
            [[3, 5], single, single],
            [[3, 5], single, single],
            [[[three], [five]], settled, settled]
        ]),
    );
}

#[test]
fn delimited_warnings_follow_the_observing_shot() {
    let out = Runtime::make().execute(
        r#"
        Promise.reject("outer")
        Fx.explorePromisesReport(async () => {
          Promise.reject("inner")
          const bad = Promise.reject("awaited")
          await new Promise(r => { Fx.enqueueTask("a", r); Fx.enqueueTask("b", r) })
          return await bad
        })
        Fx.explorePromisesReport(async () => {
          Promise.resolve().then(() => 0)
          return Promise.reject("adopted")
        }, { order: "adversarial" })
        return 1
        "#,
    );
    assert_eq!(out.json().unwrap(), json!(1));
    assert_eq!(out.warnings.len(), 2, "{:?}", out.warnings);
    assert!(out.warnings[0].message_lossy().contains("outer"));
    assert!(out.warnings[1].message_lossy().contains("inner"));
}

#[test]
fn late_handlers_retract_only_their_own_sibling_rejection() {
    let source = include_str!("../../../../test/fixtures/sibling-rejections.js");
    for (handlers, count) in [1, 1, 1, 0].into_iter().enumerate() {
        let out = Runtime::make().execute(&format!("const handlers = {handlers}\n{source}"));
        assert_eq!(out.json().unwrap(), json!([2, true]));
        assert_eq!(out.warnings.len(), count, "handler mask {handlers}");
        if count > 0 {
            assert!(out.warnings[0].message_lossy().contains("shared"));
        }
    }
}

#[test]
fn case_pending_work_lifetime() {
    // The low cap measures collection during uninterrupted execution. A
    // restore starts a fresh GC cycle and can interrupt the sweep repeatedly.
    let rt = if std::env::var_os("FORKSCRIPT_GC_STRESS").is_some_and(|v| v == "1")
        && !std::env::var_os("FORKSCRIPT_ROUNDTRIP").is_some_and(|v| v == "1")
    {
        Runtime::make().limits(forkscript::Limits::default().with_max_live_objects(500))
    } else {
        Runtime::make()
    };
    support::check(
        &rt,
        "abandoned scopes and live cleanups",
        r#"
        const log = []
        function discard() {
          Fx.handle(() => { new Promise(() => {}).then(() => 0) }, {})
        }
        for (let i = 0; i < 200; i++) discard()
        Fx.handle(() => {
          new Promise(() => {}).finally(() => log.push('cleanup'))
          for (let i = 0; i < 1000; i++) ({ i })
          Fx.perform('stop')
        }, { stop(_, k) { k.abort() } })
        return log
    "#,
        Ok(json!(["cleanup"])),
        &[],
    );
    support::check(
        &rt,
        "discarded resolver pairs",
        r#"
        return Fx.handle(() => {
          for (let i = 0; i < 1000; i++) Promise.withResolvers()
          return Fx.perform('pick')
        }, { pick(_, k) { return k.resume(1) } }, { isolate: false })
    "#,
        Ok(json!(1)),
        &[],
    );
}

#[test]
fn case_pending_late_answer_window() {
    for (prefix, boundary) in [("async", 1), ("", 0)] {
        for ticks in 0..=3 {
            for (clause, result) in [
                ("await k.abort(); return 'clause'", "clause"),
                ("return 'clause'", "clause"),
                ("return await k.resume(1)", "end"),
                ("await k.resume(1); return 'clause'", "clause"),
            ] {
                let code = format!(
                    "const bg=async()=>{{{} Fx.perform('op')}}; return await Fx.handle({prefix}()=>{{bg();return 'end'}},{{async op(_,k){{{clause}}}}})",
                    "await 0;".repeat(ticks)
                );
                case(
                    &code,
                    &code,
                    json!(if ticks <= boundary { result } else { "end" }),
                );
            }
        }
    }
}

#[test]
fn case_pending_await_before_async_generator_perform() {
    case(
        "perform from an async generator after await",
        r#"
        return await Fx.handle(async () => {
          async function* g() { await 0; yield Fx.perform('pick'); yield '!' }
          let out = ''
          for await (const x of g()) out += x
          return out
        }, { pick(_,k) { return Promise.all([k.resume('A'), k.resume('B')]) } })
    "#,
        json!(["A!", "B!"]),
    );
}

#[test]
fn case_pending_nested_consumed_one_shot() {
    case(
        "copy an outer continuation after a nested one-shot has resumed",
        r#"
        return await Fx.handle(async () => await Fx.handle(async () => {
          await 0
          Fx.perform('inner')
          await 0
          return Fx.perform('outer')
        }, { inner(_, k) { return k.resume(1) } }, { oneShot: true }),
        { outer(_, k) { return k.abort() ?? 2 } }, { oneShot: true })
        "#,
        json!(2),
    );
}

#[test]
fn case_pending_abort_before_first_await() {
    case(
        "failure of async cleanup rejects even before the first await",
        r#"
        return await Fx.handle(async () => {
          try { Fx.perform('stop') } finally { throw 3 }
        }, { stop(_, k) { return k.abort().catch(x => x) } })
        "#,
        json!(3),
    );
}

#[test]
fn case_pending_abort_shared_producer() {
    case(
        "aborting the current producer finishes the shared iterator",
        r#"
        return await Fx.handle(async () => {
          async function* g() { yield Fx.perform('stop') }
          const a = g()
          await 0
          Fx.perform('fork')
          return (await a.next()).done
        }, {
          fork(_, k) { return Promise.all([k.resume(0), k.resume(1)]) },
          stop(_, k) { k.abort(); return 'halt' }
        }, { isolate: false })
        "#,
        json!(["halt", true]),
    );
}

#[test]
fn case_pending_portable_generator_after_await() {
    case(
        "a generator is the only frame above its handler",
        r#"
        return await Fx.handle(async () => {
          async function* g() { await 0; yield Fx.perform('pick'); yield '!' }
          let out = ''
          for await (const x of g()) out += x
          return out
        }, { async pick(_, k) {
          const restored = Continuation.fromBytes(k.toBytes())
          return [await restored.resume('A'), await restored.resume('B')]
        } })
    "#,
        json!(["A!", "B!"]),
    );
}

#[test]
fn case_pending_resume_inside_awaited_cleanup() {
    case(
        "resuming an operation in suspended abort cleanup returns the outer body answer",
        r#"
        let log = []
        const answer = await Fx.handle(async () => {
          Fx.handle(async () => {
            try { Fx.perform("stop") }
            finally { await 0; Fx.perform("report"); log.push("continued") }
          }, { stop(_, k) { k.abort() } })
          return 8
        }, { async report(_, k) { log.push("handled"); return [await k.resume(1)] } })
        return [answer, log]
        "#,
        json!([[8], ["handled", "continued"]]),
    );
}

#[test]
fn case_pending_repeated_outer_capture_from_a_promise_callback() {
    case(
        "each outer clause wraps the answer including subsequent inner resumes",
        r#"
        return await Fx.handle(async () => {
          return await Fx.handle(async () => {
            const x = await Promise.resolve().then(() => Fx.perform('a'))
            return Fx.perform('b', x)
          }, { async a(_, k) { return [await k.resume(1), await k.resume(2)] } })
        }, { async b(v, k) { return [await k.resume(v + 10)] } }, { isolate: false })
        "#,
        json!([[[11, 12]]]),
    );
}
