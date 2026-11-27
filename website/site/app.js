// EffScript Interactive Showcase — App Controller
// Every interactive element executes inside the real EffScript browser VM.

import { explorerSvg, panelArtSvg } from "./art.js"
import { sound } from "./sound.js"
import {
  advanceTravelSession,
  buildSecretConsoleToken,
  DEFAULT_HERO_CODE,
  exploreRaceSchedules,
  packStackForUrl,
  runExplorerCloneEasterEgg,
  runHeroCode,
  runRaceNormally,
  startTravelSession,
  TRAVEL_STOPS,
  unpackStackFromUrl,
} from "./vm.js"

// --- Minimal Daylight Syntax Highlighter ---

const KW = new Set([
  "let",
  "const",
  "var",
  "try",
  "catch",
  "finally",
  "if",
  "else",
  "return",
  "for",
  "async",
  "await",
  "function",
  "true",
  "false",
  "null",
  "undefined",
  "new",
  "throw",
])

function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function highlightJs(code) {
  const re =
    /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g
  let out = ""
  let last = 0
  let m
  while ((m = re.exec(code)) !== null) {
    out += escHtml(code.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith("//")) {
      out += `<span class="tok-cm">${escHtml(tok)}</span>`
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      out += `<span class="tok-str">${escHtml(tok)}</span>`
    } else if (/^\d/.test(tok)) {
      out += `<span class="tok-num">${escHtml(tok)}</span>`
    } else if (KW.has(tok)) {
      out += `<span class="tok-kw">${escHtml(tok)}</span>`
    } else if (code[re.lastIndex] === "(") {
      out += `<span class="tok-fn">${escHtml(tok)}</span>`
    } else {
      out += escHtml(tok)
    }
    last = re.lastIndex
  }
  out += escHtml(code.slice(last))
  return out
}

// ============================================================================
// 1. HERO — LIVE EDITABLE MULTIVERSE COMIC
// ============================================================================

const heroCodeEl = document.getElementById("heroCode")
const heroPreEl = document.getElementById("heroPre")
const heroGutterEl = document.getElementById("heroGutter")
const heroHighlightsEl = document.getElementById("heroHighlights")
const heroTimingEl = document.getElementById("heroTiming")
const heroErrorEl = document.getElementById("heroError")
const comicStackEl = document.getElementById("comicStack")
const branchSvgEl = document.getElementById("branchSvg")
const multiverseStageEl = document.getElementById("multiverseStage")
const explorerHubEl = document.getElementById("explorerHub")
const explorerActorsEl = document.getElementById("explorerActors")
const explorerSpeechSlotEl = document.getElementById("explorerSpeechSlot")
const explorerTagEl = document.getElementById("explorerTag")
const explorerCloneControlsEl = document.getElementById("explorerCloneControls")

let heroMode = "fork"
let heroRunId = 0
let heroSelectedIdx = -1
let heroLastWorlds = []
let explorerPokes = 0
let explorerCloned = false
let explorerLines = null

function findChooseLineIndex(code) {
  const lines = code.split("\n")
  const idx = lines.findIndex((l) => l.includes("choose("))
  return idx >= 0 ? idx : 2
}

function toneForWorld(w, idx) {
  if (w.status === "aborted") return { tone: "vermilion", art: "trap" }
  if (w.status === "error") return { tone: "vermilion", art: "trap" }
  const d = String(w.door ?? "").toLowerCase()
  if (d.includes("treasure") || d.includes("jackpot") || d.includes("win")) return { tone: "emerald", art: "treasure" }
  if (d.includes("toll") || d.includes("tax") || d.includes("fee")) return { tone: "marigold", art: "toll" }
  if (d.includes("trap") || d.includes("abort")) return { tone: "vermilion", art: "trap" }
  const fallbacks = ["cobalt", "plum", "emerald", "marigold"]
  return { tone: fallbacks[idx % fallbacks.length], art: "custom" }
}

function renderEditorChrome() {
  const code = heroCodeEl.value
  const lines = code.split("\n")
  const chooseIdx = findChooseLineIndex(code)
  heroPreEl.innerHTML = highlightJs(code) + "\n"
  heroGutterEl.innerHTML = lines
    .map((_, i) => {
      const cls = i === chooseIdx ? "line-fork" : ""
      return `<div class="${cls}">${String(i + 1).padStart(2, "0")}</div>`
    })
    .join("")

  const selected = heroSelectedIdx >= 0 ? heroLastWorlds[heroSelectedIdx] : null
  const selTone = selected ? toneForWorld(selected, heroSelectedIdx).tone : null

  heroHighlightsEl.innerHTML = lines
    .map((line, i) => {
      if (i === chooseIdx) return `<div class="editor-hl-row hl-fork"></div>`
      if (selected && selected.door != null) {
        const doorNeedle = JSON.stringify(selected.door)
        if (line.includes(doorNeedle) || (selected.finallyRan && line.includes("releaseTorch"))) {
          return `<div class="editor-hl-row hl-${selTone}"></div>`
        }
      }
      return `<div class="editor-hl-row"></div>`
    })
    .join("")

  explorerTagEl.textContent = `paused at line ${chooseIdx + 1}`
}

