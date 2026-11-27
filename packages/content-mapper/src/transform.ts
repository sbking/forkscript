// Turns a `.fork` program into the virtual TypeScript module TypeScript checks in its place.
//
// The module declares ForkScript's guest built-ins and shadows the host globals the VM lacks, all at module scope, so
// nothing reaches the project's other files. The program's imports and `declare` statements move up to module scope
// with them, and so do its top-level `type` and `interface` declarations a `declare` may name (unless they name the
// program's own variables), and the rest of it goes inside `async function __forkscript_main__() { ... }`, where a
// top-level `return` and `await` are legal and a local `const process = 42` shadows the module's `process` cleanly. The
// module's default export is a `ForkProgram` typed with what that function returns. Every piece of the program is copied
// verbatim and mapped back one to one, so positions, hover, rename and the rest work on the `.fork` text itself;
// TypeScript's diagnostics in the synthesized code around it are ignored. Only what would change types outside the file
// is left out: a `declare global` or `declare module "m"` (an error the mapper reports) and a reference to
// `forkscript/globals`, whose guest built-ins the module already declares.

import { FORBIDDEN_GLOBALS, isIdentifier } from "./globals.js"
import {
  DiagnosticCode,
  DiagnosticDirectivePolicy,
  SpanMapKind,
  type DiagnosticDirectiveTuple,
  type MapperDiagnostic,
  type SpanMapTuple,
  type TransformResult,
} from "./protocol.js"
import { startsStatement, tokenize, topLevelStatements, type Statement, type Token } from "./scanner.js"

export type TransformOptions = {
  /** Where the ForkScript types come from (default `"forkscript"`). */
  readonly sdkModule?: string
  /** The host globals to shadow (default `FORBIDDEN_GLOBALS`). */
  readonly forbidden?: ReadonlyArray<string>
  /**
   * Under `isolatedDeclarations`, a declaration can't use an inferred return type, so the program's export is typed
   * `ForkProgram<Json>` instead of with what it returns.
   */
  readonly isolatedDeclarations?: boolean
  /** Host globals from the project's `globalsFile`: its exported `ForkScriptGlobals` type and the names it declares. */
  readonly hostGlobals?: { readonly specifier: string; readonly names: ReadonlyArray<string> }
}

/** The function the program's body runs in, whose return type is the program's result type. */
export const MAIN = "__forkscript_main__"
/** The module's default export: the program's source, typed as a `ForkProgram`. */
export const PROGRAM = "__forkscript_program__"

const SYMBOL_KEYS = `"asyncIterator" | "iterator" | "toPrimitive" | "toStringTag"`

/** The virtual TypeScript module for a `.fork` program, with its mappings, directives, and the mapper's diagnostics. */
export const transformFork = (content: string, options: TransformOptions = {}): TransformResult => {
  const sdkModule = options.sdkModule ?? "forkscript"
  const statements = topLevelStatements(content)
  const tokens = tokenize(content)
  const diagnostics = programDiagnostics(content, tokens, statements)

  // Left out of the module: what would reach other files' types, and references to the built-ins it declares anyway.
  const globalsModules = new Set(["forkscript/globals", `${sdkModule}/globals`])
  const dropped = statements.filter(
    (statement) =>
      (statement.kind === "declare" && statement.augments === true) ||
      ((statement.kind === "reference" || statement.kind === "typeImport") &&
        statement.specifier !== undefined &&
        globalsModules.has(statement.specifier)),
  )
  const kept = statements.filter((statement) => statement.kind !== "export" && !dropped.includes(statement))
  const types = kept.filter((statement) => statement.kind === "type")
  const unhoisted = typesNamingTheProgram(tokens, kept, types)
  const hoisted = kept.filter((statement) => !unhoisted.has(statement))

  // Names the program binds at module scope itself win over the built-ins and the shadows.
  const own = new Set(hoisted.flatMap((statement) => boundNames(content, statement)))
  const host = (options.hostGlobals?.names ?? []).filter((name) => isIdentifier(name) && !own.has(name))
  const taken = new Set([...own, ...host])
  const ownTypes = new Set(hoisted.flatMap((statement) => (statement.kind === "type" ? [statement.name!] : [])))
  const forbidden = (options.forbidden ?? FORBIDDEN_GLOBALS).filter((name) => isIdentifier(name) && !taken.has(name))
  const isolated = options.isolatedDeclarations === true
  const runtimeErased = statements.filter((statement) => statement.kind !== "valueImport")
  const result = isolated ? "json" : mayEndWithExpression(tokens, runtimeErased) ? "last" : "return"

  const out = new VirtualText(content)
  for (const reference of hoisted.filter((statement) => statement.kind === "reference")) {
    out.verbatim(reference.start, reference.end)
    out.text("\n")
  }
  // Left outside the ignored preamble, so a project without the SDK installed hears about it.
  out.text(sdkImport(sdkModule, taken, ownTypes, result))
  out.ignored(preamble({ taken, ownTypes, forbidden, host, hostGlobals: options.hostGlobals, result }))
  for (const statement of hoisted.filter((statement) => statement.kind !== "reference")) {
    out.verbatim(statement.start, statement.end)
    out.text("\n")
  }
  out.ignored(`async function ${MAIN}() {\n`)
  let at = 0
  for (const statement of [...hoisted, ...dropped].sort((a, b) => a.start - b.start)) {
    out.verbatim(at, statement.start)
    at = statement.end
  }
  out.verbatim(at, content.length)
  out.ignored(epilogue(result))
  // TypeScript's own error on an `export` inside the function is noise beside the mapper's: ignore it.
  for (const statement of statements.filter((statement) => statement.kind === "export")) out.ignoreOriginal(statement)

  return {
    text: out.value,
    extension: ".ts",
    mappings: out.mappings,
    diagnosticDirectives: { unusedExpectDirectiveDiagnostics: [], directives: out.directives },
    diagnostics,
  }
}

