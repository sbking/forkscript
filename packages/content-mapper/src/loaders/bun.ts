// Bun: `import program from "./agent.fork"` gives the program's source. Preload this module to register the plugin
// for `bun run` and `bun test` (`preload = ["@forkscript/content-mapper/bun"]` in bunfig.toml, or
// `bun --preload @forkscript/content-mapper/bun`), or pass `forkscriptPlugin()` to `Bun.build({ plugins })`.

import { readFile } from "node:fs/promises"
import { forkModule } from "../module.js"

/** The Bun plugin that loads `.fork` files. */
export type ForkScriptBunPlugin = {
  readonly name: string
  readonly setup: (build: {
    onLoad(
      options: { readonly filter: RegExp },
      load: (args: { readonly path: string }) => Promise<{ readonly contents: string; readonly loader: "js" }>,
    ): unknown
  }) => void
}

/** A Bun plugin loading each `.fork` file as a module whose default export is its source. */
export const forkscriptPlugin = (): ForkScriptBunPlugin => ({
  name: "@forkscript/content-mapper",
  setup(build) {
    build.onLoad({ filter: /\.fork$/ }, async ({ path }) => ({ contents: forkModule(await readFile(path, "utf8")), loader: "js" }))
  },
})

const bun = (globalThis as { readonly Bun?: { plugin(plugin: ForkScriptBunPlugin): unknown } }).Bun
if (bun !== undefined) bun.plugin(forkscriptPlugin())
