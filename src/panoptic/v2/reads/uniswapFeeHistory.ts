/**
 * Historical Uniswap fee reads for the Panoptic v2 SDK.
 *
 * Standalone function for fetching Uniswap fee accrual across historical blocks.
 * Works with any Uniswap V3/V4 pool — no Panoptic pool required.
 *
 * Also used internally by getStreamiaHistory for the Uniswap fee component.
 *
 * @module v2/reads/uniswapFeeHistory
 */

import type { Address, PublicClient } from 'viem'

import { stateViewAbi } from '../abis/stateView'
import { uniswapV3PoolAbi } from '../abis/uniswapV3Pool'
import { getBlockMeta } from '../clients/blockMeta'
import { InvalidHistoryRangeError } from '../errors/sdk'
import type { BlockMeta } from '../types'
import type { PoolVersionConfig } from '../types/poolConfig'
import type { StreamiaLeg } from '../types/streamia'
import { feesFromFeeGrowthDelta } from './uniswapLpPosition'

// ── Types ──────────────────────────────────────────────────────────────

/** A single snapshot of Uniswap fee data at a particular block. */
export interface UniswapFeeSnapshot {
  /** Resolved block number for this snapshot. */
  blockNumber: bigint
  /** Timestamp of the resolved block in Unix seconds. */
  blockTimestamp: bigint
  /** Pool tick used for principal valuation at this block. */
  currentTick: number
  /** Exact pool sqrt price (Q96) used for principal valuation at this block. */
  sqrtPriceX96: bigint
  /** Uniswap fee delta from the first block in the series */
  fees: { token0: bigint; token1: bigint }
}

/** Result from getUniswapFeeHistory. */
export interface UniswapFeeHistoryResult {
  /** Snapshots in the same order as input blockNumbers */
  snapshots: UniswapFeeSnapshot[]
  /** Block metadata for the latest block used */
  _meta: BlockMeta
}

/** Parameters for getUniswapFeeHistory. */
export interface GetUniswapFeeHistoryParams {
  /** viem PublicClient */
  client: PublicClient
  /** Block numbers to query; undefined entries resolve to latest */
  blockNumbers: (bigint | undefined)[]
  /** Decoded legs with pre-computed liquidity */
  legs: StreamiaLeg[]
  /** Pool version config (carries pool address / StateView + poolId) */
  poolConfig: PoolVersionConfig
  /** Pre-fetched block metadata (skips an extra eth_getBlockByNumber if provided) */
  _meta?: BlockMeta
}

// ── Public function ────────────────────────────────────────────────────

/**
 * Get historical Uniswap fee accrual for a set of liquidity legs across multiple blocks.
 *
 * Works with any Uniswap V3/V4 pool — no Panoptic pool required.
 * Returns fee deltas relative to the first block in the series.
 *
 * @param params - The parameters
 * @returns Fee snapshots at each block
 */
export async function getUniswapFeeHistory(
  params: GetUniswapFeeHistoryParams,
): Promise<UniswapFeeHistoryResult> {
  const { client, blockNumbers, legs, poolConfig } = params

  // Validate legs
  for (const leg of legs) {
    if (leg.lowerTick >= leg.upperTick) {
      throw new InvalidHistoryRangeError(
        `Leg lowerTick (${leg.lowerTick}) must be < upperTick (${leg.upperTick})`,
      )
    }
    if (leg.liquidity <= 0n) {
      throw new InvalidHistoryRangeError(`Leg liquidity must be > 0, got ${leg.liquidity}`)
    }
  }

  if (blockNumbers.length === 0 || legs.length === 0) {
    const _meta = params._meta ?? (await getBlockMeta({ client }))
    return { snapshots: [], _meta }
  }

  const [blockData, blockMetadata, _meta] = await Promise.all([
    fetchUniswapFeeData(client, blockNumbers, legs, poolConfig),
    Promise.all(blockNumbers.map((blockNumber) => getBlockMeta({ client, blockNumber }))),
    params._meta ? Promise.resolve(params._meta) : getBlockMeta({ client }),
  ])

  let initialFees0: bigint | null = null
  let initialFees1: bigint | null = null

  const snapshots: UniswapFeeSnapshot[] = blockData.map((bd, i) => {
    const { total0, total1 } = computeUniswapFeesForBlock(bd, legs)

    if (initialFees0 === null) {
      initialFees0 = total0
      initialFees1 = total1
    }

    return {
      blockNumber: blockMetadata[i].blockNumber,
      blockTimestamp: blockMetadata[i].blockTimestamp,
      currentTick: bd.currentTick,
      sqrtPriceX96: bd.sqrtPriceX96,
      fees: {
        token0: total0 - initialFees0,
        token1: total1 - (initialFees1 as bigint),
      },
    }
  })

  return { snapshots, _meta }
}

