// First-class TypeScript type-stripping for guest code (works natively on Bun 1.4+ and Node 24+ with zero extra deps).

type BunGlobal = {
  readonly Transpiler?: new (options: {
    readonly loader: "ts"
    readonly trimUnusedImports?: boolean
    readonly deadCodeElimination?: boolean
  }) => {
    transformSync(code: string): string
  }
}

let bunTranspiler: { transformSync(code: string): string } | undefined

const WRAP_PREFIX = "async function __forkscript_top__(){"
const WRAP_SUFFIX = "\n}"

// Both transpilers parse guest code as a module, which rejects a program's top-level `return`.
const isTopLevelReturn = (error: unknown): boolean =>
  /top-level return|return statement is not allowed/i.test(error instanceof Error ? error.message : String(error))

/**
 * `code` with its top-level type-only imports and `declare` statements blanked (see `topLevelTypeDeclarations`).
 *
 * A program wrapped in a function can't hold an import or a `declare`, which both transpilers reject there. Both are
 * erased whole anyway, so blanking them first (keeping their line breaks, so lines and columns stay put) lets the
 * program be wrapped: `import type {} from "forkscript/globals"` or `declare const city: string` in a guest file.
 */
export const blankTopLevelTypeDeclarations = (code: string): string => blank(code, topLevelTypeDeclarations(code))

// `code` with each span's characters but its line breaks replaced by spaces.
const blank = (code: string, spans: ReadonlyArray<readonly [number, number]>): string => {
  if (spans.length === 0) return code
  let out = ""
  let at = 0
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    out += code.slice(at, start) + code.slice(start, end).replace(/[^\n\r\u2028\u2029]/g, " ")
    at = end
  }
  return out + code.slice(at)
}

const stripWithBun = (transpiler: { transformSync(code: string): string }, code: string): string => {
  try {
    return transpiler.transformSync(code)
  } catch (err) {
    // Retry inside an async function wrapper and unwrap the emitted body (keeping line numbers aligned).
    if (!isTopLevelReturn(err)) throw err
    const wrapped = transpiler.transformSync(`${WRAP_PREFIX}${blankTopLevelTypeDeclarations(code)}${WRAP_SUFFIX}`).trim()
    const open = wrapped.indexOf("{")
    const close = wrapped.lastIndexOf("}")
    if (open < 0 || close <= open) throw err
    return wrapped.slice(open + 1, close)
  }
}

const stripWithNode = (strip: (code: string) => string, code: string): string => {
  try {
    return strip(code)
  } catch (err) {
    // Node replaces types with whitespace, so the wrapper comes back exactly as it went in, and slicing it off leaves
    // the program's lines and columns where they were.
    if (!isTopLevelReturn(err)) throw err
    // A function can't hold an import either, so value imports are blanked too, stripped on their own (which keeps
    // their length), and put back where they were: the VM runs an import anywhere in a program.
    const imports = topLevelValueImports(code)
    const wrapped = strip(`${WRAP_PREFIX}${blank(code, [...topLevelTypeDeclarations(code), ...imports])}${WRAP_SUFFIX}`)
    if (!wrapped.startsWith(WRAP_PREFIX) || !wrapped.endsWith(WRAP_SUFFIX)) throw err
    let body = wrapped.slice(WRAP_PREFIX.length, wrapped.length - WRAP_SUFFIX.length)
    for (const [start, end] of imports) {
      const stripped = strip(code.slice(start, end))
      if (stripped.length !== end - start) throw err
      body = body.slice(0, start) + stripped + body.slice(end)
    }
    return body
  }
}

/**
 * Strips TypeScript type annotations, interfaces, type aliases, and type-only imports so standard strict-mode
 * JavaScript reaches Acorn and the ForkScript bytecode compiler.
 */
export const stripTypeScript = (code: string): string => {
  const bun = (globalThis as unknown as { readonly Bun?: BunGlobal }).Bun
  if (bun?.Transpiler !== undefined) {
    // Without dead-code elimination, a program's final expression (its REPL-style result) survives as in plain JS.
    bunTranspiler ??= new bun.Transpiler({ loader: "ts", trimUnusedImports: false, deadCodeElimination: false })
    return stripWithBun(bunTranspiler, code)
  }
  // Node 24+ native type stripping fallback (absent in a browser, which has no `process`).
  const process = (globalThis as unknown as {
    readonly process?: { getBuiltinModule?: (id: string) => { stripTypeScriptTypes?: (s: string) => string } }
  }).process
  const mod = process?.getBuiltinModule?.("node:module")
  const strip = mod?.stripTypeScriptTypes
  if (strip !== undefined) return stripWithNode(strip, code)
  throw new Error("TypeScript guest stripping requires Bun >= 1.4 or Node >= 24.")
}

