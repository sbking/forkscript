import packageJson from "../package.json" with { type: "json" }
import type { Interruption } from "./runtime/signals.js"
import { staticNames, unchanged } from "./runtime/intrinsic-names.js"
import { Arr, ClassInfo, Fn, Obj } from "./runtime/objects.js"
import { nodeId, type Source } from "./runtime/source.js"
import { type ClassSpec, codecShape, decode, encode, type Json, SnapshotError } from "./snapshot/codec.js"
import { FORMAT, type Header, hash, hostsId, type Snapshot, validate } from "./snapshot/snapshot.js"
import { AsyncFromSyncCloseTarget, FinallyTarget, VmScheduler } from "./async.js"
import { Resolving } from "./scheduler.js"
import { Code, hashCodeUnit, hashOf, unitFromJson, unitToJson } from "./code.js"
import { effectClassSpecs } from "./effects.js"
import { COMPILER_VERSION, compileSource } from "./compiler/compile.js"
import { HostCalls } from "./host.js"
import { getInternalPrelude } from "./prelude/internal.js"
import { compiledPrelude } from "./prelude/prelude.js"
import { Cell, CodeFlags, EMPTY_CELLS, HOLE, Op } from "./opcodes.js"
import { CustomIter, Frame, Mode, Vm, VmInternalFn } from "./vm.js"

// Snapshots of the bytecode VM: the generic graph codec, plus records for the VM's own classes.
//
// - **Code is never saved.** A function's code is `["x", ["code", source, index]]`; restore recompiles every saved
//   source eagerly and refuses one whose bytecode hash differs from the saved one, so a pc always means the same
//   instruction. The prelude and the VM's internal helpers are named by the build id, which hashes their bytecode.
// - **A frame** saves its registers up to `sp` (locals, then the live operand stack), its function, pc, mode and the
//   promise or generator it settles. Restore checks it against its code before anything runs (§6.5).
// - **The VM's internal callables** (`$` intrinsics, internal helpers) are named, never copied.
// - New VM state must be listed in the `Vm` spec: an unknown own field is a codec gap, so nothing is silently dropped.

export type CaptureOptions = {
  readonly limits?: Header["limits"]
  /** Active milliseconds used so far, across every resume. */
  readonly activeMs?: number
  /** The run's `run.metadata`. */
  readonly metadata?: Json
  /** Throw on the first value with no data form, instead of reporting it in `lost`. */
  readonly strict: boolean
}

export type RestoreOptions = {
  /** Parses a saved program source (cached by text). */
  readonly parse: (code: string) => Source
  readonly interruption: () => Interruption
}

let specs: ReadonlyArray<ClassSpec> | undefined

// Built on first use: this module and vm.ts import each other, so the classes aren't there at load time.
const vmSpecs = (): ReadonlyArray<ClassSpec> =>
  (specs ??= [
    {
      name: "Vm",
      ctor: Vm,
      anchor: "vm",
      fields: [
        "frames",
        "templates",
        "scheduler",
        "hosts",
        "depth",
        "sliced",
        "outcome",
        "worldCounter",
        "activeWorld",
        "worldParents",
        "worldGuards",
      ],
      skip: [
        "ctx",
        "pool",
        "sourceCodes",
        // Derived from saved state on restore (`Vm.rederive`).
        "worldChildren",
        "handlerDepth",
        "abortDepth",
        "intrinsics",
        "fuel",
        "sliceStart",
        "tripEvery",
        "redo",
        "valueDepth",
        "markFunctions",
        "pendingHostEffect",
      ],
      reset: restoreStack,
    },
    {
      name: "VmScheduler",
      ctor: VmScheduler,
      anchor: "scheduler",
      fields: ["intrinsicThen", "parked", "queue", "head", "pending", "nextID", "unhandled", "activeDelimited"],
      // Parked awaits inside continuation templates only name where a template's await waits, for diagnostics.
      skip: ["vm", "parkedTemplates"],
    },
    {
      name: "HostCalls",
      ctor: HostCalls,
      anchor: "hosts",
      fields: ["runId", "queued", "running", "inbox", "nextID", "blocked", "input"],
      skip: ["ctx", "promises"],
    },
    ...frameClassSpecs(),
    { name: "FinallyTarget", ctor: FinallyTarget, fields: ["vm", "made", "site", "outcome"] },
    { name: "AsyncFromSyncCloseTarget", ctor: AsyncFromSyncCloseTarget, fields: ["made", "reason"] },
    ...effectClassSpecs(),
  ])

