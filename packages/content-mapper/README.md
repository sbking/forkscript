# @forkscript/content-mapper

Write [ForkScript](https://github.com/sbking/forkscript) guest programs as standalone **`.fork`** files, typechecked by TypeScript 7.1 and imported from host code with their result type:

```ts
// triage.fork
import type { Ticket } from "./types.js"

declare const ticket: Ticket // bound by the host

const Triage = defineEffect("Triage", {
  label: (title: string) => returns<"bug" | "feature">(),
})
const both = Effect.collector(Triage, {
  label: (_title, k) => [...k.resume("bug"), ...k.resume("feature")],
})

const labels = Handlers.use(both).run(() => Triage.label(ticket.title))
return { id: ticket.id, labels }
```

```ts
// host.ts
import triage from "./triage.fork"
import { ForkScript } from "forkscript"

const result = await ForkScript.make().execute(triage, { bindings: { ticket: { id: "T-7", title: "Login fails" } } })
if (result.ok && !result.valueTruncated) result.value.labels // ("bug" | "feature")[]
```

Inside a `.fork` file:

- The guest built-ins (`defineEffect`, `returns`, `Effect`, `Handlers`, `Continuation`, and the `Cap<E>` and `Continuation` types) are in scope with no reference line, and they stay in that file: a host `.ts` file that names `Effect` without importing it is still an error, and `import { Effect } from "effect"` means what it always did. A standalone guest's `/// <reference types="forkscript/globals" />` (or `import type {} from "forkscript/globals"`) is left out, so moving one in leaks nothing.
- A top-level `return` and `await` are legal, as they are in the VM. The file's default export is a `ForkProgram<T>`, a plain string at run time, whose `T` is the JSON the top-level `return` becomes; `runtime.execute(program)` resolves with a `Result<T>`. A program that can fall off its end gives its last statement's value when that is an expression, which no type can see, so it types as `ForkProgram<Json>` (`if (flag) return 1` alone is `1 | null`; followed by `"fallback"` it is `Json`).
- Host globals the VM doesn't have (`fetch`, `process`, `setTimeout`, `globalThis`, `eval`, `Function`, `Proxy`, `Reflect`, `require`, and the rest) are errors that say so, at the line that uses them. A local `const process = 42` still works. `Symbol` has only its well-known symbols (`Symbol.iterator`, ...), as in the VM.
- `import type`, `declare`, `type` and `interface` statements work at the top of the file (hover, go to definition and rename included), so `type Ticket = { id: string }` then `declare const ticket: Ticket` typechecks; a type that names the program's own variables (`ReturnType<typeof Triage.label>`) works too. Positions are exact: every error is reported at its line and column in the `.fork` file.
- The mapper adds its own errors: a program can't `export` anything (it returns its result instead), can't import values from other files (`import type` only, or a host capability), can't `declare global` or augment a module (either would reach every file in the project), and can't be empty.

## Setup

```sh
npm install forkscript@alpha
npm install --save-dev @forkscript/content-mapper@alpha typescript@7.1.0-beta
```

Register the mapper in `tsconfig.json`, beside `compilerOptions`:

```jsonc
{
  "compilerOptions": { "strict": true, "module": "nodenext", "moduleResolution": "nodenext", "noEmit": true },
  "contentMappers": [{ "package": "@forkscript/content-mapper", "extensions": [".fork"] }],
  "include": ["src/**/*.ts", "src/**/*.fork"]
}
```

TypeScript runs content mappers as separate processes, so the command line asks first: `tsc --runExternalCode`. Without the flag, `tsc` reports `TS18068` and `.fork` imports don't resolve. In VS Code with the TypeScript 7 native preview, the `js/ts.contentMappers.enabled` setting (on by default) does the same. Importing a `.fork` file always takes its extension (`./triage.fork`, never `./triage`), under both `NodeNext` and `Bundler` resolution.

### Options

```jsonc
"contentMappers": [{
  "package": "@forkscript/content-mapper",
  "extensions": [".fork"],
  "options": {
    "globalsFile": "./src/forkscript-env.d.ts", // host globals every program gets
    "allowGlobals": ["fetch"],                   // names to leave unshadowed
    "forbidGlobals": ["Buffer"],                 // more names to shadow
    "target": "browser",                         // "node" | "bun" (default; both have Buffer) | "browser"
    "sdkModule": "forkscript"                    // where the ForkScript types come from
  }
}]
```

A `globalsFile` exports a `ForkScriptGlobals` interface (or `type ForkScriptGlobals = { ... }`) whose properties are the host globals your runtime provides (`Runtime.make({ globals })`); an interface declared more than once counts every declaration, and an alias of another type is an option error. Each becomes a typed global in every `.fork` file, and only there; a name it declares (say a confined `fetch`) is no longer shadowed. TypeScript watches the file and re-checks `.fork` files when it changes.

```ts
// src/forkscript-env.d.ts
export interface ForkScriptGlobals {
  readonly db: { query(sql: string): Promise<Array<Record<string, unknown>>> }
  readonly fetch: (url: string) => Promise<string>
}
```

Under `isolatedDeclarations`, a declaration can't carry an inferred return type, so `.fork` files there export `ForkProgram<Json>`.

## Running `.fork` files

TypeScript never emits JavaScript for a `.fork` file. At run time, a loader makes each one a module whose default export is its source text, which ForkScript strips of types when it runs it (`ForkScript.make()` does by default):

| Runtime | Setup |
|---|---|
| Bun (`bun run`, `bun test`) | `preload = ["@forkscript/content-mapper/bun"]` in `bunfig.toml` |
| `Bun.build` | `plugins: [forkscriptPlugin()]`, from `@forkscript/content-mapper/bun` |
| Node 24+ | `node --import @forkscript/content-mapper/node app.ts` |
| Vite, Rollup, Rolldown | `plugins: [forkscript()]`, from `@forkscript/content-mapper/vite` |

Without a loader, read the file yourself and keep its type: `const triage = (await readFile(url, "utf8")) as typeof import("./triage.fork").default`.

## How it works

For each `.fork` file, the mapper hands TypeScript a virtual TypeScript module. Its preamble declares the guest built-ins and the shadowed host globals at module scope; the file's imports, `declare` statements, and the top-level types they may name follow; and the rest of the program goes inside `async function __forkscript_main__() { ... }`, where `return` and `await` are legal and the file's own variables shadow the preamble's. The module ends with `export default` of a `ForkProgram` typed by that function's return type. Every byte of the `.fork` file is copied verbatim and mapped back one to one, and TypeScript's diagnostics in the synthesized code are ignored. The transform is a single pass of a small tokenizer, the same one ForkScript uses to strip types at run time; it needs no dependencies and takes well under a millisecond per file.

The mapper speaks TypeScript 7.1's content mapper protocol (JSON-RPC 2.0 over stdio, `Content-Length` framing), declared in this package's `package.json` under `typescript.contentMapper`. Its programmatic pieces are exported too: `transformFork(source, options)` gives the virtual module, its mappings and its diagnostics.

GitHub highlights `.fork` files as TypeScript with `*.fork linguist-language=TypeScript` in `.gitattributes`.

## License

MIT