/** Liquidity a position holds from `blockNumber` until the next entry. */
export interface LiquidityScheduleEntry {
  blockNumber: bigint
  liquidity: bigint
}

/** Parameters for getUniswapLpFeeHistory. */
export interface GetUniswapLpFeeHistoryParams {
  client: PublicClient
  poolConfig: PoolVersionConfig
  tickLower: number
  tickUpper: number
  /** Held liquidity after each change, ascending by block; the first entry opens the position. */
  schedule: readonly LiquidityScheduleEntry[]
  /** Blocks to snapshot, ascending. */
  blockNumbers: readonly bigint[]
}

/**
 * Fees one range position earned while its liquidity changed over time. Each held span
 * contributes its liquidity times the range's fee growth over the part of the span before the
 * snapshot, so fees are cumulative from the schedule's first entry (zero before it). State is read
 * at the end of each change block, so fees earned inside that block are attributed to the
 * liquidity held after it. A span that empties the position ends one block early: emptying can
 * clear the range's ticks, and with them the fee-growth state the span is measured against.
 */
export async function getUniswapLpFeeHistory(
  params: GetUniswapLpFeeHistoryParams,
): Promise<UniswapFeeHistoryResult> {
  const { client, poolConfig, tickLower, tickUpper, blockNumbers } = params
  if (tickLower >= tickUpper) {
    throw new InvalidHistoryRangeError(
      `tickLower (${tickLower}) must be < tickUpper (${tickUpper})`,
    )
  }
  const spans = toLiquiditySpans(params.schedule)
  const lastSample = blockNumbers.at(-1)
  const reads = [
    ...new Set(
      [...spans.flatMap((span) => [span.start, span.end ?? span.start]), ...blockNumbers]
        .filter((block) => lastSample === undefined || block <= lastSample)
        .map(String),
    ),
  ].map(BigInt)
  const [blockData, blockMetadata, _meta] = await Promise.all([
    fetchUniswapFeeData(
      client,
      reads,
      [{ lowerTick: tickLower, upperTick: tickUpper, liquidity: 1n }],
      poolConfig,
    ),
    Promise.all(blockNumbers.map((blockNumber) => getBlockMeta({ client, blockNumber }))),
    getBlockMeta({ client }),
  ])
  const growthAt = new Map(
    reads.map((block, i) => {
      const growth = feeGrowthInsideX128(blockData[i], tickLower, tickUpper)
      if (growth == null) throw new InvalidHistoryRangeError('Range ticks were not read')
      return [block, { data: blockData[i], growth }] as const
    }),
  )
  const read = (block: bigint) => {
    const found = growthAt.get(block)
    if (found == null) throw new InvalidHistoryRangeError(`Block ${block} was not read`)
    return found
  }

  const snapshots = blockNumbers.map((block, i): UniswapFeeSnapshot => {
    let token0 = 0n
    let token1 = 0n
    for (const span of spans) {
      if (span.start >= block) break
      const end = span.end === undefined || span.end > block ? block : span.end
      const from = read(span.start).growth
      const to = read(end).growth
      token0 += feesFromFeeGrowthDelta(
        to.feeGrowthInside0X128,
        from.feeGrowthInside0X128,
        span.liquidity,
      )
      token1 += feesFromFeeGrowthDelta(
        to.feeGrowthInside1X128,
        from.feeGrowthInside1X128,
        span.liquidity,
      )
    }
    const { data } = read(block)
    return {
      blockNumber: blockMetadata[i].blockNumber,
      blockTimestamp: blockMetadata[i].blockTimestamp,
      currentTick: data.currentTick,
      sqrtPriceX96: data.sqrtPriceX96,
      fees: { token0, token1 },
    }
  })
  return { snapshots, _meta }
}

/**
 * Non-empty held spans; several changes in one block collapse to the last one, except that a
 * block which empties the position at any point still ends the span before it a block early.
 */
function toLiquiditySpans(schedule: readonly LiquidityScheduleEntry[]) {
  const byBlock = new Map<bigint, { liquidity: bigint; emptied: boolean }>()
  for (const entry of schedule) {
    const emptied = byBlock.get(entry.blockNumber)?.emptied === true || entry.liquidity <= 0n
    byBlock.set(entry.blockNumber, { liquidity: entry.liquidity, emptied })
  }
  const entries = [...byBlock].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.flatMap(([start, { liquidity }], i) => {
    if (liquidity <= 0n) return []
    const next = entries[i + 1]
    const end = next === undefined ? undefined : next[1].emptied ? next[0] - 1n : next[0]
    return [{ start, end, liquidity }]
  })
}

