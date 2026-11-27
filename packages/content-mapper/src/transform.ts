// Turns a `.fork` program into the virtual TypeScript module TypeScript checks in its place.
//
// The module declares ForkScript's guest built-ins and shadows the host globals the VM lacks, all at module scope, so
// nothing reaches the project's other files. The program's imports and `declare` statements move up to module scope
// with them, and the rest of it goes inside `async function __forkscript_main__() { ... }`, where a top-level `return`
// and `await` are legal and a local `const process = 42` shadows the module's `process` cleanly. The module's default
// export is a `ForkProgram` typed with what that function returns. Every piece of the program is copied verbatim and
// mapped back one to one, so positions, hover, rename and the rest work on the `.fork` text itself; TypeScript's
// diagnostics in the synthesized code around it are ignored.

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
import { tokenize, topLevelStatements, type Statement } from "./scanner.js"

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
  const statements = topLevelStatements(content)
  const hoisted = statements.filter((statement) => statement.kind !== "export")
  const diagnostics = programDiagnostics(content, statements)

  // Names the program binds at module scope itself win over the built-ins and the shadows.
  const own = new Set(hoisted.flatMap((statement) => boundNames(content, statement)))
  const host = (options.hostGlobals?.names ?? []).filter((name) => isIdentifier(name) && !own.has(name))
  const taken = new Set([...own, ...host])
  const forbidden = (options.forbidden ?? FORBIDDEN_GLOBALS).filter((name) => isIdentifier(name) && !taken.has(name))
  const isolated = options.isolatedDeclarations === true

  const out = new VirtualText(content)
  for (const reference of hoisted.filter((statement) => statement.kind === "reference")) {
    out.verbatim(reference.start, reference.end)
    out.text("\n")
  }
  // Left outside the ignored preamble, so a project without the SDK installed hears about it.
  out.text(sdkImport(options.sdkModule ?? "forkscript", taken, isolated))
  out.ignored(preamble({ taken, forbidden, host, hostGlobals: options.hostGlobals, isolated }))
  for (const statement of hoisted.filter((statement) => statement.kind !== "reference")) {
    out.verbatim(statement.start, statement.end)
    out.text("\n")
  }
  out.ignored(`async function ${MAIN}() {\n`)
  let at = 0
  for (const statement of [...hoisted].sort((a, b) => a.start - b.start)) {
    out.verbatim(at, statement.start)
    at = statement.end
  }
  out.verbatim(at, content.length)
  out.ignored(epilogue(isolated))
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

// The SDK types the preamble uses, as `[export, local name, guest name it declares]`. A guest name the program binds
// itself isn't declared, so its import is left out too (an unused import would trip `noUnusedLocals`).
const SDK_TYPES: ReadonlyArray<readonly [string, string, string | undefined]> = [
  ["defineEffect", "__fs_defineEffect", "defineEffect"],
  ["returns", "__fs_returns", "returns"],
  ["EffectGlobal", "__fs_EffectGlobal", "Effect"],
  ["HandlersGlobal", "__fs_HandlersGlobal", "Handlers"],
  ["ContinuationGlobal", "__fs_ContinuationGlobal", "Continuation"],
  ["Continuation", "__fs_Continuation", "Continuation"],
  ["Cap", "__fs_Cap", "Cap"],
  ["ForkProgram", "__fs_ForkProgram", undefined],
  ["Json", "__fs_Json", undefined],
  ["Jsonify", "__fs_Jsonify", undefined],
]

const sdkImport = (sdkModule: string, taken: ReadonlySet<string>, isolated: boolean): string => {
  const used = SDK_TYPES.filter(([name, , guest]) => (guest === undefined || !taken.has(guest)) && !(isolated && name === "Jsonify"))
  return `import type { ${used.map(([name, local]) => `${name} as ${local}`).join(", ")} } from ${JSON.stringify(sdkModule)};\n`
}

const preamble = (options: {
  readonly taken: ReadonlySet<string>
  readonly forbidden: ReadonlyArray<string>
  readonly host: ReadonlyArray<string>
  readonly hostGlobals: TransformOptions["hostGlobals"]
  readonly isolated: boolean
}): string => {
  const lines: Array<string> = []
  const unless = (name: string, line: string) => {
    if (!options.taken.has(name)) lines.push(line)
  }
  unless("defineEffect", "declare const defineEffect: typeof __fs_defineEffect;")
  unless("returns", "declare const returns: typeof __fs_returns;")
  unless("Effect", "declare const Effect: __fs_EffectGlobal;")
  unless("Handlers", "declare const Handlers: __fs_HandlersGlobal;")
  unless("Continuation", "declare const Continuation: __fs_ContinuationGlobal;")
  unless("Continuation", "type Continuation<Arg = any, Out = any> = __fs_Continuation<Arg, Out>;")
  unless("Cap", "type Cap<E> = __fs_Cap<E>;")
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
  if (!options.isolated) {
    // A program that never returns gives its last expression's value, which no type here can see.
    lines.push(
      "type __fs_Result<R> = [R] extends [void] ? ([R] extends [undefined] ? __fs_Jsonify<R> : __fs_Json) : __fs_Jsonify<R>;",
    )
  }
  return `${lines.join("\n")}\n`
}

const epilogue = (isolated: boolean): string =>
  isolated
    ? `\n}\nvoid ${MAIN};\ndeclare const ${PROGRAM}: __fs_ForkProgram<__fs_Json>;\nexport default ${PROGRAM};\n`
    : `\n}\ndeclare const ${PROGRAM}: __fs_ForkProgram<__fs_Result<Awaited<ReturnType<typeof ${MAIN}>>>>;\nexport default ${PROGRAM};\n`

// The mapper's own errors: an `export`, a relative value import, or a program with nothing to run.
const programDiagnostics = (content: string, statements: ReadonlyArray<Statement>): Array<MapperDiagnostic> => {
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
    }
  }
  const erased = statements.filter((statement) => statement.kind !== "valueImport" && statement.kind !== "export")
  const runs = tokenize(content).some((token) => !erased.some((span) => span.start <= token.start && token.end <= span.end))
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