let frames: ReadonlyArray<ClassSpec> | undefined

/**
 * The records of a job stack's own classes: frames, closures, and the cells and iterator records they hold. Both a
 * full snapshot (`vmSpecs`) and continuation bytes (`continuationOnlySpecs` in effects.ts) use them, with the same
 * checks on restore.
 */
export const frameClassSpecs = (): ReadonlyArray<ClassSpec> =>
  (frames ??= [
    {
      name: "Frame",
      ctor: Frame,
      fields: [
        "fn",
        "code",
        "pc",
        "sp",
        "regs",
        "thisValue",
        "args",
        "mode",
        "target",
        "answer",
        "origin",
        "counted",
        "pending",
      ],
      skip: ["cells"],
      view: (frame: Frame) => [
        frame.fn,
        frame.code,
        frame.pc,
        frame.sp,
        frame.regs.slice(0, frame.sp),
        frame.thisValue,
        frame.args,
        frame.mode,
        frame.target,
        frame.answer,
        frame.origin,
        frame.counted,
        frame.pending,
      ],
      reset: restoreFrame,
    },
    {
      name: "Fn",
      ctor: Fn,
      fields: ["code", "cells", "home", "klass"],
      skip: ["length"],
      obj: true,
      constants: { tag: "Function" },
      reset: restoreFn,
    },
    { name: "ClassInfo", ctor: ClassInfo, fields: ["derived", "fields", "errorBase"] },
    { name: "VmInternalFn", ctor: VmInternalFn, fields: ["code", "boundArgs"] },
    { name: "Cell", ctor: Cell, fields: ["v", "world"] },
    { name: "CustomIter", ctor: CustomIter, fields: ["done", "rawGen", "iterator", "next"] },
  ])

/**
 * For tests: the frames a saved state holds (the job stack, parked awaits, suspended generators), each as its
 * function's name or the internal helper it runs, with " (redo)" for a getter an iterator op is running (`Mode.REDO`).
 * It reads the Frame and Fn records as `vmSpecs` writes them, so it changes with the format.
 */
export const savedFrames = (snapshot: Snapshot): Array<string> => {
  const fields = vmSpecs().find((spec) => spec.name === "Frame")!.fields
  const records = snapshot.records as ReadonlyArray<
    { t?: string; f?: ReadonlyArray<unknown>; o?: ReadonlyArray<unknown> } | undefined
  >
  return records.flatMap((record) => {
    if (record?.t !== "Frame") return []
    const fn = record.f![fields.indexOf("fn")]
    const redo = record.f![fields.indexOf("mode")] === Mode.REDO ? " (redo)" : ""
    if (Array.isArray(fn) && fn[0] === "r") {
      const props = records[fn[1] as number]!.o!
      return [`${String(props[props.indexOf("name") + 1])}${redo}`]
    }
    const [, source, index] = (record.f![fields.indexOf("code")] as [string, [string, string, number]])[1]
    const codes = source === "@vm-internal" ? getInternalPrelude().codes : compiledPrelude().codes
    return [`${codes[index]!.name}${redo}`]
  })
}

let build: string | undefined

/**
 * The VM build a snapshot belongs to: the package version, and a hash of the format, the opcode table, the frame
 * modes, the compiler version, the prelude's and the internal helpers' bytecode, the static intrinsic names, and the
 * codec's shape. A runtime must have been made first (the intrinsic names come from it).
 */
export const buildId = (): string =>
  (build ??= `${packageJson.version}+${hash(
    [
      FORMAT,
      JSON.stringify(Object.entries(Op)),
      JSON.stringify(Object.entries(Mode)),
      COMPILER_VERSION,
      hashOf(compiledPrelude().codes),
      hashOf(getInternalPrelude().codes),
      staticNames().join("\n"),
      codecShape(vmSpecs()),
    ].join("\n"),
  )}`)