// ── Internals (also used by streamiaHistory) ─────────────────────────

/** Raw Uniswap data fetched for a single block. */
export interface UniswapBlockData {
  currentTick: number
  sqrtPriceX96: bigint
  feeGrowthGlobal0: bigint
  feeGrowthGlobal1: bigint
  /** Map from tick number → { feeGrowthOutside0, feeGrowthOutside1 } */
  tickData: Map<
    number,
    { feeGrowthOutside0: bigint; feeGrowthOutside1: bigint; liquidityGross?: bigint }
  >
}

/**
 * Fetch Uniswap pool data for all blocks in parallel.
 * Globals (slot0, feeGrowthGlobal) are fetched ONCE per block, not per-leg.
 * Tick data is fetched for each unique tick across all legs.
 */
export async function fetchUniswapFeeData(
  client: PublicClient,
  blockNumbers: (bigint | undefined)[],
  legs: StreamiaLeg[],
  poolConfig: PoolVersionConfig,
): Promise<UniswapBlockData[]> {
  const uniqueTickSet = new Set<number>()
  for (const leg of legs) {
    uniqueTickSet.add(leg.lowerTick)
    uniqueTickSet.add(leg.upperTick)
  }
  const uniqueTicks = [...uniqueTickSet].sort((a, b) => a - b)

  const blockPromises = blockNumbers.map((bn) =>
    fetchUniswapBlockSnapshot(client, bn, uniqueTicks, poolConfig),
  )

  return Promise.all(blockPromises)
}

/**
 * Compute total Uniswap fees for all legs at a single block, using the
 * standard Uniswap V3 fee accumulation formula.
 */
export function computeUniswapFeesForBlock(
  blockData: UniswapBlockData,
  legs: StreamiaLeg[],
): { total0: bigint; total1: bigint } {
  let total0 = 0n
  let total1 = 0n

  for (const leg of legs) {
    const lower = blockData.tickData.get(leg.lowerTick)
    const upper = blockData.tickData.get(leg.upperTick)
    if (!lower || !upper) continue

    const { feeGrowthGlobal0, feeGrowthGlobal1, currentTick } = blockData

    const feesBelow0 =
      currentTick >= leg.lowerTick
        ? lower.feeGrowthOutside0
        : feeGrowthGlobal0 - lower.feeGrowthOutside0
    const feesBelow1 =
      currentTick >= leg.lowerTick
        ? lower.feeGrowthOutside1
        : feeGrowthGlobal1 - lower.feeGrowthOutside1

    const feesAbove0 =
      currentTick < leg.upperTick
        ? upper.feeGrowthOutside0
        : feeGrowthGlobal0 - upper.feeGrowthOutside0
    const feesAbove1 =
      currentTick < leg.upperTick
        ? upper.feeGrowthOutside1
        : feeGrowthGlobal1 - upper.feeGrowthOutside1

    const fees0 = ((feeGrowthGlobal0 - feesBelow0 - feesAbove0) * leg.liquidity) / (1n << 128n)
    const fees1 = ((feeGrowthGlobal1 - feesBelow1 - feesAbove1) * leg.liquidity) / (1n << 128n)

    const direction = leg.isLong === true ? -1n : 1n
    total0 += direction * fees0
    total1 += direction * fees1
  }

  return { total0, total1 }
}

const MAX_UINT256 = 2n ** 256n - 1n

/**
 * Fee growth per unit of liquidity inside `[lowerTick, upperTick)` at one block,
 * wrapped to uint256 as the pool computes it. Diff two snapshots with
 * `feesFromFeeGrowthDelta` to get the fees a constant liquidity earned between them.
 */
export function feeGrowthInsideX128(
  blockData: UniswapBlockData,
  lowerTick: number,
  upperTick: number,
): { feeGrowthInside0X128: bigint; feeGrowthInside1X128: bigint } | null {
  const lower = blockData.tickData.get(lowerTick)
  const upper = blockData.tickData.get(upperTick)
  if (!lower || !upper) return null
  const { currentTick } = blockData
  const inside = (global: bigint, lowerOutside: bigint, upperOutside: bigint) => {
    const below = currentTick >= lowerTick ? lowerOutside : global - lowerOutside
    const above = currentTick < upperTick ? upperOutside : global - upperOutside
    return (global - below - above) & MAX_UINT256
  }
  return {
    feeGrowthInside0X128: inside(
      blockData.feeGrowthGlobal0,
      lower.feeGrowthOutside0,
      upper.feeGrowthOutside0,
    ),
    feeGrowthInside1X128: inside(
      blockData.feeGrowthGlobal1,
      lower.feeGrowthOutside1,
      upper.feeGrowthOutside1,
    ),
  }
}

