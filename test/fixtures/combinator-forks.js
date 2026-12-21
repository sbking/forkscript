const Fork = Fx.op("fork")
function sample(name, at) {
  return Fx.handle(() => Fx.runDelimited(() => {
    let seen
    function* xs() {
      if (at === "before") {
        yield Fx.perform(Fork)
        return
      }
      try {
        yield 1
        if (at === "cleanup") return
        yield (seen = Fx.perform(Fork))
      } finally {
        if (at === "cleanup") yield (seen = Fx.perform(Fork))
      }
    }
    const result = Promise[name](xs())
    return at === "before" ? result : result.then(value => [value, seen])
  }), {
    [Fork](_, k) { return [k.resume(3), k.resume(5)] },
    [Fx.Schedule](_, k) { return k.resume(0) },
  })
}
return ["all", "race", "any", "allSettled"].map(name =>
  ["before", "after", "cleanup"].map(at => sample(name, at)))
