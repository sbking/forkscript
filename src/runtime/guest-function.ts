import { type Expression, parse } from "acorn"
import type { Json } from "../data.js"
import { stripTypeScript } from "../typescript.js"

/** The binding that carries `runtime.run`'s input into the program; long and namespaced so guest code won't collide. */
export const RUN_INPUT_BINDING = "__forkscript_run_input__"

/**
 * The guest context `runtime.run` passes its function: getters, so each built-in is only touched when the function
 * reads it (`runtime.run(() => 1 + 2)` never reaches `Effect`).
 */
const GUEST_CONTEXT = [
  "{",
  "get defineEffect() { return defineEffect },",
  "get returns() { return returns },",
  "get Effect() { return Effect },",
  "get Handlers() { return Handlers },",
  "get Continuation() { return Continuation },",
  "}",
].join(" ")

/**
 * The program `runtime.run(fn, input, options)` executes: `fn`'s own source called with the guest context and the
 * input, which travels as a JSON binding. Only the source crosses into the VM, so nothing `fn` closes over in the host
 * does: a host variable it names is a `ReferenceError` there, like any other undeclared name.
 *
 * Throws a `TypeError` when `fn` isn't a function, or has no source the VM can evaluate on its own: a native or bound
 * function, a class, or an object method (`{ m() {} }`), whose source isn't an expression.
 */
export const guestFunctionProgram = (
  fn: unknown,
  input: Json | undefined,
  options: {
    readonly bindings?: Readonly<Record<string, Json>> | undefined
    readonly typescript: boolean
  },
): { readonly code: string; readonly bindings: Readonly<Record<string, Json>> | undefined } => {
  if (typeof fn !== "function") throw new TypeError(`runtime.run expects a function, got ${describe(fn)}.`)
  // The real source, even if the function's own `toString` was replaced.
  return guestSourceProgram(Function.prototype.toString.call(fn), fn.name, input, options)
}

/** `guestFunctionProgram` for a function's source and name. */
export const guestSourceProgram = (
  source: string,
  fnName: string,
  input: Json | undefined,
  options: {
    readonly bindings?: Readonly<Record<string, Json>> | undefined
    readonly typescript: boolean
  },
): { readonly code: string; readonly bindings: Readonly<Record<string, Json>> | undefined } => {
  const name = fnName === "" ? "this function" : `'${fnName}'`
  if (/\{\s*\[native code\]\s*\}\s*$/.test(source)) {
    throw new TypeError(
      `runtime.run can't run ${name}: it is a native or bound function, so it has no source to run in the VM. Pass an arrow function or function expression written inline, such as runtime.run((fx, input) => ...).`,
    )
  }
  if (!isFunctionExpression(source, options.typescript)) {
    throw new TypeError(
      `runtime.run can't run ${name}: its source isn't a standalone function expression (an object method like { ${fnName || "m"}() {} }, a getter, or a class). Pass an arrow function or function expression instead, such as runtime.run((fx, input) => ...).`,
    )
  }
  // The function's source starts on the program's first line, so a location in it keeps its line number.
  const code = `return (${source}\n)(${GUEST_CONTEXT}, ${input === undefined ? "undefined" : RUN_INPUT_BINDING})`
  return {
    code,
    bindings: input === undefined ? options.bindings : { ...options.bindings, [RUN_INPUT_BINDING]: input },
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

const describe = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "an array" : `a value of type ${typeof value}`
