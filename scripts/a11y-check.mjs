/**
 * Accessibility audit against the BUILT app, on every screen, at every width.
 *
 * The layout check asserts that things are present and fit; the unit suite
 * asserts what the markup says. Neither asks whether any of it can be used —
 * whether the contrast is readable, whether a control has a name a screen
 * reader can announce, whether the heading order makes sense. Nothing in this
 * project had ever measured that.
 *
 * axe-core is injected from node_modules rather than through
 * @axe-core/playwright, which depends on the full playwright package; this
 * repository uses playwright-core against the system Chrome.
 *
 * Run `npm run build` first. The gate does.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { chromium } from 'playwright-core'
import { startPreview } from './lib/previewServer.mjs'

const require = createRequire(import.meta.url)
const AXE_SOURCE = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8')

const PORT = 4320
const URL = `http://localhost:${PORT}`

/** The compliance set. Best-practice rules are advisory and not asserted. */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

/**
 * Faults that are real, are not ours, and cannot be fixed from here.
 *
 * Reported on every run rather than filtered out silently — a check that
 * quietly drops what it cannot fix is how a known problem becomes a forgotten
 * one. They do not fail the build; anything not on this list does.
 */
const KNOWN = {
  'aria-command-name': {
    why:
      'react-chessboard marks every piece role="button" with aria-roledescription ' +
      '"draggable" and no accessible name. `roleDescription` is hardcoded in its ' +
      'Draggable component and is not a prop, so the only fixes are patching the ' +
      'library or writing aria-labels into its DOM after render — and reaching into ' +
      'the internals of this library is what cost this project two days already.',
  },
}

/**
 * The two sides of the 861px branch in the stylesheets: a desktop with both
 * rails, and a phone where the rail becomes a bottom bar. Taken from the
 * layout check's wider set, which also pins the widths in between.
 */
const VIEWPORTS = [
  { name: 'desktop', width: 1834, height: 835 },
  { name: 'phone', width: 360, height: 800 },
]

/**
 * Every screen reachable from the rail, and what says it has arrived.
 *
 * `ready` must be a selector that exists ONLY once the screen has finished
 * arriving, because this is the wait that decides what axe measures:
 *
 *   - Puzzle waited for `.screen--puzzle`, which PuzzleScreen renders in every
 *     phase — the loading card and the error card included. The side panel
 *     holding the prompt only mounts on `phase.kind === 'ready'`. This is the
 *     same selector, on the same screen, that made the layout check flake; see
 *     LESSONS-LEARNED. `.puzzle__actions` is inside that panel, so it cannot
 *     exist before the panel does.
 *   - My games waited for `.screen--archive`, which is the WRONG SCREEN's
 *     markup: ArchiveScreen serves both scopes, so the selector was already
 *     satisfied by Championships and the wait proved nothing at all. The
 *     import/export button is rendered for `scope === 'mine'` only.
 *   - Championships waited for `table`, which was adequate only because of the
 *     order these are visited in: ArchiveScreen renders the table only once it
 *     has rows, but it is the same element on both archive screens, so the
 *     wait would stop on a table already on screen the moment anything is
 *     visited before it. `.game-table__row` is a row on the screen in front of
 *     you, and does not depend on what came before.
 *
 * Play's was never used at all — the wait below used to be skipped for the
 * screen the app opens on — and it was also wrong. `.setup__options` is
 * portaled out of the screen into the right rail (NewGameScreen.tsx:94), and
 * `.app-rail--right .setup__options` sets `display: none` on it inside the
 * `max-width: 620px` block (styles.css:6433). Measured against the built app:
 * one such element in the DOM at every width, its own computed `display`
 * flipping from `none` (0x0 box, null offsetParent) at 360/619/620 to `flex`
 * at 621 and above, no hidden ancestor involved, and the cascade naming that
 * rule as the one that wins.
 *
 * So on a phone it exists and can never be visible, and `waitForSelector`
 * defaults to `state: 'visible'` — the wait could only ever time out, which is
 * what it did. The layout check asserts the same selector and has always
 * passed, because it tests presence with `.count()` (layout-check.mjs:309),
 * and a `display: none` element is present. The primary action is the thing
 * you came to the setup screen to do, it is what the layout check reaches for,
 * and it is visible at both widths.
 */
const SCREENS = [
  { name: 'Play', rail: null, ready: '.setup__actions .button--primary' },
  { name: 'Puzzle', rail: 'Puzzle of the day', ready: '.puzzle__actions' },
  { name: 'Championships', rail: 'Championship titles', ready: '.game-table__row' },
  { name: 'My games', rail: 'My games', ready: 'button[aria-label="Import and export"]' },
]

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  const found = candidates.find((path) => existsSync(path))
  if (!found) throw new Error('No Chrome found; set CHROME_PATH.')
  return found
}

