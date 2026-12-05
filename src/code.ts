import { MAX_BIGINT_BITS } from "./runtime/limits.js"
import type { AstNode } from "./runtime/model.js"
import type { Source } from "./runtime/source.js"
import { type ConstValue, Op, type OpCode, packWord } from "./opcodes.js"

type SourceRef = {
  readonly id: string
  readonly hash: string
}

export type Label = {
  pc: number
  readonly patches: Array<number>
  depth: number | undefined
}

/**
 * Immutable compiled function or program body. Holds no per-run mutable state.
 */
export class Code {
  readonly source: SourceRef
  readonly index: number
  readonly name: string
  readonly flags: number
  readonly length: number
  readonly params: number
  readonly locals: number
  readonly maxStack: number
  readonly code: Int32Array
  readonly consts: ReadonlyArray<ConstValue>
  /** Per upvalue: `[from (0 = parent cell slot, 1 = parent upvalue), index]`. */
  readonly captures: Int32Array
  /** Exception handlers `[start, end, target, depth]*`, innermost first (`end` exclusive). */
  readonly handlers: Int32Array
  /**
   * The cleanup handlers among `handlers`, by entry number (ascending): a `finally` block's, and an iterator's close on
   * a throw out of `for...of` or destructuring. `k.abort()` unwinds through these and skips every other (a `catch`).
   */
  readonly cleanups: Int32Array
  /** Per finally level: `[tagSlot, valSlot, entryDepth, n, target_0 … target_{n-1}]`. */
  readonly finallies: Int32Array
  /** Offsets into `finallies` indexed by finally level. */
  readonly finallyOffsets: Int32Array
  /** Run-length encoded `[pc, nodeIndex]*` sorted by `pc`. */
  readonly sites: Int32Array
  readonly localNames: ReadonlyArray<string>
  readonly upvalNames: ReadonlyArray<string>
  /** Where the function's source text starts and ends in its source, for `Function.prototype.toString`; -1 for none. */
  readonly textStart: number
  readonly textEnd: number
  readonly sourceObj: Source | undefined

  constructor(init: {
    readonly source: SourceRef
    readonly index: number
    readonly name: string
    readonly flags: number
    readonly length: number
    readonly params: number
    readonly locals: number
    readonly maxStack: number
    readonly code: Int32Array
    readonly consts: ReadonlyArray<ConstValue>
    readonly captures: Int32Array
    readonly handlers: Int32Array
    readonly cleanups: Int32Array
    readonly finallies: Int32Array
    readonly finallyOffsets: Int32Array
    readonly sites: Int32Array
    readonly localNames: ReadonlyArray<string>
    readonly upvalNames?: ReadonlyArray<string> | undefined
    readonly textStart?: number | undefined
    readonly textEnd?: number | undefined
    readonly sourceObj?: Source | undefined
  }) {
    this.source = init.source
    this.index = init.index
    this.name = init.name
    this.flags = init.flags
    this.length = init.length
    this.params = init.params
    this.locals = init.locals
    this.maxStack = init.maxStack
    this.code = init.code
    const consts: Array<ConstValue> = [""]
    consts.pop()
    for (let i = 0; i < init.consts.length; i++) consts.push(init.consts[i]!)
    this.consts = consts
    this.captures = init.captures
    this.handlers = init.handlers
    this.cleanups = init.cleanups
    this.finallies = init.finallies
    this.finallyOffsets = init.finallyOffsets
    this.sites = init.sites
    this.localNames = init.localNames
    this.upvalNames = init.upvalNames ?? []
    this.textStart = init.textStart ?? -1
    this.textEnd = init.textEnd ?? -1
    this.sourceObj = init.sourceObj
  }

  /** The function's source text, as it was written; undefined when it has none, such as compiler-made code. */
  get text(): string | undefined {
    if (this.textStart < 0 || this.sourceObj === undefined) return undefined
    return this.sourceObj.code.slice(this.textStart, this.textEnd)
  }

