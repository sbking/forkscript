// Hand-inked Risograph comic SVG illustrations for the EffScript explorer and multiverse panels.

export function explorerSvg({ mood = "idle", flip = false, cloneTint = false } = {}) {
  const jacket = cloneTint ? "#D63B24" : "#1D56C9"
  const pack = cloneTint ? "#8F1F0F" : "#143B8C"
  const transform = flip ? ' transform="translate(86 0) scale(-1 1)"' : ""

  let mouth = '<path d="M40 37 Q44 39 48 37" stroke="#171512" stroke-width="2" stroke-linecap="round" fill="none"/>'
  if (mood === "happy") {
    mouth = '<path d="M39 36 Q44 42 49 36" stroke="#171512" stroke-width="2.1" stroke-linecap="round" fill="none"/>'
  } else if (mood === "poked") {
    mouth = '<ellipse cx="44" cy="38" rx="3" ry="3.4" fill="#171512"/>'
  } else if (mood === "arguing") {
    mouth = '<path d="M39 39 Q44 35 49 39" stroke="#171512" stroke-width="2.1" stroke-linecap="round" fill="none"/>'
  }

  const brows =
    mood === "arguing"
      ? '<path d="M37 28 L42 30 M51 28 L46 30" stroke="#171512" stroke-width="1.8" stroke-linecap="round"/>'
      : mood === "poked"
        ? '<path d="M37 27 Q40 25 42 27 M46 27 Q48 25 51 27" stroke="#171512" stroke-width="1.6" stroke-linecap="round" fill="none"/>'
        : ""

  return `
  <svg width="74" height="106" viewBox="0 0 86 116" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <g${transform}>
      <!-- Shadow -->
      <ellipse cx="44" cy="108" rx="22" ry="5" fill="#171512" opacity="0.14"/>
      <!-- Backpack -->
      <rect x="19" y="47" width="16" height="28" rx="6" fill="${pack}" stroke="#171512" stroke-width="2.4"/>
      <path d="M22 55 H32" stroke="#FAF6EE" stroke-width="2" stroke-linecap="round"/>
      <!-- Legs -->
      <path d="M38 80 L36 102" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M50 80 L53 102" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
      <!-- Boots -->
      <path d="M31 103 H40" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M51 103 H61" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
      <!-- Torso / Jacket -->
      <rect x="30" y="45" width="28" height="36" rx="9" fill="${jacket}" stroke="#171512" stroke-width="2.4"/>
      <path d="M44 46 V80" stroke="#171512" stroke-width="2"/>
      <!-- Scarf -->
      <path d="M32 45 Q44 51 56 45" stroke="#E8A317" stroke-width="5.5" stroke-linecap="round" fill="none"/>
      <path d="M32 45 Q44 51 56 45" stroke="#171512" stroke-width="1.8" stroke-linecap="round" fill="none"/>
      <!-- Arm holding torch -->
      <path d="M56 54 L70 46" stroke="${jacket}" stroke-width="7" stroke-linecap="round"/>
      <path d="M56 54 L70 46" stroke="#171512" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="71" cy="45" r="4" fill="#FAF6EE" stroke="#171512" stroke-width="2.2"/>
      <!-- Torch -->
      <path d="M72 44 L75 27" stroke="#6E4720" stroke-width="3.4" stroke-linecap="round"/>
      <path d="M75 15 C80 20 80 27 75 28 C70 27 70 20 75 15 Z" fill="#E8A317" stroke="#171512" stroke-width="2"/>
      <path d="M75 19 C77.5 22 77.5 26 75 27 C72.5 26 72.5 22 75 19 Z" fill="#D63B24"/>
      <!-- Head -->
      <circle cx="44" cy="33" r="13.5" fill="#FAF6EE" stroke="#171512" stroke-width="2.4"/>
      <!-- Eyes -->
      <circle cx="39.5" cy="32" r="2" fill="#171512"/>
      <circle cx="48.5" cy="32" r="2" fill="#171512"/>
      ${brows}
      ${mouth}
      <!-- Explorer pith helmet -->
      <path d="M29 24 C30 12 58 12 59 24 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.4" stroke-linejoin="round"/>
      <path d="M24 24 Q44 28 64 24" stroke="#171512" stroke-width="3.2" stroke-linecap="round" fill="none"/>
      <path d="M31 21 Q44 23 57 21" stroke="#E8A317" stroke-width="2.4" stroke-linecap="round" fill="none"/>
    </g>
  </svg>`
}

