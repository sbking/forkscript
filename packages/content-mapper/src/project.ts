// A TypeScript project's mapper configuration: its `contentMappers[].options`, checked, and what they make of each
// `.fork` file's preamble. The configuration is dynamic (`dynamicConfig: true`): it depends on the `globalsFile` on
// disk, which TypeScript watches, so every project gets an identity hashing everything a transform depends on.

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { forbiddenGlobals, isIdentifier, type Target } from "./globals.js"
import { DiagnosticCode, type OpenProjectParams, type OpenProjectResult, type OptionDiagnostic } from "./protocol.js"
import { tokenize } from "./scanner.js"
import type { TransformOptions } from "./transform.js"
import { VERSION } from "./version.js"

/** `contentMappers[].options` for `@forkscript/content-mapper` in `tsconfig.json`. */
export type ForkScriptMapperOptions = {
  /**
   * A `.ts` or `.d.ts` file, relative to `tsconfig.json`, exporting a `ForkScriptGlobals` interface (or object type)
   * whose properties are the host globals every `.fork` program gets (`Runtime.make({ globals })`).
   */
  readonly globalsFile?: string
  /** Names to leave unshadowed, for a host that provides them (say a confined `fetch` from `Host.fn`). */
  readonly allowGlobals?: ReadonlyArray<string>
  /** More names to shadow. */
  readonly forbidGlobals?: ReadonlyArray<string>
  /** Where programs run: `"node"` and `"bun"` (the default) have `Buffer`; `"browser"` doesn't. */
  readonly target?: Target
  /** Where the ForkScript types come from (default `"forkscript"`). */
  readonly sdkModule?: string
}

/** One open project: how to transform its `.fork` files. */
export type Project = {
  readonly sdkModule: string
  readonly forbidden: ReadonlyArray<string>
  readonly isolatedDeclarations: boolean
  /** The `globalsFile`'s absolute path and the names its `ForkScriptGlobals` declares. */
  readonly globals?: { readonly file: string; readonly names: ReadonlyArray<string> }
}

const KNOWN = new Set(["globalsFile", "allowGlobals", "forbidGlobals", "target", "sdkModule"])
const TARGETS: ReadonlyArray<string> = ["node", "bun", "browser"]

/** Opens a project: checks its options, reads its `globalsFile`, and works out its identity and watched files. */
export const openProject = (params: OpenProjectParams): { project: Project; result: OpenProjectResult } => {
  const diagnostics: Array<OptionDiagnostic> = []
  const fail = (at: ReadonlyArray<string | number>, messageText: string) =>
    diagnostics.push({ path: at, messageText, code: DiagnosticCode.InvalidOption })
  const raw = params.options ?? {}
  const options: Record<string, unknown> = isRecord(raw) ? raw : {}
  if (!isRecord(raw)) fail([], "The @forkscript/content-mapper options must be an object.")
  for (const key of Object.keys(options)) {
    if (!KNOWN.has(key)) fail([key], `Unknown @forkscript/content-mapper option '${key}'.`)
  }
  const names = (key: "allowGlobals" | "forbidGlobals"): Array<string> => {
    const value = options[key]
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      fail([key], `The '${key}' option must be an array of global names.`)
      return []
    }
    return value.filter((name: unknown, index) => {
      if (typeof name === "string" && isIdentifier(name)) return true
      fail([key, index], `'${String(name)}' isn't a name a global can have.`)
      return false
    })
  }
  const allow = names("allowGlobals")
  const forbid = names("forbidGlobals")
  let target: Target | undefined
  if (options.target !== undefined) {
    if (typeof options.target === "string" && TARGETS.includes(options.target)) target = options.target as Target
    else fail(["target"], `The 'target' option must be one of ${TARGETS.map((name) => `"${name}"`).join(", ")}.`)
  }
  let sdkModule = "forkscript"
  if (options.sdkModule !== undefined) {
    if (typeof options.sdkModule === "string" && options.sdkModule.length > 0) sdkModule = options.sdkModule
    else fail(["sdkModule"], "The 'sdkModule' option must be a module specifier.")
  }

  let globals: Project["globals"]
  let globalsSource = ""
  let globalsPath: string | undefined
  if (options.globalsFile !== undefined) {
    const file = options.globalsFile
    if (typeof file !== "string" || file.length === 0) fail(["globalsFile"], "The 'globalsFile' option must be a file path.")
    else if (params.configFileName === "" && !path.isAbsolute(file)) {
      fail(["globalsFile"], "A relative 'globalsFile' needs a tsconfig.json to be relative to.")
    } else {
      const absolute = params.configFileName === "" ? path.resolve(file) : path.resolve(path.dirname(params.configFileName), file)
      globalsPath = absolute
      if (!existsSync(absolute)) fail(["globalsFile"], `The globals file '${file}' doesn't exist.`)
      else {
        globalsSource = readFileSync(absolute, "utf8")
        const declared = readGlobals(globalsSource)
        if (declared.error !== undefined) fail(["globalsFile"], `The globals file '${file}' ${declared.error}`)
        globals = { file: absolute, names: declared.names }
      }
    }
  }

  const isolatedDeclarations = params.compilerOptions?.isolatedDeclarations === true
  const project: Project = {
    sdkModule,
    forbidden: forbiddenGlobals({ target, allow, forbid, provided: globals?.names }),
    isolatedDeclarations,
    ...(globals === undefined ? {} : { globals }),
  }
  // Everything a transform depends on: TypeScript re-transforms the project's files when this changes. The globals
  // file's path counts as well as its text, since each `.fork` file imports it by a path relative to itself.
  const configIdentity = createHash("sha256")
    .update(JSON.stringify({ version: VERSION, options: raw, isolatedDeclarations, globalsPath: globalsPath ?? null, globalsSource }))
    .digest("hex")
  return {
    project,
    result: {
      configIdentity,
      // Watched even while it doesn't exist, so creating it re-checks the project.
      watchedFiles: globalsPath === undefined ? [] : [globalsPath],
      ...(diagnostics.length > 0 ? { optionDiagnostics: diagnostics } : {}),
    },
  }
}