  /** Whether exception-handler entry `entry` (its offset in `handlers` divided by 4) is a cleanup handler. */
  isCleanupHandler(entry: number): boolean {
    const cleanups = this.cleanups
    for (let i = 0; i < cleanups.length; i++) if (cleanups[i] === entry) return true
    return false
  }

  /** Resolves the AST node index recorded for `pc`, or `-1` when none was recorded. */
  nodeIndexAt(pc: number): number {
    const sites = this.sites
    const count = sites.length >>> 1
    if (count === 0) return -1
    let low = 0
    let high = count - 1
    let best = -1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const entryPc = sites[mid << 1]!
      if (entryPc <= pc) {
        best = sites[(mid << 1) + 1]!
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return best
  }

  /** Resolves the AST node recorded for `pc`. */
  siteAt(pc: number): AstNode | undefined {
    const index = this.nodeIndexAt(pc)
    return index >= 0 ? this.sourceObj?.nodes[index] : undefined
  }

  private _contentHash: string | undefined

  /** Content-addressed fingerprint of this function's bytecode and constants, independent of source id or AST sites. */
  get contentHash(): string {
    return (this._contentHash ??= hashCodeContent(this))
  }
}

// The fields of a `Code` that are packed words.
const words = ["code", "captures", "handlers", "cleanups", "finallies", "finallyOffsets", "sites"] as const

export type CodeJson = { readonly [field: string]: unknown }

/** Encodes a single `ConstValue` into lossless JSON (preserving `bigint`, `-0`, `NaN`, `Infinity`). */
const encodeConst = (k: ConstValue): unknown => {
  if (typeof k === "bigint") return ["$b", k < 0n ? `-${(-k).toString(16)}` : k.toString(16)]
  if (typeof k === "number") {
    if (Number.isFinite(k) && !Object.is(k, -0)) return k
    return ["$n", Object.is(k, -0) ? "-0" : String(k)]
  }
  return k
}

const decodeConst = (raw: unknown): ConstValue => {
  if (Array.isArray(raw)) {
    if (raw[0] === "$b" && typeof raw[1] === "string") {
      const s = raw[1]
      const magnitude = s.startsWith("-") ? s.slice(1) : s
      // The graph codec's BigInt bound: hex digits only, at most MAX_BIGINT_BITS bits, so imported bytecode can't make
      // a constant larger than a program could.
      if (!/^[\da-f]+$/.test(magnitude) || magnitude.length > MAX_BIGINT_BITS / 4) {
        throw new RangeError(`Invalid BigInt constant ${s.slice(0, 64)} in bytecode.`)
      }
      return s.startsWith("-") ? -BigInt(`0x${magnitude}`) : BigInt(`0x${magnitude}`)
    }
    if (raw[0] === "$n" && typeof raw[1] === "string") {
      if (raw[1] === "-0") return -0
      if (raw[1] === "NaN") return NaN
      if (raw[1] === "Infinity") return Infinity
      if (raw[1] === "-Infinity") return -Infinity
    }
  }
  return raw as ConstValue
}

/** Code as JSON, for bytecode compiled ahead of time: every field but the source tree, which `codeFromJson` is given. */
export const codeToJson = (code: Code): CodeJson => {
  const { sourceObj: _, _contentHash: _h, ...fields } = code as unknown as {
    sourceObj: unknown
    _contentHash: unknown
    [k: string]: unknown
  }
  return {
    ...fields,
    consts: code.consts.map(encodeConst),
    ...Object.fromEntries(words.map((field) => [field, [...code[field]]])),
  }
}

export const codeFromJson = (data: CodeJson, sourceObj: Source): Code =>
  new Code({
    ...(data as unknown as ConstructorParameters<typeof Code>[0]),
    consts: Array.isArray(data.consts) ? data.consts.map(decodeConst) : [],
    ...Object.fromEntries(
      words.map((field) => {
        const list = data[field]
        if (!Array.isArray(list)) throw new RangeError(`Bytecode field ${field} is not a list.`)
        return [field, Int32Array.from(list as Array<number>)]
      }),
    ),
    sourceObj,
  })

/** Content-addressed hash for an entire compilation unit (`ReadonlyArray<Code>`), independent of `source.id` and `sites`. */
export const hashCodeUnit = (codes: ReadonlyArray<Code>): string => {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  const mixStr = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i)
      h1 = Math.imul(h1 ^ ch, 0x01000193)
      h2 = Math.imul(h2 ^ ch, 0xff000193) ^ (h2 >>> 13)
    }
  }
  mixStr(`unit:${codes.length}:`)
  for (const c of codes) {
    mixStr(`${c.index}:${c.contentHash};`)
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")
}

