#!/usr/bin/env bun
import { mkdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const toolsDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(toolsDir, "../..")
const outDir = join(toolsDir, "../site/vendor")

mkdirSync(outDir, { recursive: true })

const vmBuild = await Bun.build({
  entrypoints: [join(repoRoot, "src/index.ts")],
  outdir: outDir,
  naming: "effscript.js",
  target: "browser",
  format: "esm",
  minify: true,
})

if (!vmBuild.success) {
  for (const log of vmBuild.logs) console.error(log)
  throw new Error("Failed to build browser effscript.js bundle")
}

const stripBuild = await Bun.build({
  entrypoints: [join(toolsDir, "ts-strip-entry.js")],
  outdir: outDir,
  naming: "ts-strip.js",
  target: "browser",
  format: "esm",
  minify: true,
})

if (!stripBuild.success) {
  for (const log of stripBuild.logs) console.error(log)
  throw new Error("Failed to build browser ts-strip.js bundle")
}

const vmBytes = statSync(join(outDir, "effscript.js")).size
const stripBytes = statSync(join(outDir, "ts-strip.js")).size
console.log(
  `Built browser bundles:\n` +
    `  site/vendor/effscript.js: ${(vmBytes / 1024).toFixed(1)} KiB (${vmBytes} bytes)\n` +
    `  site/vendor/ts-strip.js:  ${(stripBytes / 1024).toFixed(1)} KiB (${stripBytes} bytes)`,
)