// Builds the virtual text, recording a verbatim mapping for each copied span and an ignore directive for each
// synthesized one.
class VirtualText {
  value = ""
  readonly mappings: Array<SpanMapTuple> = []
  readonly directives: Array<DiagnosticDirectiveTuple> = []
  private readonly copied: Array<readonly [originalStart: number, virtualStart: number, length: number]> = []
  private readonly original: string

  constructor(original: string) {
    this.original = original
  }

  text(text: string): void {
    this.value += text
  }

  ignored(text: string): void {
    const start = this.value.length
    this.value += text
    this.directives.push([0, 0, start, this.value.length, DiagnosticDirectivePolicy.Ignore])
  }

  verbatim(start: number, end: number): void {
    if (end <= start) return
    const virtualStart = this.value.length
    this.value += this.original.slice(start, end)
    this.mappings.push([virtualStart, end - start, start, end - start, SpanMapKind.Verbatim])
    this.copied.push([start, virtualStart, end - start])
  }

  // An ignore directive over the virtual copy of an original span.
  ignoreOriginal(span: { readonly start: number; readonly end: number }): void {
    const copy = this.copied.find(([start, , length]) => start <= span.start && span.end <= start + length)
    if (copy === undefined) return
    const virtualStart = copy[1] + (span.start - copy[0])
    const directive = [span.start, span.end - span.start, virtualStart, virtualStart + span.end - span.start, 0] as const
    this.directives.push(directive)
    this.directives.sort((a, b) => a[2] - b[2])
  }
}

// The SDK types the preamble uses, as `[export, local name, guest name it declares, whether that name is a type]`. A
// guest name the program binds itself isn't declared, so its import is left out too (an unused import would trip
// `noUnusedLocals`).
const SDK_TYPES: ReadonlyArray<readonly [string, string, string | undefined, boolean]> = [
  ["defineEffect", "__fs_defineEffect", "defineEffect", false],
  ["returns", "__fs_returns", "returns", false],
  ["EffectGlobal", "__fs_EffectGlobal", "Effect", false],
  ["HandlersGlobal", "__fs_HandlersGlobal", "Handlers", false],
  ["ContinuationGlobal", "__fs_ContinuationGlobal", "Continuation", false],
  ["Continuation", "__fs_Continuation", "Continuation", true],
  ["Cap", "__fs_Cap", "Cap", true],
  ["ForkProgram", "__fs_ForkProgram", undefined, false],
  ["Json", "__fs_Json", undefined, false],
  ["Jsonify", "__fs_Jsonify", undefined, false],
]

/**
 * How the program's result is typed: by what it returns; by that, or as any JSON when it may instead give its last
 * expression's value; or as any JSON outright (under `isolatedDeclarations`).
 */
