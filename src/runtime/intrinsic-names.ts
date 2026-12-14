import type { Builtins } from "./intrinsics.js"
import { AsyncIteratorSymbol, IteratorSymbol, ToPrimitiveSymbol, ToStringTagSymbol } from "./model.js"
import { accessorFunction, Arr, Fn, Native, Obj, type Value } from "./objects.js"

/**
 * Deterministic names for one runtime's intrinsic objects, so saved state can refer to a built-in by name instead of
 * copying it, and whether each one changed since the runtime was made.
 *
 * - **Static ids.** Every object made with the intrinsics (`createBuiltins`, the globals, the prelude) has an id: its
 *   creation index, which is the same in every runtime because making them is deterministic (see `makingIntrinsics`).
 *   The ids are named once per process, by a breadth-first walk of the first runtime made, before any program runs:
 *   from the global names (`Array.prototype.map`), then `%Name%` for built-in prototypes the walk cannot reach
 *   (`%Generator%`) and the prelude's internals, and what is reachable from them. The first path found names a value.
 *   No later runtime walks anything.
 * - **`@host` names.** The host's globals (extensions, a test harness) differ between runtimes, so each runtime names
 *   them itself, `@name`, by a walk over only the objects they reach that have no static id. Host lists are small.
 * - **Dirty bits.** `Obj.intrinsic` is the id plus one while the object is as made, negated once it changes. Every
 *   write to an object's properties, prototype, extensibility or elements marks it (`changed` in objects.ts), and so
 *   does restoring it from a saved record, so a run suspended twice keeps what changed before the first suspend.
 */
export class IntrinsicNames {
  private readonly hostValues: Array<Obj> = []
  private readonly hostNames: Array<string> = []
  private readonly hostIndex = new Map<Obj, number>()
  /** How many of `hostNames` come from the host globals; the rest come from host effect comodels. */
  private readonly globalHostCount: number
  private named: Array<Obj> | undefined

  constructor(
    /** The objects made with the intrinsics, by id. */
    private readonly made: ReadonlyArray<Obj>,
    roots: Roots,
    hosts: ReadonlyArray<readonly [string, Value]> = [],
    /** Host effect comodels, by effect name: named `&effect:<name>`, apart from the host globals. */
    effects: ReadonlyArray<readonly [string, Value]> = [],
  ) {
    made.forEach((value, id) => {
      value.intrinsic = id + 1
    })
    table ??= walk(made, roots)
    if (made.length !== table.count) {
      throw new Error(`This runtime made ${made.length} intrinsics, and the first one made ${table.count}.`)
    }
    const visit = (value: Value, name: () => string) => {
      if (!(value instanceof Obj) || this.hostIndex.has(value) || this.isStatic(value)) return
      this.hostIndex.set(value, this.hostValues.length)
      this.hostValues.push(value)
      this.hostNames.push(name())
      value.intrinsic = table!.count + this.hostValues.length
    }
    let next = 0
    const drain = () => {
      for (; next < this.hostValues.length; next++) {
        const item = this.hostValues[next]!
        const base = this.hostNames[next]!
        // In name order, as the globals are: which path names a value two of them reach does not depend on the order
        // the host happened to add properties in.
        const named: Array<readonly [string, Value]> = []
        for (const [key, slot] of item.props) {
          const path = member(base, key)
          if ("value" in slot) named.push([path, slot.value])
          else {
            named.push([path + "[[Get]]", accessorFunction(slot.get)])
            named.push([path + "[[Set]]", accessorFunction(slot.set)])
          }
        }
        if (item instanceof Arr) item.items.forEach((element, at) => named.push([member(base, String(at)), element]))
        named.sort(byName)
        for (const [path, value] of named) visit(value, () => path)
        if (item.proto !== null) visit(item.proto, () => member(base, prototypeKey))
      }
    }
    // Walked in name order, so the names (and the fingerprint made of them) don't depend on the order the host listed
    // its globals in.
    for (const [name, value] of [...hosts].sort(byName)) {
      visit(value, () => `@${name}`)
      drain()
    }
    this.globalHostCount = this.hostValues.length
    // `&` starts no host global's name (those are `@name`) and no static name, so these can't collide with either.
    for (const [name, value] of [...effects].sort(byName)) {
      visit(value, () => `&effect:${name}`)
      drain()
    }
  }

  /** The named intrinsics, in name order (see `all`). */
  get values(): ReadonlyArray<Obj> {
    return (this.named ??= [...table!.order.map((id) => this.made[id]!), ...this.hostValues])
  }

  /** The name of an intrinsic, or undefined for any other object. */
  nameOf(value: Obj): string | undefined {
    if (this.isStatic(value)) {
      const at = table!.position[Math.abs(value.intrinsic) - 1]!
      return at < 0 ? undefined : table!.names[at]
    }
    const host = this.hostIndex.get(value)
    return host === undefined ? undefined : this.hostNames[host]
  }

  /** The intrinsic a name refers to. */
  valueOf(name: string): Obj | undefined {
    const id = staticIds().get(name)
    if (id !== undefined) return this.made[id]
    const host = this.hostNames.indexOf(name)
    return host < 0 ? undefined : this.hostValues[host]
  }