// --- Finding top-level `import type` and `declare` statements ---
//
// A small tokenizer, enough to tell code from strings, template literals (and the code inside their `${}`), comments,
// and regular expressions, and to know how deeply nested each token is. Only a statement at the top level (outside
// every brace, parenthesis, bracket, and template) is blanked, so text that merely looks like one inside a string or a
// template is left alone.

type Token = {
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

const tokenize = (code: string): Array<Token> => {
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
  return tokens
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

/**
 * The spans (start and end offsets) of the program's top-level type-only imports (`import type ... from "..."`, or
 * `import { type A, type B } from "..."`) and `declare ...` statements, which TypeScript erases whole; each may span
 * lines. `@forkscript/content-mapper` hoists the same statements out of a `.fork` program (a test keeps the two in step).
 */
export const topLevelTypeDeclarations = (code: string): Array<readonly [number, number]> =>
  topLevelStatements(code)
    .filter((statement) => statement.kind !== "valueImport")
    .map((statement) => [statement.start, statement.end] as const)

/** The spans of the program's top-level imports of values (`import { x } from "m"`, `import "m"`, ...). */
export const topLevelValueImports = (code: string): Array<readonly [number, number]> =>
  topLevelStatements(code)
    .filter((statement) => statement.kind === "valueImport")
    .map((statement) => [statement.start, statement.end] as const)

type Statement = { readonly kind: "typeImport" | "valueImport" | "declare"; readonly start: number; readonly end: number }

const topLevelStatements = (code: string): Array<Statement> => {
  const tokens = tokenize(code)
  const statements: Array<Statement> = []
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.depth !== 0 || token.kind !== "name" || !startsStatement(tokens, at)) continue
    if (token.value === "import") {
      const found = importEnd(tokens, at)
      if (found === undefined) continue
      statements.push({ kind: found.kind, start: token.start, end: tokens[found.end]!.end })
      at = found.end
    } else if (token.value === "declare") {
      const end = declareEnd(tokens, at)
      if (end === undefined) continue
      statements.push({ kind: "declare", start: token.start, end: tokens[end]!.end })
      at = end
    }
  }
  return statements
}

const startsStatement = (tokens: ReadonlyArray<Token>, at: number): boolean => {
  const previous = tokens[at - 1]
  if (previous === undefined) return true
  if (previous.kind === "punct" && (previous.value === ";" || previous.value === "}")) return true
  return tokens[at]!.lineBefore && !(previous.kind === "punct" && previous.value === ".")
}

// The index of the last token of the import statement at `at` and whether it imports only types, or undefined when
// `import` doesn't start one there (`import("m")`, `import.meta`, `import x = require("m")`).
const importEnd = (
  tokens: ReadonlyArray<Token>,
  at: number,
): { readonly end: number; readonly kind: "typeImport" | "valueImport" } | undefined => {
  const next = tokens[at + 1]
  if (next === undefined || next.value === "(" || next.value === ".") return undefined
  // A side-effect import: `import "m"`.
  if (next.kind === "string") return { end: withAttributes(tokens, at + 1), kind: "valueImport" }
  let from = at + 1
  for (; from < tokens.length; from++) {
    const token = tokens[from]!
    if (token.depth === 0 && token.kind === "name" && token.value === "from" && tokens[from + 1]?.kind === "string") break
    // `import x = require("m")`, or no `from` before the statement ends.
    if (token.depth === 0 && (token.value === "=" || token.value === ";")) return undefined
  }
  if (from >= tokens.length) return undefined
  const kind = importsOnlyTypes(tokens.slice(at + 1, from)) ? "typeImport" : "valueImport"
  return { end: withAttributes(tokens, from + 1), kind }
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

// The index of the last token of the `declare` statement at `at`, or undefined when `declare` doesn't start one. It
// ends at a top-level `;`, or at a line break neither side of which continues it (TypeScript's own rule, roughly).
const declareEnd = (tokens: ReadonlyArray<Token>, at: number): number | undefined => {
  const form = tokens[at + 1]
  if (form === undefined || form.lineBefore || form.kind !== "name" || !DECLARABLE.has(form.value)) return undefined
  let needsBody = WITH_BODY.has(form.value)
  let angles = 0
  let last = at + 1
  for (let next = at + 2; next < tokens.length; next++) {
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
