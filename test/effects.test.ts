import { describe, expect, it } from "bun:test"
import { compileSource } from "../src/compiler/compile.js"
import { cloneWorldGraph, DelimitedSchedulerObj, HandlerEnv, HandlerSpec } from "../src/effects.js"
import { Runtime } from "../src/index.js"
import { Op } from "../src/opcodes.js"
import { parseProgram } from "../src/runtime/execute.js"
import { createBuiltins } from "../src/runtime/intrinsics.js"
import { Interpreter } from "../src/runtime/interpreter.js"

// Regressions for the effect machinery the Rust VM hardened first: shot-local copies keep queue identity, a shot takes
// over the generators it runs, deep handler chains clone in bounded stack, the handler/abort depth counters and world
// index stay in step, cleanup handlers are marked at compile time, and `k.abort()` unwinds only through them.

const rt = Runtime.make()

const run = async (code: string): Promise<unknown> => {
  const out = await rt.execute(code)
  if (!out.ok) throw new Error(`Program failed (${out.error.kind}): ${out.error.message}`)
  return out.value
}

/** Runs plain-JS `code` to completion on a bare VM made with `ctx`, so a test can inspect the VM afterwards. */
const runOnVm = (ctx: Interpreter<never>, code: string): unknown => {
  const parsed = parseProgram(code)
  if (!parsed.ok) throw new Error(parsed.error.message)
  const vm = ctx.vm
  vm.start(parsed.source)
  for (let slices = 0; slices < 10_000; slices++) {
    const stop = vm.run()
    if (stop.kind === "slice") continue
    if (stop.kind !== "done") throw new Error(`VM stopped: ${stop.kind}`)
    if (!stop.completion.ok) throw new Error("Program failed")
    return stop.completion.value
  }
  throw new Error("VM did not finish")
}

describe("generator requests in a multi-shot continuation", () => {
  // Two `it.return(...)` calls queue behind each other on an async generator; each shot gets its own copy of the queue
  // (the first entry's gate promise is shot-local), and settling the first must still find it at the queue's head.
  const queued = (isolate: boolean) => `
    const Ask = Effect.op('Ask');
    const log = [];
    async function* g() { try { yield 1; yield 2 } finally { log.push('fin') } }
    const out = await Effect.handle(async () => {
      const it = g();
      await it.next();
      const { promise: gate, resolve } = Promise.withResolvers();
      const a = it.return(gate);
      const b = it.return('second');
      const v = Effect.perform(Ask, 0);
      resolve('gate' + v);
      return [v, await a, await b];
    }, { [Ask](v, k) { return Promise.all([k.resume(1), k.resume(2)]) } }, { isolate: ${isolate} });
    return { out, log };`
  const expected = {
    out: [
      [1, { value: "gate1", done: true }, { value: "second", done: true }],
      [2, { value: "gate2", done: true }, { value: "second", done: true }],
    ],
    log: ["fin", "fin"],
  }

  it("settles each shot's queued returns in order (isolate: true)", async () => {
    expect(await run(queued(true))).toEqual(expected)
  })

  it("settles each shot's queued returns in order (isolate: false)", async () => {
    expect(await run(queued(false))).toEqual(expected)
  })

  // The abort shot holds the generator's body mid-run again, after the first shot left it suspended at a yield: the
  // generator's own finally re-entering it must see it running, not resume the first shot's frame.
  const takeover = (isolate: boolean) => `
    const Ask = Effect.op('Ask');
    const log = [];
    let it, saved, first;
    function* g() {
      try { const x = Effect.perform(Ask, 0); yield x; }
      finally { try { it.next(); log.push('reentered') } catch (e) { log.push('finally:' + e.message) } }
    }
    Effect.handle(() => { it = g(); return it.next().value }, {
      [Ask](v, k) { saved = k; first = k.resume(5); return 'parked' },
    }, { isolate: ${isolate} });
    saved.abort('stop');
    return { first, log };`

  for (const isolate of [false, true]) {
    it(`an abort shot takes over a generator an earlier shot left suspended (isolate: ${isolate})`, async () => {
      expect(await run(takeover(isolate))).toEqual({ first: 5, log: ["finally:Generator is already running."] })
    })
  }

  it("keeps cyclic identity through an Iterator.from wrapper in every shot", async () => {
    const value = await run(`
      const Ask = Effect.op('Ask');
      return Effect.handle(() => {
        const it = { i: 0, next() { return { value: this.i++, done: this.i > 3 } } };
        const w = Iterator.from(it);
        it.self = w;
        const n = Effect.perform(Ask, 0);
        return [n, it.self === w, [...w].length];
      }, { [Ask](v, k) { return [k.resume(1), k.resume(2)] } })`)
    expect(value).toEqual([
      [1, true, 3],
      [2, true, 3],
    ])
  })
})

