import type { HostBridge } from "../snapshot/codec.js"
import type { EffectHandler } from "./contract.js"
import { Vm } from "../vm.js"
import { globals } from "./globals.js"
import type { Builtins } from "./intrinsics.js"
import { IntrinsicNames } from "./intrinsic-names.js"
import { type AstNode, type Binding, IteratorSymbol, PendingThrow } from "./model.js"
import { isRuntimeModule, moduleName, resolveModule } from "./modules.js"
import { Callable, define, type HostNamespace, keys, peek, makingIntrinsics, nativeRule, Obj, Protector, type Value } from "./objects.js"
import type { HostResult } from "../host.js"
import { Prelude } from "../prelude/prelude.js"
import type { ConsoleState } from "../stdlib/console.js"
import type { NodeId, Source } from "./source.js"
import { continuationKeyBytes } from "./seal.js"

/** What a host namespace does, by the global it is under; see `HostNamespace`. */
export type NamespaceHandler = {
  /** The names directly under `path`, for `Object.keys` and `for...in`. */
  readonly keys: (path: ReadonlyArray<string>) => ReadonlyArray<string>
  /** Calls the function at `path`. */
  readonly call: (path: ReadonlyArray<string>, args: Array<Value>, site: AstNode | undefined) => HostResult
}

/** One program execution: the VM that runs it, captured logs, and the global scope built once. */
export class Interpreter<R> {
  readonly builtins: Builtins
  readonly logs: Array<string>
  /** Runs program code, and keeps the job queue, promises, and host calls the program waits on. */
  readonly vm: Vm
  /** Names for this runtime's intrinsics, taken before any program code can change a built-in. */
  readonly intrinsics: IntrinsicNames
  /** The built-ins written in psychoscript, and the scope they close over. */
  readonly prelude: Prelude
  /** How the program meets its host globals: calls, values crossing, and saving what they return; see `hostGlobals`. */
  hosts: HostBridge | undefined
  /** The host namespaces among the globals, by the global they are under. */
  readonly hostNamespaces = new Map<string, NamespaceHandler>()
  /** Host effect comodels registered via `Runtime.make({ effects })`, keyed by effect op name. */
  readonly hostEffects = new Map<string, Value>()
  /** Full host algebraic effect handlers (`Host.effect((arg, k, call) => ...)`), keyed by effect op name. */
  readonly hostEffectHandlers = new Map<string, EffectHandler<unknown>>()
  /** The secret that seals and authenticates this runtime's continuation bytes (see `Options.continuationKey`). */
  readonly continuationKey: Uint8Array
  /**
   * Every registered host global, by name, sorted: `"name":kind`, or `"name"="other"` for a global that is the same
   * object as an earlier one. Part of a snapshot's host fingerprint (see `hostsId`) apart from the intrinsic walk,
   * which names objects only, once each, so it can't see primitive globals or a second name for one object.
   */
  readonly hostGlobalShape: ReadonlyArray<string>
  /** The parsed sources this execution runs, by id, so a `NodeId` resolves to its node. */
  readonly sources = new Map<string, Source>()
  /** The global bindings: the intrinsics, the host's globals, and the program's bindings. */
  readonly globalScope: Map<string, Binding>
  private readonly modules = new Map<string, Value>()
  private readonly moduleGlobals: Readonly<Record<string, string>>
  private readonly namespaces = new Map<string, Obj>()
  /** Whether arrays may still be iterated directly; see `Protector`. Saved with the run. */
  readonly protector = new Protector()
  /** What `console.count`, `group` and `time` remember between calls. Saved with the run. */
  readonly consoleState: ConsoleState = { counts: new Map(), timers: new Map(), indent: "" }

