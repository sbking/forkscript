// Vite (and Rollup or Rolldown): `import program from "./agent.fork"` gives the program's source, in dev with hot
// reloading and in builds. Add `forkscript()` to the config's `plugins`.

import { forkModule, isForkFile } from "../module.js"

/** The plugin, typed structurally so this package needn't depend on Vite. */
export type ForkScriptVitePlugin = {
  readonly name: string
  readonly enforce: "pre"
  readonly transform: (code: string, id: string) => { readonly code: string; readonly map: null } | null
}

/**
 * A Vite or Rollup plugin turning each `.fork` file into a module whose default export is its source. A module id's
 * query and hash don't count: `flow.fork?import` is a `.fork` file, and `module.js?fixture=demo.fork` isn't.
 */
export const forkscript = (): ForkScriptVitePlugin => ({
  name: "@forkscript/content-mapper",
  enforce: "pre",
  transform: (code, id) => (isForkFile(id) ? { code: forkModule(code), map: null } : null),
})

export default forkscript
