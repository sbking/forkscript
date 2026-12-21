import type { Diagnostic } from "forkscript/effect"

/** ForkScript numbers both stack frames and syntax excerpts in the compiled
 * source. Hide the host prelude and keep columns and caret alignment intact. */
export function guestDiagnostic(error: Diagnostic, offset: number): Diagnostic {
  const line = (n: number) => Math.max(1, n - offset)
  const message = error.message.split("\n").flatMap((row) => {
    const frame = /^    at .*?<program>:(\d+):/.exec(row)
    if (frame && Number(frame[1]) <= offset) return []
    const excerpt = /^([> ] )(\s*\d+) \|/.exec(row)
    if (excerpt) {
      if (Number(excerpt[2]) <= offset) return []
      return [excerpt[1] + String(line(Number(excerpt[2]))).padStart(excerpt[2].length) + row.slice(excerpt[1].length + excerpt[2].length)]
    }
    return [frame ? row.replace(/<program>:(\d+):/, (_, n) => `<program>:${line(Number(n))}:`) : row]
  }).join("\n")
  const location = error.location && { ...error.location, line: line(error.location.line) }
  return { ...error, message, ...(location ? { location } : {}) }
}
