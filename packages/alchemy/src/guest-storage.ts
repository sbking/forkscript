import { Effect, Stream } from "effect"

export interface GuestStorageOptions {
  /** Literal host namespace, including any separator. Guests supply relative keys. */
  readonly prefix?: string
  /** Maximum bytes per read. Defaults to 4 MiB. */
  readonly maxBytes?: number
}

export function readLimit(options: GuestStorageOptions): number {
  const limit = options.maxBytes ?? 4 * 1024 * 1024
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid storage read limit")
  return limit
}

export function readBytes<E>(body: Stream.Stream<Uint8Array, E>, limit: number): Effect.Effect<Uint8Array, E | string> {
  return Effect.suspend(() => {
    let remaining = limit
    return body.pipe(Stream.mapEffect((chunk) => {
      remaining -= chunk.byteLength
      return remaining < 0 ? Effect.fail("Storage read limit exceeded") : Effect.succeed(chunk)
    }), Stream.mkUint8Array)
  })
}
