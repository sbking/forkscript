import { constructor, type Method, methods, prototypeFrom, receiver } from "../runtime/native.js"
import { rangeError } from "../runtime/model.js"
import { DateObj, Obj, coerceToNumber, coerceToString, type Value } from "../runtime/objects.js"
import { withPrimitives } from "../runtime/callback.js"
import type { Interpreter } from "../runtime/interpreter.js"
import { dateTimeFormatOptions, formatLocale } from "./locale.js"

// ISO date-times without a zone use local time. The deterministic clock's local zone is UTC.
const parseDate = (s: string, utc: boolean) =>
  Date.parse(utc && /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/i.test(s) ? s + "Z" : s)

const constructDate = (args: Array<Value>, proto: Obj, nowMs: number | undefined) => {
  if (args.length === 0) return new DateObj(proto, nowMs ?? Date.now())
  if (args.length === 1) {
    const arg = args[0]
    if (arg instanceof DateObj) return new DateObj(proto, arg.time)
    return withPrimitives("default", [arg], ([value]) =>
      typeof value === "string"
        ? new DateObj(proto, parseDate(value, nowMs !== undefined))
        : new DateObj(proto, new Date(coerceToNumber(value)).getTime()),
    )
  }
  // The spec converts at most seven components, in order, so extra arguments never run program code.
  return toNumbers(args.slice(0, 7), (parts) => {
    const values = parts as [number, number]
    return new DateObj(proto, nowMs === undefined ? new Date(...values).getTime() : Date.UTC(...values))
  })
}

// ToNumber on each value in turn, so a symbol throws before any later value's conversion runs program code.
const toNumbers = (values: Array<Value>, body: (numbers: Array<number>) => Value) =>
  withPrimitives("number", values, (primitives) => body(primitives.map(coerceToNumber)), true)

type Getter = keyof {
  [K in keyof Date as Date[K] extends () => number ? K : never]: never
}

const getters: ReadonlyArray<Getter> = [
  "getFullYear",
  "getMonth",
  "getDate",
  "getDay",
  "getHours",
  "getMinutes",
  "getSeconds",
  "getMilliseconds",
  "getUTCFullYear",
  "getUTCMonth",
  "getUTCDate",
  "getUTCDay",
  "getUTCHours",
  "getUTCMinutes",
  "getUTCSeconds",
  "getUTCMilliseconds",
  "getTimezoneOffset",
]

type Setter = keyof {
  [K in keyof Date as Date[K] extends (value: number, ...rest: Array<number>) => number ? K : never]: never
}

const setters: ReadonlyArray<readonly [Setter, number]> = [
  ["setTime", 1],
  ["setMilliseconds", 1],
  ["setUTCMilliseconds", 1],
  ["setSeconds", 2],
  ["setUTCSeconds", 2],
  ["setMinutes", 3],
  ["setUTCMinutes", 3],
  ["setHours", 4],
  ["setUTCHours", 4],
  ["setDate", 1],
  ["setUTCDate", 1],
  ["setMonth", 2],
  ["setUTCMonth", 2],
  ["setFullYear", 3],
  ["setUTCFullYear", 3],
]

export const dateGlobal = <R>(ctx: Interpreter<R>) => {
  const builtins = ctx.builtins
  const proto = builtins.Date
  const now = () => ctx.vm.nowMs ?? Date.now()
  const date = constructor(builtins, proto, {
    name: "Date",
    length: 7,
    // ISO instead of the host's locale string: date strings are deterministic and must not leak the host timezone.
    call: () => new Date(now()).toISOString(),
    construct: (args, newTarget) => constructDate(args, prototypeFrom(newTarget, proto), ctx.vm.nowMs),
  })
  methods(builtins, date, [
    ["now", 0, now],
    ["parse", 1, (_, args) => parseDate(coerceToString(args[0]), ctx.vm.nowMs !== undefined)],
    [
      "UTC",
      7,
      (_, args) => toNumbers(args.slice(0, 7), (parts) => Date.UTC(...(parts as Parameters<typeof Date.UTC>))),
    ],
  ])

  const self = (thisValue: Value, name: string) => receiver(DateObj, thisValue, `Date.prototype.${name}`)
  const iso = (value: DateObj) => {
    if (!Number.isFinite(value.time)) throw rangeError("Invalid time value.")
    return new Date(value.time).toISOString()
  }
  methods(builtins, proto, [
    ["getTime", 0, (thisValue) => self(thisValue, "getTime").time],
    ["valueOf", 0, (thisValue) => self(thisValue, "valueOf").time],
    ["toISOString", 0, (thisValue) => iso(self(thisValue, "toISOString"))],
    [
      "toJSON",
      1,
      (thisValue) => {
        const value = self(thisValue, "toJSON")
        return Number.isFinite(value.time) ? iso(value) : null
      },
    ],
    ["toString", 0, (thisValue) => coerceToString(self(thisValue, "toString"))],
    ["toDateString", 0, (thisValue) => {
      const d = new Date(self(thisValue, "toDateString").time)
      if (ctx.vm.nowMs === undefined || !Number.isFinite(d.getTime())) return d.toDateString()
      const [day, date, month, year] = d.toUTCString().split(" ")
      return day!.slice(0, 3) + " " + month + " " + date + " " + year
    }],
    ["toTimeString", 0, (thisValue) => {
      const d = new Date(self(thisValue, "toTimeString").time)
      if (ctx.vm.nowMs === undefined || !Number.isFinite(d.getTime())) return d.toTimeString()
      return d.toISOString().slice(-13, -5) + " GMT+0000 (Coordinated Universal Time)"
    }],
    ["toUTCString", 0, (thisValue) => new Date(self(thisValue, "toUTCString").time).toUTCString()],
    ["toGMTString", 0, (thisValue) => new Date(self(thisValue, "toGMTString").time).toUTCString()],
    ...(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const).map(
      (name): Method => [
        name,
        0,
        (thisValue, args) => {
          const time = self(thisValue, name).time
          return formatLocale(args[0], args[1], dateTimeFormatOptions, (locales, options) =>
            new Date(time)[name](locales, (ctx.vm.nowMs === undefined ? options : { timeZone: "UTC", ...options }) as Intl.DateTimeFormatOptions | undefined),
          )
        },
      ],
    ),
    ...getters.map((name): Method => {
      const utc = name.replace(/^get(?!UTC)/, "getUTC") as Getter
      return [name, 0, (thisValue) => {
        const d = new Date(self(thisValue, name).time)
        if (ctx.vm.nowMs === undefined) return d[name]()
        if (name === "getTimezoneOffset") return Number.isFinite(d.getTime()) ? 0 : NaN
        return d[utc]()
      }]
    }),
    ...setters.map(
      ([name, length]): Method => [
        name,
        length,
        (thisValue, args) => {
          const target = self(thisValue, name)
          // Native setters read the current time before argument coercion, whose callbacks may mutate the Date.
          return toNumbers([target.time, ...args.slice(0, length)], ([time, ...values]) => {
            const hosted = new Date(time!)
            // Every setter but setTime and setFullYear leaves an invalid Date untouched and answers NaN.
            if (Number.isNaN(hosted.getTime()) && name !== "setTime" && !name.endsWith("FullYear")) return NaN
            const method = ctx.vm.nowMs === undefined || name === "setTime" ? name : name.replace(/^set(?!UTC)/, "setUTC") as Setter
            target.time = hosted[method](...(values as [number, number, number, number]))
            return target.time
          })
        },
      ],
    ),
  ])
  return date
}
