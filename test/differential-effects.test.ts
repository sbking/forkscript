import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Runtime } from "../src/index.js"

interface DifferentialCase {
  readonly name: string
  readonly code: string
  readonly expected: unknown
}

const corpus: ReadonlyArray<DifferentialCase> = JSON.parse(
  readFileSync(resolve(import.meta.dir, "differential-effects-corpus.json"), "utf8"),
)

describe("TS ↔ Rust differential conformance corpus (TS oracle)", () => {
  const rt = Runtime.make()

  for (const entry of corpus) {
    it(entry.name, async () => {
      const outcome = await rt.execute(entry.code)
      if (!outcome.ok) {
        throw new Error(`Case ${entry.name} failed: ${outcome.error.kind}: ${outcome.error.message}`)
      }
      expect(outcome.value).toEqual(entry.expected as never)
    })
  }
})
