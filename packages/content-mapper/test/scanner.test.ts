import { describe, expect, it } from "bun:test"
import { ForkScript, type ForkProgram, type Runtime } from "../../../src/index.js"
import { topLevelStatements, topLevelTypeDeclarations, topLevelValueImports } from "../src/scanner.js"

const kinds = (code: string) => topLevelStatements(code).map((statement) => [statement.kind, code.slice(statement.start, statement.end)])

describe("top-level statement scanner", () => {
  it("finds imports, declare statements, reference directives, and exports", () => {
    const code = `/// <reference types="forkscript/globals" />
import type {
  Ticket,
  Label,
} from "./types.js"
import { type Cap } from "forkscript"
import { URL } from "url"
import "./side-effect.js"
declare const ticket: Ticket
declare function score(
  ticket: Ticket,
): number
export const nope = 1
const later = import("dyn")
const meta = import.meta
return { ticket, later, meta }
`
    expect(kinds(code)).toEqual([
      ["reference", '/// <reference types="forkscript/globals" />'],
      ["typeImport", 'import type {\n  Ticket,\n  Label,\n} from "./types.js"'],
      ["typeImport", 'import { type Cap } from "forkscript"'],
      ["valueImport", 'import { URL } from "url"'],
      ["valueImport", 'import "./side-effect.js"'],
      ["declare", "declare const ticket: Ticket"],
      ["declare", "declare function score(\n  ticket: Ticket,\n): number"],
      ["export", "export"],
    ])
    expect(topLevelStatements(code).find((statement) => statement.kind === "valueImport")?.specifier).toBe("url")
  })

  it("leaves text that only looks like a statement in strings, templates, comments, and blocks", () => {
    const code = [
      "const t = `",
      'import type { A } from "a"',
      "declare const x: number",
      "export const y = 1",
      "${`nested ${'import type {} from \"b\"'}`}`",
      '// import type { C } from "c"',
      "/* declare const z: number */",
      "if (t) {",
      "  declare const inner: number",
      "}",
      "const o = { export: 1, import: 2 }",
      "o.export",
      "return t",
    ].join("\n")
    expect(kinds(code)).toEqual([])
  })

  it("tells all-type braces from value imports", () => {
    expect(kinds('import { type A, type B as C } from "a"')).toEqual([["typeImport", 'import { type A, type B as C } from "a"']])
    expect(kinds('import { type A, b } from "a"').map(([kind]) => kind)).toEqual(["valueImport"])
    expect(kinds('import D, { type E } from "d"').map(([kind]) => kind)).toEqual(["valueImport"])
    expect(kinds('import { type } from "t"').map(([kind]) => kind)).toEqual(["valueImport"])
    expect(kinds('import type from "t"').map(([kind]) => kind)).toEqual(["valueImport"])
    expect(kinds('import type * as T from "t"').map(([kind]) => kind)).toEqual(["typeImport"])
    expect(kinds('import json from "./x.json" with { type: "json" };\nx')).toEqual([
      ["valueImport", 'import json from "./x.json" with { type: "json" };'],
    ])
    expect(kinds('import x = require("x")')).toEqual([])
  })

  it("recognizes a default value import named type", () => {
    expect(kinds('import type, { URL } from "url"')).toEqual([["valueImport", 'import type, { URL } from "url"']])
    expect(kinds('import type, * as ns from "n"').map(([kind]) => kind)).toEqual(["valueImport"])
    expect(kinds('import type from from "f"').map(([kind]) => kind)).toEqual(["typeImport"])
  })

  it("lexes a regular expression after a control-flow condition, so its brackets nest nothing", () => {
    expect(kinds('if (ok) /[{]/.test(text);\ndeclare const a: string')).toEqual([["declare", "declare const a: string"]])
    expect(kinds('while (x) /[(]/.exec(s)\nfor await (const y of z) /{/.test(y)\ndeclare const b: 1')).toEqual([
      ["declare", "declare const b: 1"],
    ])
    expect(kinds("const q = (a) / 2 / (b)\nx.if (a) / 2\ndeclare const c: 1")).toEqual([["declare", "declare const c: 1"]])
  })

  it("reads reference directives only from real line comments before the first statement", () => {
    const code = '/* old header\n/// <reference types="node" />\n*/\n// note\n/// <reference types="forkscript/globals" />\nreturn 1\n/// <reference lib="dom" />'
    expect(topLevelStatements(code)).toEqual([
      {
        kind: "reference",
        start: code.indexOf('/// <reference types="forkscript'),
        end: code.indexOf("\nreturn"),
        specifier: "forkscript/globals",
      },
    ])
    expect(kinds('/** /// <reference types="node" /> */\nreturn 1')).toEqual([])
  })

  it("finds top-level type aliases and interfaces, and tells declarations that reach other files", () => {
    const code = `type Ticket = { id: string }
interface Extra extends Base<1> {
  n: number
} const after = 1
type Pair<T> =
  | [T, T]
  | null
declare global { const g: number }
declare module "m" { export const x: 1 }
declare module Inner { const y: 2 }
const type = 1
type = 2
if (x) { type Inner = 1 }
return type`
    const found = topLevelStatements(code).map((statement) => [statement.kind, code.slice(statement.start, statement.end), statement.name ?? statement.augments ?? null])
    expect(found).toEqual([
      ["type", "type Ticket = { id: string }", "Ticket"],
      ["type", "interface Extra extends Base<1> {\n  n: number\n}", "Extra"],
      ["type", "type Pair<T> =\n  | [T, T]\n  | null", "Pair"],
      ["declare", "declare global { const g: number }", true],
      ["declare", 'declare module "m" { export const x: 1 }', true],
      ["declare", "declare module Inner { const y: 2 }", null],
    ])
  })

  it("finds only real top-level import type and declare statements, across lines", () => {
    const types = (code: string) => topLevelTypeDeclarations(code).map(([start, end]) => code.slice(start, end))
    expect(types('import type {} from "forkscript/globals"\nreturn 1')).toEqual(['import type {} from "forkscript/globals"'])
    expect(types('import type {\n  A,\n  B,\n} from "./types"; const x = 1')).toEqual([
      'import type {\n  A,\n  B,\n} from "./types";',
    ])
    expect(types('import type * as T from "t"\nimport type D from "d"')).toEqual(['import type * as T from "t"', 'import type D from "d"'])
    // A value import named `type`, and a type import that isn't erased, stay.
    expect(types('import type from "m"\nimport type X = require("m")')).toEqual([])
    // Text that looks like one inside a template, a string, a comment, or a nested block stays too.
    expect(types('const t = `\nimport type {} from "x"\ndeclare const y: number\n`')).toEqual([])
    expect(types('const t = `${`\nimport type {} from "x"`}`; const s = "import type {} from \'x\'"')).toEqual([])
    expect(types('// import type {} from "x"\n/* declare const y: number */')).toEqual([])
    expect(types('function f() {\n  declare const y: number\n}')).toEqual([])
    expect(
      types(
        'declare const a: string\ndeclare const b: {\n  n: number\n}\ndeclare function f(\n  x: number,\n): void\ndeclare const c:\n  | "x"\n  | "y"\nconst after = 1',
      ),
    ).toEqual([
      "declare const a: string",
      "declare const b: {\n  n: number\n}",
      "declare function f(\n  x: number,\n): void",
      'declare const c:\n  | "x"\n  | "y"',
    ])
    expect(types('declare global\n{\n  const g: number\n}\ndeclare const m: Map<\n  string,\n  number\n>; m')).toEqual([
      "declare global\n{\n  const g: number\n}",
      "declare const m: Map<\n  string,\n  number\n>;",
    ])
    // Braces holding only `type` specifiers import only types; any value specifier (or a default) imports a value.
    expect(types('import { type A, type B as C } from "a"\nimport { type } from "b"\nimport { type as t } from "c"')).toEqual([
      'import { type A, type B as C } from "a"',
    ])
    expect(types('import { type A, b } from "a"\nimport D, { type E } from "d"\nimport {} from "e"')).toEqual([])
    const values = (code: string) => topLevelValueImports(code).map(([start, end]) => code.slice(start, end))
    expect(values('import { type A, b } from "a";\nimport "side"\nimport * as ns from "n" with { type: "json" }\nimport("dyn")')).toEqual([
      'import { type A, b } from "a";',
      'import "side"',
      'import * as ns from "n" with { type: "json" }',
    ])
    // `declare` as a name, or alone on its line, isn't a declaration.
    expect(types("const declare = 1\ndeclare\nconst z = 2")).toEqual([])
    // A default value import named `type` beside braces or before `from` is a value import; `import type from from` isn't.
    expect(types('import type, { URL } from "url"\nimport type, * as ns from "n"\nimport type from from "f"')).toEqual([
      'import type from from "f"',
    ])
    expect(values('import type, { URL } from "url"\nimport type, * as ns from "n"')).toEqual([
      'import type, { URL } from "url"',
      'import type, * as ns from "n"',
    ])
    // A regular expression right after a control-flow condition's `)` is one, not a division: its `{` opens nothing.
    expect(types('if (ok) /[{]/.test(text);\ndeclare const a: string')).toEqual(["declare const a: string"])
    expect(types('while (x) /[(]/.exec(s)\nfor (;;) /[[]/u.test(s)\nfor await (const y of z) /{/.test(y)\ndeclare const b: 1')).toEqual([
      "declare const b: 1",
    ])
    // After any other `)` a `/` divides.
    expect(types('const q = (a) / 2 / (b)\ndeclare const c: 1')).toEqual(["declare const c: 1"])
    expect(types('x.if (a) / 2; declare const d: 1')).toEqual(["declare const d: 1"])
  })

  it("indexes exact UTF-16 spans across CRLF and leaves the runtime import in place", async () => {
    const source = [
      '// 🦀',
      'import type { Missing } from "absent"',
      'import { type T, read } from "tools"',
      'declare const item: Missing',
      'const result: string = await read(item)',
      'return { result }',
    ].join("\r\n")
    expect(topLevelTypeDeclarations(source)).toEqual([[7, 44], [84, 111]])
    expect(topLevelValueImports(source)).toEqual([[46, 82]])
    const calls: string[] = []
    const runtime = ForkScript.make({
      globals: () => ({ tools: { read: (item: string) => { calls.push(item); return item.toUpperCase() } } }),
    })
    const compiled = runtime.compile(source)
    if (!compiled.ok) throw new Error(compiled.error.message)
    expect(compiled.value.code).toBe(source)
    const result: Runtime.Result<{ result: string }> = await runtime.execute(source as ForkProgram<{ result: string }>, {
      bindings: { item: "ok" },
    })
    expect(result).toEqual({ ok: true, value: { result: "OK" }, metadata: null })
    expect(calls).toEqual(["ok"])
    expect(await runtime.execute('import "absent"\nreturn 1')).toMatchObject({ ok: false })
  })

  it("never splits a surrogate pair", () => {
    const code = 'declare const emoji: "🦀"\nconst crab = "🦀🦀"\nimport type { 🦀 } from "x"\nreturn crab'
    for (const statement of topLevelStatements(code)) {
      for (const offset of [statement.start, statement.end]) {
        const unit = code.charCodeAt(offset - 1)
        expect(unit >= 0xd800 && unit <= 0xdbff).toBe(false)
      }
    }
  })
})
