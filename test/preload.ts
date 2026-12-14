import { reuseRule, setRoundTrip } from "../src/runtime/execute.js"
import { accessorRule, nativeRule } from "../src/runtime/objects.js"

// Every test run checks that natives are made only with the intrinsics, and that no built-in reaches a program
// getter or setter it has no path for.
nativeRule.check = true
accessorRule.check = true

// Stress cross-runtime isolation in tests. Production pools remain scoped to one setup.
reuseRule.shared = []

if (process.env.FORKSCRIPT_ROUNDTRIP === "1") {
  setRoundTrip(true)
}
