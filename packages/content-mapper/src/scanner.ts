// Finds a `.fork` program's top-level statements that must live at module scope: imports, `declare` statements, and
// leading `/// <reference ... />` directives, plus `export` statements, which a ForkScript program can't have.
//
// The tokenizer and the `declare` rules mirror forkscript's own TypeScript stripper (`src/typescript.ts` in forkscript),
// which blanks the same `import type` and `declare` statements before running a program with a top-level `return`, so
// what this mapper hoists out of the program is exactly what the runtime erases. A test checks that the two agree.

export type Token = {
  readonly kind: "name" | "string" | "template" | "number" | "regex" | "punct"
  readonly value: string
  readonly start: number
  readonly end: number
  /** Whether a line break comes between the previous token and this one. */
  readonly lineBefore: boolean
  /** How many brackets and templates enclose the token (for a closing one, counting the one it closes). */
  readonly depth: number
}

const LINE_BREAK = /[\n\r\u2028\u2029]/
const NAME_START = /[A-Za-z_$#\\\u0080-\uffff]/
const NAME_PART = /[\w$\\\u0080-\uffff]/
// After these words an expression starts, so `/` begins a regular expression rather than dividing.
const BEFORE_EXPRESSION = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
])
// The statements whose parenthesized condition is followed by a statement, where `/` begins a regular expression.
const CONDITION_KEYWORDS = new Set(["if", "while", "for", "with"])

/** Splits code into tokens, skipping whitespace and comments, and tracking bracket and template nesting. */
export const tokenize = (code: string): Array<Token> => {
  const tokens: Array<Token> = []
  // Open brackets ("c(" for the parenthesized condition of `if`, `while`, `for`, or `with`), and "`" for a template's
  // `${`, whose `}` goes back into the template.
  const open: Array<string> = []
  // The index of the last token that closed a control-flow condition: a statement, not an expression, follows it.
  let conditionClose = -1
  let i = 0
  let lineBefore = false
  const push = (kind: Token["kind"], start: number, depth = open.length) => {
    tokens.push({ kind, value: code.slice(start, i), start, end: i, lineBefore, depth })
    lineBefore = false
  }
  // The rest of a template from `i` (just past its "`" or a `}` closing a `${`): to its closing "`", or into a `${`.
  const templateChunk = (start: number, depth: number) => {
    while (i < code.length) {
      const c = code[i]!
      if (c === "\\") i += 2
      else if (c === "`") {
        i++
        push("template", start, depth)
        return
      } else if (c === "$" && code[i + 1] === "{") {
        i += 2
        push("template", start, depth)
        open.push("`")
        return
      } else i++
    }
    push("template", start, depth)
  }
  const regexAllowed = () => {
    const previous = tokens.at(-1)
    if (previous === undefined) return true
    if (previous.kind === "name") return BEFORE_EXPRESSION.has(previous.value)
    if (previous.kind === "punct") {
      if (previous.value === ")") return conditionClose === tokens.length - 1
      return previous.value !== "]"
    }
    return false
  }
  // Whether a `(` at this point opens a control-flow condition: `if (`, `while (`, `for (`, `for await (`, `with (`.
  const opensCondition = () => {
    let keyword = tokens.length - 1
    if (tokens[keyword]?.value === "await" && tokens[keyword - 1]?.value === "for") keyword--
    const name = tokens[keyword]
    return (
      name?.kind === "name" &&
      CONDITION_KEYWORDS.has(name.value) &&
      !(tokens[keyword - 1]?.kind === "punct" && (tokens[keyword - 1]!.value === "." || tokens[keyword - 1]!.value === "?."))
    )
  }
  while (i < code.length) {
    const c = code[i]!
    const start = i
    if (LINE_BREAK.test(c)) {
      lineBefore = true
      i++
    } else if (c === " " || c === "\t" || c === "\f" || c === "\v" || c === "\ufeff" || c === "\u00a0") {
      i++
    } else if (c === "/" && code[i + 1] === "/") {
      while (i < code.length && !LINE_BREAK.test(code[i]!)) i++
    } else if (c === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2)
      const end = close < 0 ? code.length : close + 2
      if (LINE_BREAK.test(code.slice(i, end))) lineBefore = true
      i = end
    } else if (c === "'" || c === '"') {
      i++
      while (i < code.length && code[i] !== c && !LINE_BREAK.test(code[i]!)) i += code[i] === "\\" ? 2 : 1
      i++
      push("string", start)
    } else if (c === "`") {
      i++
      templateChunk(start, open.length)
    } else if (c === "}" && open.at(-1) === "`") {
      open.pop()
      i++
      templateChunk(start, open.length)
    } else if (c === "/" && regexAllowed()) {
      i++
      let inClass = false
      while (i < code.length && !LINE_BREAK.test(code[i]!)) {
        const r = code[i]!
        if (r === "\\") i++
        else if (r === "[") inClass = true
        else if (r === "]") inClass = false
        else if (r === "/" && !inClass) break
        i++
      }
      i++
      while (i < code.length && NAME_PART.test(code[i]!)) i++
      push("regex", start)
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
      while (i < code.length && (/[\w.]/.test(code[i]!) || (/[+-]/.test(code[i]!) && /[eE]/.test(code[i - 1]!)))) i++
      push("number", start)
    } else if (NAME_START.test(c)) {
      i++
      while (i < code.length && NAME_PART.test(code[i]!)) i++
      push("name", start)
    } else if (c === "(" || c === "[" || c === "{") {
      const condition = c === "(" && opensCondition()
      i++
      push("punct", start)
      open.push(condition ? "c(" : c)
    } else if (c === ")" || c === "]" || c === "}") {
      i++
      push("punct", start)
      if (open.pop() === "c(" && c === ")") conditionClose = tokens.length - 1
    } else {
      i += code.startsWith("=>", i) ? 2 : 1
      push("punct", start)
    }
  }
  // A tokenizer bug must never turn into a span that splits a character: clamp every end into the code.
  return tokens.map((token) => (token.end > code.length ? { ...token, end: code.length } : token))
}