type ResultTyping = "return" | "last" | "json"

const sdkImport = (sdkModule: string, taken: ReadonlySet<string>, ownTypes: ReadonlySet<string>, result: ResultTyping): string => {
  const used = SDK_TYPES.filter(
    ([name, , guest, type]) =>
      (guest === undefined || !(taken.has(guest) || (type && ownTypes.has(guest)))) && !(result === "json" && name === "Jsonify"),
  )
  return `import type { ${used.map(([name, local]) => `${name} as ${local}`).join(", ")} } from ${JSON.stringify(sdkModule)};\n`
}

const preamble = (options: {
  readonly taken: ReadonlySet<string>
  readonly ownTypes: ReadonlySet<string>
  readonly forbidden: ReadonlyArray<string>
  readonly host: ReadonlyArray<string>
  readonly hostGlobals: TransformOptions["hostGlobals"]
  readonly result: ResultTyping
}): string => {
  const lines: Array<string> = []
  const unless = (name: string, line: string) => {
    if (!options.taken.has(name)) lines.push(line)
  }
  const unlessType = (name: string, line: string) => {
    if (!options.taken.has(name) && !options.ownTypes.has(name)) lines.push(line)
  }
  unless("defineEffect", "declare const defineEffect: typeof __fs_defineEffect;")
  unless("returns", "declare const returns: typeof __fs_returns;")
  unless("Effect", "declare const Effect: __fs_EffectGlobal;")
  unless("Handlers", "declare const Handlers: __fs_HandlersGlobal;")
  unless("Continuation", "declare const Continuation: __fs_ContinuationGlobal;")
  unlessType("Continuation", "type Continuation<Arg = any, Out = any> = __fs_Continuation<Arg, Out>;")
  unlessType("Cap", "type Cap<E> = __fs_Cap<E>;")
  // `globalThis` itself is shadowed below, so the restricted `Symbol` names the global type, not `typeof globalThis.Symbol`.
  unless("Symbol", `declare const Symbol: Pick<SymbolConstructor, ${SYMBOL_KEYS}>;`)
  if (options.host.length > 0 && options.hostGlobals !== undefined) {
    lines.push(`import type { ForkScriptGlobals as __fs_HostGlobals } from ${JSON.stringify(options.hostGlobals.specifier)};`)
    for (const name of options.host) lines.push(`declare const ${name}: __fs_HostGlobals[${JSON.stringify(name)}];`)
  }
  lines.push("declare const __fs_forbidden__: unique symbol;")
  lines.push(
    "type __ForkScriptForbiddenGlobal<Name extends string> = { readonly [__fs_forbidden__]: " +
      "`'${Name}' isn't available in ForkScript's confined VM; give the program a capability with Host.fn or Host.effect instead` };",
  )
  for (const name of options.forbidden) lines.push(`declare const ${name}: __ForkScriptForbiddenGlobal<"${name}">;`)
  if (options.result !== "json") {
    // A program that never returns gives `undefined`, or its last expression's value, which no type here can see.
    lines.push(
      "type __fs_Result<R> = [R] extends [void] ? ([R] extends [undefined] ? __fs_Jsonify<R> : __fs_Json) : __fs_Jsonify<R>;",
    )
  }
  if (options.result === "last") {
    // When control can reach the end of a program that ends with an expression, its value is the result, untyped.
    lines.push("type __fs_ResultOrLast<R> = undefined extends R ? __fs_Json : __fs_Result<R>;")
  }
  return `${lines.join("\n")}\n`
}

const epilogue = (result: ResultTyping): string => {
  if (result === "json") return `\n}\nvoid ${MAIN};\ndeclare const ${PROGRAM}: __fs_ForkProgram<__fs_Json>;\nexport default ${PROGRAM};\n`
  const typed = result === "last" ? "__fs_ResultOrLast" : "__fs_Result"
  return `\n}\ndeclare const ${PROGRAM}: __fs_ForkProgram<${typed}<Awaited<ReturnType<typeof ${MAIN}>>>>;\nexport default ${PROGRAM};\n`
}