describe("cloneWorldGraph", () => {
  it("clones 50k-deep handler environment and delimited scheduler chains in bounded stack", () => {
    const ctx = new Interpreter<never>({ builtins: createBuiltins() })
    const vm = ctx.vm
    const world = vm.allocateWorld(0)
    const spec = new HandlerSpec(new Map(), undefined, undefined, undefined, false, true, false)
    const depth = 50_000
    let env: HandlerEnv | undefined
    let sched: DelimitedSchedulerObj | undefined
    for (let i = 0; i < depth; i++) {
      env = new HandlerEnv(spec, world, env, undefined, undefined)
      sched = new DelimitedSchedulerObj(ctx.builtins.DelimitedScheduler, sched)
      sched.world = world
    }
    const fresh = vm.allocateWorld(0)
    const { extra } = cloneWorldGraph(vm, [], world, fresh, { extraRoots: [env, sched] })
    const [envCopy, schedCopy] = extra as [HandlerEnv, DelimitedSchedulerObj]

    let envLength = 0
    const remapped = new Set<number>()
    for (let e: HandlerEnv | undefined = envCopy, o = env; e !== undefined; e = e.parent, o = o!.parent) {
      expect(e).not.toBe(o!)
      remapped.add(e.worldId)
      envLength++
    }
    expect(envLength).toBe(depth)
    expect([...remapped]).toEqual([fresh])

    let schedLength = 0
    for (let s: DelimitedSchedulerObj | undefined = schedCopy, o = sched; s !== undefined; s = s.prevDelimited, o = o!.prevDelimited) {
      expect(s).not.toBe(o!)
      schedLength++
    }
    expect(schedLength).toBe(depth)
  })
})

describe("VM bookkeeping", () => {
  it("returns the handler and abort depths to zero and keeps the world child index in step", () => {
    const ctx = new Interpreter<never>({ builtins: createBuiltins() })
    const vm = ctx.vm
    const value = runOnVm(
      ctx,
      `
      const Ask = Effect.op('Ask');
      const log = [];
      const multi = Effect.handle(() => Effect.handle(() => Effect.perform(Ask, 1) * 10, {}), {
        [Ask](v, k) { return [k.resume(v), k.resume(v + 1)] },
      });
      let saved;
      Effect.handle(() => { try { Effect.perform(Ask, 0) } finally { log.push('fin') } }, {
        [Ask](v, k) { saved = k; return 'parked' },
      });
      saved.abort('stop');
      let caught;
      try { Effect.handle(() => { throw new Error('boom') }, {}) } catch (e) { caught = e.message }
      const later = await Effect.handle(async () => { await null; return Effect.perform(Ask, 2) }, {
        [Ask](v, k) { return k.resume(v * 2) },
      });
      return { multi, log, caught, later };
      `,
    )
    expect(value).toEqual({ multi: [10, 20], log: ["fin"], caught: "boom", later: 4 })
    expect(vm.handlerDepth).toBe(0)
    expect(vm.abortDepth).toBe(0)
    const inverted = new Map<number, Array<number>>()
    for (const [child, parent] of vm.worldParents) {
      const kids = inverted.get(parent) ?? []
      kids.push(child)
      inverted.set(parent, kids)
    }
    const sorted = (m: ReadonlyMap<number, ReadonlyArray<number>>) =>
      [...m].map(([k, v]) => [k, [...v].sort((a, b) => a - b)] as const).sort((a, b) => a[0] - b[0])
    expect(sorted(vm.worldChildren)).toEqual(sorted(inverted))
  })

  it("drops released guards from the guard index at the next perform", () => {
    const ctx = new Interpreter<never>({ builtins: createBuiltins() })
    const vm = ctx.vm
    const value = runOnVm(
      ctx,
      `
      const Ask = Effect.op('Ask');
      return Effect.handle(() => {
        const g = Effect.guard({ name: 'conn' });
        g.release();
        return Effect.perform(Ask, 1);
      }, { [Ask](v, k) { return k.resume(v + 1) } });
      `,
    )
    expect(value).toBe(2)
    for (const guards of vm.worldGuards.values()) {
      expect(guards.length).toBeGreaterThan(0)
      for (const g of guards) expect(g.released).toBe(false)
    }
  })
})