const VALID_OPS = new Set<number>(Object.values(Op))

/**
 * Validates an untrusted imported compilation unit before installing it into `vm.sourceCodes`:
 * checks structural bounds, valid opcode bytes, handler/finally offsets, capture slots, and `Op.CLOSURE` child indices.
 */
export const validateCodeUnit = (codes: ReadonlyArray<Code>, fail: (msg: string) => never): void => {
  if (codes.length === 0 || codes.length > 4096) fail("imported code unit size is out of bounds.")
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c.index !== i) fail(`imported code index mismatch at ${i}.`)
    if (!Number.isSafeInteger(c.params) || c.params < 0 || c.params > 4096) fail("invalid params count.")
    if (!Number.isSafeInteger(c.locals) || c.locals < c.params || c.locals > 16384) fail("invalid locals count.")
    if (!Number.isSafeInteger(c.maxStack) || c.maxStack < 0 || c.maxStack > 16384) fail("invalid maxStack.")
    if (c.code.length === 0 || c.code.length > 1_000_000) fail("invalid bytecode length.")
    for (let pc = 0; pc < c.code.length; pc++) {
      const w = c.code[pc]!
      const op = w & 0xff
      if (!VALID_OPS.has(op)) fail(`unknown opcode ${op} at pc ${pc}.`)
      if (op === Op.CLOSURE) {
        const prev = pc > 0 ? c.code[pc - 1]! : 0
        const fnIdx = (prev & 0xff) === Op.EXTRA ? ((prev >>> 16) << 16) | (w >>> 16) : w >>> 16
        if (fnIdx < 0 || fnIdx >= codes.length) fail(`closure child index ${fnIdx} out of bounds.`)
      }
      if (op === Op.PUSH_CONST) {
        const prev = pc > 0 ? c.code[pc - 1]! : 0
        const kIdx = (prev & 0xff) === Op.EXTRA ? ((prev >>> 16) << 16) | (w >>> 16) : w >>> 16
        if (kIdx < 0 || kIdx >= c.consts.length) fail(`constant index ${kIdx} out of bounds.`)
      }
      // `i++` on a local: its slot is one of the function's locals, and the three words it skips when it can follow it.
      if (op === Op.INC_LOCAL && (w >>> 16 >= c.locals || pc + 3 >= c.code.length)) fail(`INC_LOCAL at pc ${pc} is out of range.`)
    }
    if (c.handlers.length % 4 !== 0) fail("malformed handlers table.")
    for (let h = 0; h < c.handlers.length; h += 4) {
      const start = c.handlers[h]!
      const end = c.handlers[h + 1]!
      const target = c.handlers[h + 2]!
      const depth = c.handlers[h + 3]!
      if (start < 0 || end > c.code.length || start > end || target < 0 || target >= c.code.length) {
        fail("handler bounds out of range.")
      }
      if (depth < 0 || depth > c.maxStack) fail("handler stack depth out of range.")
    }
    for (let i = 0; i < c.cleanups.length; i++) {
      const entry = c.cleanups[i]!
      if (entry < 0 || entry >= c.handlers.length / 4 || (i > 0 && entry <= c.cleanups[i - 1]!)) {
        fail("cleanup handler list out of range.")
      }
    }
    if (c.captures.length % 2 !== 0) fail("malformed captures table.")
    for (let cap = 0; cap < c.captures.length; cap += 2) {
      const from = c.captures[cap]!
      const slot = c.captures[cap + 1]!
      if ((from !== 0 && from !== 1) || slot < 0 || slot > 16384) fail("capture descriptor out of range.")
    }
    for (let level = 0; level < c.finallyOffsets.length; level++) {
      const off = c.finallyOffsets[level]!
      if (off < 0 || off + 4 > c.finallies.length) fail("finally offset out of range.")
      const tagSlot = c.finallies[off]!
      const valSlot = c.finallies[off + 1]!
      const targets = c.finallies[off + 3]!
      if (tagSlot < 0 || tagSlot >= c.locals || valSlot < 0 || valSlot >= c.locals) {
        fail("finally slot out of range.")
      }
      if (targets < 0 || off + 4 + targets > c.finallies.length) fail("finally targets out of range.")
      for (let t = 0; t < targets; t++) {
        const tgt = c.finallies[off + 4 + t]!
        if (tgt !== -1 && (tgt < 0 || tgt >= c.code.length)) fail("finally target pc out of range.")
      }
    }
  }
}