function renderExplorer() {
  if (explorerCloned) {
    explorerSpeechSlotEl.innerHTML = `
      <div class="explorer-speech">
        "${escHtml(explorerLines?.orig || "I'm the original!")}" /
        "${escHtml(explorerLines?.clone || "Same stack!")}"
      </div>`
    explorerActorsEl.innerHTML = `
      <button type="button" class="explorer-btn" id="pokeExplorerBtn" title="Original timeline">
        ${explorerSvg({ mood: "arguing" })}
      </button>
      <button type="button" class="explorer-btn" id="pokeCloneBtn" title="Cloned continuation">
        ${explorerSvg({ mood: "arguing", flip: true, cloneTint: true })}
      </button>`
    explorerCloneControlsEl.innerHTML = `<button type="button" class="clone-abort-btn" id="abortCloneBtn">k.abort() clone</button>`
    document.getElementById("abortCloneBtn")?.addEventListener("click", () => {
      explorerCloned = false
      explorerPokes = 0
      sound.play("abort")
      renderExplorer()
      drawBranchArrows()
    })
    document.getElementById("pokeExplorerBtn")?.addEventListener("click", onPokeExplorer)
    document.getElementById("pokeCloneBtn")?.addEventListener("click", onPokeExplorer)
    return
  }

  const quips = [
    "",
    "Hey! I'm standing on line 3.",
    "Careful — I'm holding a live continuation.",
    "One more poke and I'll call k.clone().",
  ]
  const quip = quips[Math.min(explorerPokes, quips.length - 1)]
  explorerSpeechSlotEl.innerHTML = quip ? `<div class="explorer-speech">${escHtml(quip)}</div>` : ""
  const mood = explorerPokes === 0 ? "idle" : explorerPokes >= 3 ? "poked" : "happy"
  explorerActorsEl.innerHTML = `
    <button type="button" class="explorer-btn" id="pokeExplorerBtn" title="Click me!">
      ${explorerSvg({ mood })}
    </button>`
  explorerCloneControlsEl.innerHTML = ""
  document.getElementById("pokeExplorerBtn")?.addEventListener("click", onPokeExplorer)
}

async function onPokeExplorer() {
  explorerPokes++
  if (explorerPokes >= 4 && !explorerCloned) {
    sound.play("fork")
    explorerLines = await runExplorerCloneEasterEgg()
    explorerCloned = true
    renderExplorer()
    drawBranchArrows()
    return
  }
  sound.play("tick")
  renderExplorer()
}

function renderWorlds(worlds, elapsedMs) {
  heroLastWorlds = worlds
  heroTimingEl.innerHTML = `<span class="vm-dot"></span><span>${worlds.length} ${
    worlds.length === 1 ? "world" : "worlds"
  } · ${elapsedMs.toFixed(1)} ms</span>`

  comicStackEl.innerHTML = worlds
    .map((w, idx) => {
      const { tone, art } = toneForWorld(w, idx)
      const doorLabel = w.door === null || w.door === undefined ? `branch #${idx + 1}` : `door = ${JSON.stringify(w.door)}`
      const isSelected = heroSelectedIdx === idx

      let badge = ""
      let caption = ""
      if (w.status === "aborted") {
        badge = `finally ↺`
        caption = `<code>abort(${JSON.stringify(w.reason)})</code> → torch returned in <code>finally</code>, <code>catch</code> skipped.`
      } else if (w.status === "error") {
        badge = `thrown`
        caption = escHtml(w.message || "Error")
      } else {
        const valText = typeof w.value === "number" ? `gold = ${w.value}` : `returned ${JSON.stringify(w.value)}`
        badge = escHtml(valText)
        if (heroMode === "shared" && idx > 0) {
          caption = `Saw mutated <code>bag.gold</code> left behind by World #${idx}!`
        } else if (heroMode === "once") {
          caption = `One-shot handler resumed once and skipped the other doors.`
        } else if (idx === 0) {
          caption = `Got its own private copy of <code>bag</code> inside World #1.`
        } else if (idx === 1) {
          caption = `Untouched by World #1 — started fresh from <code>bag.gold</code>.`
        } else {
          caption = `Live world spawned straight from your code edit!`
        }
      }

      const sharedWarning =
        heroMode === "shared" && idx > 0 && w.status === "ok"
          ? `<span class="pill-leak">mutated by World #${idx}!</span>`
          : ""

      return `
      <article class="comic-panel tone-${tone}${isSelected ? " is-selected" : ""}" data-world-idx="${idx}" style="animation-delay:${idx * 55}ms">
        <div class="comic-art">${panelArtSvg(art)}</div>
        <div class="comic-body">
          <div class="comic-top">
            <span class="comic-door">${escHtml(doorLabel)}</span>
            <span class="comic-badge">${badge}</span>
          </div>
          <div class="comic-caption">${caption}</div>
          <div class="comic-meta">
            <span>World #${idx + 1}</span>
            ${w.finallyRan ? `<span class="pill-finally">finally ✓</span>` : ""}
            ${sharedWarning}
          </div>
        </div>
      </article>`
    })
    .join("")

  comicStackEl.querySelectorAll(".comic-panel").forEach((el) => {
    const idx = Number(el.dataset.worldIdx)
    el.addEventListener("mouseenter", () => {
      heroSelectedIdx = idx
      renderEditorChrome()
      drawBranchArrows()
    })
    el.addEventListener("mouseleave", () => {
      heroSelectedIdx = -1
      renderEditorChrome()
      drawBranchArrows()
    })
    el.addEventListener("click", () => {
      heroSelectedIdx = heroSelectedIdx === idx ? -1 : idx
      sound.play(worlds[idx]?.status === "aborted" ? "abort" : "tick")
      renderEditorChrome()
      drawBranchArrows()
    })
  })

  requestAnimationFrame(drawBranchArrows)
}

