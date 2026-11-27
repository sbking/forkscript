// The Node module hook behind `@forkscript/content-mapper/node`, kept apart from its registration for testing.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { forkModule, isForkFile, withoutQuery } from "../module.js"

type LoadResult = { readonly format: string; readonly shortCircuit?: boolean; readonly source: string }

/** Node's `load` hook: a `file:` URL of a `.fork` file loads as a module whose default export is its source. */
export const load = <Context>(
  url: string,
  context: Context,
  nextLoad: (url: string, context: Context) => unknown,
): unknown => {
  if (!url.startsWith("file:") || !isForkFile(url)) return nextLoad(url, context)
  const result: LoadResult = {
    format: "module",
    shortCircuit: true,
    source: forkModule(readFileSync(fileURLToPath(withoutQuery(url)), "utf8")),
  }
  return result
}