/** Raised when a narrow-jump function exceeds 16-bit jump range (`65,535` words) and must recompile in wide mode. */
export class CodeSizeOverflow extends RangeError {
  constructor(message = "Function bytecode exceeds 16-bit jump range") {
    super(message)
    this.name = "CodeSizeOverflow"
  }
}

const checkUint31 = (value: number, name: string): void => {
  if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff) {
    throw new RangeError(`${name} out of range: ${value}`)
  }
}

export class CodeBuilder {
  private readonly words: Array<number> = []
  private readonly sitePairs: Array<number> = []
  private lastNodeIndex = -2
  private readonly constList: Array<ConstValue> = []
  // Strings, BigInts and numbers (but -0) are pooled; other constants are each their own.
  private readonly pooled = new Map<string | number | bigint, number>()
  private readonly handlerWords: Array<number> = []
  private readonly cleanupEntries: Array<number> = []
  private readonly finallyWords: Array<number> = []
  private readonly finallyLevelOffsets: Array<number> = []

  depth = 0
  maxStack = 0
  wideJumps = false
  forceExtra = false
  textStart = -1
  textEnd = -1

  constructor(
    readonly source: SourceRef,
    readonly sourceObj: Source | undefined,
    readonly index: number,
    readonly name: string,
    public flags: number,
    readonly length: number,
    readonly params: number,
    public locals: number,
    readonly localNames: Array<string>,
    readonly captures: Int32Array,
    readonly upvalNames: ReadonlyArray<string> = [],
  ) {}

  get pc(): number {
    return this.words.length
  }

  adjustDepth(delta: number): void {
    if (this.depth < 0) return
    this.depth += delta
    if (this.depth > this.maxStack) this.maxStack = this.depth
  }

  setDepth(depth: number): void {
    this.depth = depth
    if (this.depth > this.maxStack) this.maxStack = this.depth
  }

  unreachable(): void {
    this.depth = -1
  }

  constant(value: ConstValue): number {
    const poolable =
      typeof value === "string" || typeof value === "bigint" || (typeof value === "number" && !Object.is(value, -0))
    const existing = poolable ? this.pooled.get(value) : undefined
    if (existing !== undefined) return existing
    const k = this.constList.length
    checkUint31(k, "Constant index")
    if (poolable) this.pooled.set(value, k)
    this.constList.push(value)
    return k
  }

