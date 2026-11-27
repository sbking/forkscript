// The Node module hook behind `@forkscript/content-mapper/node`, kept apart from its registration for testing.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { forkModule } from "../module.js"

type LoadResult = { readonly format: string; readonly shortCircuit?: boolean; readonly source: string }

/**
 * Node's `load` hook: a `file:` URL of a `.fork` file loads as a module whose default export is its source. The URL's
 * decoded path decides (`fileURLToPath` drops its query and hash), so `module.js?fixture=demo.fork` is left alone and
 * `my%20flow.fork` is `my flow.fork`.
 */
export const load = <Context>(
  url: string,
  context: Context,
  nextLoad: (url: string, context: Context) => unknown,
): unknown => {
  if (!url.startsWith("file:")) return nextLoad(url, context)
  const file = fileURLToPath(url)
  if (!file.endsWith(".fork")) return nextLoad(url, context)
  const result: LoadResult = { format: "module", shortCircuit: true, source: forkModule(readFileSync(file, "utf8")) }
  return result
}
