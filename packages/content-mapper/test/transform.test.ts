import { describe, expect, it } from "bun:test"
import { DiagnosticCode, SpanMapKind, type TransformResult } from "../src/protocol.js"
import { MAIN, PROGRAM, transformFork } from "../src/transform.js"

const text = (content: string) => transformFork(content).text

// The SpanMap and directive invariants TypeScript's `SpanMap.Validate` and directive checks enforce, plus this mapper's
// own promise: every character of the `.fork` file is copied verbatim exactly once.
const checkInvariants = (content: string, result: TransformResult) => {
  const { text, mappings } = result
  let virtualEnd = 0
  const covered = new Array<number>(content.length).fill(0)
  for (const tuple of mappings) {
    const [virtualStart, virtualLength, originalStart, originalLength, kind] = tuple
    expect(tuple.length).toBe(5)
    expect(kind).toBe(SpanMapKind.Verbatim)
    // Ordered and disjoint in virtual space, and in bounds on both sides.
    expect(virtualStart).toBeGreaterThanOrEqual(virtualEnd)
    expect(virtualStart + virtualLength).toBeLessThanOrEqual(text.length)
    expect(originalStart).toBeGreaterThanOrEqual(0)
    expect(originalStart + originalLength).toBeLessThanOrEqual(content.length)
    // Verbatim: the same text on both sides.
    expect(virtualLength).toBe(originalLength)
    expect(text.slice(virtualStart, virtualStart + virtualLength)).toBe(content.slice(originalStart, originalStart + originalLength))
    // No offset splits a surrogate pair.
    for (const [source, offset] of [
      [text, virtualStart],
      [text, virtualStart + virtualLength],
      [content, originalStart],
      [content, originalStart + originalLength],
    ] as const) {
      const before = source.charCodeAt(offset - 1)
      expect(before >= 0xd800 && before <= 0xdbff && offset < source.length).toBe(false)
    }
    for (let i = originalStart; i < originalStart + originalLength; i++) covered[i]!++
    virtualEnd = virtualStart + virtualLength
  }
  // Every character is copied exactly once, but those of a statement the mapper leaves out (`declare global`, or a
  // reference to forkscript/globals), which are copied not at all.
  const left = [...content.matchAll(DROPPED)].map((match) => [match.index, match.index + match[0].length] as const)
  covered.forEach((count, at) => expect([at, count]).toEqual([at, left.some(([start, end]) => start <= at && at < end) ? 0 : 1]))
  // Directives: non-overlapping virtual ranges, each in bounds, none over mapped user code but an `export` keyword.
  const directives = [...result.diagnosticDirectives.directives].sort((a, b) => a[2] - b[2])
  let directiveEnd = 0
  for (const [originalStart, originalLength, start, end, policy] of directives) {
    expect(policy).toBe(0)
    expect(start).toBeGreaterThanOrEqual(directiveEnd)
    expect(end).toBeLessThanOrEqual(text.length)
    if (originalLength > 0) expect(content.slice(originalStart, originalStart + originalLength)).toBe("export")
    directiveEnd = end
  }
}

const DROPPED = /\/\/\/ <reference types="forkscript\/globals" \/>|import type \{\} from "forkscript\/globals"|declare global \{[^}]*\}/g

const corpus: Record<string, string> = {
  simple: "const x = 1\nreturn x\n",
  hoisting: `/// <reference lib="esnext" />
import type { Weather } from "./types.js"
declare const city: string

const WeatherFX = defineEffect("weather", {
  get: (name: string) => returns<Weather>(),
})
declare const later: number; const current = WeatherFX.get(city)
const enriched = await Promise.resolve({ ...current, checked: true, later })
return enriched`,
  templates: 'const md = `\nimport type { A } from "a"\ndeclare const b: number\n${`${1 + 1}`}\n`\nreturn md',
  unicode: 'declare const name: "🦀"\nconst crab = `🦀 ${name} 🦀`\nreturn crab // 🦀',
  noTrailingNewline: "return 1 // done",
  exported: "export const a = 1\nreturn a",
  crlf: 'import type { T } from "t"\r\ndeclare const t: T\r\nreturn t\r\n',
  empty: "",
  types: "type Ticket = { id: string }\ninterface Extra {\n  n: number\n}\ndeclare const ticket: Ticket & Extra\nreturn ticket.id",
  migrated: '/// <reference types="forkscript/globals" />\nimport type {} from "forkscript/globals"\ndeclare global { const g: number }\nreturn 1',
  fallthrough: 'declare const flag: boolean\nif (flag) return 1\n"fallback"',
}

