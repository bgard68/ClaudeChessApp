/**
 * Starts and stops the preview server the browser checks run against.
 *
 * Shared rather than copied into each check, because the copies were the
 * defect. All five spawned `npx vite preview` and then killed the npx
 * wrapper — which on POSIX is not the server. npx runs vite as a child of its
 * own, SIGTERM reached the wrapper and stopped there, and every check left a
 * preview server behind, still serving.
 *
 * That leak cost nothing for as long as nothing minded a second server. Vite
 * 8.4 added a per-project command lock, and it minds: on the first run after
 * the bump the smoke test passed, its orphan held the lock, and the four
 * checks after it died with
 *
 *   Found another Vite preview process for this project at http://localhost:4317/
 *
 * which nobody read, because the server's stdio went to 'ignore'. All four
 * reported "The preview server never came up" — the one sentence that fits
 * every cause and names none.
 *
 * So: spawn vite itself, so the child is the process that serves and `kill`
 * stops it; wait for its exit before returning, so the next check starts
 * against a released lock; and keep the server's output, so a server that
 * refuses to start says why.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/**
 * Vite's CLI entry, located through its package.json.
 *
 * `require.resolve('vite/bin/vite.js')` cannot be used for this: the package's
 * exports map does not list the bin, so resolution fails outright
 * (ERR_PACKAGE_PATH_NOT_EXPORTED). package.json is exported, and its directory
 * is the package root — which also keeps this correct wherever npm hoists the
 * install to.
 */
const require = createRequire(import.meta.url)
const VITE_BIN = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js')

/** Ample for a server with nothing left to compile; short enough to fail a stuck CI job. */
const START_TIMEOUT_MS = 30_000

/** Enough of the server's output to carry an error and its stack. */
const MAX_OUTPUT_CHARS = 4000

/**
 * Serves the built app on `port`, resolving once it answers.
 *
 * `stop()` must be awaited. The lock is released as the process exits, so a
 * check that walks away without waiting hands the next one a lock still held
 * by a process that is merely about to die.
 */
export async function startPreview(port) {
  const url = `http://localhost:${port}`
  const server = spawn(
    process.execPath,
    [VITE_BIN, 'preview', '--port', String(port), '--strictPort'],
    // No shell, on either platform: the shell would be the child, and killing
    // a wrapper instead of the server is how the orphans happened.
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )

  let output = ''
  const collect = (chunk) => {
    output = (output + chunk).slice(-MAX_OUTPUT_CHARS)
  }
  server.stdout.setEncoding('utf8')
  server.stderr.setEncoding('utf8')
  server.stdout.on('data', collect)
  server.stderr.on('data', collect)

  let exit = null
  const exited = new Promise((resolve) => {
    server.on('exit', (code, signal) => {
      exit = { code, signal }
      resolve()
    })
  })

  const stop = async () => {
    if (exit !== null) return
    server.kill()
    await exited
  }

  const failure = (reason) => {
    const said = output.trim()
    return new Error(said === '' ? reason : `${reason}\n\nThe server said:\n${said}`)
  }

  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (exit !== null) {
      throw failure(
        `The preview server exited before serving ${url} ` +
          `(code ${exit.code}, signal ${exit.signal}).`,
      )
    }
    try {
      const response = await fetch(url)
      if (response.ok) return { url, stop }
    } catch {
      // Not up yet, which is the normal state of this loop for its first
      // second or so. A connection refused here is only news once the deadline
      // passes, and by then the server's own output is the thing to report —
      // not this fetch's view of it.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  await stop()
  throw failure('The preview server never came up.')
}
