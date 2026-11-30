/**
 * Regenerate `src/cow/xstockWrappers.generated.ts`.
 *
 * The Backed `WrappedBackedTokenFactory`s expose no underlying→wrapper lookup,
 * and their `NewToken(address indexed newToken, string, string)` event omits the
 * underlying. So we discover every wrapper from the `NewToken` logs across all
 * known factories, then read each wrapper's ERC4626 metadata (`asset()` is the
 * underlying xStock). When an underlying has been re-wrapped on a newer factory
 * we keep the canonical (most-liquid) wrapper — see the dedup below.
 *
 * Usage:
 *   MAINNET_RPC_URL=https://... pnpm --filter panoptic-v2-sdk gen:xstock-wrappers [--chains 1,57073]
 *
 * `--chains` regenerates only the listed chain ids and keeps the other chains'
 * existing entries.
 *
 * Ink has no log source that can scan the factories (its public RPC caps
 * eth_getLogs at 1,000 blocks and Blockscout allows ~10 requests an hour), so
 * there the candidates are the Ink candle indexer's tokens whose symbol ends in
 * "x", kept only when their EIP-1967 proxy admin is a Backed factory's
 * `proxyAdmin()` (the factory deploys each wrapper behind its own ProxyAdmin).
 * That covers every wrapper traded in an Ink pool. `INK_RPC_URL` and
 * `INK_CANDLE_INDEXER_URL` override the defaults.
 *
 * Idempotent. Logs counts and any wrapper whose `asset()` read failed (those are
 * skipped, never silently dropped).
 */

import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  type Address,
  type PublicClient,
  createPublicClient,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
} from 'viem'
import { ink, mainnet } from 'viem/chains'

import { XSTOCK_WRAPPERS } from '../src/cow/xstockWrappers.generated'

type Factory = { address: Address; deployBlock: bigint }

/** Backed WrappedBackedTokenFactory addresses (the same on every chain). */
const FACTORY_V1: Address = '0x3dD6fbDeCb1dEe5ebeB883b12C6Da4d20F45f148'
const FACTORY_V2: Address = '0x28b40fc9dDE267A91eD739961042cA34D5A1Db2A'

/** How a chain's wrappers are discovered; see the module comment. */
type Discovery =
  | {
      kind: 'logs'
      /** Factories with the block to start scanning each (first block with code). */
      factories: Factory[]
      /** Largest eth_getLogs range the RPC accepts. */
      logChunk: bigint
    }
  | { kind: 'proxy-admin'; candleIndexerUrl: () => string }

const CHAINS: {
  chainId: number
  label: string
  chain: typeof mainnet | typeof ink
  rpcUrl: () => string
  discovery: Discovery
}[] = [
  {
    chainId: mainnet.id,
    label: 'Ethereum mainnet',
    chain: mainnet,
    rpcUrl: () => {
      const url = process.env.MAINNET_RPC_URL
      if (!url) throw new Error('Set MAINNET_RPC_URL to a mainnet RPC endpoint.')
      return url
    },
    // Backed has shipped more than one factory; every one emits the same
    // `NewToken` event, so we scan all of them and merge the discovered wrappers.
    discovery: {
      kind: 'logs',
      factories: [
        { address: FACTORY_V1, deployBlock: 21810766n },
        { address: FACTORY_V2, deployBlock: 25043278n },
      ],
      // publicnode and most providers cap eth_getLogs at 50k blocks.
      logChunk: 50_000n,
    },
  },
  {
    chainId: ink.id,
    label: 'Ink',
    chain: ink,
    rpcUrl: () => process.env.INK_RPC_URL ?? 'https://rpc-gel.inkonchain.com',
    discovery: {
      kind: 'proxy-admin',
      candleIndexerUrl: () =>
        process.env.INK_CANDLE_INDEXER_URL ?? 'https://ink-candle-indexer.up.railway.app',
    },
  },
]

/** EIP-1967 admin slot. */
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
const factoryAbi = parseAbi(['function proxyAdmin() view returns (address)'])