export function panelArtSvg(kind) {
  if (kind === "treasure") {
    return `
    <svg width="92" height="86" viewBox="0 0 112 104" fill="none" aria-hidden="true">
      <!-- Arched doorway -->
      <path d="M12 94 V40 C12 20 44 20 44 40 V94 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.4"/>
      <path d="M18 94 V42 C18 28 38 28 38 42 V94" stroke="#171512" stroke-width="1.6"/>
      <circle cx="33" cy="60" r="2.2" fill="#171512"/>
      <!-- Happy explorer walking out -->
      <g transform="translate(26, 12) scale(0.74)">
        <rect x="26" y="45" width="24" height="32" rx="8" fill="#1D56C9" stroke="#171512" stroke-width="2.8"/>
        <path d="M33 77 L26 98 M44 77 L53 96" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
        <circle cx="38" cy="32" r="12.5" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <circle cx="34" cy="31" r="2" fill="#171512"/>
        <circle cx="42" cy="31" r="2" fill="#171512"/>
        <path d="M33 36 Q38 41 43 36" stroke="#171512" stroke-width="2.2" stroke-linecap="round" fill="none"/>
        <path d="M24 23 C25 12 51 12 52 23 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <path d="M19 23 Q38 27 57 23" stroke="#171512" stroke-width="3.2" stroke-linecap="round"/>
      </g>
      <!-- Bulging gold sack -->
      <path d="M77 48 C88 48 97 59 95 75 C94 84 87 89 77 89 C67 89 62 84 62 75 C62 60 67 48 77 48 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.4"/>
      <path d="M72 48 L69 40 L77 43 L85 40 L82 48" fill="#FAF6EE" stroke="#171512" stroke-width="2.2" stroke-linejoin="round"/>
      <text x="78" y="75" text-anchor="middle" font-family="Georgia,serif" font-weight="800" font-size="18" fill="#178252">$</text>
      <!-- Sparkles -->
      <path d="M94 26 V36 M89 31 H99" stroke="#FAF6EE" stroke-width="2.4" stroke-linecap="round"/>
      <path d="M58 18 V24 M55 21 H61" stroke="#FAF6EE" stroke-width="2" stroke-linecap="round"/>
      <line x1="4" y1="94" x2="108" y2="94" stroke="#171512" stroke-width="2.4"/>
    </svg>`
  }

  if (kind === "toll") {
    return `
    <svg width="92" height="86" viewBox="0 0 112 104" fill="none" aria-hidden="true">
      <!-- Dark toll archway -->
      <path d="M14 94 V38 C14 16 56 16 56 38 V94 Z" fill="#171512"/>
      <path d="M56 38 L78 46 V94 H56 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.4" stroke-linejoin="round"/>
      <!-- Explorer paying coin -->
      <g transform="translate(36, 15) scale(0.72)">
        <rect x="26" y="45" width="24" height="32" rx="8" fill="#1D56C9" stroke="#171512" stroke-width="2.8"/>
        <path d="M33 77 L28 97 M44 77 L50 97" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
        <circle cx="38" cy="32" r="12.5" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <circle cx="34" cy="31" r="2" fill="#171512"/>
        <circle cx="42" cy="31" r="2" fill="#171512"/>
        <path d="M35 37 H42" stroke="#171512" stroke-width="2.2" stroke-linecap="round"/>
        <path d="M24 23 C25 12 51 12 52 23 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <path d="M19 23 Q38 27 57 23" stroke="#171512" stroke-width="3.2" stroke-linecap="round"/>
      </g>
      <!-- Flying coin -->
      <circle cx="94" cy="48" r="10" fill="#FAF6EE" stroke="#171512" stroke-width="2.3"/>
      <text x="94" y="53" text-anchor="middle" font-family="monospace" font-weight="800" font-size="11" fill="#8A5600">-$</text>
      <path d="M78 52 Q84 44 86 46" stroke="#171512" stroke-width="1.8" stroke-dasharray="3 2" fill="none"/>
      <line x1="4" y1="94" x2="108" y2="94" stroke="#171512" stroke-width="2.4"/>
    </svg>`
  }

  if (kind === "trap") {
    return `
    <svg width="92" height="86" viewBox="0 0 112 104" fill="none" aria-hidden="true">
      <!-- Trapdoor hole -->
      <polygon points="48,88 94,88 102,98 40,98" fill="#171512"/>
      <!-- Open hinged trapdoor -->
      <polygon points="48,88 30,62 66,62 84,88" fill="#FAF6EE" stroke="#171512" stroke-width="2.3" stroke-linejoin="round"/>
      <!-- Surprised explorer stepping back -->
      <g transform="translate(8, 12) scale(0.7)">
        <rect x="26" y="45" width="24" height="32" rx="8" fill="#1D56C9" stroke="#171512" stroke-width="2.8"/>
        <path d="M32 77 L24 98 M44 77 L50 96" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
        <circle cx="38" cy="32" r="12.5" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <circle cx="35" cy="31" r="2" fill="#171512"/>
        <circle cx="43" cy="31" r="2" fill="#171512"/>
        <circle cx="40" cy="38" r="3" fill="#171512"/>
        <path d="M24 23 C25 12 51 12 52 23 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
        <path d="M19 23 Q38 27 57 23" stroke="#171512" stroke-width="3.2" stroke-linecap="round"/>
      </g>
      <!-- Torch cleanly returned to wall sconce (finally!) -->
      <rect x="86" y="22" width="16" height="30" rx="4" fill="#FAF6EE" stroke="#171512" stroke-width="2.2"/>
      <path d="M94 46 V32" stroke="#6E4720" stroke-width="3" stroke-linecap="round"/>
      <path d="M94 24 C97.5 28 97.5 32 94 33 C90.5 32 90.5 28 94 24 Z" fill="#E8A317" stroke="#171512" stroke-width="1.8"/>
      <path d="M68 38 C74 30 80 30 84 35" stroke="#FAF6EE" stroke-width="2.2" stroke-dasharray="3 2" fill="none"/>
      <line x1="4" y1="94" x2="108" y2="94" stroke="#171512" stroke-width="2.4"/>
    </svg>`
  }

  // Custom user-added door (e.g. "jackpot" or anything typed!)
  return `
  <svg width="92" height="86" viewBox="0 0 112 104" fill="none" aria-hidden="true">
    <!-- Starburst mystery portal -->
    <circle cx="76" cy="54" r="24" fill="#FAF6EE" stroke="#171512" stroke-width="2.4"/>
    <path d="M76 36 L80 48 L92 50 L82 58 L85 70 L76 63 L67 70 L70 58 L60 50 L72 48 Z" fill="#E8A317" stroke="#171512" stroke-width="2" stroke-linejoin="round"/>
    <g transform="translate(8, 14) scale(0.7)">
      <rect x="26" y="45" width="24" height="32" rx="8" fill="#1D56C9" stroke="#171512" stroke-width="2.8"/>
      <path d="M33 77 L27 97 M44 77 L52 97" stroke="#171512" stroke-width="5.5" stroke-linecap="round"/>
      <circle cx="38" cy="32" r="12.5" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
      <circle cx="35" cy="31" r="2" fill="#171512"/>
      <circle cx="43" cy="31" r="2" fill="#171512"/>
      <path d="M34 36 Q39 41 44 36" stroke="#171512" stroke-width="2.2" stroke-linecap="round" fill="none"/>
      <path d="M24 23 C25 12 51 12 52 23 Z" fill="#FAF6EE" stroke="#171512" stroke-width="2.8"/>
      <path d="M19 23 Q38 27 57 23" stroke="#171512" stroke-width="3.2" stroke-linecap="round"/>
    </g>
    <line x1="4" y1="94" x2="108" y2="94" stroke="#171512" stroke-width="2.4"/>
  </svg>`
}