/** What a top-level statement the mapper treats specially is. */
export type StatementKind =
  /** `import type ...`, or `import { type A, type B } from "..."` with only type specifiers. */
  | "typeImport"
  /** An import of values (or a side-effect `import "..."`). */
  | "valueImport"
  /** `declare const ...`, `declare function ...`, `declare namespace ...`, ... */
  | "declare"
  /** A `type X = ...` alias or an `interface X { ... }`. */
  | "type"
  /** A leading `/// <reference ... />` directive. */
  | "reference"
  /** An `export` statement (only its `export` keyword is located). */
  | "export"

export type Statement = {
  readonly kind: StatementKind
  readonly start: number
  readonly end: number
  /** For an import, the module specifier, unquoted; for a reference directive, its `types` package, if any. */
  readonly specifier?: string
  /** For a `type` or `interface`, the name it declares. */
  readonly name?: string
  /**
   * For a `declare`: it is a `declare global { ... }` or a `declare module "m" { ... }`, which changes types beyond the
   * file it is in.
   */
  readonly augments?: boolean
}

/**
 * The top-level statements of a `.fork` program the mapper hoists or reports, in source order. Imports, `declare`
 * statements and reference directives span the whole statement (with its `;`); an `export` spans its keyword only.
 */
export const topLevelStatements = (code: string): Array<Statement> => {
  const statements: Array<Statement> = [...referenceDirectives(code)]
  const tokens = tokenize(code)
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.depth !== 0 || token.kind !== "name" || !startsStatement(tokens, at)) continue
    if (token.value === "import") {
      const found = importEnd(tokens, at)
      if (found === undefined) continue
      statements.push({ kind: found.kind, start: token.start, end: tokens[found.end]!.end, specifier: found.specifier })
      at = found.end
    } else if (token.value === "declare") {
      const end = declareEnd(tokens, at)
      if (end === undefined) continue
      const form = tokens[at + 1]!
      const augments = form.value === "global" || (form.value === "module" && tokens[at + 2]?.kind === "string")
      statements.push({ kind: "declare", start: token.start, end: tokens[end]!.end, ...(augments ? { augments } : {}) })
      at = end
    } else if (token.value === "type" || token.value === "interface") {
      const end = typeEnd(tokens, at)
      if (end === undefined) continue
      statements.push({ kind: "type", start: token.start, end: tokens[end]!.end, name: tokens[at + 1]!.value })
      at = end
    } else if (token.value === "export" && isExport(tokens, at)) {
      statements.push({ kind: "export", start: token.start, end: token.end })
    }
  }
  return statements
}

/**
 * The spans of the program's top-level type-only imports and `declare ...` statements: exactly what forkscript's
 * runtime stripper (`topLevelTypeDeclarations`) blanks.
 */
export const topLevelTypeDeclarations = (code: string): Array<readonly [number, number]> =>
  topLevelStatements(code)
    .filter((statement) => statement.kind === "declare" || statement.kind === "typeImport")
    .map((statement) => [statement.start, statement.end] as const)

/** The spans of the program's top-level value imports: what forkscript's `topLevelValueImports` finds. */
export const topLevelValueImports = (code: string): Array<readonly [number, number]> =>
  topLevelStatements(code)
    .filter((statement) => statement.kind === "valueImport")
    .map((statement) => [statement.start, statement.end] as const)

