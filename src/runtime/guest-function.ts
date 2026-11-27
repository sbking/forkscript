import { type Expression, parse } from "acorn"
import type { Json } from "../data.js"
import { stripTypeScript } from "../typescript.js"

/** The guest built-ins `runtime.run` hands its function, as the guest context's getters, in order. */
const GUEST_BUILT_INS = ["defineEffect", "returns", "Effect", "Handlers", "Continuation"] as const

/**
 * Names only `runtime.run`'s own wrapper code uses: the input, and the guest built-ins as the VM made them. They are
 * installed after the host globals and the caller's bindings, so neither can shadow them, and each runtime picks a
 * random prefix (`__forkscript_<random hex>_`), so they never collide with a name a program or host chooses.
 */
export type PrivateBindings = {
  /** Private name, and the intrinsic global it holds (the VM's own, whatever a binding or host global shadows it with). */
  readonly intrinsics: ReadonlyArray<readonly [string, string]>
  /** Private name, and the JSON value it holds: the run's input, when it has one. */
  readonly input?: readonly [string, Json] | undefined
}

/** A random prefix for one runtime's private names (see `PrivateBindings`). */
export const privatePrefix = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return `__forkscript_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}_`
}

/**
 * The program `runtime.run(fn, input, options)` executes: `fn`'s own source called with the guest context and the
 * input. Only the source crosses into the VM, so nothing `fn` closes over in the host does: a host variable it names
 * is a `ReferenceError` there, like any other undeclared name.
 *
 * The guest context's getters read the VM's own built-ins and the input travels in a private binding (see
 * `PrivateBindings`), so a caller's `bindings` or a host global named `Effect`, `undefined`, or anything else changes
 * neither. With no input, the function gets `void 0`.
 *
 * Throws a `TypeError` when `fn` isn't a function, has no source the VM can evaluate on its own (a native or bound
 * function, a class, or an object method like `{ m() {} }`, whose source isn't an expression), or when `input` isn't
 * JSON.
 */
export const guestFunctionProgram = (
  fn: unknown,
  input: unknown,
  options: { readonly bindings?: Readonly<Record<string, Json>> | undefined; readonly typescript: boolean; readonly prefix: string },
): { readonly code: string; readonly privates: PrivateBindings } => {
  if (typeof fn !== "function") throw new TypeError(`runtime.run expects a function, got ${describe(fn)}.`)
  // The real source, even if the function's own `toString` was replaced.
  return guestSourceProgram(Function.prototype.toString.call(fn), fn.name, input, options)
}

/** `guestFunctionProgram` for a function's source and name. */
export const guestSourceProgram = (
  source: string,
  fnName: string,
  input: unknown,
  options: { readonly bindings?: Readonly<Record<string, Json>> | undefined; readonly typescript: boolean; readonly prefix: string },
): { readonly code: string; readonly privates: PrivateBindings } => {
  const name = fnName === "" ? "this function" : `'${fnName}'`
  // Parsed first: a real function expression whose source merely ends in a comment like `// { [native code] }` runs.
  if (!isFunctionExpression(source, options.typescript)) {
    if (/\{\s*\[native code\]\s*\}\s*$/.test(source)) {
      throw new TypeError(
        `runtime.run can't run ${name}: it is a native or bound function, so it has no source to run in the VM. Pass an arrow function or function expression written inline, such as runtime.run((fx, input) => ...).`,
      )
    }
    throw new TypeError(
      `runtime.run can't run ${name}: its source isn't a standalone function expression (an object method like { ${fnName || "m"}() {} }, a getter, or a class). Pass an arrow function or function expression instead, such as runtime.run((fx, input) => ...).`,
    )
  }
  const copied = input === undefined ? undefined : copyJson(input, "input")
  // A binding that happens to start with this runtime's prefix gets a fresh one, so the private names stay its own.
  const bound = Object.keys(options.bindings ?? {})
  const prefix = bound.some((key) => key.startsWith(options.prefix)) ? privatePrefix() : options.prefix
  // Each built-in is captured once, as the VM made it, and read through a getter, so a function that destructures
  // none of them never touches `Effect`.
  const context = `((${GUEST_BUILT_INS.join(", ")}) => ({ ${GUEST_BUILT_INS.map((builtIn) => `get ${builtIn}() { return ${builtIn} }`).join(", ")} }))(${GUEST_BUILT_INS.map((builtIn) => prefix + builtIn).join(", ")})`
  // The function's source starts on the program's first line, so a location in it keeps its line number.
  const code = `return (${source}\n)(${context}, ${copied === undefined ? "void 0" : `${prefix}input`})`
  return {
    code,
    privates: {
      intrinsics: GUEST_BUILT_INS.map((builtIn) => [prefix + builtIn, builtIn] as const),
      input: copied === undefined ? undefined : [`${prefix}input`, copied],
    },
  }
}

