# Changelog

## Unreleased

- Continuation bytes are sealed. `k.toBytes()` in a program and a `Host.effect` continuation's `toBytes()` are
  encrypted (SHA-256 in counter mode under a fresh random nonce) and then tagged with HMAC-SHA256, under keys derived
  from the runtime's continuation key, so holding the bytes reveals neither the program's data nor a lexical op's
  capability key. `Continuation.fromBytes`, `Effect.deserialize` and `runtime.resumeContinuation` (and
  `throwContinuation`, `abortContinuation`) refuse bytes the key doesn't authenticate before decrypting or decoding
  anything, and check a private copy of them. A `Uint8Array` (or `Buffer`) key is copied when the runtime is made. Each runtime makes a random key; give runtimes in other processes or workers
  the same `continuationKey` (a string or `Uint8Array`) to move continuations between them. Bytes from earlier builds
  don't restore. A refused import changes nothing: code caches, worlds and scheduler counters are committed only once
  the whole continuation checks out. A restored continuation keeps its `used` count, and `toBytes()` refuses a
  continuation the reader would refuse (over 2 MiB or 50,000 objects, bytecode outside the reader's bounds, or a host
  function's hooked result, which only a full snapshot restores). A code unit's content hash covers its
  `finallyOffsets` table.
- A lexical effect op prints as `<lexical:Name>` (`String(op)`, `op.toString()`, template literals); its capability
  key is only its property key in a handler object. Op names can't start with the reserved capability prefix.
- Async effects: an awaited helper that performs after it wakes resumes the rest of the async handled body on every
  shot; a user-defined thenable's `then` (method or getter) runs under the active handlers; a promise reaction runs in
  the `Effect.runDelimited` scheduler it was registered in.
- `k.abort()` sees a guard a `finally` block released in that branch, releases each guard as its `onAbort` hook runs,
  and runs every hook even when one throws (the first failure is thrown after). A guard keeps its owning handler
  world across an outer resume. With `isolate: false`, the program's objects are shared between shots but each shot
  still gets its own async control flow (promises, their reactions and resolving functions, handler targets, delimited
  schedulers) and handler worlds, so an awaited helper's shots each settle, and guards keep their owners. A guard shared
  between shots is owned by the shot that is running, so after an inner resume and then an outer one, an inner
  `k.abort()` still runs its `onAbort`. A generator is the program's object like any other, so `box.it === it` holds in
  every shot however the program reaches it; what each shot gets of its own are the requests pending when it was
  captured (a running async body's, or a pending `return()`'s and those queued behind it), so a shot that runs its copy
  of a body captured mid-run, or of a pending `return()`, settles the promises that shot awaits. Forked async
  generators and `for await` over a sync iterable settle their own branch's state, and a program-defined sync iterator
  under `for await` is copied with each isolated shot, so every shot sees the same remaining sequence. Copying a shot's
  state no longer recurses once per link of a long chain (a linked list, or `WeakMap`s, `WeakSet`s, promise reactions
  or bound functions, thousands deep), so whatever `k.toBytes()` writes, `Continuation.fromBytes` restores.
- `Host.effect`: a durable call in `wait` when the continuation is captured passes to the continuation once the
  handler exports it (`k.toBytes()`) or runs it (`k.resume`, `k.throw`, `k.abort`), so the run ending then doesn't
  cancel it; a handler that returns or throws without doing either leaves the work to the run, which cancels it as it
  ends. Running it hands the work on only once the restored run exists: a `k.resume(value)` that is refused first (a
  value that can't cross, such as a circular object) rejects with a `TypeError` and leaves the work to the run. An
  abort that arrives while the handler's work starts stops that work. Snapshot host-global checks cover every
  registered host global by name and kind, primitives and second names for one value included, and don't depend on the
  order the host added its globals or their properties in.
- `defineEffect` counts defaulted parameters of an operation's spec, so `k` never shifts into one. A collector's custom
  `return` clause types the pipeline result, and its operation and `throw` clauses must answer with that type. A
  default collector's clauses answer with what their resumptions gave (or `[]`), so one can't type `["wrong"]` into a
  numeric body's `number[]`.
  `Handlers.stack(...)` keeps its layers' result types; spread over an array of unknown length, the result is
  `unknown` unless every layer it can hold keeps the body's type.
- `ArrayBuffer`: the constructor, `byteLength`, `slice`, `ArrayBuffer.isView`, and the `resizable`, `maxByteLength`
  and `detached` accessors. `Uint8Array` and `Buffer` sit on real `ArrayBuffer`s: `.buffer` works,
  `new Uint8Array(arrayBuffer, offset, length)`, `subarray` and `Buffer.from(arrayBuffer, offset, length)` view its
  memory, and views over one buffer share its memory and its identity, also across a suspend and resume.
  `TextDecoder.decode` takes an `ArrayBuffer`. A host function gets a program `ArrayBuffer` as a `Uint8Array` copy of
  its bytes; host `ArrayBuffer`s still come in as `Uint8Array`s. Snapshot format 4: saved runs from earlier builds
  don't resume.
- `JSON.parse` given an object or array, which is already parsed, returns it unchanged instead of parsing its text
  (`"[object Object]"`, or the array's elements joined). Other non-string values are parsed as before.
- A default `sort()` or `toSorted()` over numbers only is numeric: `[10, 9, 1].sort()` is `[1, 9, 10]`, not
  JavaScript's `[1, 10, 9]`. Any other mix of elements keeps the string order.
- A default `sort()` or `toSorted()` that would compare an object throws a `TypeError` at the call asking for a
  comparator, instead of sorting by `"[object Object]"`.
- `Uint8Array.prototype.byteLength` and `byteOffset`. They were `undefined`, so code that sized bytes with
  `byteLength` (such as a `fetch` response's `arrayBuffer()`) got no size.
- RegExp: `RegExp(re)` without `new` returns `re` when its `constructor` is `RegExp`; match results always have `groups`, and group objects (including
  `indices.groups` and the replace callback's groups) have a null prototype; `RegExp.prototype.source`/`flags`/flag
  getters read as on an empty pattern instead of throwing.
- `Number.prototype.toLocaleString` and `BigInt.prototype.toLocaleString` honor their locales and options through
  the host's Intl instead of ignoring them, and `Array.prototype.toLocaleString` passes both on to each element.
- Uint8Array: `toSorted`, `toReversed`, `with`, `copyWithin`, `setFromBase64`, `setFromHex`, array-like sources, and
  fractional lengths. Buffer: inherits Uint8Array's statics, `of`, `copyBytesFrom`, the `readUint*`/`writeUint*`
  aliases, and `from(bytes, offset, length)` copies the whole input as Node does. `TextEncoder.prototype.encodeInto`.
- `Symbol.toPrimitive` and `Symbol.toStringTag` work, and symbols have `Symbol.prototype`, `description`, and
  `toString` (`"Symbol(Symbol.iterator)"`).
- BigInt: literals, arithmetic, `BigInt()`, `BigInt.asIntN`/`asUintN`, the prototype methods, and Buffer's 64-bit
  `readBigInt64*`/`writeBigInt64*` methods. A BigInt is capped at
  2^20 bits and cannot cross to the host; `JSON.stringify` throws on one unless the program defines
  `BigInt.prototype.toJSON`. Snapshots keep BigInts.
- `String.prototype.matchAll` returns an iterator instead of an array; `String.raw` accepts a string `raw`; and
  `Object.keys`/`values`/`entries`/`assign`/`hasOwn`, object spread and `for...in` index a string by UTF-16 code unit.
- Promises: `Promise.try(nonFunction)` returns a rejected promise instead of throwing, and `new Promise` accepts bound
  functions as executors.
- `Array.fromAsync`; a `JSON.parse` reviver gets its third argument (`{ source }` for primitives); and
  `Array.prototype.toString` calls the receiver's `join`, as in JS.
- Object: `Object.fromEntries` accepts any entry value, `hasOwnProperty`/`propertyIsEnumerable` accept primitive
  receivers, own-property checks apply ToPropertyKey to object keys, `Object.prototype.toString` reports Math, JSON,
  crypto, TextEncoder/TextDecoder, symbols and async/generator functions, and `Object.getOwnPropertySymbols` exists.
- A `StreamingResponse` now has `type`, `clone()` and `reader.closed`; `blob()`, `formData()` and the body's `tee`,
  `pipeTo` and `pipeThrough` throw a TypeError instead of being undefined.
- Console: nested `undefined` prints as `undefined` (not `null`), `console.table` shows a table holding a function
  instead of `[opaque reference]`, and `console.assert`/`count`/`countReset`/`group`/`groupCollapsed`/`groupEnd`/
  `trace`/`time`/`timeLog`/`timeEnd` exist.

## 0.2.1

- `psychoscript/effect`: a plain function the host gives the program (inside a host function's result, such as a
  method of a returned object, or among the globals) may return an Effect again, as in 0.1; it runs with the run's
  services and the same failure mapping as a `Host.fn`'s Effect.
- The program sees a `Host.fn`'s own `name` and `length` again, not those of a wrapper.

## 0.2.0

**Breaking.**

- The root API is Promise-based: `runtime.execute`, `program.run`, `program.suspend` and `runtime.resume(...).run`
  return Promises, and host functions return values or Promises.
- The Effect API moved to `psychoscript/effect`. To migrate, change `from "psychoscript"` to
  `from "psychoscript/effect"`; nothing else changes.
- `effect` is now an optional peer dependency, needed only for `psychoscript/effect`.
- Host calls get `call.signal`, aborted when the run stops or a suspend interrupts the call.
- Aborting `execute(code, { signal })` or `run({ signal })` rejects with a `DOMException` named `"AbortError"`.
- A sync host function that returns a Promise now sees its signal abort when the run stops.

- Errors have a V8-style, non-enumerable `stack`: `name: message` and up to 10 `at fn (<program>:line:col)`
  frames, taken when the error is made and kept across a suspend and resume.
- Array destructuring, spread, `for...of`, `yield*`, `Array.from` and other iterable intake honour a program's
  replacement of `Array.prototype[Symbol.iterator]`, the built-in iterators' `next`, or an array's own
  `[Symbol.iterator]`. Runs that never replace them keep iterating arrays directly; the choice survives a
  suspend and resume. A default derived constructor passes its arguments on without iterating them.

## 0.1.0

First release.

- A confined JavaScript interpreter: strict-mode programs compiled to bytecode, with no ambient I/O, `eval` or
  prototype mutation, and a standard library covering the core built-ins plus `URL`, `Headers`, `Uint8Array` and
  `Buffer`.
- `Runtime.make` runs programs against host functions (`Host.fn`, `Host.durableFn`, `Host.namespace`) in Effect.
- Runs can be suspended, saved with `toBytes`, and resumed with `fromBytes` in another process of the same build.
- Time and output limits, and fixed caps on strings, arrays and pending promises.