function drawBranchArrows() {
  const stageRect = multiverseStageEl.getBoundingClientRect()
  const hubRect = explorerHubEl.getBoundingClientRect()
  const panels = [...comicStackEl.querySelectorAll(".comic-panel")]
  if (!stageRect.width || panels.length === 0) {
    branchSvgEl.innerHTML = ""
    return
  }

  const startX = hubRect.right - stageRect.left - 8
  const startY = hubRect.top - stageRect.top + hubRect.height * 0.52

  const colors = {
    emerald: "#178252",
    marigold: "#C27E05",
    vermilion: "#D63B24",
    cobalt: "#1D56C9",
    plum: "#7D3CB5",
  }

  let paths = ""
  panels.forEach((panel, idx) => {
    const r = panel.getBoundingClientRect()
    const endX = r.left - stageRect.left - 2
    const endY = r.top - stageRect.top + r.height * 0.5
    const midX = startX + (endX - startX) * 0.52
    const { tone } = toneForWorld(heroLastWorlds[idx] || {}, idx)
    const active = heroSelectedIdx === idx
    const dim = heroSelectedIdx >= 0 && heroSelectedIdx !== idx
    const stroke = active ? colors[tone] || "#171512" : "#171512"
    const cls = `branch-path${active ? " is-active" : ""}${dim ? " is-dim" : ""}`

    paths += `<path class="${cls}" style="stroke:${stroke}" d="M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${midX.toFixed(1)} ${startY.toFixed(1)}, ${midX.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}" />`
    // Arrowhead
    paths += `<polygon points="${(endX + 1).toFixed(1)},${endY.toFixed(1)} ${(endX - 8).toFixed(1)},${(endY - 5).toFixed(1)} ${(endX - 8).toFixed(1)},${(endY + 5).toFixed(1)}" fill="${stroke}" opacity="${dim ? 0.25 : 1}" />`
  })

  // Origin stem connecting code line 03 -> explorer -> branches
  const stemStartX = -14
  const stemEndX = hubRect.left - stageRect.left + 12
  paths += `<line x1="${stemStartX}" y1="${startY.toFixed(1)}" x2="${stemEndX.toFixed(1)}" y2="${startY.toFixed(1)}" stroke="#1D56C9" stroke-width="2" stroke-dasharray="4 4" />`
  paths += `<circle cx="${stemStartX}" cy="${startY.toFixed(1)}" r="4" fill="#1D56C9" stroke="#171512" stroke-width="1.6" />`
  paths += `<circle cx="${startX.toFixed(1)}" cy="${startY.toFixed(1)}" r="4.5" fill="#FAF6EE" stroke="#171512" stroke-width="2" />`
  branchSvgEl.setAttribute("viewBox", `0 0 ${stageRect.width} ${stageRect.height}`)
  branchSvgEl.innerHTML = paths
}

