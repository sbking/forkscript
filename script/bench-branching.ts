import { Runtime } from "../src/index.js"

const code = await Bun.file(new URL("./bench/branching.js", import.meta.url)).text()
const runtime = Runtime.make()
const samples: number[] = []
for (let iteration = 0; iteration < 14; iteration++) {
  const start = performance.now()
  const result = await runtime.execute(code)
  const seconds = (performance.now() - start) / 1000
  if (!result.ok || result.value !== 8191) throw Error(JSON.stringify(result))
  if (iteration >= 5) samples.push(8191 / seconds)
}
console.log({ samples, median: samples.toSorted((left, right) => left - right)[4] })