  private recordSite(pc: number, nodeIndex: number): void {
    if (nodeIndex < 0 || nodeIndex === this.lastNodeIndex) return
    this.sitePairs.push(pc, nodeIndex)
    this.lastNodeIndex = nodeIndex
  }

  private pushOp(op: OpCode, a: number, bx: number, nodeIndex: number, forceWide: boolean): number {
    if ((op & 0xff) !== op || op === Op.EXTRA) {
      throw new RangeError(`Invalid opcode: ${op}`)
    }
    checkUint31(a, "Operand a")
    if (op === Op.NEW && a > 0xff) {
      throw new RangeError(`Op.NEW operand a out of range: ${a}`)
    }
    if (op === Op.PUSH_INT) {
      if (a !== 0 || (bx & 0xffff) !== bx) {
        throw new RangeError(`Op.PUSH_INT operand out of range: a=${a} bx=${bx}`)
      }
    } else {
      checkUint31(bx, "Operand bx")
    }
    if (a > 0xffff) {
      this.recordSite(this.words.length, nodeIndex)
      this.words.push(packWord(Op.EXTRA, 0, a >>> 16))
      this.words.push(packWord(Op.EXTRA, (a >>> 8) & 0xff, bx >>> 16))
    } else if (forceWide || a > 0xff || (op !== Op.PUSH_INT && bx > 0xffff)) {
      this.recordSite(this.words.length, nodeIndex)
      this.words.push(packWord(Op.EXTRA, a >>> 8, bx >>> 16))
    }
    const pc = this.words.length
    this.recordSite(pc, nodeIndex)
    this.words.push(packWord(op, a & 0xff, bx & 0xffff))
    if (this.words.length > 0x7fffffff) {
      throw new RangeError(`Bytecode length ${this.words.length} exceeds 31-bit limit`)
    }
    if (!this.wideJumps && !this.forceExtra && this.words.length > 0xffff) {
      throw new CodeSizeOverflow()
    }
    return pc
  }

  emit(op: OpCode, a = 0, bx = 0, nodeIndex = -1, stackDelta = 0): number {
    if (this.depth < 0) return this.words.length
    const pc = this.pushOp(op, a, bx, nodeIndex, this.forceExtra)
    this.adjustDepth(stackDelta)
    return pc
  }

  emitNumber(value: number, nodeIndex = -1): void {
    if (this.depth < 0) return
    if (Number.isInteger(value) && !Object.is(value, -0) && value >= -32768 && value <= 32767 && !this.forceExtra) {
      this.emit(Op.PUSH_INT, 0, value & 0xffff, nodeIndex, 1)
      return
    }
    const k = this.constant(value)
    this.emit(Op.PUSH_CONST, 0, k, nodeIndex, 1)
  }

  emitString(value: string, nodeIndex = -1): void {
    if (this.depth < 0) return
    const k = this.constant(value)
    this.emit(Op.PUSH_CONST, 0, k, nodeIndex, 1)
  }

  newLabel(depth?: number): Label {
    return { pc: -1, patches: [], depth }
  }

  mark(label: Label): void {
    const target = this.words.length
    checkUint31(target, "Jump target")
    label.pc = target
    if (label.depth !== undefined) this.setDepth(label.depth)
    else if (this.depth >= 0) label.depth = this.depth
    for (const patchPc of label.patches) {
      const hasExtra = patchPc > 0 && (this.words[patchPc - 1]! & 0xff) === Op.EXTRA
      if (!hasExtra) {
        if (target > 0xffff) throw new CodeSizeOverflow()
        this.words[patchPc] = (this.words[patchPc]! & 0xffff) | (target << 16)
      } else {
        this.words[patchPc - 1] = (this.words[patchPc - 1]! & 0xffff) | ((target >>> 16) << 16)
        this.words[patchPc] = (this.words[patchPc]! & 0xffff) | ((target & 0xffff) << 16)
      }
    }
    label.patches.length = 0
  }