// The mapper's own errors: an `export`, a relative value import, a `declare global` or `declare module "m"`, or a
// program with nothing to run.
const programDiagnostics = (
  content: string,
  tokens: ReadonlyArray<Token>,
  statements: ReadonlyArray<Statement>,
): Array<MapperDiagnostic> => {
  const diagnostics: Array<MapperDiagnostic> = []
  for (const statement of statements) {
    const length = statement.end - statement.start
    if (statement.kind === "export") {
      diagnostics.push({
        messageText: "A ForkScript program can't export anything; return its result from the top level instead.",
        start: statement.start,
        length,
        code: DiagnosticCode.Export,
      })
    } else if (statement.kind === "valueImport" && statement.specifier !== undefined && isRelative(statement.specifier)) {
      diagnostics.push({
        messageText:
          "A ForkScript program can't import values from other files; import only types (`import type`), and pass the program capabilities with Host.fn or Host.effect.",
        start: statement.start,
        length,
        code: DiagnosticCode.RelativeValueImport,
      })
    } else if (statement.kind === "declare" && statement.augments === true) {
      const global = /^declare\s+global\b/.test(content.slice(statement.start, statement.end))
      diagnostics.push({
        messageText: global
          ? "A ForkScript program can't declare globals: `declare global` would reach every file in the project. Declare what the program sees with `declare const`, or list host globals in the mapper's `globalsFile`."
          : "A ForkScript program can't augment a module: `declare module` would reach every file in the project. Declare what the program sees with `declare const` instead.",
        start: statement.start,
        length,
        code: DiagnosticCode.GlobalDeclaration,
      })
    }
  }
  const erased = statements.filter((statement) => statement.kind !== "valueImport" && statement.kind !== "export")
  const runs = tokens.some((token) => !erased.some((span) => span.start <= token.start && token.end <= span.end))
  if (!runs) {
    diagnostics.push({
      messageText: "This ForkScript program is empty: once its types are erased, it has no code to run.",
      start: 0,
      length: 0,
      code: DiagnosticCode.EmptyProgram,
    })
  }
  return diagnostics
}

const inside = (spans: ReadonlyArray<Statement>, token: Token) => spans.some((span) => span.start <= token.start && token.end <= span.end)

// The top-level `type` and `interface` declarations that must stay inside the program's function, because they name
// (say with `typeof`) one of its variables, functions, classes or enums, or another type that stays there. The rest
// move up to module scope, where a hoisted `declare` can name them.
const typesNamingTheProgram = (
  tokens: ReadonlyArray<Token>,
  statements: ReadonlyArray<Statement>,
  types: ReadonlyArray<Statement>,
): Set<Statement> => {
  if (types.length === 0) return new Set()
  const body = tokens.filter((token) => !inside(statements, token))
  const local = programBindings(body)
  const stays = new Set<Statement>()
  for (let changed = true; changed; ) {
    changed = false
    for (const type of types) {
      if (stays.has(type)) continue
      const own = tokens.filter((token) => type.start <= token.start && token.end <= type.end)
      if (typeReferences(own).some((name) => local.has(name))) {
        stays.add(type)
        local.add(type.name!)
        changed = true
      }
    }
  }
  return stays
}

const DECLARES = new Set(["const", "let", "var", "using"])

// The names the program's own top-level statements declare (generously: a destructuring pattern's every name counts).
const programBindings = (tokens: ReadonlyArray<Token>): Set<string> => {
  const names = new Set<string>()
  // The names a binding at `at` declares: a name, or every name in a pattern other than its property keys.
  const binding = (at: number) => {
    const first = tokens[at]
    if (first === undefined) return
    if (first.kind === "name") names.add(first.value)
    if (first.value !== "{" && first.value !== "[") return
    for (let i = at + 1; i < tokens.length && tokens[i]!.depth > first.depth; i++) {
      if (tokens[i]!.kind === "name" && tokens[i + 1]?.value !== ":") names.add(tokens[i]!.value)
    }
  }
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.depth !== 0 || token.kind !== "name") continue
    if (DECLARES.has(token.value)) {
      const next = tokens[at + 1]?.value === "enum" ? at + 2 : at + 1
      binding(next)
      // Further declarators: `const a = 1, b = 2`.
      for (let i = next + 1; i < tokens.length; i++) {
        const later = tokens[i]!
        if (later.depth !== 0) continue
        if (later.value === ";" || (later.lineBefore && tokens[i - 1]?.value !== ",")) break
        if (later.value === ",") binding(i + 1)
      }
    } else if (token.value === "function" || token.value === "class" || token.value === "enum" || token.value === "namespace") {
      const name = tokens[at + 1]?.value === "*" ? tokens[at + 2] : tokens[at + 1]
      if (name?.kind === "name") names.add(name.value)
    }
  }
  return names
}