async function executeHero(playAudio = false) {
  const myId = ++heroRunId
  renderEditorChrome()
  const res = await runHeroCode(heroCodeEl.value, heroMode)
  if (myId !== heroRunId) return

  if (!res.ok) {
    heroErrorEl.textContent = res.error
    heroErrorEl.classList.add("visible")
    return
  }
  heroErrorEl.classList.remove("visible")
  renderWorlds(res.worlds, res.elapsedMs)
  if (playAudio) {
    sound.play(heroMode === "fork" ? "fork" : heroMode === "shared" ? "bug" : "tick")
  }
}

let editTimer = null
heroCodeEl.value = DEFAULT_HERO_CODE
heroCodeEl.addEventListener("input", () => {
  renderEditorChrome()
  clearTimeout(editTimer)
  editTimer = setTimeout(() => executeHero(false), 180)
})
heroCodeEl.addEventListener("scroll", () => {
  heroPreEl.scrollTop = heroCodeEl.scrollTop
  heroPreEl.scrollLeft = heroCodeEl.scrollLeft
  heroHighlightsEl.style.transform = `translateY(${-heroCodeEl.scrollTop}px)`
})

document.querySelectorAll("[data-hero-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    heroMode = btn.dataset.heroMode
    document.querySelectorAll("[data-hero-mode]").forEach((b) => {
      b.classList.remove("btn-pill-active", "is-shared", "is-once")
    })
    btn.classList.add("btn-pill-active")
    if (heroMode === "shared") btn.classList.add("is-shared")
    if (heroMode === "once") btn.classList.add("is-once")
    executeHero(true)
  })
})

document.getElementById("addDoorBtn").addEventListener("click", () => {
  const cur = heroCodeEl.value
  if (cur.includes('"jackpot"')) {
    sound.play("tick")
    return
  }
  let next = cur.replace('["treasure", "toll", "trap"]', '["treasure", "toll", "trap", "jackpot"]')
  if (!next.includes("jackpot")) {
    next = cur.replace(/choose\(\[([^\]]*)\]\)/, 'choose([$1, "jackpot"])')
  }
  if (!next.includes('door === "jackpot"')) {
    next = next.replace(
      'if (door === "treasure") bag.gold += 10',
      'if (door === "treasure") bag.gold += 10\n  if (door === "jackpot")  bag.gold += 68',
    )
  }
  heroCodeEl.value = next
  executeHero(true)
})

document.getElementById("resetHeroBtn").addEventListener("click", () => {
  heroCodeEl.value = DEFAULT_HERO_CODE
  heroMode = "fork"
  document.querySelectorAll("[data-hero-mode]").forEach((b) => {
    b.classList.remove("btn-pill-active", "is-shared", "is-once")
    if (b.dataset.heroMode === "fork") b.classList.add("btn-pill-active")
  })
  executeHero(true)
})

window.addEventListener("resize", drawBranchArrows)

// ============================================================================
// 2. CHAPTER 01 — REAL CROSS-TAB CALL-STACK TELEPORTATION
// ============================================================================

const teleportGridEl = document.getElementById("teleportGrid")
const paneAEl = document.getElementById("paneA")
const paneBSlotEl = document.getElementById("paneBSlot")
const restoredBannerEl = document.getElementById("restoredBanner")
const restoredTextEl = document.getElementById("restoredText")

let sessionA = null
let sessionB = null

const LOOP_LINES = [
  'const stops = ["Kyoto", "Reykjavik", "Oaxaca", "Lisbon"]',
  'let budget = 100, bag = ["passport"]',
  "for (let i = 0; i < stops.length; i++) {",
  "  const pick = askTraveler(stops[i], budget, bag)",
  "  budget -= pick.cost",
  "  bag.push(pick.item)",
  "}",
  "return { budget, bag }",
]