async function discoverFromLogs(
  client: PublicClient,
  discovery: Extract<Discovery, { kind: 'logs' }>,
): Promise<Set<Address>> {
  const head = await client.getBlockNumber()
  const wrappers = new Set<Address>()
  for (const factory of discovery.factories) {
    console.log(
      `Scanning ${factory.address} NewToken logs ${factory.deployBlock}..${head} (chunks of ${discovery.logChunk})`,
    )
    for (let from = factory.deployBlock; from <= head; from += discovery.logChunk) {
      const to = from + discovery.logChunk - 1n > head ? head : from + discovery.logChunk - 1n
      const logs = await withRetries(() =>
        client.getLogs({
          address: factory.address,
          event: NEW_TOKEN_EVENT,
          fromBlock: from,
          toBlock: to,
        }),
      )
      for (const log of logs) {
        if (log.args.newToken) wrappers.add(getAddress(log.args.newToken))
      }
    }
  }
  return wrappers
}

async function discoverFromProxyAdmin(
  client: PublicClient,
  discovery: Extract<Discovery, { kind: 'proxy-admin' }>,
): Promise<Set<Address>> {
  const admins = new Set(
    (
      await Promise.all(
        [FACTORY_V1, FACTORY_V2].map((address) =>
          client.readContract({ address, abi: factoryAbi, functionName: 'proxyAdmin' }),
        ),
      )
    ).map((admin) => admin.toLowerCase()),
  )
  const response = await fetch(`${discovery.candleIndexerUrl()}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: '{ tokens(where: { symbol_ends_with: "x" }, limit: 1000) { items { id } } }',
    }),
  })
  const body = (await response.json()) as { data?: { tokens: { items: { id: string }[] } } }
  const candidates = (body.data?.tokens.items ?? []).map((token) => getAddress(token.id))
  console.log(`Checking ${candidates.length} candidate tokens against ${admins.size} ProxyAdmins`)
  const wrappers = new Set<Address>()
  for (const candidate of candidates) {
    const slot = await withRetries(() =>
      client.getStorageAt({ address: candidate, slot: ADMIN_SLOT }),
    )
    const admin = slot && `0x${slot.slice(-40)}`.toLowerCase()
    if (admin && admins.has(admin)) wrappers.add(candidate)
  }
  return wrappers
}

const NEW_TOKEN_EVENT = parseAbiItem(
  'event NewToken(address indexed newToken, string name, string symbol)',
)

const erc4626AssetAbi = [
  {
    type: 'function',
    name: 'asset',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'address' }],
  },
] as const

async function withRetries<T>(read: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read()
    } catch (error) {
      if (attempt >= attempts) throw error
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt))
    }
  }
}

type Entry = {
  wrapper: Address
  underlying: Address
  symbol: string
  name: string
  decimals: number
  supply: bigint
}

async function generateChain(config: (typeof CHAINS)[number]): Promise<Entry[]> {
  const client = createPublicClient({
    chain: config.chain,
    transport: http(config.rpcUrl(), { batch: true }),
  })
  const wrappers =
    config.discovery.kind === 'logs'
      ? await discoverFromLogs(client as PublicClient, config.discovery)
      : await discoverFromProxyAdmin(client as PublicClient, config.discovery)
  console.log(`${config.label}: found ${wrappers.size} wrappers.`)

  const entries: Entry[] = []
  const skipped: Address[] = []

  const MAX_READ_ATTEMPTS = 3
  for (const wrapper of wrappers) {
    let lastErr: unknown
    let pushed = false
    for (let attempt = 1; attempt <= MAX_READ_ATTEMPTS; attempt++) {
      try {
        const [asset, symbol, name, decimals, supply] = await Promise.all([
          client.readContract({ address: wrapper, abi: erc4626AssetAbi, functionName: 'asset' }),
          client.readContract({ address: wrapper, abi: erc20Abi, functionName: 'symbol' }),
          client.readContract({ address: wrapper, abi: erc20Abi, functionName: 'name' }),
          client.readContract({ address: wrapper, abi: erc20Abi, functionName: 'decimals' }),
          client.readContract({ address: wrapper, abi: erc20Abi, functionName: 'totalSupply' }),
        ])
        entries.push({
          wrapper,
          underlying: getAddress(asset),
          symbol,
          name,
          decimals,
          supply,
        })
        pushed = true
        break
      } catch (err) {
        lastErr = err
        // Retry transient RPC failures with linear backoff before giving up.
        if (attempt < MAX_READ_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
        }
      }
    }
    if (!pushed) {
      console.error(
        `Failed to read wrapper ${wrapper} after ${MAX_READ_ATTEMPTS} attempts:`,
        lastErr,
      )
      skipped.push(wrapper)
    }
  }

  // Backed has re-wrapped some xStocks on the newer factory, so one underlying
  // can have multiple wrappers. The lookup tables are 1:1 per underlying, so we
  // keep a single canonical wrapper — the one holding real supply (the freshly
  // re-deployed duplicates sit at dust/zero). Tie-break deterministically on
  // wrapper address so regens are stable. Log every drop; never drop silently.
  const byUnderlying = new Map<Address, (typeof entries)[number]>()
  for (const e of entries) {
    const cur = byUnderlying.get(e.underlying)
    if (
      !cur ||
      e.supply > cur.supply ||
      (e.supply === cur.supply && e.wrapper.toLowerCase() < cur.wrapper.toLowerCase())
    ) {
      if (cur) {
        const [winner, loser] = e.supply > cur.supply ? [e, cur] : [cur, e]
        console.log(
          `Duplicate wrapper for ${e.symbol} (${e.underlying}): keeping ${winner.wrapper} ` +
            `(supply ${winner.supply}), dropping ${loser.wrapper} (supply ${loser.supply}).`,
        )
      }
      byUnderlying.set(e.underlying, e)
    } else {
      console.log(
        `Duplicate wrapper for ${e.symbol} (${e.underlying}): keeping ${cur.wrapper} ` +
          `(supply ${cur.supply}), dropping ${e.wrapper} (supply ${e.supply}).`,
      )
    }
  }
  const deduped = [...byUnderlying.values()]
  deduped.sort((a, b) => a.symbol.toLowerCase().localeCompare(b.symbol.toLowerCase()))

  // Never emit a partial registry: a missing wrapper would silently disappear
  // from the app. Abort so the failure is investigated and the run retried.
  if (skipped.length > 0) {
    throw new Error(
      `Aborting: ${skipped.length} wrapper(s) could not be read after retries:\n` +
        skipped.map((s) => `  ${s}`).join('\n'),
    )
  }
  console.log(`${config.label}: ${deduped.length} entries.`)
  return deduped
}

function renderEntries(entries: readonly Omit<Entry, 'supply'>[]): string {
  return entries
    .map(
      (e) =>
        `    {\n` +
        `      wrapper: '${e.wrapper}',\n` +
        `      underlying: '${e.underlying}',\n` +
        `      symbol: ${JSON.stringify(e.symbol)},\n` +
        `      name: ${JSON.stringify(e.name)},\n` +
        `      decimals: ${e.decimals},\n` +
        `    },`,
    )
    .join('\n')
}

async function main() {
  const flag = process.argv.indexOf('--chains')
  const wanted =
    flag === -1
      ? new Set(CHAINS.map((c) => c.chainId))
      : new Set((process.argv[flag + 1] ?? '').split(',').map(Number))
  const sections: string[] = []
  for (const config of CHAINS) {
    const entries = wanted.has(config.chainId)
      ? await generateChain(config)
      : (XSTOCK_WRAPPERS[config.chainId] ?? [])
    if (entries.length === 0) continue
    sections.push(`  // ${config.label}\n  ${config.chainId}: [\n${renderEntries(entries)}\n  ],`)
  }

  const file = `/**
 * Generated registry of Backed xStock ERC4626 wrappers on Ethereum mainnet and Ink.
 *
 * DO NOT EDIT BY HAND. Regenerate with \`pnpm --filter panoptic-v2-sdk gen:xstock-wrappers\`
 * (scripts/gen-xstock-wrappers.ts), which scans the WrappedBackedTokenFactory
 * \`NewToken\` events and reads each wrapper's ERC4626 \`asset()\` as the underlying.
 *
 * @module cow/xstockWrappers.generated
 */

import type { XstockWrapperRegistry } from './xstockWrappers'

export const XSTOCK_WRAPPERS: XstockWrapperRegistry = {
${sections.join('\n')}
}
`

  const outPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'src',
    'cow',
    'xstockWrappers.generated.ts',
  )
  writeFileSync(outPath, file)
  console.log(`Wrote ${outPath}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
