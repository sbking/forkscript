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

// A type-only import is erased whole, so blanking it first (keeping its line breaks and columns) lets the program be
// wrapped in a function, where an import can't stand: `import type {} from "forkscript/globals"` in a guest file.
const TYPE_IMPORT = /^[ \t]*import[ \t]+type[ \t][^\n]*?from[ \t]*(["'])[^"'\n]*\1[ \t]*;?/gm
const blankTypeImports = (code: string): string => code.replace(TYPE_IMPORT, (line) => line.replace(/[^\n]/g, " "))

const stripWithBun = (transpiler: { transformSync(code: string): string }, code: string): string => {
  try {
    return transpiler.transformSync(code)
  } catch (err) {
    // Retry inside an async function wrapper and unwrap the emitted body (keeping line numbers aligned).
    if (!isTopLevelReturn(err)) throw err
    const wrapped = transpiler.transformSync(`${WRAP_PREFIX}${blankTypeImports(code)}${WRAP_SUFFIX}`).trim()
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
    const wrapped = strip(`${WRAP_PREFIX}${blankTypeImports(code)}${WRAP_SUFFIX}`)
    if (!wrapped.startsWith(WRAP_PREFIX) || !wrapped.endsWith(WRAP_SUFFIX)) throw err
    return wrapped.slice(WRAP_PREFIX.length, wrapped.length - WRAP_SUFFIX.length)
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
  // Node 24+ native type stripping fallback
  const mod = (process as unknown as { getBuiltinModule?: (id: string) => { stripTypeScriptTypes?: (s: string) => string } })
    .getBuiltinModule?.("node:module")
  const strip = mod?.stripTypeScriptTypes
  if (strip !== undefined) return stripWithNode(strip, code)
  throw new Error("TypeScript guest stripping requires Bun >= 1.4 or Node >= 24.")
}