/** Saves a VM's state as it is now, with every built-in or host global the run changed. Changes nothing. */
export const captureVm = (
  vm: Vm,
  options: CaptureOptions,
): { readonly snapshot: Snapshot; readonly lost: ReadonlyArray<string> } => {
  vm.compact()
  const ctx = vm.ctx
  const lost: Array<string> = []
  const names = ctx.intrinsics
  const programs = [...ctx.sources.values()]
  const sources = sourcesOf(vm)
  const anchors = new Map(anchorsOf(vm))
  const internals = new Map<unknown, string>()
  for (const [name, value] of vm.intrinsics) if (!(value instanceof Obj)) internals.set(value, name)
  const units: { [hash: string]: Json } = {}
  const encoded = encode([vm, ctx, ctx.globalScope, ...names.changed()], {
    nameOf: (value) => names.nameOf(value),
    unchanged,
    anchorOf: (value) => anchors.get(value),
    nodeId: (node) => {
      const id = nodeId(node)
      return id !== undefined && sources.get(id.source)?.nodes[id.index] === node ? [id.source, id.index] : undefined
    },
    lost,
    strict: options.strict,
    hosts: ctx.hosts,
    specs: vmSpecs(),
    external: (value): Json | undefined => {
      if (value === HOLE) return "hole"
      if (typeof value === "symbol" || value instanceof Obj) return undefined
      const internal = internals.get(value)
      if (internal !== undefined) return ["intrinsic", internal]
      return codeRef(vm, value, units)
    },
  })
  const snapshot: Snapshot = {
    format: FORMAT,
    header: {
      build: buildId(),
      hosts: hostsId(ctx),
      runId: vm.hosts.runId,
      sources: programs.map((source) => ({
        id: source.id,
        code: source.code,
        hash: hash(source.code),
        bytecode: vm.sourceCodes.get(source.id)![0]!.source.hash,
      })),
      limits: options.limits ?? { timeoutMs: null, maxOutputBytes: null },
      budget: { activeMs: options.activeMs ?? 0 },
      metadata: options.metadata ?? null,
    },
    roots: encoded.roots,
    records: encoded.records,
    // Last, so a snapshot's bytes keep upstream's layout up to its records.
    units,
  }
  return { snapshot, lost }
}

/**
 * Restores a saved state into `vm`, a fresh one made for a new runtime with the same host globals and no bindings,
 * after checking the snapshot belongs to this build, these host globals, its own sources and their bytecode.
 */
export const restoreVm = (vm: Vm, saved: unknown, options: RestoreOptions): Snapshot => {
  const snapshot = validate(saved)
  const header = snapshot.header
  const ctx = vm.ctx
  const expected = buildId()
  if (snapshot.format !== FORMAT || header.build !== expected) {
    throw new SnapshotError(
      `This state was saved by another forkscript build (${header.build}); this runtime is ${expected}, so it can't resume it.`,
    )
  }
  if (header.hosts !== hostsId(ctx)) {
    throw new SnapshotError("This state was saved by a runtime with other host globals; resume it with the same ones.")
  }
  for (const source of header.sources) {
    if (hash(source.code) !== source.hash) throw new SnapshotError(`Source ${source.id} does not match its hash.`)
    const parsed = options.parse(source.code)
    if (parsed.id !== source.id || vm.sourceCodes.has(source.id)) {
      throw new SnapshotError(`Source ${source.id} is not a program source.`)
    }
    const codes = compileSource(parsed)
    if (codes[0]!.source.hash !== source.bytecode) {
      throw new SnapshotError(`Source ${source.id} compiles to other bytecode in this build, so it can't resume.`)
    }
    ctx.sources.set(source.id, parsed)
    vm.sourceCodes.set(source.id, codes)
  }
  // Imported bytecode is held to the same checks as a continuation import (`unitFromJson`): structurally valid, and its
  // content hash recomputed and matched against the hash it is saved under.
  for (const [uHash, rawList] of Object.entries(snapshot.units)) {
    const srcId = `unit:${uHash}`
    const codes = unitFromJson(uHash, rawList, (message) => invalid(`an imported unit is invalid: ${message}`))
    if (!vm.sourceCodes.has(srcId)) vm.sourceCodes.set(srcId, codes)
  }
  const sources = sourcesOf(vm)
  const anchors = new Map(anchorsOf(vm).map(([object, name]) => [name, object]))
  decode(snapshot, {
    named: (name) => ctx.intrinsics.valueOf(name),
    anchor: (name) => anchors.get(name),
    node: (source, index) => sources.get(source)?.nodes[index],
    interruption: options.interruption,
    hosts: ctx.hosts,
    specs: vmSpecs(),
    external: (data) => {
      if (data === "hole") return HOLE
      if (!Array.isArray(data)) return undefined
      if (data[0] === "intrinsic" && typeof data[1] === "string") {
        const value = vm.intrinsics.get(data[1])
        return value instanceof Obj ? undefined : value
      }
      if (data[0] === "code" && typeof data[1] === "string" && typeof data[2] === "number") {
        return vm.sourceCodes.get(data[1])?.[data[2]]
      }
      if (data[0] === "imported-unit" && typeof data[1] === "string" && typeof data[2] === "number") {
        const uHash = data[1]
        const index = data[2]
        const unitCodes =
          vm.sourceCodes.get(`unit:${uHash}`) ?? invalid(`imported unit ${uHash} is not among the saved units.`)
        if (!Number.isSafeInteger(index) || index < 0 || index >= unitCodes.length) {
          return invalid(`imported unit ${uHash} has no function ${index}.`)
        }
        return unitCodes[index]
      }
      return undefined
    },
  })
  return snapshot
}

