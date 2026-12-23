import type { Parked } from "./async.js"
import type { DelimitedSchedulerObj } from "./effects.js"
import type { Callable, PromiseObj } from "./runtime/objects.js"
import type { HostCall, Job, Reaction } from "./scheduler.js"
import type { Frame, Vm } from "./vm.js"

export type Task = { label: string; run: Callable; world: number }

/**
 * Scheduler roots of a continuation. Keep registrations separate from their source promises.
 * An outside promise stays live while this work is dormant, and can have other observers.
 * A table entry and its job must reach exactly the same frame, combination and resolving functions.
 */
export class PendingWork {
  readonly ready: Array<[DelimitedSchedulerObj | undefined, Job]> = []
  readonly waiting: Array<[PromiseObj, Reaction]> = []
  readonly parked: Array<[Frame, Parked]> = []
  readonly tasks: Array<[DelimitedSchedulerObj, Task]> = []

  static take(vm: Vm, isolate: boolean, owns: (world: number) => boolean): PendingWork | undefined {
    const scheduler = vm.scheduler
    let work: PendingWork | undefined
    const takeQueue = (queue: Job[], start: number, owner?: DelimitedSchedulerObj) => {
      let write = start
      for (let i = start; i < queue.length; i++) {
        const job = queue[i]!
        const world = job.kind === "reaction" ? job.reaction.world ?? job.world : job.world
        if (world !== undefined && owns(world)) (work ??= new PendingWork()).ready.push([owner, job])
        else queue[write++] = job
      }
      queue.length = write
    }
    takeQueue(scheduler.queue, scheduler.head)
    for (let scope = scheduler.activeDelimited; scope; scope = scope.prevDelimited) {
      takeQueue(scope.queue, 0, scope)
      let write = 0
      for (const task of scope.tasks) {
        if (owns(task.world)) (work ??= new PendingWork()).tasks.push([scope, task])
        else scope.tasks[write++] = task
      }
      scope.tasks.length = write
    }
    if (scheduler.waiting) {
      const detached = new Set<PromiseObj>()
      for (const [reaction, source] of scheduler.waiting) {
        if (!owns(reaction.world!)) continue
        ;(work ??= new PendingWork()).waiting.push([source, reaction])
        scheduler.waiting.delete(reaction)
        detached.add(source)
      }
      // Partition once per source. A single gate can have thousands of waiters.
      for (const source of detached) {
        let write = 0
        for (const reaction of source.reactions) {
          if (reaction.world === undefined || !owns(reaction.world)) source.reactions[write++] = reaction
        }
        source.reactions.length = write
      }
    }
    // A call that has crossed the host boundary cannot be replayed. Leave its one
    // promise with the driver and make the copy reached by the frames a subscriber.
    // The inbox already has a completion but has not yet delivered it to this VM.
    const retain = (call: HostCall) => {
      const target = call.resolving
      if (!target || call.captured || !owns(target.promise.world)) return
      call.captured = true
      scheduler.markHandled(target.promise)
      ;(work ??= new PendingWork()).waiting.push([target.promise, {
        kind: "settle", target, world: target.promise.world, host: isolate,
        ...(call.tag === undefined ? {} : { tag: call.tag }),
      }])
    }
    // Ids follow the program's order of calls. A later run finds these results ready,
    // and must not see them in the order this bookkeeping happens to hold them.
    const { running, inbox, queued } = vm.hosts
    if (running.size || inbox.length || queued.length) {
      const calls = [...running.values(), ...inbox.map((entry) => entry.call), ...queued]
      for (const call of calls.sort((a, b) => a.id - b.id)) retain(call)
    }
    if (work) {
      const park = (reaction: Reaction) => {
        if (reaction.kind !== "await") return
        const frame = reaction.frames[0]!
        const entry = scheduler.parked.get(frame)
        if (entry) {
          work!.parked.push([frame, entry])
          scheduler.parked.delete(frame)
        }
      }
      for (const [, job] of work.ready) if (job.kind === "reaction") park(job.reaction)
      for (const [, r] of work.waiting) park(r)
    }
    return work
  }

  resume(vm: Vm): void {
    for (const [frame, entry] of this.parked) vm.scheduler.parked.set(frame, entry)
    for (const [owner, task] of this.tasks) owner.tasks.push(task)
    for (const [owner, job] of this.ready) vm.scheduler.enqueueOwned(owner, job)
    // An outside source may have settled while the clause ran. In that case attach appends
    // the newly ready job after the jobs which were already ready at the time of capture.
    for (const [source, reaction] of this.waiting) vm.scheduler.attach(source, reaction)
  }
}
