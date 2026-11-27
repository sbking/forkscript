/**
 * Flagship Demo 3: Seaside-Style Multi-Tab & Back-Button Web Flow
 *
 * Demonstrates:
 *  - Straight-line imperative wizard/checkout code with ordinary mutable local variables (`cart`, `total`, `prefs` Map)
 *  - Host `UI.render` (`Host.effect`) captures live execution frames as URL-safe continuation tokens (`?k=...`)
 *  - Cloning/forking a live wizard into Tab B mid-flow without leaking Tab A's subsequent mutations
 *  - Clicking the browser Back button (resuming an earlier step's sealed continuation token)
 *  - Tampered URL token rejection before deserialization
 */

import { ForkScript, Host } from "../src/index.js"

export const SEASIDE_WIZARD_TS = `
interface StepPrompt {
  readonly step: "route" | "seat" | "extras" | "confirm"
  readonly summary: string
  readonly cart: string[]
  readonly totalUsd: number
}

const UI = defineEffect("UI", {
  render: (prompt: StepPrompt) => returns<string>(),
})

const cart: string[] = []
const prefs = new Map<string, string>()
let totalUsd = 0

// Step 1: Route selection
const route = UI.render({
  step: "route",
  summary: "Choose itinerary",
  cart: [...cart],
  totalUsd,
})
cart.push("flight:" + route)
prefs.set("route", route)
totalUsd += route === "NYC->TYO" ? 950 : 680

// Step 2: Cabin / seat selection
const seat = UI.render({
  step: "seat",
  summary: "Select seat for " + route,
  cart: [...cart],
  totalUsd,
})
cart.push("seat:" + seat)
prefs.set("seat", seat)
totalUsd += seat === "1A-Business" ? 420 : 60

// Step 3: Optional add-ons
const extra = UI.render({
  step: "extras",
  summary: "Add travel extras",
  cart: [...cart],
  totalUsd,
})
if (extra !== "none") {
  cart.push("extra:" + extra)
  prefs.set("extra", extra)
  totalUsd += extra === "lounge-pass" ? 85 : 40
}

// Step 4: Final confirmation
const confirmCode = UI.render({
  step: "confirm",
  summary: "Confirm checkout ($" + totalUsd + ")",
  cart: [...cart],
  totalUsd,
})

return {
  bookingStatus: "confirmed",
  confirmCode,
  cart,
  totalUsd,
  prefs: [...prefs.entries()],
}
`

export type WizardStepResponse =
  | { readonly done: false; readonly view: Record<string, unknown>; readonly urlToken: string }
  | { readonly done: true; readonly receipt: Record<string, unknown> }

export type SeasideDemoOutput = {
  readonly tokens: {
    readonly step1Route: string
    readonly step2Seat: string
    readonly tabAExtras: string
    readonly tabBExtras: string
  }
  readonly tabAForkedOutcome: Record<string, unknown>
  readonly tabBForkedOutcome: Record<string, unknown>
  readonly tabARewoundOutcome: Record<string, unknown>
  readonly tamperedTokenError: string
}

const encodeToken = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url")
const decodeToken = (token: string): Uint8Array => new Uint8Array(Buffer.from(token, "base64url"))