// --- Helpers ---

// The objects a fresh runtime already has, saved by name and filled in place on restore.
const anchorsOf = (vm: Vm): ReadonlyArray<readonly [object, string]> => [
  [vm, "vm"],
  [vm.scheduler, "scheduler"],
  [vm.hosts, "hosts"],
  [vm.ctx, "ctx"],
  [vm.ctx.globalScope, "globals"],
  [vm.ctx.protector, "protector"],
]

// Every source a saved node can belong to: the programs, and the prelude's and the internal helpers' sources.
const sourcesOf = (vm: Vm): Map<string, Source> => {
  const sources = new Map(vm.ctx.sources)
  for (const codes of vm.sourceCodes.values()) {
    const source = codes[0]?.sourceObj
    if (source !== undefined) sources.set(source.id, source)
  }
  return sources
}

// A function's code as saved: by source and index, or for a unit imported from continuation bytes, by the unit's
// content hash and index, with the unit itself saved once in `units`.
const codeRef = (vm: Vm, code: object, units: { [hash: string]: Json }): Json | undefined => {
  if (!(code instanceof Code)) return undefined
  const srcId = code.source.id
  if (srcId.startsWith("unit:")) {
    const unitCodes = vm.sourceCodes.get(srcId)
    if (unitCodes !== undefined && unitCodes[code.index] === code) {
      const uHash = hashCodeUnit(unitCodes)
      units[uHash] ??= unitToJson(uHash, unitCodes) as unknown as Json
      return ["imported-unit", uHash, code.index]
    }
  }
  if (vm.sourceCodes.get(srcId)?.[code.index] === code) {
    return ["code", srcId, code.index]
  }
  throw new SnapshotError(`Codec gap: function ${code.index} of ${srcId} is not this run's code.`)
}

const invalid = (message: string): never => {
  throw new SnapshotError(`Invalid snapshot: ${message}`)
}