describe("transformFork", () => {
  it("keeps the SpanMap and directive invariants on every corpus file", () => {
    for (const content of Object.values(corpus)) {
      checkInvariants(content, transformFork(content))
      checkInvariants(content, transformFork(content, { isolatedDeclarations: true }))
    }
  })

  it("hoists imports and declare statements above the function holding the program", () => {
    const { text } = transformFork(corpus.hoisting!)
    const main = text.indexOf(`async function ${MAIN}() {`)
    expect(text.indexOf('/// <reference lib="esnext" />')).toBe(0)
    expect(text.indexOf('import type { Weather } from "./types.js"')).toBeLessThan(main)
    expect(text.indexOf("declare const city: string")).toBeLessThan(main)
    expect(text.indexOf("declare const later: number;")).toBeLessThan(main)
    expect(text.indexOf("const WeatherFX")).toBeGreaterThan(main)
    expect(text.indexOf(" const current = WeatherFX.get(city)")).toBeGreaterThan(main)
    expect(text).toContain(`export default ${PROGRAM};`)
    expect(text).toContain(`declare const ${PROGRAM}: __fs_ForkProgram<__fs_Result<Awaited<ReturnType<typeof ${MAIN}>>>>;`)
  })

  it("types the program as ForkProgram<Json> under isolatedDeclarations", () => {
    const { text } = transformFork("return 1", { isolatedDeclarations: true })
    expect(text).toContain(`declare const ${PROGRAM}: __fs_ForkProgram<__fs_Json>;`)
    expect(text).toContain(`void ${MAIN};`)
    expect(text).not.toContain("__fs_Jsonify")
  })

  it("shadows forbidden globals, restricts Symbol, and lets the program's own declarations win", () => {
    const { text } = transformFork('import { Buffer } from "buffer"\ndeclare const fetch: (url: string) => Promise<string>\nreturn 1')
    expect(text).toContain('declare const process: __ForkScriptForbiddenGlobal<"process">;')
    expect(text).toContain('declare const Symbol: Pick<SymbolConstructor, "asyncIterator" | "iterator" | "toPrimitive" | "toStringTag">;')
    expect(text).not.toContain('declare const fetch: __ForkScriptForbiddenGlobal<"fetch">;')
    expect(text).toContain("declare const defineEffect: typeof __fs_defineEffect;")
    const browser = transformFork("return 1", { forbidden: ["Buffer", "fetch"] })
    expect(browser.text).toContain('declare const Buffer: __ForkScriptForbiddenGlobal<"Buffer">;')
    expect(browser.text).not.toContain('"process">')
  })

  it("imports only the SDK types the preamble uses", () => {
    const { text } = transformFork('import { type Cap } from "forkscript"\ndeclare const Effect: unknown\nreturn 1')
    const sdk = text.split("\n").find((line) => line.includes("__fs_ForkProgram") && line.startsWith("import type"))!
    expect(sdk).not.toContain("__fs_Cap")
    expect(sdk).not.toContain("__fs_EffectGlobal")
    expect(sdk).toContain("__fs_HandlersGlobal")
    expect(text).not.toContain("type Cap<E>")
    expect(text).not.toContain("declare const Effect: __fs_EffectGlobal")
  })

  it("declares host globals from the project's globals file", () => {
    const { text } = transformFork("return db", { hostGlobals: { specifier: "./env.js", names: ["db", "fetch"] } })
    expect(text).toContain('import type { ForkScriptGlobals as __fs_HostGlobals } from "./env.js";')
    expect(text).toContain('declare const db: __fs_HostGlobals["db"];')
    expect(text).toContain('declare const fetch: __fs_HostGlobals["fetch"];')
  })

  it("reports exports, relative value imports, and empty programs", () => {
    expect(transformFork("type T = 1\ninterface I { a: 1 }").diagnostics.map((d) => d.code)).toEqual([DiagnosticCode.EmptyProgram])
    const codes = (content: string) => transformFork(content).diagnostics.map((d) => [d.code, content.slice(d.start, d.start + d.length)])
    expect(codes("export const a = 1\nreturn a")).toEqual([[DiagnosticCode.Export, "export"]])
    expect(codes('import { helper } from "./helper.js"\nimport { URL } from "url"\nreturn helper')).toEqual([
      [DiagnosticCode.RelativeValueImport, 'import { helper } from "./helper.js"'],
    ])
    expect(codes("")).toEqual([[DiagnosticCode.EmptyProgram, ""]])
    expect(codes('// nothing\nimport type { A } from "a"\ndeclare const a: A\n')).toEqual([[DiagnosticCode.EmptyProgram, ""]])
    expect(codes("1")).toEqual([])
    // TypeScript's own complaint about the `export` is ignored, leaving the mapper's.
    const exported = transformFork(corpus.exported!)
    const ignored = exported.diagnosticDirectives.directives.filter(([, length]) => length > 0)
    expect(ignored.map(([, , start, end]) => exported.text.slice(start, end))).toEqual(["export"])
  })

  it("hoists top-level types beside the declare statements that name them, unless they name the program's own values", () => {
    const content = `type Ticket = { id: string }
interface Extra extends Base {
  n: number
}
declare const ticket: Ticket & Extra
const Triage = defineEffect("Triage", { label: (_t: string) => returns<"a" | "b">() })
type Label = ReturnType<typeof Triage.label>
type Labels = Array<Label>
type Plain = { label: string; Triage: number }
const labels: Labels = [Triage.label(ticket.id)]
return labels`
    const result = transformFork(content)
    checkInvariants(content, result)
    const main = result.text.indexOf(`async function ${MAIN}() {`)
    for (const hoisted of ["type Ticket = { id: string }", "interface Extra extends Base {", "declare const ticket", "type Plain ="]) {
      expect([hoisted, result.text.indexOf(hoisted) < main && result.text.indexOf(hoisted) >= 0]).toEqual([hoisted, true])
    }
    // `Label` names the program's `Triage`, and `Labels` names `Label`: both stay inside the function.
    for (const kept of ["type Label = ReturnType", "type Labels = Array<Label>"]) {
      expect([kept, result.text.indexOf(kept) > main]).toEqual([kept, true])
    }
    // A program's own `Cap` or `Continuation` type replaces the preamble's.
    const own = transformFork("type Cap<E> = { e: E }\ninterface Continuation { x: 1 }\nreturn 1")
    expect(own.text).not.toContain("type Cap<E> = __fs_Cap<E>;")
    expect(own.text).not.toContain("type Continuation<Arg = any, Out = any>")
    expect(own.text).toContain("declare const Continuation: __fs_ContinuationGlobal;")
    expect(own.text).not.toContain("Cap as __fs_Cap")
  })

  it("types a program that may end with an expression by its returns or as any JSON", () => {
    const typing = (content: string) => {
      const { text } = transformFork(content)
      return text.includes("__fs_ForkProgram<__fs_ResultOrLast<") ? "last" : text.includes("__fs_ForkProgram<__fs_Result<") ? "return" : "?"
    }
    // Falling through runs into an expression statement, whose value the VM gives back: no type can see it.
    expect(typing('declare const flag: boolean\nif (flag) return 1\n"fallback"')).toBe("last")
    expect(typing('declare const flag: boolean\nif (flag) return 1; "fallback";')).toBe("last")
    expect(typing("const x = 1\nx\ntype T = 1\ndeclare const y: T")).toBe("last")
    expect(typing("const x = 1\nfoo()\n  .bar()")).toBe("last")
    expect(typing("if (a) {\n  return 1\n}\n(b)")).toBe("last")
    // Falling through ends in a statement whose value is never the result: undefined, typed as such.
    expect(typing("declare const flag: boolean\nif (flag) return 1\n")).toBe("return")
    expect(typing("if (flag) return 1\nelse {\n  log()\n}")).toBe("return")
    expect(typing("const items = [1]\nreturn items\n  .map((n) => n + 1)\n  .filter(Boolean)")).toBe("return")
    expect(typing("const x = 1\nconst y = {\n  x,\n}")).toBe("return")
    expect(typing("try {\n  a()\n} catch {\n  b()\n} finally {\n  c()\n}")).toBe("return")
    expect(typing("for (const x of y) /[{]/.test(x)")).toBe("return")
    expect(text("return 1")).toContain("type __fs_Result<R>")
    expect(text("return 1")).not.toContain("__fs_ResultOrLast")
  })

  it("leaves out what would change other files' types, and reports declare global", () => {
    const content = corpus.migrated!
    const result = transformFork(content)
    checkInvariants(content, result)
    expect(result.text).not.toContain("forkscript/globals")
    expect(result.text).not.toContain("declare global")
    expect(result.text).not.toContain("const g: number")
    expect(result.diagnostics.map((d) => [d.code, content.slice(d.start, d.start + d.length)])).toEqual([
      [DiagnosticCode.GlobalDeclaration, "declare global { const g: number }"],
    ])
    const augment = transformFork('declare module "effect" {\n  const extra: 1\n}\nreturn 1')
    expect(augment.diagnostics.map((d) => d.code)).toEqual([DiagnosticCode.GlobalDeclaration])
    expect(augment.text).not.toContain('declare module "effect"')
    // Other references, and the SDK's own globals module under another name, are kept or left out to match.
    expect(transformFork('/// <reference lib="esnext" />\nreturn 1').text.startsWith('/// <reference lib="esnext" />')).toBe(true)
    const renamed = transformFork('/// <reference types="my-forkscript/globals" />\nreturn 1', { sdkModule: "my-forkscript" })
    expect(renamed.text).not.toContain("my-forkscript/globals")
  })

  it("transforms a large file in well under a millisecond per kilobyte", () => {
    const content = `import type { A } from "a"\ndeclare const a: A\n${"const x = `${1}` // comment\n".repeat(2000)}return a`
    const start = performance.now()
    for (let i = 0; i < 10; i++) transformFork(content)
    const perKb = (performance.now() - start) / 10 / (content.length / 1024)
    expect(perKb).toBeLessThan(1)
  })
})
