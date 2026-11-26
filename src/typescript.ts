// First-class TypeScript type-stripping for guest code (works natively on Bun 1.4+ and Node 24+ with zero extra deps).

type BunGlobal = {
  readonly Transpiler?: new (options: { readonly loader: "ts"; readonly trimUnusedImports?: boolean }) => {
    transformSync(code: string): string
  }
}

let bunTranspiler: { transformSync(code: string): string } | undefined

/**
 * Strips TypeScript type annotations, interfaces, type aliases, and type-only imports so standard strict-mode
 * JavaScript reaches Acorn and the EffScript bytecode compiler.
 */
export const stripTypeScript = (code: string): string => {
  const bun = (globalThis as unknown as { readonly Bun?: BunGlobal }).Bun
  if (bun?.Transpiler !== undefined) {
    bunTranspiler ??= new bun.Transpiler({ loader: "ts", trimUnusedImports: false })
    return bunTranspiler.transformSync(code)
  }
  // Node 24+ native type stripping fallback
  const mod = (process as unknown as { getBuiltinModule?: (id: string) => { stripTypeScriptTypes?: (s: string) => string } })
    .getBuiltinModule?.("node:module")
  if (mod?.stripTypeScriptTypes !== undefined) {
    return mod.stripTypeScriptTypes(code)
  }
  throw new Error("TypeScript guest stripping requires Bun >= 1.4 or Node >= 24.")
}