  /** Every name: the static ones in walk order, then the host globals'. */
  all(): ReadonlyArray<string> {
    return [...table!.names, ...this.hostNames]
  }

  /** The host globals' and host effects' names, in walk order. */
  hosts(): ReadonlyArray<string> {
    return this.hostNames
  }

  /**
   * The names of what the host globals reach (`@name` and what is under it), in walk order, without the host effect
   * comodels: what a saved state must find again on restore.
   */
  globalHosts(): ReadonlyArray<string> {
    return this.hostNames.slice(0, this.globalHostCount)
  }

  /**
   * The named intrinsics a saved state has to record: those changed since the runtime was made, and host values of
   * classes whose state is not their properties (an extension's Map), which count as changed.
   */
  changed(): Array<Obj> {
    return this.values.filter((value) => !unchanged(value))
  }

  private isStatic(value: Obj): boolean {
    const id = Math.abs(value.intrinsic) - 1
    return id >= 0 && id < this.made.length && this.made[id] === value
  }
}

/** Whether a named object is still as the runtime made it, so its name alone restores it. */
export const unchanged = (value: Obj): boolean => {
  if (value.intrinsic <= 0) return false
  const ctor = value.constructor
  return ctor === Obj || ctor === Arr || ctor === Native || ctor === Fn || value.tag === "FxOp"
}

/** The static names, in walk order, once a runtime has been made in this process. */
export const staticNames = (): ReadonlyArray<string> => {
  if (table === undefined) throw new Error("No runtime has been made yet, so the intrinsics have no names.")
  return table.names
}

/** Where the walk that names the static intrinsics starts. */
export type Roots = {
  readonly globals: ReadonlyArray<readonly [string, Value]>
  readonly builtins: Builtins
  /** Internal objects no global reaches (the prelude's functions and helpers), named like the builtins. */
  readonly internals: ReadonlyArray<readonly [string, Obj]>
}

type Table = {
  readonly count: number
  /** Static ids in walk order, and their names. */
  readonly order: ReadonlyArray<number>
  readonly names: ReadonlyArray<string>
  /** By id: the position in `order`, or -1 for an object the walk does not reach. */
  readonly position: ReadonlyArray<number>
}

let table: Table | undefined
let ids: Map<string, number> | undefined

const staticIds = () => (ids ??= new Map(table!.names.map((name, at) => [name, table!.order[at]!])))

const walk = (made: ReadonlyArray<Obj>, roots: Roots): Table => {
  type Path = string | readonly [parent: number, key: string | symbol, half?: "get" | "set"]
  const order: Array<number> = []
  const paths: Array<Path> = []
  const position = made.map(() => -1)
  const visit = (value: Value, path: Path) => {
    if (!(value instanceof Obj)) return
    const id = value.intrinsic - 1
    if (id < 0 || made[id] !== value) {
      throw new Error(`The intrinsic at ${describe(path)} was not made with this runtime's intrinsics.`)
    }
    if (position[id] !== -1) return
    position[id] = order.length
    order.push(id)
    paths.push(path)
  }
  const name = (base: string, path: Exclude<Path, string>) =>
    `${member(base, path[1])}${path[2] === undefined ? "" : path[2] === "get" ? "[[Get]]" : "[[Set]]"}`
  const describe = (path: Path): string => (typeof path === "string" ? path : name(describe(paths[path[0]]!), path))
  let next = 0
  const drain = () => {
    for (; next < order.length; next++) {
      const item = made[order[next]!]!
      for (const [key, slot] of item.props) {
        if ("value" in slot) visit(slot.value, [next, key])
        else {
          // A built-in accessor's halves are named by their companions: `Map.prototype.size[[Get]]`.
          visit(accessorFunction(slot.get), [next, key, "get"])
          visit(accessorFunction(slot.set), [next, key, "set"])
        }
      }
      if (item.proto !== null) visit(item.proto, [next, prototypeKey])
    }
  }
  for (const [name, value] of roots.globals) visit(value, name)
  drain()
  for (const [name, value] of [...Object.entries(roots.builtins), ...roots.internals]) {
    visit(value, `%${name}%`)
    drain()
  }
  const names: Array<string> = []
  for (const path of paths) names.push(typeof path === "string" ? path : name(names[path[0]]!, path))
  return { count: made.length, order, names, position }
}

const prototypeKey: unique symbol = Symbol("[[Prototype]]")

const symbolNames = new Map<symbol, string>([
  [IteratorSymbol, "[Symbol.iterator]"],
  [AsyncIteratorSymbol, "[Symbol.asyncIterator]"],
  [ToPrimitiveSymbol, "[Symbol.toPrimitive]"],
  [ToStringTagSymbol, "[Symbol.toStringTag]"],
  [prototypeKey, ".[[Prototype]]"],
])

/** Orders `[name, value]` pairs by name, by UTF-16 code units (the same in every JavaScript runtime). */
const byName = (a: readonly [string, unknown], b: readonly [string, unknown]): number =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0

/** How a program reads `key` from `base`: `base.key`, or `base["key"]` for a key that isn't a name. */
export const member = (base: string, key: string | symbol): string => {
  if (typeof key === "symbol") return `${base}${symbolNames.get(key) ?? `[${String(key)}]`}`
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`
}
