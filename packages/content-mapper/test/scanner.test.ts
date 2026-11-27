import { describe, expect, it } from "bun:test"
import * as core from "../../../src/typescript.js"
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

  it("takes a default value import named type for one, in step with forkscript's stripper", () => {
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

  it("finds what forkscript's runtime stripper erases, and nothing else", () => {
    const corpus = [
      'import type {} from "forkscript/globals"\nreturn 1',
      'import type {\n  A,\n  B,\n} from "./types"; const x = 1',
      'import type * as T from "t"\nimport type D from "d"\nimport type from "m"\nimport type X = require("m")',
      'import { type A, type B as C } from "a"\nimport { type } from "b"\nimport { type as t } from "c"',
      'import { type A, b } from "a";\nimport "side"\nimport * as ns from "n" with { type: "json" }\nimport("dyn")',
      "declare const a: string\ndeclare const b: {\n  n: number\n}\ndeclare function f(\n  x: number,\n): void\nconst after = 1",
      'declare global\n{\n  const g: number\n}\ndeclare const m: Map<\n  string,\n  number\n>; m',
      "const declare = 1\ndeclare\nconst z = 2",
      'const t = `\nimport type {} from "x"\ndeclare const y: number\n`\nreturn t',
      'const s = "import type {} from \'x\'"; /* declare const q: 1 */ function f() {\n  declare const y: number\n}',
      'export const v = 1\nimport type { Z } from "z"\ndeclare let w: Z',
      'import type, { URL } from "url"\nimport type, * as ns from "n"\nimport type from from "f"\nreturn URL',
      'if (ok) /[{]/.test(text);\ndeclare const a: string\nwhile (x) /[(]/.exec(s)\ndeclare const b: 1\nconst q = (a) / 2 / (b)\ndeclare const c: 1',
      'type T = { a: 1 }\ninterface I { b: 2 }\ndeclare const t: T & I\nreturn t',
    ]
    for (const code of corpus) {
      expect(topLevelTypeDeclarations(code)).toEqual(core.topLevelTypeDeclarations(code))
      expect(topLevelValueImports(code)).toEqual(core.topLevelValueImports(code))
    }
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