export async function runSeasideMultiTabFlow(): Promise<SeasideDemoOutput> {
  const continuationKey = crypto.getRandomValues(new Uint8Array(32))

  const runtime = ForkScript.make({
    continuationKey,
    effects: () => ({
      "UI.render": Host.effect((prompt: Record<string, unknown>, k) => ({
        done: false,
        view: prompt,
        urlToken: encodeToken(k.toBytes()),
      })),
    }),
  })

  const asStep = (res: Awaited<ReturnType<typeof runtime.execute>>): WizardStepResponse => {
    if (!res.ok) throw new Error(`Wizard execution failed (${res.error.kind}): ${res.error.message}`)
    const val = res.value as { done?: boolean; view?: Record<string, unknown>; urlToken?: string }
    if (val && val.done === false && typeof val.urlToken === "string") {
      return { done: false, view: val.view ?? {}, urlToken: val.urlToken }
    }
    return { done: true, receipt: res.value as Record<string, unknown> }
  }

  // Initial GET: renders Step 1 (route) with ?k=<step1Token>
  const step1 = asStep(await runtime.execute(SEASIDE_WIZARD_TS))
  if (step1.done) throw new Error("Expected pause at step 1")

  // Submit Step 1 ("NYC->TYO") -> pauses at Step 2 (seat)
  const step2 = asStep(await runtime.resumeContinuation(decodeToken(step1.urlToken), "NYC->TYO"))
  if (step2.done) throw new Error("Expected pause at step 2")

  // Tab A picks "1A-Business" -> pauses at Step 3 (extras)
  const tabAStep3 = asStep(await runtime.resumeContinuation(decodeToken(step2.urlToken), "1A-Business"))
  if (tabAStep3.done) throw new Error("Expected pause at Tab A step 3")

  // User middle-clicks / "Fork into Tab B" from Step 2 token and picks "14A-Economy"
  const tabBStep3 = asStep(await runtime.resumeContinuation(decodeToken(step2.urlToken), "14A-Economy"))
  if (tabBStep3.done) throw new Error("Expected pause at Tab B step 3")

  // Tab A adds priority-bag ($40) and confirms -> 950 + 420 + 40 = $1410
  const tabAStep4 = asStep(await runtime.resumeContinuation(decodeToken(tabAStep3.urlToken), "priority-bag"))
  if (tabAStep4.done) throw new Error("Expected pause at Tab A step 4")
  const tabADone = asStep(await runtime.resumeContinuation(decodeToken(tabAStep4.urlToken), "CONFIRM-A"))
  if (!tabADone.done) throw new Error("Expected Tab A completion")

  // Tab B adds lounge-pass ($85) and confirms -> 950 + 60 + 85 = $1095 (completely isolated from Tab A!)
  const tabBStep4 = asStep(await runtime.resumeContinuation(decodeToken(tabBStep3.urlToken), "lounge-pass"))
  if (tabBStep4.done) throw new Error("Expected pause at Tab B step 4")
  const tabBDone = asStep(await runtime.resumeContinuation(decodeToken(tabBStep4.urlToken), "CONFIRM-B"))
  if (!tabBDone.done) throw new Error("Expected Tab B completion")

  // Back Button! User clicks Back all the way to Step 1 token in Tab A and switches route to NYC->ZRH
  const rewoundStep2 = asStep(await runtime.resumeContinuation(decodeToken(step1.urlToken), "NYC->ZRH"))
  if (rewoundStep2.done) throw new Error("Expected pause at rewound step 2")
  const rewoundStep3 = asStep(await runtime.resumeContinuation(decodeToken(rewoundStep2.urlToken), "14A-Economy"))
  if (rewoundStep3.done) throw new Error("Expected pause at rewound step 3")
  const rewoundStep4 = asStep(await runtime.resumeContinuation(decodeToken(rewoundStep3.urlToken), "none"))
  if (rewoundStep4.done) throw new Error("Expected pause at rewound step 4")
  const rewoundDone = asStep(await runtime.resumeContinuation(decodeToken(rewoundStep4.urlToken), "CONFIRM-REWIND"))
  if (!rewoundDone.done) throw new Error("Expected rewound completion")

  // Tamper check on URL token
  const tamperedBytes = decodeToken(step2.urlToken)
  tamperedBytes[tamperedBytes.length - 5]! ^= 0xff
  let tamperedTokenError = ""
  try {
    await runtime.resumeContinuation(tamperedBytes, "1A-Business")
    throw new Error("Expected tampered URL token to be rejected.")
  } catch (err) {
    tamperedTokenError = err instanceof Error ? err.message : String(err)
  }

  return {
    tokens: {
      step1Route: step1.urlToken,
      step2Seat: step2.urlToken,
      tabAExtras: tabAStep3.urlToken,
      tabBExtras: tabBStep3.urlToken,
    },
    tabAForkedOutcome: tabADone.receipt,
    tabBForkedOutcome: tabBDone.receipt,
    tabARewoundOutcome: rewoundDone.receipt,
    tamperedTokenError,
  }
}

if (import.meta.main) {
  const out = await runSeasideMultiTabFlow()
  console.log("=== Demo 3: Seaside Multi-Tab & Back-Button Checkout ===")
  console.log(
    JSON.stringify(
      {
        tabAForkedOutcome: out.tabAForkedOutcome,
        tabBForkedOutcome: out.tabBForkedOutcome,
        tabARewoundOutcome: out.tabARewoundOutcome,
        tamperedTokenError: out.tamperedTokenError,
        sampleTokenPrefix: out.tokens.step2Seat.slice(0, 32) + "...",
      },
      null,
      2,
    ),
  )
}