// Parses `const f = (source)` as a whole program (stripping TypeScript first when the runtime does): it must be that
// one declaration, initialized with exactly an arrow function or a function expression. A method, getter, or class
// doesn't parse this way, or parses as something else.
const isFunctionExpression = (source: string, typescript: boolean): boolean => {
  const declared = `const ${RUN_FUNCTION} = (${source}\n);`
  const init = parseInit(declared) ?? (typescript ? parseInit(strip(declared)) : undefined)
  return init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression"
}

const RUN_FUNCTION = "__forkscript_run_function__"

const parseInit = (code: string | undefined): Expression | undefined => {
  if (code === undefined) return undefined
  try {
    const program = parse(code, { ecmaVersion: "latest", sourceType: "script" })
    const [statement] = program.body
    if (program.body.length !== 1 || statement?.type !== "VariableDeclaration") return undefined
    const [declarator] = statement.declarations
    return statement.declarations.length === 1 && declarator?.id.type === "Identifier" && declarator.id.name === RUN_FUNCTION
      ? (declarator.init ?? undefined)
      : undefined
  } catch {
    return undefined
  }
}

const strip = (code: string): string | undefined => {
  try {
    return stripTypeScript(code)
  } catch {
    return undefined
  }
}

/**
 * A copy of `value` checked to be JSON: `null`, booleans, numbers, strings, arrays, and plain objects (of
 * `Object.prototype` or none), holding only those. Anything else, a cycle, an array hole, or an accessor property is a
 * `TypeError` naming where it is (`input.when`, `input.items[2]`). Reading each property once, by its descriptor, keeps
 * a getter or a later change from altering what was checked.
 */
export const copyJson = (value: unknown, path: string): Json => copyAt(value, path, new Set())

const copyAt = (value: unknown, path: string, ancestors: Set<object>): Json => {
  switch (typeof value) {
    case "string":
    case "boolean":
    case "number":
      return value
    case "undefined":
      return notJson(path, "undefined", "leave the property out, or use null")
    case "bigint":
      return notJson(path, "a BigInt", "pass it as a string or a number")
    case "symbol":
      return notJson(path, "a symbol")
    case "function":
      return notJson(path, "a function", "pass host capabilities as globals or effects")
  }
  if (value === null) return null
  const object = value as object
  if (ancestors.has(object)) {
    throw new TypeError(`runtime.run's ${path} refers back to an object that contains it; input must be a tree of JSON values, without cycles.`)
  }
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      if (!isOrdinary(object, "Array")) return notJson(path, kindOf(object))
      const copy: Array<Json> = []
      for (let index = 0; index < object.length; index++) {
        const at = `${path}[${index}]`
        const descriptor = Object.getOwnPropertyDescriptor(object, index)
        if (descriptor === undefined) return notJson(at, "an array hole", "fill it, for example with null")
        if (!("value" in descriptor)) return notJson(at, "an accessor property")
        copy.push(copyAt(descriptor.value, at, ancestors))
      }
      return copy
    }
    if (!isOrdinary(object, "Object")) return notJson(path, kindOf(object))
    const copy: Record<string, Json> = {}
    for (const key of Object.keys(object)) {
      const at = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
      const descriptor = Object.getOwnPropertyDescriptor(object, key)!
      if (!("value" in descriptor)) return notJson(at, "an accessor property")
      // Defined, not assigned, so a key named `__proto__` stays an own property.
      Object.defineProperty(copy, key, {
        value: copyAt(descriptor.value, at, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return copy
  } finally {
    ancestors.delete(object)
  }
}

// An array or plain object, from this realm or another one (an iframe's, a `node:vm` context's).
const isOrdinary = (object: object, kind: "Array" | "Object"): boolean => {
  const proto = Object.getPrototypeOf(object) as object | null
  if (kind === "Object") {
    if (proto === Object.prototype || proto === null) return true
    // Another realm's `Object.prototype`: its constructor is named Object, and it has no prototype of its own.
    return Object.getPrototypeOf(proto) === null && constructorName(proto) === "Object"
  }
  // Every realm's `Array.prototype` is itself an array, which a subclass's prototype isn't.
  return proto === Array.prototype || (proto !== null && Array.isArray(proto) && constructorName(proto) === "Array")
}

const constructorName = (proto: object): unknown => {
  const constructor: unknown = Object.getOwnPropertyDescriptor(proto, "constructor")?.value
  return typeof constructor === "function" ? constructor.name : undefined
}

const kindOf = (object: object): string => {
  const tag = Object.prototype.toString.call(object).slice(8, -1)
  const proto = Object.getPrototypeOf(object) as object | null
  const name = tag === "Object" || tag === "Array" ? (proto === null ? undefined : constructorName(proto)) : tag
  if (typeof name !== "string" || name === "") return "an object with a custom prototype"
  const article = /^[AEIOU]/.test(name) ? "an" : "a"
  return tag === "Object" || tag === "Array" ? `an instance of ${name}` : `${article} ${name}`
}

const notJson = (path: string, what: string, hint?: string): never => {
  throw new TypeError(
    `runtime.run's ${path} is ${what}, which isn't JSON${hint === undefined ? "" : ` (${hint})`}. Input must be null, a boolean, a number, a string, an array, or a plain object of those.`,
  )
}

const describe = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "an array" : `a value of type ${typeof value}`