  constructor(options: {
    readonly builtins: Builtins
    readonly logs?: Array<string>
    /** Module names that load a global, beyond its own name; see `Runtime.Options`. */
    readonly modules?: Readonly<Record<string, string>> | undefined
    /** The host's globals (extensions, a test harness): made again, the same way, when a saved run is restored. */
    readonly globals?: (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>
    /** Host effect comodels (keyed by effect op name) invoked when guest code performs an unhandled named op. */
    readonly effects?: (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>
    /** Full host algebraic effect handlers (`Host.effect((arg, k, call) => ...)`) keyed by effect op name. */
    readonly effectHandlers?: ReadonlyArray<readonly [string, EffectHandler<unknown>]>
    /** Data bound for this program, part of its saved state; host globals of the same name win. */
    readonly bindings?: (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>
    /**
     * `runtime.run`'s own names (its input, and the guest built-ins as the VM made them), part of the saved state like
     * the bindings; installed last, so no binding or host global shadows them.
     */
    readonly privateBindings?: (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>
    /** The continuation key (see `Options.continuationKey`); a random one when absent. */
    readonly continuationKey?: Uint8Array | undefined
  }) {
    this.builtins = options.builtins
    this.continuationKey = options.continuationKey ?? continuationKeyBytes(undefined)
    this.logs = options.logs ?? []
    this.moduleGlobals = options.modules ?? {}
    // Program code has no receiver: top-level `this` is undefined, as in a module.
    this.globalScope = new Map<string, Binding>([["this", { value: undefined }]])
    // Everything made from here to the host globals is an intrinsic, with a static id (see `IntrinsicNames`).
    const [[intrinsics, prelude], made] = makingIntrinsics(Object.values(this.builtins), this.builtins.Function, () => {
      const intrinsics = globals(this)
      return [intrinsics, new Prelude(this as Interpreter<unknown>, intrinsics)] as const
    })
    this.prelude = prelude
    this.builtins.Array.guard = { key: IteratorSymbol, protector: this.protector }
    this.builtins.Iterator.guard = { key: "next", protector: this.protector }
    const hosts = options.globals?.(this) ?? []
    this.hostGlobalShape = describeHostGlobals(hosts)
    const effectEntries = options.effects?.(this) ?? []
    for (const [name, value] of effectEntries) {
      this.hostEffects.set(name, value)
    }
    for (const [name, handler] of options.effectHandlers ?? []) {
      this.hostEffectHandlers.set(name, handler)
    }
    this.intrinsics = new IntrinsicNames(
      made,
      {
        globals: intrinsics,
        builtins: this.builtins,
        internals: [
          ["Prelude", this.prelude.functions],
          ["PreludeHelpers", this.prelude.helpers],
        ],
      },
      hosts,
      // Host effect comodels are named apart from the host globals, by where they were registered (not by spelling),
      // so a snapshot's host-globals fingerprint covers every real host global whatever its name.
      effectEntries,
    )
    for (const [name, value] of [
      ...intrinsics,
      ...(options.bindings?.(this) ?? []),
      ...hosts,
      ...(options.privateBindings?.(this) ?? []),
    ]) {
      this.globalScope.set(name, { value })
    }
    nativeRule.sealed.add(this.builtins.Function)
    // The VM never runs host work itself, so it does not need the services that work runs with.
    this.vm = new Vm(this as Interpreter<unknown>)
  }

  /** A module, as `require` returns it and a default import binds it: a global, by its Node module name. */
  module(specifier: string, site?: AstNode): Value {
    const name = moduleName(specifier)
    const cached = this.modules.get(name)
    if (cached !== undefined) return cached
    const module = resolveModule(name, (global) => this.globalScope.get(global)?.value, this.moduleGlobals)
    if (module === undefined) throw new PendingThrow("Error", cannotImport(specifier), site)
    this.modules.set(name, module)
    return module
  }

  /**
   * What `import * as` and `import()` see: the module's own properties, and the module itself as `default`, the way
   * Node presents a CommonJS module.
   */
  namespace(specifier: string, site?: AstNode): Obj {
    const module = this.module(specifier, site)
    const name = moduleName(specifier)
    const cached = this.namespaces.get(name)
    if (cached) return cached
    const namespace = new Obj(null)
    // Data only: making a namespace runs no program getter.
    if (module instanceof Obj) for (const key of keys(module)) define(namespace, key, peek(module, key))
    define(namespace, "default", module)
    this.namespaces.set(name, namespace)
    return namespace
  }

  /** The names directly under a namespace path. */
  namespaceKeys(value: HostNamespace): ReadonlyArray<string> {
    return this.namespaceHandler(value).keys(value.path)
  }

  /** Calls the function a namespace path names. */
  callNamespace(value: HostNamespace, args: Array<Value>, site: AstNode | undefined): HostResult {
    return this.namespaceHandler(value).call(value.path, args, site)
  }

  private namespaceHandler(value: HostNamespace): NamespaceHandler {
    const handler = this.hostNamespaces.get(value.root)
    if (handler === undefined) throw new PendingThrow("TypeError", `The namespace ${value.root} is not available.`)
    return handler
  }

  /** The node a `NodeId` names, in one of this execution's sources. */
  node(id: NodeId): AstNode | undefined {
    return this.sources.get(id.source)?.node(id)
  }
}

/** Why `specifier` can't be loaded, split so the error names the kind of import that failed. */
function cannotImport(specifier: string): string {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:"))
    return `Cannot import "${specifier}": local files can't be imported.`
  if (isRuntimeModule(specifier)) return `Cannot import "${specifier}": this runtime doesn't provide it.`
  return `Cannot import "${specifier}": packages can't be installed here.`
}

/** See `Interpreter.hostGlobalShape`. */
const describeHostGlobals = (hosts: ReadonlyArray<readonly [string, Value]>): ReadonlyArray<string> => {
  const sorted = [...hosts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const first = new Map<Obj, string>()
  return sorted.map(([name, value]) => {
    const key = JSON.stringify(name)
    if (!(value instanceof Obj)) return `${key}:${value === null ? "null" : typeof value}`
    const alias = first.get(value)
    if (alias !== undefined) return `${key}=${JSON.stringify(alias)}`
    first.set(value, name)
    return `${key}:${value instanceof Callable ? "function" : "object"}`
  })
}