function renderLoopPane(container, session, title, isSibling) {
  if (!session) {
    container.innerHTML = `<div style="padding:20px;font-family:var(--mono);font-size:0.82rem;color:var(--ink-muted)">Starting VM loop…</div>`
    return
  }

  const paused = session.status === "paused"
  const iVal = paused ? session.prompt.i : TRAVEL_STOPS.length
  const budgetVal = paused ? session.prompt.budget : session.result.budget
  const bagVal = paused ? session.prompt.bag : session.result.bag
  const stopInfo = paused ? TRAVEL_STOPS[iVal] : null
  const kb = session.bytes ? (session.bytes.byteLength / 1024).toFixed(1) : null

  const codeHtml = LOOP_LINES.map((line, idx) => {
    const isPausedLine = paused && idx === 3
    return `<div class="loop-line${isPausedLine ? " is-paused" : ""}">
      <span class="loop-ln">${idx + 1}</span>
      <span>${highlightJs(line)}</span>
      ${isPausedLine ? `<span class="loop-pointer">◀ PAUSED</span>` : ""}
    </div>`
  }).join("")

  let bodyHtml = ""
  if (paused && stopInfo) {
    bodyHtml = `
      <div class="loop-prompt">
        <div class="city-banner">
          <span class="city-name">${escHtml(stopInfo.city)}</span>
          <span class="city-step">stop ${iVal + 1} of ${TRAVEL_STOPS.length} · ${escHtml(stopInfo.note)}</span>
        </div>
        <div class="choice-row">
          ${stopInfo.choices
            .map(
              (c, ci) => `
            <button type="button" class="choice-btn" data-pick="${ci}">
              <strong>${escHtml(c.label)}</strong>
              <span>${c.cost > 0 ? `-$${c.cost}` : "free"} · +${escHtml(c.item)}</span>
            </button>`,
            )
            .join("")}
        </div>
      </div>`
  } else {
    bodyHtml = `
      <div class="loop-prompt">
        <div class="done-receipt">
          <strong>Trip finished! Returned from the <code>for</code> loop.</strong>
          <div style="font-family:var(--mono);font-size:0.82rem">
            budget = <b>$${escHtml(budgetVal)}</b> · bag = [${bagVal.map((x) => `"${escHtml(x)}"`).join(", ")}]
          </div>
          <div>
            <button type="button" class="btn btn-sm" data-reset-loop="1">Run loop again ↺</button>
          </div>
        </div>
      </div>`
  }

  const actionsHtml = paused
    ? `
    <div class="teleport-actions">
      <button type="button" class="btn btn-sm btn-cobalt" data-open-tab="1">Open in Tab 2 ↗</button>
      ${
        !isSibling
          ? `<button type="button" class="btn btn-sm btn-marigold" data-fork-inline="1">Fork Tab B right here</button>`
          : ""
      }
      <button type="button" class="btn btn-sm" data-copy-link="1">Copy link</button>
      <span class="stack-size-note">${kb} KB saved stack</span>
    </div>`
    : ""

  container.innerHTML = `
    <div class="loop-pane-head">
      <span>${escHtml(title)}</span>
      <span class="pane-badge${paused ? "" : " done"}">${paused ? `paused · i = ${iVal}` : "returned"}</span>
    </div>
    <div class="loop-code">${codeHtml}</div>
    <div class="loop-vars">
      <span class="var-chip"><span>i = </span><strong>${iVal}</strong></span>
      <span class="var-chip"><span>budget = </span><strong>$${budgetVal}</strong></span>
      <span class="var-chip"><span>bag = </span><strong>[${bagVal.map((x) => `"${escHtml(x)}"`).join(", ")}]</strong></span>
    </div>
    ${bodyHtml}
    ${actionsHtml}
  `

  // Bind choice buttons
  if (paused && stopInfo) {
    container.querySelectorAll("[data-pick]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pick = stopInfo.choices[Number(btn.dataset.pick)]
        sound.play("tick")
        try {
          const next = await advanceTravelSession(session.bytes, { item: pick.item, cost: pick.cost })
          if (isSibling) {
            sessionB = next
          } else {
            sessionA = next
          }
          if (next.status === "done") sound.play("ok")
          renderTeleport()
        } catch (err) {
          alert(`Could not resume stack: ${err.message}`)
        }
      })
    })

    container.querySelector("[data-open-tab]")?.addEventListener("click", () => {
      sound.play("seal")
      const token = packStackForUrl(session.bytes, session.prompt)
      const url = `${location.origin}${location.pathname}?stack=${encodeURIComponent(token)}#teleport`
      window.open(url, "_blank", "noopener")
    })

    container.querySelector("[data-fork-inline]")?.addEventListener("click", () => {
      sound.play("fork")
      // Clone via REAL sealed bytes into a second independent VM runtime!
      sessionB = {
        status: "paused",
        prompt: { ...session.prompt, bag: [...session.prompt.bag] },
        bytes: new Uint8Array(session.bytes),
        result: null,
      }
      renderTeleport()
    })

    container.querySelector("[data-copy-link]")?.addEventListener("click", async (e) => {
      sound.play("seal")
      const token = packStackForUrl(session.bytes, session.prompt)
      const url = `${location.origin}${location.pathname}?stack=${encodeURIComponent(token)}#teleport`
      try {
        await navigator.clipboard.writeText(url)
        e.currentTarget.textContent = "Copied link ✓"
        setTimeout(() => {
          e.currentTarget.textContent = "Copy link"
        }, 1600)
      } catch {
        prompt("Copy this live call-stack URL:", url)
      }
    })
  }

  container.querySelector("[data-reset-loop]")?.addEventListener("click", async () => {
    sound.play("tick")
    const fresh = await startTravelSession()
    if (isSibling) sessionB = fresh
    else sessionA = fresh
    renderTeleport()
  })
}

