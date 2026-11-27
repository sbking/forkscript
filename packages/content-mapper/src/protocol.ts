// The TypeScript 7.1 content mapper wire protocol: JSON-RPC 2.0 over stdio, framed with LSP `Content-Length` headers.

/** How a mapped span relates its virtual text to the original. */
export const SpanMapKind = {
  /** Same length and text on both sides; positions inside map one to one. */
  Verbatim: 0,
  /** Lengths or text may differ; positions inside clamp to the ends. */
  Atom: 1,
  /** An atom whose original name may replace the virtual one in diagnostic messages. */
  Alias: 2,
} as const
export type SpanMapKind = (typeof SpanMapKind)[keyof typeof SpanMapKind]

/** What a directive does to TypeScript's diagnostics inside its virtual range. */
export const DiagnosticDirectivePolicy = {
  /** Drops them. */
  Ignore: 0,
  /** Drops them, and reports an unused-directive diagnostic when there are none. */
  Expect: 1,
} as const
export type DiagnosticDirectivePolicy = (typeof DiagnosticDirectivePolicy)[keyof typeof DiagnosticDirectivePolicy]

/** `[virtualStart, virtualLength, originalStart, originalLength, kind, features?]`, in UTF-16 code units. */
export type SpanMapTuple =
  | readonly [virtualStart: number, virtualLength: number, originalStart: number, originalLength: number, kind: SpanMapKind]
  | readonly [
      virtualStart: number,
      virtualLength: number,
      originalStart: number,
      originalLength: number,
      kind: SpanMapKind,
      features: number,
    ]

/** `[originalStart, originalLength, virtualStart, virtualEnd, policy]`: the virtual side is a start and an exclusive end. */
export type DiagnosticDirectiveTuple = readonly [
  originalStart: number,
  originalLength: number,
  virtualStart: number,
  virtualEnd: number,
  policy: DiagnosticDirectivePolicy,
]

/** A diagnostic the mapper reports itself, positioned in the original `.fork` text. */
export type MapperDiagnostic = {
  readonly messageText: string
  readonly start: number
  readonly length: number
  readonly code: number
}

/** What `transform` answers: the virtual TypeScript file TypeScript checks in place of the `.fork` file. */
export type TransformResult = {
  readonly text: string
  readonly extension: ".ts"
  readonly mappings: ReadonlyArray<SpanMapTuple>
  readonly diagnosticDirectives: {
    readonly unusedExpectDirectiveDiagnostics: ReadonlyArray<{ readonly code: number; readonly messageText: string }>
    readonly directives: ReadonlyArray<DiagnosticDirectiveTuple>
  }
  readonly diagnostics: ReadonlyArray<MapperDiagnostic>
}

/** An error in a `contentMappers[].options` value, located by its path inside `options`. */
export type OptionDiagnostic = {
  readonly path: ReadonlyArray<string | number>
  readonly messageText: string
  readonly code: number
}

export type InitializeParams = {
  readonly locale?: string
  readonly positionEncodings?: ReadonlyArray<"utf-8" | "utf-16">
}

export type OpenProjectParams = {
  readonly configFileName: string
  readonly projectHandle: string
  readonly options?: unknown
  readonly compilerOptions?: Readonly<Record<string, unknown>>
}

export type OpenProjectResult = {
  readonly configIdentity: string
  readonly watchedFiles: ReadonlyArray<string>
  readonly optionDiagnostics?: ReadonlyArray<OptionDiagnostic>
}

export type TransformParams = {
  readonly fileName: string
  readonly content: string
  readonly projectHandle: string
}

/** The mapper's own diagnostic codes, reported under the `forkscript` diagnostic source. */
export const DiagnosticCode = {
  InvalidOption: 1001,
  Export: 1002,
  RelativeValueImport: 1003,
  EmptyProgram: 1004,
} as const

/** A JSON-RPC 2.0 message as it arrives. */
export type Message = {
  readonly jsonrpc?: string
  readonly id?: number | string | null
  readonly method?: string
  readonly params?: unknown
}

/** Frames a JSON-RPC message with an LSP `Content-Length` header (its UTF-8 byte length). */
export const frame = (message: unknown): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify(message))
  const header = new TextEncoder().encode(`Content-Length: ${body.byteLength}\r\n\r\n`)
  const out = new Uint8Array(header.byteLength + body.byteLength)
  out.set(header, 0)
  out.set(body, header.byteLength)
  return out
}

const HEADER_END = [13, 10, 13, 10]

/**
 * Splits a byte stream into JSON-RPC messages as chunks arrive: a chunk may hold part of a message, several, or a
 * header split anywhere, including inside a multi-byte character. Throws on a header without a `Content-Length`.
 */
export class FrameReader {
  private buffer = new Uint8Array(0)

  push(chunk: Uint8Array): Array<Message> {
    const joined = new Uint8Array(this.buffer.byteLength + chunk.byteLength)
    joined.set(this.buffer, 0)
    joined.set(chunk, this.buffer.byteLength)
    this.buffer = joined
    const messages: Array<Message> = []
    for (;;) {
      const end = indexOf(this.buffer, HEADER_END)
      if (end < 0) return messages
      const header = new TextDecoder("ascii").decode(this.buffer.subarray(0, end))
      const length = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(header)
      if (length === null) throw new Error(`Content mapper message header has no Content-Length: ${JSON.stringify(header)}`)
      const start = end + HEADER_END.length
      const stop = start + Number(length[1])
      if (this.buffer.byteLength < stop) return messages
      messages.push(JSON.parse(new TextDecoder().decode(this.buffer.subarray(start, stop))) as Message)
      this.buffer = this.buffer.slice(stop)
    }
  }
}

const indexOf = (bytes: Uint8Array, pattern: ReadonlyArray<number>): number => {
  outer: for (let i = 0; i + pattern.length <= bytes.byteLength; i++) {
    for (let j = 0; j < pattern.length; j++) if (bytes[i + j] !== pattern[j]) continue outer
    return i
  }
  return -1
}
