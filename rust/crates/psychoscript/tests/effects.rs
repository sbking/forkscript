//! Algebraic effects: `Effect.op`/`named`/`perform`/`handle`/`shallow`/`shared` and continuations, checked against the
//! semantics of the TypeScript implementation (its `algebraic-effects` and audit-regression suites) plus the cases only
//! the Rust VM has: the write-barrier trail that keeps capture-time isolation without copying at capture, copying
//! every built-in kind per shot, and refusing to capture across a native call. Every case runs blocking and as a
//! future; `effect_cases_in_round_trip_mode` and `effect_cases_under_gc_stress` run them all again in a child process
//! with the run saved and restored at every stop, and with the collector running all the time.

mod support;

use std::process::Command;
use std::thread;
use std::time::Duration;

use psychoscript::{HostFunction, HostValue, ProgramOptions, RunOutcome, Runtime};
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
        "const Choose = Effect.op(\"Choose\")\n{}",
        body.replace("CHOOSE_ALL", CHOOSE_ALL)
    )
}

#[test]
fn case_abort_tail_resumption_wrapping_and_return_clause() {
    case(
        "abort",
        r#"
          const Ask = Effect.op("Ask")
          const Abort = Effect.op("Abort")
          const Log = Effect.op("Log")
          const aborted = Effect.handle(() => {
            const x = 1 + Effect.perform(Abort, "boom")
            return x + 999
          }, {
            [Abort](msg, _k) { return "stopped:" + msg },
          })
          const wrapped = Effect.handle(() => {
            Effect.perform(Log, "a")
            const n = Effect.perform(Ask, 20)
            Effect.perform(Log, "b")
            return n + 2
          }, {
            return(v) { return { result: v, logs: [] } },
            [Ask](x, k) { return k.resume(x * 2) },
            [Log](msg, k) {
              const out = k.resume(undefined)
              return { result: out.result, logs: [msg, ...out.logs] }
            },
          })
          const called = Effect.handle(() => Effect.perform(Ask, 4) + 1, { [Ask](x, k) { return k(x * 10) } })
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
          const Fetch = Effect.op("Fetch")
          const events = []
          const res = Effect.handle(() => {
            try {
              events.push("before")
              const data = Effect.perform(Fetch, "/secret")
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
          const viaClause = Effect.handle(() => Effect.perform(Fetch, "/x"), {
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
          const A = Effect.named("A")
          const L = Effect.op("L")
          const viaWildcard = Effect.handle(() => Effect.perform("A", 1) + Effect.perform(A, 2), {
            "*"(v, k, op) { return k.resume(v * 10) },
          })
          const wildcardOp = Effect.handle(() => Effect.perform("Other", 1), {
            [Effect.wildcard](v, k, op) { return op },
          })
          // A lexical op never falls to the wildcard.
          const lexical = Effect.handle(() => {
            try { return Effect.perform(L, 1) } catch (e) { return e.name + ":" + e.message }
          }, { "*"(v, k) { return k.resume(0) } })
          const thrown = Effect.handle(() => { throw new Error("bad") }, {
            throw(e) { return "handled:" + e.message },
          })
          const rethrown = (() => {
            try { Effect.handle(() => { throw 7 }, { return(v) { return v } }); return "no" } catch (e) { return e }
          })()
          const fromMap = Effect.handle(() => Effect.perform(L, 3) + Effect.perform("s", 4), new Map([
            [L, (v, k) => k.resume(v * 2)],
            ["s", (v, k) => k.resume(v * 3)],
          ]))
          const bad = []
          for (const f of [
            () => Effect.handle(1, {}),
            () => Effect.handle(() => 1, 2),
            () => Effect.handle(() => 1, { x: 1 }),
            () => Effect.perform(3),
            () => Effect.op(""),
          ]) {
            try { f(); bad.push("ok") } catch (e) { bad.push(e.name) }
          }
          const unhandled = (() => {
            try { Effect.perform("Nobody", 1) } catch (e) { return [e.name, e.message, e.effect, e instanceof Error] }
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
              const mapped = Effect.handle(() => [10, 20].map((x) => x + Effect.perform(Choose, [1, 2])), { CHOOSE_ALL })
              const reduced = Effect.handle(
                () => [1, 2].reduce((acc, x) => acc + x * Effect.perform(Choose, [1, 10]), 0),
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
              const branchCounter = Effect.shared(0)
              const branches = Effect.handle(() => {
                let sum = 0
                const path = []
                const seen = new Map()
                const a = Effect.perform(Choose, [1, 2])
                sum += a
                path.push(a)
                seen.set("a", a)
                outerTrace.push("a:" + a)
                const b = Effect.perform(Choose, [10, 20])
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
              const hits = Effect.shared(0)
              const out = Effect.handle(() => {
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
                const c = Effect.perform(Choose, [1, 2, 3])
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
          const Branch = Effect.op("Branch")
          return Effect.handle(() => {
            const u = new URL("https://effscript.dev/path?a=1")
            const h = new Headers({ "x-tag": "base" })
            const b = Buffer.from("hello")
            const td = new TextDecoder()
            const side = Effect.perform(Branch, null)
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
            { "side": "left", "url": "https://effscript.dev/path?a=LEFT", "hdr": "LEFT", "buf": "Xello" },
            { "side": "right", "url": "https://effscript.dev/path?a=RIGHT", "hdr": "RIGHT", "buf": "Yello" },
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
              const r = Effect.handle(() => {
                let x = 1
                const box = { n: 1, list: [1] }
                const m = new Map([["n", 1]])
                const bytes = new Uint8Array([1])
                leak = { box, m, bytes }
                setX = (v) => { x = v }
                peek = () => x
                const v = Effect.perform(Choose, null)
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
          const Outer = Effect.op("Outer")
          const Inner = Effect.op("Inner")
          const Ping = Effect.op("Ping")
          const nested = Effect.handle(() => {
            return Effect.handle(() => {
              const a = Effect.perform(Inner, 5)
              const b = Effect.perform(Outer, 10)
              return a + b
            }, {
              [Inner](x, k) {
                const boost = Effect.perform(Outer, x)
                return k.resume(boost + 1)
              },
            })
          }, {
            [Outer](x, k) { return k.resume(x * 10) },
          })
          const shallowRes = Effect.handle(() => {
            return Effect.shallow(() => {
              const p1 = Effect.perform(Ping, "first")
              const p2 = Effect.perform(Ping, "second")
              return [p1, p2]
            }, {
              [Ping](arg, k) { return k.resume("inner:" + arg) },
            })
          }, {
            [Ping](arg, k) { return k.resume("outer:" + arg) },
          })
          // resumeShallow reinstalls no handler: the next Ping goes to the outer one.
          const resumedShallow = Effect.handle(() => {
            return Effect.handle(() => [Effect.perform(Ping, 1), Effect.perform(Ping, 2)], {
              [Ping](arg, k) { return k.resumeShallow("inner:" + arg) },
            })
          }, {
            [Ping](arg, k) { return k.resume("outer:" + arg) },
          })
          // Outer then inner multi-shot: each inner shot starts from the same count.
          const pair = Effect.handle(() => {
            return Effect.handle(() => {
              let count = 0
              Effect.perform(Outer, null)
              Effect.perform(Inner, null)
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
          const Once = Effect.op("Once")
          let first
          try {
            Effect.handle(() => Effect.perform(Once, 1), {
              [Once](v, k) { k.resume(v); k.resume(v + 1) },
            }, { oneShot: true })
            first = "should-have-thrown"
          } catch (e) {
            first = e.name + ":" + e.message.includes("one-shot")
          }
          const cloned = Effect.handle(() => Effect.perform(Once, 1), {
            [Once](v, k) { try { k.clone(); return "cloned" } catch (e) { return e.name + ":" + e.message } },
          }, { oneShot: true })
          // In place: the body keeps its own objects, the handler sees what the body did.
          let seen
          const inPlace = Effect.handle(() => {
            const a = [1]
            seen = a
            a.push(Effect.perform(Once, 2))
            return a
          }, { [Once](v, k) { const r = k.resume(v); return [r === seen, r, k.used, k.oneShot] } }, { oneShot: true })
          const forked = Effect.handle(() => {
            const a = []
            a.push(Effect.perform(Once, 0))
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
              return Effect.handle(() => {
                const arr = []
                let shared = 0
                const bump = () => ++shared
                let local = 0
                const c = Effect.perform(Choose, [1, 2])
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
          const Yield = Effect.op("Yield")
          const Fork = Effect.op("Fork")
          function runScheduler(main) {
            const queue = []
            const log = []
            function spawn(thunk) {
              Effect.handle(thunk, {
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
            Effect.perform(Fork, () => {
              Effect.perform(Yield, "B1")
              Effect.perform(Yield, "B2")
            })
            Effect.perform(Yield, "A1")
            Effect.perform(Yield, "A2")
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
          const SecretA = Effect.op("Secret")
          const SecretB = Effect.op("Secret")
          const capabilityCheck = Effect.handle(() => {
            return Effect.handle(() => Effect.perform(SecretA, "ok"), {
              [SecretB](_v, _k) { return "FORGED!" },
            })
          }, {
            [SecretA](v, k) { return k.resume("legit:" + v) },
          })
          const FSWrite = Effect.named("FS.write")
          const FSRead = Effect.named("FS.read")
          const LLM = Effect.named("LLM.call")
          function untrustedSubAgent() {
            Effect.perform(FSWrite, { path: "notes.txt", data: "draft-1" })
            const r1 = Effect.perform(LLM, "step 1")
            Effect.perform(FSWrite, { path: "notes.txt", data: r1 })
            const r2 = Effect.perform(LLM, "step 2")
            const r3 = Effect.perform(LLM, "step 3 - exceeds budget!")
            Effect.perform(FSWrite, { path: "notes.txt", data: r3 })
            return r2 + r3
          }
          const overlay = new Map()
          const audit = []
          let llmCalls = 0
          const outcome = Effect.handle(untrustedSubAgent, {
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
          const Secret = Effect.op("Secret")
          const leakedKey = Secret.key
          const leakedStr = String(Secret)
          const forgedKeyErr = Effect.handle(() => {
            try { return Effect.perform(leakedKey, "forged") } catch (e) { return e.name + ":" + e.message }
          }, { [Secret]() { return "BREACH" } })
          const forgedStrErr = Effect.handle(() => {
            try { return Effect.perform(leakedStr, "forged") } catch (e) { return e.name + ":" + e.message }
          }, { [Secret]() { return "BREACH" } })
          const legitimate = Effect.handle(() => Effect.perform(Secret, "real"), {
            [Secret](v, k) { return k.resume("ok:" + v) },
          })
          const printed = [String(Secret), Secret.toString(), `${Secret}`, Secret.valueOf()]
          const reserved = (() => {
            try {
              Effect.named("\0eff-cap:00000000-0000-0000-0000-000000000000")
              return "UNEXPECTED_OK"
            } catch (e) {
              return e.message
            }
          })()
          const keys = Object.keys({ [Secret]: 1 }).map((k) => k.startsWith("\0eff-cap:"))
          const Named = Effect.named("Shared.name")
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
              const Yield = Effect.op("Yield")
              const allInterleavings = Effect.handle(() => {
                const state = { balance: 100 }
                function steppable(fn) {
                  return Effect.handle(() => ({ done: true, value: fn() }), {
                    [Yield](tag, k) { return { done: false, tag, k } },
                  })
                }
                const t1 = steppable(() => {
                  Effect.perform(Yield, "T1:start")
                  const cur = state.balance
                  Effect.perform(Yield, "T1:write")
                  state.balance = cur + 10
                })
                const t2 = steppable(() => {
                  Effect.perform(Yield, "T2:start")
                  const cur = state.balance
                  Effect.perform(Yield, "T2:write")
                  state.balance = cur + 25
                })
                const active = [t1, t2]
                const order = []
                while (active.some((t) => !t.done)) {
                  const ready = []
                  for (let i = 0; i < active.length; i++) if (!active[i].done) ready.push(i)
                  const idx = Effect.perform(Choose, ready)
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
          const Propose = Effect.op("Propose")
          const Evaluate = Effect.op("Evaluate")
          const evals = Effect.shared(0)
          function agent() {
            const steps = []
            const approach = Effect.perform(Propose, { stage: "plan", options: ["brute", "dp"] })
            steps.push(approach)
            const impl = Effect.perform(Propose, {
              stage: "code",
              options: approach === "dp" ? ["memo", "tabulate"] : ["naive"],
            })
            steps.push(impl)
            const score = Effect.perform(Evaluate, steps)
            return { steps, score }
          }
          const explored = Effect.handle(agent, {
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
          const Get = Effect.op("Get")
          const Put = Effect.op("Put")
          function runState(init, body, buggy = false) {
            let s = init
            return Effect.handle(body, {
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
            const getGet = JSON.stringify(runner(5, () => [Effect.perform(Get), Effect.perform(Get)])) ===
                           JSON.stringify(runner(5, () => { const x = Effect.perform(Get); return [x, x] }))
            const putGet = runner(0, () => { Effect.perform(Put, 42); return Effect.perform(Get) }) === 42
            const putPut = runner(0, () => { Effect.perform(Put, 1); Effect.perform(Put, 9); return Effect.perform(Get) }) ===
                           runner(0, () => { Effect.perform(Put, 9); return Effect.perform(Get) })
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
          const Ask = Effect.op("Ask")
          const value = await Effect.handle(async () => {
            const a = Effect.perform(Ask, 1)
            return a + 1
          }, {
            return(v) { return v * 10 },
            [Ask](v, k) { return k.resume(v + 1) },
          })
          const failed = await Effect.handle(async () => { throw "no" }, {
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
          const Op = Effect.op("Op")
          const attempt = (f) => Effect.handle(() => {
            try { return "ok:" + f() } catch (e) { return e.name + ":" + e.message.includes("native call boundary") }
          }, { [Op](v, k) { return k.resume(v) } })
          const results = {
            json: attempt(() => JSON.stringify({ toJSON() { return Effect.perform(Op, 1) } })),
            sort: attempt(() => [3, 1, 2].sort((a, b) => { Effect.perform(Op, 0); return a - b }).join()),
            reviver: attempt(() => JSON.parse("[1]", (k, v) => (k === "0" ? Effect.perform(Op, v) : v))[0]),
            replacer: attempt(() => JSON.stringify({ a: 1 }, (k, v) => (k === "a" ? Effect.perform(Op, v) : v))),
            assign: attempt(() => Object.assign({}, { get x() { return Effect.perform(Op, 3) } }).x),
            entries: attempt(() => Object.entries({ get y() { return Effect.perform(Op, 6) } })[0][1]),
            from: attempt(() => Array.from({
              [Symbol.iterator]() {
                let i = 0
                return { next() { return i++ < 1 ? { value: Effect.perform(Op, 4), done: false } : { done: true } } }
              },
            }).join()),
            valueOf: attempt(() => 1 + { valueOf() { return Effect.perform(Op, 5) } }),
            toString: attempt(() => `${{ toString() { return Effect.perform(Op, "t") } }}`),
            key: attempt(() => ({ a: 7 })[{ toString() { return Effect.perform(Op, "a") } }]),
            spread: attempt(() => ({ ...{ get z() { return Effect.perform(Op, 8) } } }).z),
          }
          // Wherever the VM runs the call on its own frames, the effect is handled as usual.
          const plain = Effect.handle(() => {
            const o = { get x() { return Effect.perform(Op, 2) } }
            return o.x + [1, 2].map((v) => v * Effect.perform(Op, 10)).reduce((a, b) => a + b)
          }, { [Op](v, k) { return k.resume(v) } })
          const after = Effect.handle(() => Effect.perform(Op, "still works"), { [Op](v, k) { return k.resume(v) } })
          // Resuming is different: the continuation's frames go on top of the conversion's, run there and return to
          // it, so a continuation can be resumed (or be the method) inside one.
          const parked = Effect.handle(() => Effect.perform(Op, 0) + 1, { [Op](v, k) { return k } })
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
                const r = Effect.handle(() => {
                  const o = { i }
                  const xs = [i]
                  const c = Effect.perform(Choose, [1, 2])
                  xs.push(c)
                  for (let j = 0; j < 20; j++) [j, { j }]
                  return o.i + xs[1]
                }, { CHOOSE_ALL })
                total += r[0] + r[1]
              }
              const Park = Effect.op("Park")
              const parked = []
              for (let i = 0; i < 50; i++) {
                Effect.handle(() => {
                  const box = { i, trail: [i] }
                  const v = Effect.perform(Park, box)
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

/// The whole run is saved while it waits on the host, holding continuations (one with an armed trail) in variables,
/// and restored in another runtime, which resumes them.
#[test]
fn a_suspended_run_resumes_its_continuations() {
    let code = r#"
      const Ask = Effect.op("Ask")
      let leak, leak2
      const savedK = Effect.handle(() => {
        const box = { n: 1 }
        const box2 = { n: 2 }
        leak = box
        leak2 = box2
        const a = Effect.perform(Ask, "q1")
        return a * 100 + box.n * 10 + box2.n
      }, {
        [Ask](_q, k) { return k },
      })
      leak.n = 5
      const hostVal = await wait()
      leak2.n = 9
      return [savedK.resume(hostVal), savedK.resume(hostVal + 1), leak.n, leak2.n]
    "#;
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
    let bytes = psychoscript::to_bytes(&state);
    let resumed = Runtime::make().globals(|_| {
        [(
            "wait",
            HostValue::from(
                HostFunction::new_async(|_, _| async { Ok(HostValue::Number(7.0)) }).idempotent(),
            ),
        )]
    });
    let outcome = resumed.resume_bytes(&bytes).unwrap().run().unwrap();
    assert_eq!(outcome.json().unwrap(), json!([712, 812, 5, 9]));
}

/// Runs every `case_` test of this binary again in a child process with `var=1` set.
fn cases_again_with(var: &str) {
    if std::env::var_os(var).is_some_and(|v| v == "1") {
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
    cases_again_with("PSYCHOSCRIPT_ROUNDTRIP");
}

#[test]
fn a_suspended_run_resumes_its_continuations_in_round_trip_mode() {
    support::in_round_trip_mode("a_suspended_run_resumes_its_continuations");
}

#[test]
fn effect_cases_under_gc_stress() {
    cases_again_with("PSYCHOSCRIPT_GC_STRESS");
}