// A frame as saved, checked against its code before anything runs (§6.5): pc on an instruction, sp within the
// frame's registers, holes only in locals, finally tags in range, a mode it can complete by. Then its registers are
// padded to the code's size and its cells taken from its function.
function restoreFrame(frame: Frame): void {
  const code = frame.code as unknown
  if (!(code instanceof Code)) return invalid("a frame has no code.")
  const regs = frame.regs as unknown
  if (!Array.isArray(regs)) return invalid("a frame's registers are not a list.")
  const pc = frame.pc
  if (!Number.isSafeInteger(pc) || pc < 0 || pc >= code.code.length)
    return invalid(`a frame's pc ${pc} is out of range.`)
  const sp = frame.sp
  if (!Number.isSafeInteger(sp) || sp < code.locals || sp > code.locals + code.maxStack || regs.length !== sp) {
    return invalid(`a frame's stack pointer ${sp} is out of range.`)
  }
  for (let at = code.locals; at < sp; at++) if (regs[at] === HOLE) invalid("a hole is on a frame's operand stack.")
  for (let level = 0; level < code.finallyOffsets.length; level++) {
    const offset = code.finallyOffsets[level]!
    const tag = regs[code.finallies[offset]!]
    const targets = code.finallies[offset + 3]!
    if (
      tag !== HOLE &&
      tag !== undefined &&
      !(Number.isSafeInteger(tag) && (tag as number) >= 0 && (tag as number) < targets)
    ) {
      invalid(`a frame's finally tag ${String(tag)} is out of range.`)
    }
  }
  if (!(Object.values(Mode) as Array<number>).includes(frame.mode))
    invalid(`a frame's mode ${String(frame.mode)} is unknown.`)
  if (frame.mode === Mode.PROGRAM && (code.flags & CodeFlags.PROGRAM) === 0)
    invalid("a frame's mode does not fit its code.")
  const settles =
    frame.mode !== Mode.CALLER &&
    frame.mode !== Mode.CONSTRUCT &&
    frame.mode !== Mode.PROGRAM &&
    frame.mode !== Mode.BOUNDARY_OUT
  // A derived constructor's frame holds its new target until `super()` binds `this`.
  const newTarget =
    frame.mode === Mode.CONSTRUCT && frame.target instanceof Fn && frame.target.klass !== undefined
  if (!settles && frame.target !== undefined && !newTarget) invalid("a frame that settles nothing has a target.")
  if ((frame.mode === Mode.ASYNC || frame.mode === Mode.REJECT_ONLY) && !(frame.target instanceof Resolving))
    invalid("an async frame does not settle a promise.")
  if (frame.mode === Mode.REDO) {
    const target = frame.target
    if (!(target instanceof Arr) || !Number.isSafeInteger(target.items[0]) || (target.items[0] as number) < 0)
      invalid("a getter frame does not say where its op starts.")
  }
  const fn = frame.fn as unknown
  if (fn !== null && !(fn instanceof Fn)) invalid("a frame's function is not a function.")
  if (fn instanceof Fn && fn.code !== code) invalid("a frame's function does not run its code.")
  if (typeof frame.counted !== "boolean") invalid("a frame's call depth flag is not a boolean.")
  if (frame.args !== undefined && !Array.isArray(frame.args)) invalid("a frame's arguments are not a list.")
  // A running async generator body's own requests: queue entries, each with the resolving functions it settles.
  const pending = frame.pending as unknown
  if (pending !== undefined) {
    if (frame.mode !== Mode.GENERATOR || !Array.isArray(pending)) {
      invalid("a frame's generator requests are not a list.")
    }
    for (const entry of pending as Array<unknown>) {
      const { id, request, resolving } = (typeof entry === "object" && entry !== null ? entry : {}) as {
        id?: unknown
        request?: { kind?: unknown } | null
        resolving?: unknown
      }
      if (
        typeof id !== "object" ||
        id === null ||
        !(resolving instanceof Resolving) ||
        typeof request !== "object" ||
        request === null ||
        (request.kind !== "next" && request.kind !== "throw" && request.kind !== "return")
      ) {
        invalid("a frame's generator request is not one.")
      }
    }
  }
  for (let at = sp, size = code.locals + code.maxStack; at < size; at++) regs.push(HOLE)
  frame.cells = fn instanceof Fn ? fn.cells : EMPTY_CELLS
}

// The job stack, checked: frames only, the program's frame only at the bottom, and a caller under every `CALLER` one.
function restoreStack(vm: Vm): void {
  const frames = vm.frames as unknown
  if (!Array.isArray(frames) || frames.some((frame) => !(frame instanceof Frame)))
    invalid("the job stack is not frames.")
  vm.frames.forEach((frame, at) => {
    const bottomOnly = frame.mode === Mode.PROGRAM || frame.mode === Mode.BOUNDARY_OUT
    const above = frame.mode === Mode.CALLER || frame.mode === Mode.REDO || frame.mode === Mode.CONSTRUCT
    if ((at === 0 && above) || (at > 0 && bottomOnly)) invalid("a frame is out of place on the job stack.")
    // A getter frame's op runs again in the frame under it.
    if (
      frame.mode === Mode.REDO &&
      at > 0 &&
      ((frame.target as Arr).items[0] as number) >= vm.frames[at - 1]!.code.code.length
    )
      invalid("a getter frame's op is outside its caller's code.")
  })
  if (!Number.isSafeInteger(vm.depth) || vm.depth < 0) invalid("the call depth is not a count.")
  vm.rederive()
}

// A closure's code and cells, checked; its length comes from its code.
function restoreFn(fn: Fn): void {
  const code = fn.code as unknown
  if (!(code instanceof Code)) return invalid("a closure has no code.")
  const cells = fn.cells as unknown
  if (
    !Array.isArray(cells) ||
    cells.length !== code.captures.length >>> 1 ||
    cells.some((cell) => !(cell instanceof Cell))
  ) {
    invalid("a closure's cells do not match its captures.")
  }
  Object.assign(fn, { length: code.length })
}