function renderTeleport() {
  renderLoopPane(paneAEl, sessionA, "Tab A · Live EffScript VM", false)
  if (sessionB) {
    teleportGridEl.classList.remove("single-pane")
    paneBSlotEl.className = "loop-pane"
    renderLoopPane(paneBSlotEl, sessionB, "Tab B · Restored on Fresh Runtime", true)
  } else {
    teleportGridEl.classList.add("single-pane")
    paneBSlotEl.className = "sibling-placeholder"
    paneBSlotEl.innerHTML = `
      <h3>Try forking Tab A mid-loop</h3>
      <p>
        Pick a city on the left, then click <strong>Fork Tab B right here</strong> (or
        <strong>Open in Tab 2 ↗</strong>). Both tabs resume from the <em>exact same iteration</em> of the
        <code>for</code> loop with completely independent <code>budget</code> and <code>bag</code> arrays.
      </p>
      <p style="font-family:var(--mono);font-size:0.78rem;color:var(--ink-muted)">
        Under the hood: <code>k.toBytes()</code> → <code>runtime.resumeContinuation(bytes, choice)</code>
      </p>`
  }
}

document.getElementById("dismissRestored").addEventListener("click", () => {
  restoredBannerEl.classList.remove("visible")
})

async function initTeleport() {
  const params = new URLSearchParams(location.search)
  const stackToken = params.get("stack")
  if (stackToken) {
    try {
      const unpacked = unpackStackFromUrl(stackToken)
      sessionA = {
        status: "paused",
        prompt: unpacked.prompt,
        bytes: unpacked.bytes,
        result: null,
      }
      restoredTextEl.innerHTML = unpacked.secret
        ? `<strong>Secret continuation unlocked!</strong> ${escHtml(unpacked.label)} — woke up at <code>i = ${unpacked.prompt.i}</code> with <code>$${unpacked.prompt.budget}</code>.`
        : `<strong>Call stack restored from URL!</strong> Your <code>for</code> loop woke up mid-iteration at <code>i = ${unpacked.prompt.i}</code> (<code>budget = $${unpacked.prompt.budget}</code>). Finish it here, or go back to Tab 1 and pick a different city!`
      restoredBannerEl.classList.add("visible")
      if (unpacked.secret) restoredBannerEl.classList.add("is-secret")
      renderTeleport()
      document.getElementById("teleport")?.scrollIntoView({ behavior: "smooth" })
      return
    } catch {
      restoredTextEl.innerHTML = `<strong>Tampered or invalid stack link rejected.</strong> Started a fresh loop instead.`
      restoredBannerEl.classList.add("visible")
    }
  }
  sessionA = await startTravelSession()
  renderTeleport()
}

// ============================================================================
// 3. CHAPTER 02 — LIVE ASYNC/AWAIT RACE CONDITION HUNTER
// ============================================================================

const raceCodeViewEl = document.getElementById("raceCodeView")
const raceFixToggleEl = document.getElementById("raceFixToggle")
const raceSummaryEl = document.getElementById("raceSummary")
const scheduleMatrixEl = document.getElementById("scheduleMatrix")
const interleaveBoxEl = document.getElementById("interleaveBox")
const interleaveTitleEl = document.getElementById("interleaveTitle")
const interleaveLanesEl = document.getElementById("interleaveLanes")
const stepRaceBtnEl = document.getElementById("stepRaceBtn")

let normalPassCount = 0
let raceOutcomes = []
let selectedOutcomeIdx = -1
let traceStepCursor = -1
let stepInterval = null

function renderRaceCode() {
  const fixed = raceFixToggleEl.checked
  const lines = fixed
    ? [
        "const account = { balance: 100 }",
        "async function deposit(amount) {",
        "  await tick()",
        "  await tick()",
        "  account.balance += amount  // atomic after await",
        "}",
        "await Promise.all([deposit(10), deposit(25)])",
        "return account.balance",
      ]
    : [
        "const account = { balance: 100 }",
        "async function deposit(amount) {",
        "  await tick()",
        "  const cur = account.balance",
        "  await tick()",
        "  account.balance = cur + amount  // stale read!",
        "}",
        "await Promise.all([deposit(10), deposit(25)])",
        "return account.balance",
      ]

  raceCodeViewEl.innerHTML = lines
    .map((line, i) => {
      const hl = highlightJs(line)
      if (fixed && i === 4) return `<span class="race-line-diff">${hl}</span>`
      if (!fixed && (i === 3 || i === 5)) return `<span class="race-line-bug">${hl}</span>`
      return hl
    })
    .join("\n")
}