describe("cleanup handler marks", () => {
  const handlersOf = (body: string, forceExtra: boolean) => {
    const parsed = parseProgram(`function f(it) { ${body} }`)
    if (!parsed.ok) throw new Error(parsed.error.message)
    const code = compileSource(parsed.source, { noCache: true, forceExtra })[1]!
    return { count: code.handlers.length / 4, cleanups: Array.from(code.cleanups) }
  }

  for (const forceExtra of [false, true]) {
    it(`marks finally and iterator-close handlers, never a catch (forceExtra: ${forceExtra})`, () => {
      expect(handlersOf("try { a() } catch (e) {}", forceExtra).cleanups).toEqual([])
      const fin = handlersOf("try { a() } finally { b() }", forceExtra)
      expect(fin.cleanups.length).toBeGreaterThan(0)
      expect(handlersOf("for (const x of it) { a() }", forceExtra).cleanups.length).toBeGreaterThan(0)
      // A catch beside a finally stays unmarked: entry 0 covers the try block for the catch.
      const both = handlersOf("try { a() } catch (e) {} finally { b() }", forceExtra)
      expect(both.cleanups).not.toContain(0)
      expect(both.cleanups.length).toBeGreaterThan(0)
    })
  }

  it("marks the same entries whether or not operands are widened", () => {
    const body = `
      try { a() } catch (e) {}
      try { a() } finally { b() }
      try { a() } catch (e) {} finally { b() }
      for (const x of it) {}
      const [p, q] = it`
    expect(handlersOf(body, true)).toEqual(handlersOf(body, false))
  })

  it("closes a for...of iterator on abort in a function wide enough to need EXTRA operands", async () => {
    const locals = Array.from({ length: 300 }, (_, i) => `let v${i} = ${i};`).join("\n")
    const code = `
      const Ask = Effect.op('Ask');
      const log = [];
      const iterable = { [Symbol.iterator]() { let i = 0; return {
        next() { i++; return { value: i, done: i > 3 } },
        return() { log.push('return'); return { done: true } },
      } } };
      let saved;
      Effect.handle(() => {
        ${locals}
        try {
          for (const x of iterable) { log.push('x' + x + ':' + v299); Effect.perform(Ask, x); }
        } catch (e) { log.push('catch:bad') } finally { log.push('finally') }
      }, { [Ask](v, k) { saved = k; return 'parked' } });
      saved.abort('stop');
      return log;`
    const parsed = parseProgram(code)
    if (!parsed.ok) throw new Error(parsed.error.message)
    const codes = compileSource(parsed.source, { noCache: true })
    // The handled body holds the 300 locals, the loop, and its close handler.
    const body = codes.find((c) => c.locals >= 300)!
    expect(Array.from(body.code).some((w) => (w & 0xff) === Op.EXTRA)).toBe(true)
    expect(body.cleanups.length).toBeGreaterThan(0)
    expect(await run(code)).toEqual(["x1:299", "return", "finally"])
  })
})

