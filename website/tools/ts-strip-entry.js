import { transform } from "sucrase"

const WRAP_PREFIX = "async function __effscript_top__(){"
const WRAP_SUFFIX = "\n}"

/**
 * Strips TypeScript syntax for the browser EffScript VM.
 * Mirrors `src/typescript.ts` by unwrapping top-level `return` / `await` inside an async wrapper when needed.
 */
export function stripTypeScriptBrowser(code) {
  try {
    return transform(code, { transforms: ["typescript"] }).code
  } catch (err) {
    const wrapped = transform(`${WRAP_PREFIX}${code}${WRAP_SUFFIX}`, {
      transforms: ["typescript"],
    }).code.trim()
    const open = wrapped.indexOf("{")
    const close = wrapped.lastIndexOf("}")
    if (open < 0 || close <= open) throw err
    return wrapped.slice(open + 1, close)
  }
}