  emitJump(op: OpCode, a: number, label: Label, nodeIndex = -1, jumpDelta = 0, fallDelta: number | null = 0): void {
    if (this.depth < 0) return
    const targetDepth = this.depth + jumpDelta
    if (label.depth === undefined) label.depth = targetDepth
    const known = label.pc >= 0
    if (known && !this.wideJumps && !this.forceExtra && label.pc > 0xffff) {
      throw new CodeSizeOverflow()
    }
    const pc = this.pushOp(op, a, known ? label.pc : 0, nodeIndex, this.wideJumps || this.forceExtra)
    if (!known) label.patches.push(pc)
    if (fallDelta === null) this.depth = -1
    else this.adjustDepth(fallDelta)
  }

  /** Adds an exception handler; `cleanup` marks a `finally` or iterator-close one (see `Code.cleanups`). */
  addHandler(start: number, end: number, target: number, depth: number, cleanup = false): void {
    if (start >= end || target < 0) return
    checkUint31(start, "Handler start")
    checkUint31(end, "Handler end")
    checkUint31(target, "Handler target")
    checkUint31(depth, "Handler depth")
    if (cleanup) this.cleanupEntries.push(this.handlerWords.length / 4)
    this.handlerWords.push(start, end, target, depth)
  }

  reserveFinally(): number {
    const level = this.finallyLevelOffsets.length
    checkUint31(level, "Finally level")
    this.finallyLevelOffsets.push(-1)
    return level
  }

  setFinally(
    level: number,
    tagSlot: number,
    valSlot: number,
    entryDepth: number,
    targets: ReadonlyArray<number>,
  ): void {
    checkUint31(level, "Finally level")
    checkUint31(tagSlot, "Finally tagSlot")
    checkUint31(valSlot, "Finally valSlot")
    checkUint31(entryDepth, "Finally entryDepth")
    checkUint31(targets.length, "Finally target count")
    this.finallyLevelOffsets[level] = this.finallyWords.length
    this.finallyWords.push(tagSlot, valSlot, entryDepth, targets.length)
    for (const t of targets) {
      if (!Number.isInteger(t) || t < -1 || t > 0x7fffffff) {
        throw new RangeError(`Finally target out of range: ${t}`)
      }
      this.finallyWords.push(t)
    }
  }

  finish(): Code {
    return new Code({
      source: this.source,
      index: this.index,
      name: this.name,
      flags: this.flags,
      length: this.length,
      params: this.params,
      locals: this.locals,
      maxStack: this.maxStack,
      code: new Int32Array(this.words),
      consts: this.constList,
      captures: this.captures,
      handlers: new Int32Array(this.handlerWords),
      cleanups: new Int32Array(this.cleanupEntries),
      finallies: new Int32Array(this.finallyWords),
      finallyOffsets: new Int32Array(this.finallyLevelOffsets),
      sites: new Int32Array(this.sitePairs),
      localNames: this.localNames,
      upvalNames: this.upvalNames,
      textStart: this.textStart,
      textEnd: this.textEnd,
      sourceObj: this.sourceObj,
    })
  }
}

