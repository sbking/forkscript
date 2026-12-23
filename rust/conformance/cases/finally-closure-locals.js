// A `finally` body compiles once for each way out of its `try`; a function inside it needs its own locals each time.
const out = []
const attempt = (name, f) => {
  try { out.push([name, f()]) } catch (e) { out.push([name, "threw", e?.message ?? e]) }
}
const fs = [() => 5, () => 6]

attempt("throw, for-of", () => {
  let p = 0
  try { try { throw "E" } finally { (() => { for (const h of fs) p += h() })() } } catch (e) { return [e, p] }
})
attempt("throw, counted loop", () => {
  let p = 0
  try { try { throw "E" } finally { (() => { for (let i = 0; i < 2; i++) p += fs[i]() })() } } catch (e) { return [e, p] }
})
attempt("throw, captured locals", () => {
  let s = 0
  try { try { throw "E" } finally { (() => { let x = 1, y = 2, z = 3; const q = () => x + y + z; s = q() + x })() } } catch (e) { return [e, s] }
})
attempt("break, then the normal exit", () => {
  const seen = []
  for (const i of [0, 1]) {
    try { if (i === 1) break } finally { (() => { const a = fs[0](), b = fs[1](), c = [a, b]; seen.push(i, a, b, c) })() }
  }
  return seen
})
attempt("return, then the normal exit", () => {
  const seen = []
  const f = (early) => {
    try { if (early) return "early" } finally { ((n, ...rest) => { const [a, b = 7] = rest; const { c } = { c: n }; seen.push(a, b, c) })(1, 2) }
    return "late"
  }
  return [f(true), f(false), seen]
})
attempt("nested finally and nested functions", () => {
  const seen = []
  try {
    try { throw "E" } finally {
      try { throw "F" } catch (e) { seen.push(e) } finally {
        (function outer() { const k = 1; const inner = (n) => { const m = n + k; const o = [m, k]; return o }; seen.push(inner(1), inner(2)) })()
      }
    }
  } catch (e) { return [e, seen] }
})
attempt("methods, classes and generators", () => {
  const seen = []
  try {
    try { throw "E" } finally {
      class C { constructor(v) { const w = v * 2; const u = () => w + v; this.u = u() } get twice() { const t = this.u; const r = t * 2; return r } }
      const g = function* () { let a = 1, b = 2; yield a; yield b; const c = a + b; yield c }
      seen.push(new C(3).twice, [...g()])
    }
  } catch (e) { return [e, seen] }
})
return out