function renderInterleaveTrace() {
  const item = raceOutcomes[selectedOutcomeIdx]
  if (!item) {
    interleaveBoxEl.style.display = "none"
    return
  }
  interleaveBoxEl.style.display = "flex"
  const isBug = item.balance !== 135
  interleaveTitleEl.innerHTML = isBug
    ? `Schedule #${item.id} → <span style="color:var(--vermilion)">$${item.balance} (lost $${135 - item.balance}!)</span>`
    : `Schedule #${item.id} → <span style="color:var(--emerald)">$${item.balance} (expected)</span>`

  interleaveLanesEl.innerHTML = item.trace
    .map((ev, idx) => {
      const tagCls = ev.task === "A" ? "lane-a" : "lane-b"
      const isNow = idx === traceStepCursor
      const isBadWrite = ev.action === "write" && ev.overwrote !== null
      let desc = ""
      let right = ""
      if (ev.action === "read") {
        desc = `reads account.balance → <strong>${ev.cur}</strong>`
        right = `cur = ${ev.cur}`
      } else if (ev.action === "write") {
        desc = isBadWrite
          ? `writes ${ev.cur} + ${ev.amount} = <strong>${ev.wrote}</strong> (clobbered ${ev.overwrote}!)`
          : `writes ${ev.cur} + ${ev.amount} = <strong>${ev.wrote}</strong>`
        right = `balance = ${ev.wrote}`
      } else if (ev.action === "atomic-add") {
        desc = `atomic += ${ev.amount} (${ev.before} → <strong>${ev.after}</strong>)`
        right = `balance = ${ev.after}`
      } else {
        desc = `resumes from await`
        right = ""
      }
      return `<div class="lane-step${isNow ? " is-now" : ""}${isBadWrite ? " is-overwrite" : ""}">
        <span class="lane-tag ${tagCls}">Task ${ev.task}</span>
        <span>${desc}</span>
        <span>${right}</span>
      </div>`
    })
    .join("")
}

function renderScheduleMatrix() {
  scheduleMatrixEl.innerHTML = raceOutcomes
    .map((o, idx) => {
      const isBug = o.balance !== 135
      const sel = idx === selectedOutcomeIdx
      return `<button type="button" class="sched-tile${isBug ? " is-bug" : ""}${sel ? " is-selected" : ""}" data-sched-idx="${idx}" style="animation-delay:${idx * 18}ms">
        <strong>$${o.balance}</strong>
        <span>#${o.id}${isBug ? " · BUG" : ""}</span>
      </button>`
    })
    .join("")

  scheduleMatrixEl.querySelectorAll("[data-sched-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      clearInterval(stepInterval)
      selectedOutcomeIdx = Number(btn.dataset.schedIdx)
      traceStepCursor = -1
      sound.play(raceOutcomes[selectedOutcomeIdx].balance !== 135 ? "bug" : "tick")
      renderScheduleMatrix()
      renderInterleaveTrace()
    })
  })
}

document.getElementById("runNormalBtn").addEventListener("click", async () => {
  const fixed = raceFixToggleEl.checked
  const res = await runRaceNormally(fixed)
  normalPassCount++
  sound.play("ok")
  raceSummaryEl.className = "ci-stamp ok"
  raceSummaryEl.textContent = `$${res.balance} ✓ Passed ${normalPassCount}/${normalPassCount} runs (${res.elapsedMs.toFixed(1)} ms)`
})

async function runExplore(playAudio = true) {
  clearInterval(stepInterval)
  const fixed = raceFixToggleEl.checked
  const { outcomes, elapsedMs } = await exploreRaceSchedules(fixed)
  raceOutcomes = outcomes
  const bugs = outcomes.filter((o) => o.balance !== 135)
  if (bugs.length > 0) {
    raceSummaryEl.className = "ci-stamp bug"
    raceSummaryEl.textContent = `${bugs.length} of ${outcomes.length} schedules lost money! (${elapsedMs.toFixed(1)} ms)`
    selectedOutcomeIdx = outcomes.findIndex((o) => o.balance !== 135)
    if (playAudio) sound.play("bug")
  } else {
    raceSummaryEl.className = "ci-stamp ok"
    raceSummaryEl.textContent = `${outcomes.length}/${outcomes.length} schedules passed · $135 (${elapsedMs.toFixed(1)} ms)`
    selectedOutcomeIdx = 0
    if (playAudio) sound.play("ok")
  }
  traceStepCursor = -1
  renderScheduleMatrix()
  renderInterleaveTrace()
}

document.getElementById("exploreSchedulesBtn").addEventListener("click", () => runExplore(true))

raceFixToggleEl.addEventListener("change", () => {
  normalPassCount = 0
  renderRaceCode()
  if (raceOutcomes.length > 0) runExplore(true)
})