const server = await startPreview(PORT)

/** One entry per rule broken, with every place it is broken. */
const violations = new Map()

let browser = null
try {
  browser = await chromium.launch({ executablePath: chromePath(), headless: true })

  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
    })
    const page = await context.newPage()
    await page.goto(URL, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-square="e2"]', { timeout: 20_000 })

    for (const screen of SCREENS) {
      if (screen.rail !== null) {
        await page.locator(`.app-rail button[aria-label="${screen.rail}"]`).first().click()
      }

      /*
       * Awaited for every screen, Play included, and no longer swallowed.
       *
       * `.catch(() => {})` here was what kept all of this invisible: when the
       * wait timed out the check carried on and audited whatever was on screen,
       * so a screen that never arrived was reported as a screen with no
       * problems. A ready condition that cannot be met is a broken check and
       * has to say so.
       */
      await page.waitForSelector(screen.ready, { timeout: 30_000 })

      // Injected before the measurement below, never between settling and it.
      await page.evaluate(AXE_SOURCE)

      /*
       * Settle and measure in ONE call, because the gap between them was the
       * bug.
       *
       * This used to finish the animations, then inject axe, then run it. The
       * puzzle's side panel fades in from `opacity: 0` over 280ms
       * (`phase46-surface-in`), and the panel mounts whenever generation
       * happens to finish — which, with the wait above fixed, is before any of
       * this. But it used to be able to land *during* the axe injection, after
       * the animations had been finished and before anything was measured. axe
       * then read `.puzzle__prompt` at a fractional opacity, where the text is
       * blended into the card behind it, and reported `color-contrast` against
       * markup that is perfectly legible once the fade ends. Measured at
       * opacity 0.21 that violation reproduces 5 times out of 5; with the fade
       * finished first, 0 out of 5. At opacity 0 it does not appear at all,
       * because axe skips invisible text — which is why this surfaced only on
       * the slower runs, and only on one viewport at a time.
       *
       * Fonts first for the same reason the layout check waits on them:
       * `color-contrast` picks its threshold (3:1 for large text, 4.5:1 for
       * small) from the computed font size, so measuring against fallback
       * metrics can pick the wrong one.
       */
      const result = await page.evaluate(async (tags) => {
        await document.fonts.ready
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        )

        document.querySelectorAll('*').forEach((element) => {
          element.getAnimations?.().forEach((animation) => {
            try {
              animation.finish()
            } catch {
              /*
               * `finish()` throws InvalidStateError on an animation with no end
               * — the loading shimmer, the spinner, the low-time clock pulse
               * are all `infinite`. Leaving those running is correct: they have
               * no finished state to settle into, and none of them gates what
               * is being measured.
               */
            }
          })
        })

        return window.axe.run(document, { runOnly: { type: 'tag', values: tags } })
      }, TAGS)

      for (const violation of result.violations) {
        const entry = violations.get(violation.id) ?? {
          impact: violation.impact,
          help: violation.help,
          where: new Set(),
          targets: new Set(),
        }
        entry.where.add(`${screen.name} @ ${viewport.name}`)
        for (const node of violation.nodes.slice(0, 4)) {
          entry.targets.add(String(node.target[0]).slice(0, 70))
        }
        violations.set(violation.id, entry)
      }
    }

    await context.close()
  }
} finally {
  if (browser !== null) await browser.close()
  await server.stop()
}

const order = { critical: 0, serious: 1, moderate: 2, minor: 3 }
const found = [...violations].sort(
  ([, a], [, b]) => (order[a.impact] ?? 9) - (order[b.impact] ?? 9),
)

const known = found.filter(([id]) => id in KNOWN)
const fresh = found.filter(([id]) => !(id in KNOWN))

// Printed every run, so a fault nobody can fix here is still a fault nobody
// gets to forget.
for (const [id, entry] of known) {
  console.log(`known: [${entry.impact}] ${id} — ${entry.help}`)
  console.log(`  on:  ${[...entry.where].join(', ')}`)
  console.log(`  why: ${KNOWN[id].why}`)
}

if (fresh.length > 0) {
  console.error('\nACCESSIBILITY VIOLATIONS')
  for (const [id, entry] of fresh) {
    console.error(`\n  [${entry.impact}] ${id} — ${entry.help}`)
    console.error(`    on: ${[...entry.where].join(', ')}`)
    for (const target of entry.targets) console.error(`    at: ${target}`)
  }
  console.error(`\n${fresh.length} new rule(s) broken.`)
  process.exit(1)
}

console.log(
  `ACCESSIBILITY OK${known.length > 0 ? ` (${known.length} known, not fixable here)` : ''}`,
)
