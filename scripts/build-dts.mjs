/**
 * Per-entry declaration build with bounded process-level concurrency.
 *
 * Root cause: `rolldown-plugin-dts` (pinned via tsdown 0.9) shares one
 * in-memory module map across all entries in a single tsdown call and generates
 * declarations in parallel. On multi-core CI it races — a barrel's `index.d.ts`
 * re-export is processed before its sibling leaf lands in the map, so rolldown
 * falls back to reading the sibling from disk under `src`, which never exists,
 * and aborts with UNLOADABLE_DEPENDENCY.
 *
 * Fix: run one isolated tsdown process per entry. Each process owns a single
 * entry graph and writes disjoint `dist/<key>.{js,js.map,d.ts,d.ts.map}` files,
 * so separate OS processes can run concurrently without racing each other.
 *
 * JS bundling is emitted separately by `tsdown -c tsdown.config.ts` (single
 * fast call, `dts: false`). This script is dts-only via
 * `tsdown.dts.config.ts`, which honors `SDK_DTS_ENTRY_KEY` (dist-relative
 * name) and `SDK_DTS_ENTRY_PATH` (source file), with `clean: false` so passes
 * don't wipe each other's output.
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'

// Ordered heaviest-first so long entries start immediately and minimize tail latency.
// Keys MUST match package.json `exports` type paths so per-entry emission
// lands at the same locations the exports map advertises.
const ENTRIES = [
  ['panoptic/v2/react-public', './src/panoptic/v2/react-public.ts'],
  ['panoptic/v2/index', './src/panoptic/v2/index.ts'],
  ['index', './src/index.ts'],
  ['uniswap/index', './src/uniswap/index.ts'],
  ['cow/index', './src/cow/index.ts'],
  ['panoptic/v2/greeks/index', './src/panoptic/v2/greeks/index.ts'],
  ['vault-transaction-fees', './src/vault-transaction-fees.ts'],
  ['safe/index', './src/safe/index.ts'],
  ['zodiac/index', './src/zodiac/index.ts'],
  ['test/index', './src/test/index.ts'],
  ['rpc/index', './src/rpc/index.ts'],
]

const parsedConcurrency = Number.parseInt(process.env.SDK_DTS_CONCURRENCY ?? '', 10)
const CONCURRENCY =
  Number.isFinite(parsedConcurrency) && parsedConcurrency > 0
    ? parsedConcurrency
    : Math.max(1, Math.min(4, availableParallelism()))

const TSDOWN_BIN = resolve(
  process.cwd(),
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsdown.cmd' : 'tsdown',
)

function buildEntry(key, entryPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(TSDOWN_BIN, ['-c', 'tsdown.dts.config.ts'], {
      env: { ...process.env, SDK_DTS_ENTRY_KEY: key, SDK_DTS_ENTRY_PATH: entryPath },
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    child.on('error', (err) => {
      rejectPromise(new Error(`[sdk build:dts] failed to spawn tsdown for ${key}: ${err.message}`))
    })

    child.on('close', (code) => {
      process.stdout.write(`\n[sdk build:dts] ${key} <- ${entryPath}\n`)
      if (stdout) process.stdout.write(stdout)
      if (stderr) process.stderr.write(stderr)
      if (code !== 0) {
        rejectPromise(new Error(`[sdk build:dts] failed on entry ${key} (${entryPath})`))
        return
      }
      resolvePromise()
    })
  })
}

let nextIndex = 0
let firstError = null

async function worker() {
  while (!firstError) {
    const idx = nextIndex
    nextIndex += 1
    if (idx >= ENTRIES.length) return
    const [key, entryPath] = ENTRIES[idx]
    try {
      await buildEntry(key, entryPath)
    } catch (err) {
      if (!firstError) firstError = err
      return
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ENTRIES.length) }, () => worker()))

if (firstError) {
  console.error(`\n${firstError.message}`)
  process.exit(1)
}