stepRaceBtnEl.addEventListener("click", () => {
  const item = raceOutcomes[selectedOutcomeIdx]
  if (!item) return
  clearInterval(stepInterval)
  traceStepCursor = 0
  sound.play("tick")
  renderInterleaveTrace()
  stepInterval = setInterval(() => {
    traceStepCursor++
    if (traceStepCursor >= item.trace.length) {
      clearInterval(stepInterval)
      traceStepCursor = -1
      renderInterleaveTrace()
      return
    }
    const ev = item.trace[traceStepCursor]
    sound.play(ev.action === "write" && ev.overwrote !== null ? "bug" : "tick")
    renderInterleaveTrace()
  }, 520)
})

// ============================================================================
// 4. CHAPTER 03 — PROGRESSIVE SDK TABS & COPY BUTTONS
// ============================================================================

const SDK_SNIPPETS = {
  l1: `// Level 1: Typed effects & interception (valid TypeScript)
const Weather = defineEffect("Weather", {
  tempC: (city: string) => returns<number>(),
})

const mock = Effect.intercept(Weather, {
  tempC: (city) => (city === "Denver" ? 18 : 22),
})

mock.apply(() => Weather.tempC("Denver") * 9 / 5 + 32) // => 64.4`,

  l2: `// Level 2: Multi-shot branching, transactional worlds & k.abort() cleanup
const Branch = defineEffect("Branch", {
  pick: <T>(options: T[]) => returns<T>(),
})

const explore = Effect.collector(Branch, {
  pick(options, k) {
    return options.flatMap((opt) => k.resume(opt))
  },
})

explore.apply(() => {
  const x = Branch.pick([1, 2])
  const y = Branch.pick([10, 20])
  return x + y
}) // => [11, 21, 12, 22]`,

  l3: `// Level 3: Host comodels, cross-process resume & optional effscript/effect
import { Host, Runtime } from "effscript"

const runtime = Runtime.make({
  continuationKey: sharedKey,
  effects: () => ({
    Approve: Host.effect((draft, k) => {
      saveToDb(k.toBytes())         // pause mid-function to bytes
      return { status: "waiting" }
    }),
  }),
})

// Days later, on another worker (even with swapped handlers):
await workerB.resumeContinuation(savedBytes, { approved: true })`,
}

const sdkCodeViewEl = document.getElementById("sdkCodeView")
function showSdkTab(key) {
  sdkCodeViewEl.innerHTML = highlightJs(SDK_SNIPPETS[key] || SDK_SNIPPETS.l1)
  document.querySelectorAll("[data-sdk-tab]").forEach((b) => {
    b.classList.toggle("btn-pill-active", b.dataset.sdkTab === key)
  })
}
document.querySelectorAll("[data-sdk-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    sound.play("tick")
    showSdkTab(btn.dataset.sdkTab)
  })
})

document.querySelectorAll("[data-copy]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    sound.play("tick")
    try {
      await navigator.clipboard.writeText(btn.dataset.copy)
      const old = btn.textContent
      btn.textContent = "Copied ✓"
      setTimeout(() => (btn.textContent = old), 1400)
    } catch {
      prompt("Copy command:", btn.dataset.copy)
    }
  })
})

// Sound toggle
const soundToggleEl = document.getElementById("soundToggle")
const soundLabelEl = document.getElementById("soundLabel")
soundToggleEl.addEventListener("click", () => {
  const next = !sound.enabled
  sound.setEnabled(next)
  soundToggleEl.setAttribute("aria-pressed", String(next))
  soundLabelEl.textContent = next ? "Sound: On" : "Sound: Off"
  if (next) sound.play("ok")
})

// ============================================================================
// 5. BOOT & DEVTOOLS CONSOLE EASTER EGG
// ============================================================================

async function boot() {
  renderExplorer()
  renderRaceCode()
  showSdkTab("l1")

  await Promise.all([executeHero(false), initTeleport(), runExplore(false)])

  // Generate a real live EffScript continuation token for curious DevTools readers!
  try {
    const secretToken = await buildSecretConsoleToken()
    const secretUrl = `${location.origin}${location.pathname}?stack=${encodeURIComponent(secretToken)}#teleport`
    console.log(
      "%c   ___\n  /o o\\  EffScript\n  \\ - /  forkable, saveable call stacks\n  /| |\\  (try poking the explorer 4 times!)\n%cWant to wake up a secret paused loop? Open:\n" +
        secretUrl,
      "font: 12px/1.25 monospace; color: #1D56C9; background: #FAF6EE; padding: 6px 12px; border: 1.5px solid #171512;",
      "font: 12px/1.4 monospace; color: #178252;",
    )
  } catch {
    // Non-fatal
  }
}

boot()