// ── Block snapshot fetchers ──────────────────────────────────────────

/** Blocks before the chain's Multicall3 deployment need viem's deployless multicall. */
function predatesMulticall3(client: PublicClient, blockNumber: bigint | undefined): boolean {
  const deployedAt = client.chain?.contracts?.multicall3?.blockCreated
  return blockNumber != null && deployedAt != null && blockNumber < BigInt(deployedAt)
}

async function fetchUniswapBlockSnapshot(
  client: PublicClient,
  blockNumber: bigint | undefined,
  uniqueTicks: number[],
  poolConfig: PoolVersionConfig,
): Promise<UniswapBlockData> {
  if (poolConfig.version === 'v3') {
    return fetchV3BlockSnapshot(client, poolConfig.poolAddress, blockNumber, uniqueTicks)
  } else {
    return fetchV4BlockSnapshot(
      client,
      poolConfig.stateViewAddress,
      poolConfig.poolId,
      blockNumber,
      uniqueTicks,
    )
  }
}

async function fetchV3BlockSnapshot(
  client: PublicClient,
  poolAddress: Address,
  blockNumber: bigint | undefined,
  uniqueTicks: number[],
): Promise<UniswapBlockData> {
  const contracts = [
    { address: poolAddress, abi: uniswapV3PoolAbi, functionName: 'slot0' as const },
    { address: poolAddress, abi: uniswapV3PoolAbi, functionName: 'feeGrowthGlobal0X128' as const },
    { address: poolAddress, abi: uniswapV3PoolAbi, functionName: 'feeGrowthGlobal1X128' as const },
    ...uniqueTicks.map((tick) => ({
      address: poolAddress,
      abi: uniswapV3PoolAbi,
      functionName: 'ticks' as const,
      args: [tick] as const,
    })),
  ]

  const results = await client.multicall({
    contracts,
    blockNumber,
    allowFailure: false,
    deployless: predatesMulticall3(client, blockNumber),
  })

  const slot0Result = results[0] as readonly [
    bigint,
    number,
    number,
    number,
    number,
    number,
    boolean,
  ]
  const feeGrowthGlobal0 = results[1] as bigint
  const feeGrowthGlobal1 = results[2] as bigint

  const tickData: UniswapBlockData['tickData'] = new Map()
  for (let i = 0; i < uniqueTicks.length; i++) {
    const tickResult = results[3 + i] as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      number,
      boolean,
    ]
    tickData.set(uniqueTicks[i], {
      liquidityGross: tickResult[0],
      feeGrowthOutside0: tickResult[2],
      feeGrowthOutside1: tickResult[3],
    })
  }

  return {
    currentTick: slot0Result[1],
    sqrtPriceX96: slot0Result[0],
    feeGrowthGlobal0,
    feeGrowthGlobal1,
    tickData,
  }
}

async function fetchV4BlockSnapshot(
  client: PublicClient,
  stateViewAddress: Address,
  poolId: `0x${string}`,
  blockNumber: bigint | undefined,
  uniqueTicks: number[],
): Promise<UniswapBlockData> {
  const contracts = [
    {
      address: stateViewAddress,
      abi: stateViewAbi,
      functionName: 'getSlot0' as const,
      args: [poolId] as const,
    },
    {
      address: stateViewAddress,
      abi: stateViewAbi,
      functionName: 'getFeeGrowthGlobals' as const,
      args: [poolId] as const,
    },
    ...uniqueTicks.map((tick) => ({
      address: stateViewAddress,
      abi: stateViewAbi,
      functionName: 'getTickInfo' as const,
      args: [poolId, tick] as const,
    })),
  ]

  const results = await client.multicall({
    contracts,
    blockNumber,
    allowFailure: false,
    deployless: predatesMulticall3(client, blockNumber),
  })

  const slot0Result = results[0] as readonly [bigint, number, number, number]
  const feeGrowthResult = results[1] as readonly [bigint, bigint]

  const tickData: UniswapBlockData['tickData'] = new Map()
  for (let i = 0; i < uniqueTicks.length; i++) {
    const tickResult = results[2 + i] as readonly [bigint, bigint, bigint, bigint]
    tickData.set(uniqueTicks[i], {
      liquidityGross: tickResult[0],
      feeGrowthOutside0: tickResult[2],
      feeGrowthOutside1: tickResult[3],
    })
  }

  return {
    currentTick: slot0Result[1],
    sqrtPriceX96: slot0Result[0],
    feeGrowthGlobal0: feeGrowthResult[0],
    feeGrowthGlobal1: feeGrowthResult[1],
    tickData,
  }
}