// FNV-1a over a compiled function's tables and constants, in two 32-bit lanes. `located` also mixes in what ties code
// to its place: the function's index, its sites, and a template's node.
const mixCode = (mix: (v: number) => void, c: Code, located: boolean): void => {
  const mixStr = (s: string) => {
    mix(s.length)
    for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i))
  }
  const mixArr = (arr: Int32Array) => {
    mix(arr.length)
    for (let i = 0; i < arr.length; i++) mix(arr[i]!)
  }
  if (located) mix(c.index)
  mixStr(c.name)
  mix(c.flags)
  mix(c.length)
  mix(c.params)
  mix(c.locals)
  mix(c.maxStack)
  mixArr(c.code)
  mixArr(c.captures)
  mixArr(c.handlers)
  mixArr(c.cleanups)
  mixArr(c.finallies)
  // The jump table into `finallies`: restoring code whose offsets were changed must fail the hash check too.
  mixArr(c.finallyOffsets)
  if (located) mixArr(c.sites)
  mix(c.consts.length)
  for (const k of c.consts) {
    if (typeof k === "string") {
      mix(1)
      mixStr(k)
    } else if (typeof k === "number") {
      mix(2)
      mixStr(Object.is(k, -0) ? "-0" : String(k))
    } else if (typeof k === "bigint") {
      mix(7)
      mixStr(k.toString(16))
    } else if ("pattern" in k) {
      mix(3)
      mixStr(k.pattern)
      mixStr(k.flags)
    } else if ("cooked" in k) {
      mix(4)
      if (located) mix(k.nodeIndex)
      for (const s of k.raw) mixStr(s)
    } else if ("specifier" in k) {
      mix(5)
      mixStr(k.specifier)
      if (k.imported !== undefined) mixStr(k.imported)
    } else {
      mix(6)
      mixStr(k.type)
      mixStr(k.message)
    }
  }
}

// Runs `body` with a fresh two-lane FNV-1a mixer seeded with `seed2`, and returns the 64-bit hash as hex.
const fnv = (seed2: number, body: (mix: (v: number) => void) => void): string => {
  let h1 = 0x811c9dc5
  let h2 = seed2
  body((v) => {
    h1 = Math.imul(h1 ^ (v & 0xff), 0x01000193)
    h1 = Math.imul(h1 ^ ((v >>> 8) & 0xff), 0x01000193)
    h2 = Math.imul(h2 ^ ((v >>> 16) & 0xff), 0x01000193)
    h2 = Math.imul(h2 ^ ((v >>> 24) & 0xff), 0xff000193)
  })
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")
}

/** Deterministic FNV-1a 64-bit hash over a compiled `Code[]` array, sites and function indices included. */
export const hashOf = (codes: ReadonlyArray<Code>): string =>
  fnv(0xcbf29ce4, (mix) => {
    mix(codes.length)
    for (const c of codes) mixCode(mix, c, true)
  })

/**
 * Content-addressed hash for a single compiled function (independent of source id, function index, or AST sites). It
 * covers every table the VM executes from, `cleanups` and `finallyOffsets` included.
 */
export const hashCodeContent = (c: Code): string => fnv(0x9e3779b9, (mix) => mixCode(mix, c, false))

/** The JSON a compilation unit imported from another runtime is saved as, in continuation bytes and snapshots. */
export const unitToJson = (uHash: string, codes: ReadonlyArray<Code>): Array<CodeJson> =>
  codes.map((c) => ({ ...codeToJson(c), source: { id: `unit:${uHash}`, hash: uHash }, sites: [] }))

/**
 * An imported compilation unit as a reader sees it, from continuation bytes or a snapshot: decoded from its JSON,
 * structurally validated, and checked against the content hash it is filed under.
 */
export const unitFromJson = (uHash: string, rawList: unknown, fail: (msg: string) => never): ReadonlyArray<Code> => {
  if (!Array.isArray(rawList)) fail(`unit ${uHash} is not a list.`)
  const source = { id: `unit:${uHash}`, hash: uHash }
  const codes = rawList.map((json) => {
    if (typeof json !== "object" || json === null || Array.isArray(json)) fail(`unit ${uHash} has a malformed code entry.`)
    let code: Code
    try {
      code = codeFromJson(json as CodeJson, undefined as never)
    } catch (err) {
      fail(`unit ${uHash} has a malformed code entry (${err instanceof Error ? err.message : String(err)}).`)
    }
    ;(code as { source: SourceRef }).source = source
    return code
  })
  validateCodeUnit(codes, fail)
  if (hashCodeUnit(codes) !== uHash) fail(`content hash mismatch for compilation unit ${uHash}.`)
  return codes
}
