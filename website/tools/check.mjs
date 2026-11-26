// Comprehensive headless Chromium verification for the EffScript website.
// Tests Act 0 (LinearTime), Act 1 (Chrono-Prism WebGPU & Canvas2D fallback),
// Act 2 (all 4 live Flagship Labs + 3-Level SDK Tour), and mobile 390x844 responsiveness.
import { chromium } from "playwright-core"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { extname, join } from "node:path"

const root = new URL("../site/", import.meta.url).pathname
const outDir = new URL("../.preview/shots/", import.meta.url).pathname
mkdirSync(outDir, { recursive: true })

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname)
    const resolved = join(root, path.endsWith("/") ? `${path}index.html` : path)
    const file = Bun.file(resolved)
    if (!(await file.exists())) return new Response("not found", { status: 404 })
    const ext = extname(resolved)
    return new Response(file, {
      headers: { "content-type": MIME_TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store" },
    })
  },
})

const base = `http://127.0.0.1:${server.port}/`

function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM
  const cache = join(homedir(), "Library/Caches/ms-playwright")
  const builds = readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
  for (const build of builds) {
    for (const arch of ["chrome-mac-arm64", "chrome-mac"]) {
      for (const app of [
        "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "Chromium.app/Contents/MacOS/Chromium",
      ]) {
        const path = join(cache, build, arch, app)
        if (existsSync(path)) return path
      }
    }
  }
  throw new Error("no Chromium build found")
}

const browser = await chromium.launch({
  executablePath: findChromium(),
  args: [
    "--mute-audio",
    "--enable-unsafe-webgpu",
    "--enable-features=WebGPU",
    "--use-angle=metal",
    "--ignore-gpu-blocklist",
  ],
})

const report = { browser: browser.version(), checks: {} }

function assert(cond, msg) {
  if (!cond) throw new Error(`Browser QA assertion failed: ${msg}`)
}