// `/// <reference ... />` line comments before the first token: TypeScript honors a triple-slash directive only there.
// Only real `//` comments count; the same text inside a `/* ... */` comment is just a comment.
const referenceDirectives = (code: string): Array<Statement> => {
  const statements: Array<Statement> = []
  let i = 0
  while (i < code.length) {
    const c = code[i]!
    if (LINE_BREAK.test(c) || c === " " || c === "\t" || c === "\f" || c === "\v" || c === "\ufeff" || c === "\u00a0") {
      i++
    } else if (code.startsWith("/*", i)) {
      const close = code.indexOf("*/", i + 2)
      i = close < 0 ? code.length : close + 2
    } else if (code.startsWith("//", i)) {
      let end = i
      while (end < code.length && !LINE_BREAK.test(code[end]!)) end++
      const directive = /^\/\/\/[ \t]*<reference\b.*?\/>/.exec(code.slice(i, end))
      if (directive !== null) {
        const types = /\btypes[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)')/.exec(directive[0])
        const specifier = types === null ? undefined : (types[1] ?? types[2])
        statements.push({ kind: "reference", start: i, end: i + directive[0].length, ...(specifier === undefined ? {} : { specifier }) })
      }
      i = end
    } else break
  }
  return statements
}

/** Whether the token at `at` can start a statement: first, after a `;` or `}`, or on a new line (but not after a `.`). */
export const startsStatement = (tokens: ReadonlyArray<Token>, at: number): boolean => {
  const previous = tokens[at - 1]
  if (previous === undefined) return true
  if (previous.kind === "punct" && (previous.value === ";" || previous.value === "}")) return true
  return tokens[at]!.lineBefore && !(previous.kind === "punct" && previous.value === ".")
}

const unquote = (token: Token): string => token.value.slice(1, -1)

// The end of the import statement at `at` and what it imports, or undefined when `import` doesn't start one there
// (`import("m")`, `import.meta`, `import x = require("m")`).
const importEnd = (
  tokens: ReadonlyArray<Token>,
  at: number,
): { readonly end: number; readonly kind: "typeImport" | "valueImport"; readonly specifier: string } | undefined => {
  const next = tokens[at + 1]
  if (next === undefined || next.value === "(" || next.value === ".") return undefined
  // A side-effect import: `import "m"`.
  if (next.kind === "string") return { end: withAttributes(tokens, at + 1), kind: "valueImport", specifier: unquote(next) }
  let from = at + 1
  for (; from < tokens.length; from++) {
    const token = tokens[from]!
    if (token.depth === 0 && token.kind === "name" && token.value === "from" && tokens[from + 1]?.kind === "string") break
    // `import x = require("m")`, or no `from` before the statement ends.
    if (token.depth === 0 && (token.value === "=" || token.value === ";")) return undefined
  }
  if (from >= tokens.length) return undefined
  const clause = tokens.slice(at + 1, from)
  return {
    end: withAttributes(tokens, from + 1),
    kind: importsOnlyTypes(clause) ? "typeImport" : "valueImport",
    specifier: unquote(tokens[from + 1]!),
  }
}

// Whether an import clause (between `import` and `from`) imports only types: `type ...`, or braces holding only
// `type X` specifiers. `import type from "m"` and `import type, { A } from "m"` import a value called `type`, and so do
// `{ type }` and `{ type as t }`.
const importsOnlyTypes = (clause: ReadonlyArray<Token>): boolean => {
  const [first, second] = clause
  // `import type X ...`, `import type { ... }`, `import type * as ns`; but `import type, { A } from "m"` imports a
  // default value called `type`, as `import type from "m"` does. (`import type from from "m"` is a type import.)
  if (first?.value === "type" && second !== undefined && second.value !== ",") return true
  // A default or namespace import (`A`, `* as ns`) beside the braces imports a value.
  if (clause.some((token) => token.depth === 0 && token.value !== "{" && token.value !== "}" && token.value !== ",")) return false
  const groups: Array<Array<Token>> = [[]]
  for (const token of clause) {
    if (token.depth !== 1 || token.value === "}") continue
    if (token.value === ",") groups.push([])
    else groups.at(-1)!.push(token)
  }
  const specifiers = groups.filter((group) => group.length > 0)
  const isType = (group: ReadonlyArray<Token>) =>
    group[0]!.value === "type" && group.length >= 2 && !(group.length === 3 && group[1]!.value === "as")
  return specifiers.length > 0 && specifiers.every(isType)
}

