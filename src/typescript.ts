// First-class TypeScript type-stripping for guest code (works natively on Bun 1.4+ and Node 24+ with zero extra deps).

type BunGlobal = {
  readonly Transpiler?: new (options: { readonly loader: "ts"; readonly trimUnusedImports?: boolean }) => {
    transformSync(code: string): string
  }
}

let bunTranspiler: { transformSync(code: string): string } | undefined

const WRAP_PREFIX = "async function __forkscript_top__(){"
const WRAP_SUFFIX = "\n}"

const stripWithBun = (transpiler: { transformSync(code: string): string }, code: string): string => {
  try {
    return transpiler.transformSync(code)
  } catch (err) {
    // Bun's TS transpiler parses as ESM, rejecting top-level `return` when paired with `await` or TS syntax.
    // Retry inside an async function wrapper and unwrap the emitted body (keeping line numbers aligned).
    const msg = err instanceof Error ? err.message : String(err)
    if (!msg.includes("Top-level return")) throw err
    const wrapped = transpiler.transformSync(`${WRAP_PREFIX}${code}${WRAP_SUFFIX}`).trim()
    const open = wrapped.indexOf("{")
    const close = wrapped.lastIndexOf("}")
    if (open < 0 || close <= open) throw err
    return wrapped.slice(open + 1, close)
  }
}

/**
 * Strips TypeScript type annotations, interfaces, type aliases, and type-only imports so standard strict-mode
 * JavaScript reaches Acorn and the ForkScript bytecode compiler.
 */
export const stripTypeScript = (code: string): string => {
  const bun = (globalThis as unknown as { readonly Bun?: BunGlobal }).Bun
  if (bun?.Transpiler !== undefined) {
    bunTranspiler ??= new bun.Transpiler({ loader: "ts", trimUnusedImports: false })
    return stripWithBun(bunTranspiler, code)
  }
  // Node 24+ native type stripping fallback
  const mod = (process as unknown as { getBuiltinModule?: (id: string) => { stripTypeScriptTypes?: (s: string) => string } })
    .getBuiltinModule?.("node:module")
  if (mod?.stripTypeScriptTypes !== undefined) {
    return mod.stripTypeScriptTypes(code)
  }
  throw new Error("TypeScript guest stripping requires Bun >= 1.4 or Node >= 24.")
}