/** A `.fork` file's transform options in a project. */
export const transformOptions = (project: Project, fileName: string): TransformOptions => ({
  sdkModule: project.sdkModule,
  forbidden: project.forbidden,
  isolatedDeclarations: project.isolatedDeclarations,
  ...(project.globals === undefined || project.globals.names.length === 0
    ? {}
    : { hostGlobals: { specifier: importSpecifier(fileName, project.globals.file), names: project.globals.names } }),
})

/** The defaults, for a `.fork` file whose project was never opened. */
export const defaultProject: Project = {
  sdkModule: "forkscript",
  forbidden: forbiddenGlobals({}),
  isolatedDeclarations: false,
}

/**
 * The property names of the `ForkScriptGlobals` interface or object type a globals file exports, or undefined when it
 * exports none (or declares it in a form the mapper can't read). Only its own properties count (not ones it `extends`);
 * an interface declared more than once has the properties of every declaration.
 */
export const globalNames = (source: string): Array<string> | undefined => {
  const read = readGlobals(source)
  return read.error === undefined ? read.names : undefined
}

// The names `ForkScriptGlobals` declares, or why they can't be read.
const readGlobals = (source: string): { readonly names: Array<string>; readonly error?: string } => {
  const tokens = tokenize(source)
  const names: Array<string> = []
  let exported = false
  let found = false
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!
    if (token.depth !== 0 || token.value !== "ForkScriptGlobals") continue
    const keyword = tokens[at - 1]?.value
    if (keyword !== "interface" && keyword !== "type") continue
    found = true
    if (tokens[at - 2]?.value === "export") exported = true
    let open = at + 1
    if (keyword === "type") {
      // Only an object type literal can be read: `type ForkScriptGlobals = { ... }`.
      if (tokens[at + 1]?.value !== "=" || tokens[at + 2]?.value !== "{") {
        return {
          names: [],
          error:
            "declares 'ForkScriptGlobals' as a type the mapper can't read; declare it as an interface (or `type ForkScriptGlobals = { ... }`) listing each global.",
        }
      }
      open = at + 2
    } else {
      // `interface ForkScriptGlobals<...> extends ... {`: its body is the first top-level `{`.
      while (open < tokens.length && !(tokens[open]!.depth === 0 && tokens[open]!.value === "{")) open++
    }
    for (let i = open + 1; i < tokens.length && tokens[i]!.depth > 0; i++) {
      const key = tokens[i]!
      if (key.depth !== 1 || (key.kind !== "name" && key.kind !== "string")) continue
      const before = tokens[i - 1]!
      const startsMember = i === open + 1 || before.value === ";" || before.value === "," || key.lineBefore || before.value === "readonly"
      const after = tokens[i + 1]?.value
      if (!startsMember) continue
      if (after === ":" || after === "?" || after === "(" || after === "<") {
        const name = key.kind === "string" ? key.value.slice(1, -1) : key.value
        if (!names.includes(name)) names.push(name)
      }
    }
    if (keyword === "type") break
  }
  if (!found || !exported) return { names: [], error: "doesn't export a 'ForkScriptGlobals' interface or type." }
  return { names }
}

// The specifier a `.fork` file imports a TypeScript file by: relative, with the extension TypeScript resolves to it.
const importSpecifier = (fromFile: string, toFile: string): string => {
  let relative = path.relative(path.dirname(fromFile), toFile).split(path.sep).join("/")
  relative = relative.replace(/\.d\.(m|c)?ts$|\.(m|c)?tsx?$/, (_, d?: string, m?: string) => `.${d ?? m ?? ""}js`)
  // A path into a dot-directory (`.config/env.js`) isn't relative to TypeScript: only `./` and `../` are.
  return relative.startsWith("./") || relative.startsWith("../") ? relative : `./${relative}`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
