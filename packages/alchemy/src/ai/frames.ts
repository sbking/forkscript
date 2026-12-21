import type { Diagnostic } from "forkscript/effect"
import { guestDiagnostic } from "../diagnostic.js"

export function frames(error: Diagnostic, script: string, lines: number): string {
  const start = script.startsWith("function __alchemyFields(") ? script.split("\n").findIndex((line) =>
    line === "const __alchemyResult = await (async (tools) => {" ||
    line === "let __alchemyProgram = await (async (tools) => {" ||
    line === "let __alchemyProgram = ((tools) => Effect.gen(function* () {") : -1
  const offset = start + 1
  const { message, location } = guestDiagnostic(error, lines + offset)
  if (!location || message.includes("<program>:")) return message
  return `${message}\n    at <program>:${location.line}:${location.column}`
}
