// Node 24+: `import program from "./agent.fork"` gives the program's source. Register the hook in-process when the
// app starts, with `node --import @forkscript/content-mapper/node app.ts`.

import { registerHooks } from "node:module"
import { load } from "./node-hooks.js"

registerHooks({ load: load as Parameters<typeof registerHooks>[0]["load"] })