async function openPage({ name, width, height, scale = 1, query = "", noGpu = false }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale })
  const page = await context.newPage()
  const problems = []
  page.on("console", (m) => {
    if (["error", "warning"].includes(m.type())) problems.push(`${m.type()}: ${m.text()}`)
  })
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`))
  page.on("requestfailed", (r) => problems.push(`failed: ${r.url()}`))
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`${r.status()}: ${r.url()}`)
  })
  if (noGpu) {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "gpu", { get: () => undefined }))
  }
  await page.goto(base + query, { waitUntil: "networkidle" })
  await page.waitForTimeout(450)
  report.checks[name] = { problems }
  return { page, context, entry: report.checks[name] }
}

// 1. Act 0 LinearTime™ Desktop + Reality Split transition
{
  const { page, context, entry } = await openPage({ name: "act0Desktop", width: 1440, height: 900, query: "?linear" })
  entry.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  entry.innerWidth = await page.evaluate(() => window.innerWidth)
  assert(entry.scrollWidth <= entry.innerWidth, "Act 0 horizontal overflow on desktop")
  await page.screenshot({ path: join(outDir, "desktop-linear.png") })

  await page.locator("#split-reality-btn").click()
  await page.waitForFunction(() => document.documentElement.dataset.act === "prism", null, { timeout: 5000 })
  await page.waitForTimeout(400)
  entry.afterSplitAct = await page.evaluate(() => document.documentElement.dataset.act)
  assert(entry.afterSplitAct === "prism", "Split reality transitions to prism")
  assert(entry.problems.length === 0, `Act 0 problems: ${entry.problems.join("; ")}`)
  await context.close()
}

// 2. Act 1 Chrono-Prism (WebGPU or Canvas2D) + Fork/Seal/Ring/REPL
{
  const { page, context, entry } = await openPage({ name: "act1Prism", width: 1440, height: 900, query: "?prism" })
  entry.backend = await page.evaluate(() => document.documentElement.dataset.backend)
  await page.screenshot({ path: join(outDir, "desktop-prism.png") })

  await page.locator("#btn-fork").click()
  await page.waitForTimeout(250)
  await page.locator("#btn-seal").click()
  await page.waitForTimeout(250)
  await page.locator(".ring-pill").nth(1).click()
  await page.waitForTimeout(250)
  await page.locator("#prism-repl-input").fill("fork(3)")
  await page.locator("#prism-repl-input").press("Enter")
  await page.waitForTimeout(300)
  entry.branchBadge = await page.locator("#prism-branch-count").textContent()
  await page.screenshot({ path: join(outDir, "desktop-prism-forked.png") })
  assert(entry.problems.length === 0, `Act 1 problems: ${entry.problems.join("; ")}`)
  await context.close()
}

// 3. Act 1 Non-WebGPU Canvas2D fallback
{
  const { page, context, entry } = await openPage({
    name: "act1NoGpu",
    width: 1440,
    height: 900,
    query: "?prism&freeze=2.5",
    noGpu: true,
  })
  entry.backend = await page.evaluate(() => document.documentElement.dataset.backend)
  assert(entry.backend === "canvas2d", `Expected canvas2d fallback, got ${entry.backend}`)
  await page.screenshot({ path: join(outDir, "desktop-prism-nogpu.png") })
  assert(entry.problems.length === 0, `No-GPU fallback problems: ${entry.problems.join("; ")}`)
  await context.close()
}

// 4. Act 2 Workbench E2E: All 4 Flagship Labs + SDK Tour
{
  const { page, context, entry } = await openPage({ name: "act2Workbench", width: 1440, height: 900, query: "?workbench" })

  await page.screenshot({ path: join(outDir, "desktop-workbench-hero.png") })

  // Lab 1: Wait for auto-run pause, test Tamper, Approve, Deny
  await page.waitForFunction(() => !document.getElementById("lab1-approve-btn")?.disabled, null, { timeout: 10000 })
  const sealText = await page.locator("#lab1-seal-inspector").textContent()
  assert(sealText && sealText.includes("EFFSEAL2"), `Lab 1 EFFSEAL2 header missing: ${sealText}`)

  await page.locator("#lab1-tamper-btn").click()
  await page.waitForTimeout(150)
  const tamperOut = await page.locator("#lab1-output").textContent()
  assert(tamperOut && tamperOut.includes("authentication failed"), `Lab 1 tamper check failed: ${tamperOut}`)

  await page.locator("#lab1-approve-btn").click()
  await page.waitForTimeout(150)
  const approveOut = await page.locator("#lab1-output").textContent()
  assert(approveOut && approveOut.includes("v2-prod-verified"), `Lab 1 approve failed: ${approveOut}`)
  await page.locator("#labs").scrollIntoViewIfNeeded()
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(outDir, "desktop-workbench-lab1.png") })

  // Lab 2: Deterministic Fault Simulation
  await page.locator("#lab-tab-2").click()
  await page.waitForFunction(() => document.getElementById("lab2-summary")?.dataset.ready === "true", null, { timeout: 10000 })
  const buggySummary = await page.locator("#lab2-summary").textContent()
  assert(buggySummary && buggySummary.includes("18 schedules"), `Lab 2 buggy summary mismatch: ${buggySummary}`)
  assert(buggySummary && !buggySummary.includes("0 invariant violations"), `Lab 2 expected violations: ${buggySummary}`)
  await page.screenshot({ path: join(outDir, "desktop-workbench-lab2.png") })

  await page.locator("#lab2-mode-fixed").click()
  await page.waitForFunction(() => document.getElementById("lab2-summary")?.dataset.ready === "true", null, { timeout: 10000 })
  const fixedSummary = await page.locator("#lab2-summary").textContent()
  assert(fixedSummary && fixedSummary.includes("0 invariant violations"), `Lab 2 fixed mismatch: ${fixedSummary}`)

  // Lab 3: Seaside Multi-Tab Checkout
  await page.locator("#lab-tab-3").click()
  await page.waitForSelector(".seaside-choice", { timeout: 5000 })
  await page.locator(".seaside-choice").first().click()
  await page.waitForTimeout(150)
  await page.locator("#lab3-fork-btn").click()
  await page.waitForTimeout(150)
  await page.locator(".seaside-choice").nth(1).click()
  await page.waitForTimeout(150)
  await page.locator("#lab3-back-btn").click()
  await page.waitForTimeout(150)
  const lab3State = await page.locator("#lab3-state-inspector").textContent()
  assert(lab3State && lab3State.includes("NYC->TYO"), `Lab 3 isolated state mismatch: ${lab3State}`)
  await page.screenshot({ path: join(outDir, "desktop-workbench-lab3.png") })

  // Lab 4: SMC Particle Filter & Capability Sandbox
  await page.locator("#lab-tab-4").click()
  await page.waitForFunction(() => document.getElementById("lab4-smc-stats")?.dataset.ready === "true", null, { timeout: 10000 })
  await page.waitForFunction(() => document.getElementById("lab4-sec-results")?.dataset.ready === "true", null, { timeout: 10000 })
  const smcStats = await page.locator("#lab4-smc-stats").textContent()
  const secRes = await page.locator("#lab4-sec-results").textContent()
  assert(smcStats && smcStats.includes("Posterior Mean:"), `Lab 4 SMC mismatch: ${smcStats}`)
  assert(secRes && secRes.includes("<lexical:Vault.sign>"), `Lab 4 sandbox mismatch: ${secRes}`)
  await page.screenshot({ path: join(outDir, "desktop-workbench-lab4.png") })

  // SDK Tour
  await page.locator("#sdk-tour").scrollIntoViewIfNeeded()
  await page.locator("#sdk-tab-2").click()
  await page.locator("#sdk-run").click()
  await page.waitForFunction(() => document.getElementById("sdk-output")?.dataset.ready === "true", null, { timeout: 10000 })
  const sdkOut = await page.locator("#sdk-output").textContent()
  assert(sdkOut && sdkOut.includes("Executed live in EffScript browser VM"), `SDK output mismatch: ${sdkOut}`)
  await page.screenshot({ path: join(outDir, "desktop-sdk.png") })

  entry.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  entry.innerWidth = await page.evaluate(() => window.innerWidth)
  assert(entry.scrollWidth <= entry.innerWidth, "Workbench horizontal overflow on desktop")
  assert(entry.problems.length === 0, `Workbench problems: ${entry.problems.join("; ")}`)
  await context.close()
}

// 5. Mobile 390x844 checks across all 3 acts
for (const [name, query, shot] of [
  ["mobileLinear", "?linear", "mobile-linear.png"],
  ["mobilePrism", "?prism", "mobile-prism.png"],
  ["mobileWorkbench", "?workbench", "mobile-workbench.png"],
]) {
  const { page, context, entry } = await openPage({ name, width: 390, height: 844, scale: 2, query })
  entry.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  entry.innerWidth = await page.evaluate(() => window.innerWidth)
  assert(entry.scrollWidth <= entry.innerWidth, `${name} horizontal overflow (${entry.scrollWidth} > ${entry.innerWidth})`)
  assert(entry.problems.length === 0, `${name} problems: ${entry.problems.join("; ")}`)
  await page.screenshot({ path: join(outDir, shot) })
  await context.close()
}

writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
await browser.close()
server.stop(true)
