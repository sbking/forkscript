// What a `.fork` file is at run time: a module whose default export is the program's source text, ready for
// `runtime.execute(program)`. ForkScript strips its types when it runs (`ForkScript.make()`'s `typescript: true`).

/** The JavaScript module a `.fork` file loads as: `export default "<its source>"`. */
export const forkModule = (source: string): string => `export default ${JSON.stringify(source)};\n`

/** A path, module id, or URL without its query and hash. */
export const withoutQuery = (id: string): string => id.replace(/[?#].*$/s, "")

/**
 * Whether a path, module id, or URL names a `.fork` file. Its query and hash are ignored, so `/a/b.fork?raw` is one
 * and `/a/module.js?fixture=demo.fork` isn't.
 */
export const isForkFile = (id: string): boolean => withoutQuery(id).endsWith(".fork")
