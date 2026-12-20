// Allocation world tracking for transactional / multi-shot algebraic effect continuations.
//
// Each `Fx.handle` invocation allocates a fresh monotonic world id whose parent is the enclosing world.
// Every `Obj` and `Cell` stamps its own `world` at allocation time using `getActiveWorld()`.
// When a delimited continuation captured at handler world `W` is resumed, objects whose world is `W` or a
// descendant of `W` are cloned into a fresh branch world, while objects from outer worlds remain shared.

let activeWorld = 0

export const getActiveWorld = (): number => activeWorld

export const setActiveWorld = (world: number): number => {
  const prev = activeWorld
  activeWorld = world
  return prev
}

/** Installs an allocation world only for the synchronous call, including nested entry from a host callback. */
export const inAllocationWorld = <T>(world: number, run: () => T): T => {
  const previous = setActiveWorld(world)
  try {
    return run()
  } finally {
    setActiveWorld(previous)
  }
}

// Like the allocation world, the budget belongs to the VM running synchronously right now.
// An allocation only requests a checkpoint. At the next safe point all registers are spilled
// and the VM can distinguish reachable guest objects from transient allocations.
export type ObjectBudget = { readonly limit: number; remaining: number; readonly vm: { fuel: number } }
let objectBudget: ObjectBudget | undefined

export const setObjectBudget = (next: ObjectBudget | undefined): ObjectBudget | undefined => {
  const previous = objectBudget
  objectBudget = next
  return previous
}

export const chargeObject = (): void => {
  if (objectBudget && --objectBudget.remaining === 0) objectBudget.vm.fuel = 0
}