describe("k.abort() unwinding (Rust parity)", () => {
  it("closes for...of iterators and generators, skipping catch", async () => {
    const value = await run(`
      const Ask = Effect.op('Ask');
      const log = [];
      const iterable = { [Symbol.iterator]() { let i = 0; return {
        next() { i++; return { value: i, done: i > 3 } },
        return() { log.push('return'); return { done: true } },
      } } };
      function* gen() { try { yield 'a'; yield 'b' } finally { log.push('gen-finally') } }
      let saved;
      Effect.handle(() => {
        try {
          for (const x of iterable) for (const y of gen()) { log.push(x + y); Effect.perform(Ask, y) }
        } catch (e) { log.push('catch:bad') } finally { log.push('finally') }
      }, { [Ask](v, k) { saved = k; return 'parked' } });
      saved.abort('stop');
      return log;`)
    expect(value).toEqual(["1a", "gen-finally", "return", "finally"])
  })

  it("refuses to serialize a consumed one-shot continuation, by toBytes and by Effect.serialize", async () => {
    const value = await run(`
      const Ask = Effect.op('Ask');
      let k1;
      const r = Effect.handle(() => Effect.perform(Ask, 1) + 1, { [Ask](v, k) { k1 = k; return k.resume(v) } }, { oneShot: true });
      const errs = [];
      try { k1.toBytes(); errs.push('no-error') } catch (e) { errs.push(e.name + ':' + e.message) }
      try { Effect.serialize(k1); errs.push('no-error') } catch (e) { errs.push(e.name + ':' + e.message) }
      return { r, errs, aborted: k1.abort('late') === undefined };`)
    const message = "TypeError:Cannot serialize consumed one-shot continuation for 'Ask'."
    expect(value).toEqual({ r: 2, errs: [message, message], aborted: true })
  })

  it("defers guard aborts until an await inside finally settles, and hands back a promise", async () => {
    const value = await run(`
      const Ask = Effect.op('Ask');
      const log = [];
      let saved;
      Effect.handle(async () => {
        Effect.guard({ name: 'conn', onAbort(reason) { log.push('onAbort:' + reason) } });
        try { Effect.perform(Ask, 1); log.push('unreachable') }
        catch (e) { log.push('catch:bad') }
        finally { log.push('finally-start'); await null; log.push('finally-end') }
      }, { [Ask](v, k) { saved = k; return 'parked' } });
      const pending = saved.abort('stop');
      log.push('abort-returned:' + (pending instanceof Promise));
      log.push('settled:' + (await pending));
      return log;`)
    expect(value).toEqual(["finally-start", "abort-returned:true", "finally-end", "onAbort:stop", "settled:undefined"])
  })

  it("rejects the abort promise when the async finally throws, after running the guards", async () => {
    const value = await run(`
      const Ask = Effect.op('Ask');
      const log = [];
      let saved;
      Effect.handle(async () => {
        Effect.guard({ name: 'conn', onAbort(reason) { log.push('onAbort:' + reason) } });
        try { Effect.perform(Ask, 1) } finally { await null; throw new Error('cleanup failed') }
      }, { [Ask](v, k) { saved = k; return 'parked' } });
      try { await saved.abort('stop'); log.push('resolved') } catch (e) { log.push('rejected:' + e.message) }
      return log;`)
    expect(value).toEqual(["onAbort:stop", "rejected:cleanup failed"])
  })

  it("runs Promise.resolve().then chains inside runDelimited, under a Schedule handler too", async () => {
    const value = await run(`
      const direct = Effect.runDelimited(() => Promise.resolve(1).then(x => x + 1));
      const chained = Effect.runDelimited(() => Promise.resolve(1).then(x => x + 1).then(x => x * 10));
      const scheduled = Effect.handle(() => Effect.runDelimited(() => Promise.all([
        Promise.resolve(1).then(x => x + 1),
        Promise.resolve(2).then(x => x + 1),
      ])), { [Effect.Schedule](n, k) { return k.resume(n - 1) } });
      return { direct, chained, scheduled };`)
    expect(value).toEqual({ direct: 2, chained: 20, scheduled: [2, 3] })
  })
})