// The names a type declaration's tokens refer to: not its own name, a member after `.`, or a property key.
const typeReferences = (tokens: ReadonlyArray<Token>): Array<string> =>
  tokens.flatMap((token, at) => {
    if (at < 2 || token.kind !== "name") return []
    const previous = tokens[at - 1]!
    if (previous.value === "." || previous.value === "?.") return []
    const next = tokens[at + 1]?.value
    const key =
      (next === ":" || (next === "?" && tokens[at + 2]?.value === ":")) &&
      (token.lineBefore || ["{", ",", ";", "(", "readonly"].includes(previous.value))
    return key ? [] : [token.value]
  })

// Statements that aren't expression statements: their value is never the program's result.
const STATEMENT_KEYWORDS = new Set([
  "if", "for", "while", "do", "switch", "try", "const", "let", "var", "using", "function", "class", "return", "throw",
  "break", "continue", "import", "export", "debugger", "enum", "declare", "type", "interface", "namespace", "module",
])
// Words that carry on the statement before them rather than starting another.
const CONTINUATIONS = new Set(["else", "catch", "finally"])
// Punctuation that may start an expression statement after a line break (`(`, `[` and a template continue the line).
const EXPRESSION_STARTS = new Set(["+", "-", "!", "~", "{"])

/**
 * Whether the program's last statement may be an expression statement, whose value the VM gives back when control falls
 * off the end. Statements the run erases (`type`, `declare`, `import type`) don't count. Unsure means yes.
 */
const mayEndWithExpression = (all: ReadonlyArray<Token>, erased: ReadonlyArray<Statement>): boolean => {
  const tokens = all.filter((token) => !inside(erased, token))
  let open = false
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.depth !== 0 || !startsStatement(tokens, at)) continue
    const previous = tokens[at - 1]
    const afterTerminator = previous === undefined || previous.value === ";" || previous.value === "}"
    if (token.kind === "punct" && token.value === ";") continue
    const statement =
      (token.kind === "name" && STATEMENT_KEYWORDS.has(token.value)) ||
      (token.kind === "name" && token.value === "async" && tokens[at + 1]?.value === "function") ||
      (token.kind === "name" && tokens[at + 1]?.value === ":") ||
      (token.kind === "punct" && token.value === "{")
    if (statement) {
      open = false
      continue
    }
    if (token.kind === "name" && CONTINUATIONS.has(token.value)) continue
    if (!afterTerminator) {
      // A line break inside an expression: after an operator, or before one (a chained `.call()`, say).
      if (previous!.kind === "punct" && previous!.value !== ")" && previous!.value !== "]") continue
      if (token.kind === "punct" && !EXPRESSION_STARTS.has(token.value)) continue
      if (token.kind === "template") continue
    }
    open = true
  }
  return open
}

const isRelative = (specifier: string) => specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")

const DECLARED = /^declare\s+(?:const|let|var|async\s+function|function|abstract\s+class|class|enum|namespace|module|type|interface)\s+([A-Za-z_$][\w$]*)/

// The module-scope names a hoisted statement binds: a `declare`'s name, or an import's local names.
const boundNames = (content: string, statement: Statement): Array<string> => {
  const text = content.slice(statement.start, statement.end)
  if (statement.kind === "declare") {
    const match = DECLARED.exec(text)
    return match === null ? [] : [match[1]!]
  }
  if (statement.kind !== "typeImport" && statement.kind !== "valueImport") return []
  const tokens = tokenize(text)
  const from = tokens.findIndex((token) => token.depth === 0 && token.value === "from")
  const clause = tokens.slice(1, from < 0 ? 0 : from)
  const names: Array<string> = []
  // Each name a specifier binds is its last: `A`, `* as ns`, `{ a, b as c, type D }`.
  let group: Array<string> = []
  const flush = () => {
    const last = group.at(-1)
    if (last !== undefined && last !== "type" && isIdentifier(last)) names.push(last)
    group = []
  }
  for (const token of clause) {
    if (token.value === "," || token.value === "{" || token.value === "}") flush()
    else if (token.kind === "name" || token.kind === "string") group.push(token.value)
  }
  flush()
  return names
}