// Past a module specifier at `at`: its import attributes (`with { type: "json" }`) and its `;`, if any.
const withAttributes = (tokens: ReadonlyArray<Token>, at: number): number => {
  let end = at
  const attributes = tokens[end + 1]
  if (
    attributes?.kind === "name" &&
    !attributes.lineBefore &&
    (attributes.value === "with" || attributes.value === "assert") &&
    tokens[end + 2]?.value === "{"
  ) {
    let close = end + 3
    while (close < tokens.length && !(tokens[close]!.depth === 1 && tokens[close]!.value === "}")) close++
    if (close < tokens.length) end = close
  }
  return tokens[end + 1]?.value === ";" && tokens[end + 1]!.kind === "punct" ? end + 1 : end
}

// `export` as a statement keyword, not a name (`export = 1` assigns to a variable called `export`... which is a syntax
// error anyway, but `x.export` and `{ export: 1 }` aren't statements).
const isExport = (tokens: ReadonlyArray<Token>, at: number): boolean => {
  const next = tokens[at + 1]
  return next !== undefined && next.value !== ":" && next.value !== "("
}

// The forms `declare` starts; anything else (`declare` as a name, or on a line of its own) isn't a declaration.
const DECLARABLE = new Set([
  "const", "let", "var", "function", "async", "class", "abstract", "enum", "namespace", "module", "global", "type",
  "interface",
])
// The forms that need a `{ ... }` body, which may start on the next line.
const WITH_BODY = new Set(["class", "abstract", "enum", "namespace", "module", "global", "interface"])
// A declaration continues onto the next line after one of these, or when the next line starts with one of the next.
const CONTINUES_AFTER = new Set([
  ":", "|", "&", ",", ".", "=>", "=", "?", "<", "extends", "implements", "keyof", "typeof", "in", "is", "as",
  "readonly", "unique", "infer", "new", "asserts", ...DECLARABLE,
])
const CONTINUES_BEFORE = new Set(["|", "&", ".", "=>", ",", "?", ":", "=", "extends", "implements"])

// The index of the last token of the `declare` statement at `at`, or undefined when `declare` doesn't start one.
const declareEnd = (tokens: ReadonlyArray<Token>, at: number): number | undefined => {
  const form = tokens[at + 1]
  if (form === undefined || form.lineBefore || form.kind !== "name" || !DECLARABLE.has(form.value)) return undefined
  return declarationEnd(tokens, at + 1)
}

// The index of the last token of the `type X = ...` or `interface X { ... }` statement at `at`, or undefined when the
// word is a name there (`type = 1`, `interface(x)`, or the name on the next line, where a line break ends `type`).
const typeEnd = (tokens: ReadonlyArray<Token>, at: number): number | undefined => {
  const name = tokens[at + 1]
  const after = tokens[at + 2]?.value
  if (name === undefined || name.lineBefore || name.kind !== "name") return undefined
  if (tokens[at]!.value === "type") return after === "=" || after === "<" ? declarationEnd(tokens, at) : undefined
  if (after !== "{" && after !== "<" && after !== "extends") return undefined
  // An interface ends with its body's `}`, whatever follows it on the same line.
  for (let next = at + 2; next < tokens.length; next++) {
    if (tokens[next]!.depth === 0 && tokens[next]!.value === "{") {
      let close = next + 1
      while (close < tokens.length && !(tokens[close]!.depth === 1 && tokens[close]!.value === "}")) close++
      return close < tokens.length ? close : tokens.length - 1
    }
  }
  return undefined
}

// The index of the last token of the declaration whose form (`const`, `type`, `class`, ...) is at `form`. It ends at a
// top-level `;`, or at a line break neither side of which continues it (TypeScript's own rule, roughly).
const declarationEnd = (tokens: ReadonlyArray<Token>, form: number): number => {
  let needsBody = WITH_BODY.has(tokens[form]!.value)
  let angles = 0
  let last = form
  for (let next = form + 1; next < tokens.length; next++) {
    const token = tokens[next]!
    if (token.depth === 0) {
      if (token.kind === "punct" && token.value === ";" && angles === 0) return next
      if (token.lineBefore && angles === 0) {
        const previous = tokens[last]!
        const continues =
          (previous.kind !== "string" && CONTINUES_AFTER.has(previous.value)) ||
          (token.kind !== "string" && CONTINUES_BEFORE.has(token.value)) ||
          (needsBody && token.value === "{")
        if (!continues) return last
      }
      if (token.kind === "punct") {
        if (token.value === "<") angles++
        else if (token.value === ">" && angles > 0) angles--
        else if (token.value === "{") needsBody = false
      }
    }
    last = next
  }
  return last
}
