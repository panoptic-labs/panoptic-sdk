/**
 * Additional utility functions using PanopticQuery contract.
 *
 * These functions provide enhanced analysis capabilities for portfolio management,
 * risk visualization, and TokenId optimization.
 *
 * @module v2/reads/queryUtils
 */

import type { Address, PublicClient } from 'viem'

import { panopticPoolV2Abi, riskEngineAbi } from '../../../generated'
import { panopticQueryAbi } from '../abis/panopticQuery'
import { getBlockMeta } from '../clients/blockMeta'
import { tickToSqrtPriceX96 } from '../formatters/tick'
import { LEG_BITS, LEG_MASKS, TOKEN_ID_BITS } from '../tokenId/constants'
import { countLegs } from '../tokenId/encoding'
import type { BlockMeta } from '../types'
import { NO_LOWER_LIQUIDATION_TICK, NO_UPPER_LIQUIDATION_TICK } from '../utils/constants'
import { convert0to1, convert1to0 } from '../utils/priceConvert'

/**
 * Portfolio value result (without streamia).
 */
export interface PortfolioValue {
  /** Value in token 0 */
  value0: bigint
  /** Value in token 1 */
  value1: bigint
  /** Tick at which value was calculated */
  atTick: bigint
  /** Block metadata */
  _meta: BlockMeta
}

/**
 * Parameters for getPortfolioValue.
 */
export interface GetPortfolioValueParams {
  /** viem PublicClient */
  client: PublicClient
  /** PanopticPool address */
  poolAddress: Address
  /** Account address */
  account: Address
  /** TokenIds of open positions */
  tokenIds: bigint[]
  /** Optional: Tick to calculate value at (defaults to current tick) */
  atTick?: bigint
  /** PanopticQuery address (required for this function) */
  queryAddress: Address
  /** Optional block number for historical queries */
  blockNumber?: bigint
  /** Optional pre-fetched block metadata (skips getBlockMeta RPC call) */
  _meta?: BlockMeta
}

/**
 * Get portfolio value (NAV) without streamia.
 *
 * This calculates the net asset value of the portfolio based on Uniswap liquidity
 * at a given tick, excluding accumulated streamia. Useful for PnL tracking separate
 * from liquidation value.
 *
 * ## Same-Block Guarantee
 * All data is fetched at a single block.
 *
 * @param params - The parameters
 * @returns Portfolio value with block metadata
 */
export async function getPortfolioValue(params: GetPortfolioValueParams): Promise<PortfolioValue> {
  const { client, poolAddress, account, tokenIds, atTick, queryAddress, blockNumber } = params

  const targetBlockNumber =
    blockNumber ?? params._meta?.blockNumber ?? (await client.getBlockNumber())

  // Skip getCurrentTick RPC call when atTick is provided
  const [currentTickResult, _meta] = await Promise.all([
    atTick != null
      ? Promise.resolve(atTick)
      : client
          .readContract({
            address: poolAddress,
            abi: panopticPoolV2Abi,
            functionName: 'getCurrentTick',
            blockNumber: targetBlockNumber,
          })
          .then((r) => BigInt(r)),
    params._meta ?? getBlockMeta({ client, blockNumber: targetBlockNumber }),
  ])

  const effectiveTick = currentTickResult

  const result = await client.readContract({
    address: queryAddress,
    abi: panopticQueryAbi,
    functionName: 'getPortfolioValue',
    args: [poolAddress, account, Number(effectiveTick), tokenIds],
    blockNumber: targetBlockNumber,
  })

  const [value0, value1] = result

  return {
    value0,
    value1,
    atTick: effectiveTick,
    _meta,
  }
}

/**
 * Collateral data point across tick range.
 */
export interface CollateralDataPoint {
  /** Tick value */
  tick: bigint
  /** Collateral balance at this tick */
  balance: bigint
  /** Required collateral at this tick */
  required: bigint
}

/**
 * Collateral analysis across tick range result.
 */
export interface CollateralAcrossTicks {
  /** Array of data points (301 points from liquidation range) */
  dataPoints: CollateralDataPoint[]
  /** Liquidation price below current (null if none) */
  liquidationPriceDown: bigint | null
  /** Liquidation price above current (null if none) */
  liquidationPriceUp: bigint | null
  /** Block metadata */
  _meta: BlockMeta
}

/**
 * Parameters for checkCollateralAcrossTicks.
 */
export interface CheckCollateralAcrossTicksParams {
  /** viem PublicClient */
  client: PublicClient
  /** PanopticPool address */
  poolAddress: Address
  /** Account address */
  account: Address
  /** TokenIds of open positions */
  tokenIds: bigint[]
  /** PanopticQuery address (required for this function) */
  queryAddress: Address
  /** Optional block number for historical queries */
  blockNumber?: bigint
  /** Optional pre-fetched block metadata (skips getBlockMeta RPC call) */
  _meta?: BlockMeta
}

/**
 * Check collateral balance vs requirement across a range of ticks.
 *
 * This function returns 301 data points spanning a range around the current price,
 * including liquidation prices. Perfect for charting liquidation risk in a UI.
 *
 * ## Same-Block Guarantee
 * All data is fetched at a single block.
 *
 * @param params - The parameters
 * @returns Collateral analysis across ticks with block metadata
 */
export async function checkCollateralAcrossTicks(
  params: CheckCollateralAcrossTicksParams,
): Promise<CollateralAcrossTicks> {
  const { client, poolAddress, account, tokenIds, queryAddress, blockNumber } = params

  const targetBlockNumber =
    blockNumber ?? params._meta?.blockNumber ?? (await client.getBlockNumber())

  const [result, _meta] = await Promise.all([
    client.readContract({
      address: queryAddress,
      abi: panopticQueryAbi,
      functionName: 'checkCollateralListOutput',
      args: [poolAddress, account, tokenIds],
      blockNumber: targetBlockNumber,
    }),
    params._meta ?? getBlockMeta({ client, blockNumber: targetBlockNumber }),
  ])

  const [balanceRequired, tickData, liquidationPrices] = result

  // Convert to data points
  const dataPoints: CollateralDataPoint[] = balanceRequired.map((point, index) => ({
    tick: BigInt(tickData[index]),
    balance: point[0],
    required: point[1],
  }))

  // Convert from number (abitype default for int24) to bigint (viem runtime type)
  const liqPriceDown = BigInt(liquidationPrices[0])
  const liqPriceUp = BigInt(liquidationPrices[1])

  return {
    dataPoints,
    liquidationPriceDown: liqPriceDown === NO_LOWER_LIQUIDATION_TICK ? null : liqPriceDown,
    liquidationPriceUp: liqPriceUp === NO_UPPER_LIQUIDATION_TICK ? null : liqPriceUp,
    _meta,
  }
}

/**
 * Parameters for optimizeTokenIdRiskPartners.
 */
export interface OptimizeTokenIdRiskPartnersParams {
  /** viem PublicClient */
  client: PublicClient
  /** PanopticPool address */
  poolAddress: Address
  /** TokenId to optimize */
  tokenId: bigint
  /** Optional: Tick to optimize at (defaults to current tick) */
  atTick?: bigint
  /** PanopticQuery address (required for this function) */
  queryAddress: Address
  /** Optional block number for historical queries */
  blockNumber?: bigint
  /** Optional pre-fetched block metadata (skips getBlockMeta RPC call) */
  _meta?: BlockMeta
  /**
   * Optional pool utilizations (0-10000 bps) to score candidates at. PanopticQuery's
   * `optimizeRiskPartners` scores at 0% utilization, where a vertical spread's max loss
   * can exceed its legs' cheap unpartnered requirements, so it ties and keeps the legs
   * unpartnered even though at real utilization the spread is far cheaper. When set,
   * candidates are scored client-side via `RiskEngine.getMargin` at these utilizations.
   */
  utilizations?: { utilization0: bigint; utilization1: bigint }
}

/** Synthetic size used to score candidates, matching PanopticQuery.getRequiredBase. */
const SCORING_POSITION_SIZE = 2n ** 64n - 1n

/**
 * Risk-partner layouts tried by PanopticQuery.optimizeRiskPartners, per leg count.
 * Each row gives the risk partner of legs 0..n-1. Row 0 is the unpartnered layout.
 */
const RISK_PARTNER_LAYOUTS: Readonly<Record<number, readonly (readonly number[])[]>> = {
  2: [
    [0, 1],
    [1, 0],
  ],
  3: [
    [0, 1, 2],
    [1, 0, 2],
    [2, 1, 0],
    [0, 2, 1],
  ],
  4: [
    [0, 1, 2, 3],
    [1, 0, 2, 3],
    [2, 1, 0, 3],
    [3, 1, 2, 0],
    [0, 2, 1, 3],
    [0, 3, 2, 1],
    [0, 1, 3, 2],
    [1, 0, 3, 2],
    [2, 3, 0, 1],
    [3, 2, 1, 0],
  ],
}

/**
 * Every risk-partner layout PanopticQuery would try for `tokenId`, unpartnered first.
 * Single-leg tokenIds return just themselves.
 */
export function riskPartnerCandidates(tokenId: bigint): bigint[] {
  const layouts = RISK_PARTNER_LAYOUTS[Number(countLegs(tokenId))]
  if (!layouts) return [tokenId]
  return layouts.map((partners) =>
    partners.reduce((id, partner, leg) => {
      const shift =
        TOKEN_ID_BITS.POOL_ID_SIZE +
        BigInt(leg) * TOKEN_ID_BITS.LEG_SIZE +
        LEG_BITS.RISK_PARTNER_BIT
      return (id & ~(LEG_MASKS.RISK_PARTNER << shift)) | (BigInt(partner) << shift)
    }, tokenId),
  )
}

/**
 * Pick the layout with the strictly lowest requirement at the given utilizations, scoring
 * each with `RiskEngine.getMargin` the way PanopticQuery.getRequiredBase does (synthetic
 * max size, no premia, cross-margined into the lower-priced token). Ties keep the earlier
 * layout, like the contract. Returns undefined when no candidate could be scored.
 */
async function optimizeRiskPartnersAtUtilization(params: {
  client: PublicClient
  poolAddress: Address
  tokenId: bigint
  atTick: bigint
  utilizations: { utilization0: bigint; utilization1: bigint }
  blockNumber: bigint
}): Promise<bigint | undefined> {
  const { client, poolAddress, tokenId, atTick, utilizations, blockNumber } = params
  const candidates = riskPartnerCandidates(tokenId)
  if (candidates.length < 2) return tokenId

  const [riskEngine, ct0, ct1] = await client.multicall({
    contracts: [
      { address: poolAddress, abi: panopticPoolV2Abi, functionName: 'riskEngine' },
      { address: poolAddress, abi: panopticPoolV2Abi, functionName: 'collateralToken0' },
      { address: poolAddress, abi: panopticPoolV2Abi, functionName: 'collateralToken1' },
    ],
    allowFailure: false,
    blockNumber,
  })

  const clampUtil = (util: bigint) => (util < 0n ? 0n : util > 10_000n ? 10_000n : util)
  const balance =
    SCORING_POSITION_SIZE |
    (clampUtil(utilizations.utilization0) << 128n) |
    (clampUtil(utilizations.utilization1) << 144n)

  const results = await client.multicall({
    contracts: candidates.map(
      (candidate) =>
        ({
          address: riskEngine,
          abi: riskEngineAbi,
          functionName: 'getMargin',
          args: [[balance], Number(atTick), SCORING_ACCOUNT, [candidate], 0n, 0n, ct0, ct1],
        }) as const,
    ),
    allowFailure: true,
    blockNumber,
  })

  const sqrtPriceX96 = tickToSqrtPriceX96(atTick)
  const inToken0 = sqrtPriceX96 < 1n << 96n
  let best: { tokenId: bigint; required: bigint } | undefined
  results.forEach((result, i) => {
    if (result.status !== 'success') return
    // LeftRight slots: right = balance, left = requirement.
    const required0 = BigInt(result.result[0]) >> 128n
    const required1 = BigInt(result.result[1]) >> 128n
    const required = inToken0
      ? required0 + convert1to0(required1, sqrtPriceX96)
      : convert0to1(required0, sqrtPriceX96) + required1
    if (best === undefined || required < best.required) {
      best = { tokenId: candidates[i], required }
    }
  })
  return best?.tokenId
}

/** Account used for candidate scoring, matching PanopticQuery.getRequiredBase. */
const SCORING_ACCOUNT = '0x000000000000000000000000000000000000dEaD' as const

/**
 * Optimize risk partner assignments for a TokenId.
 *
 * Tests all valid risk partner permutations and returns the TokenId with
 * the lowest collateral requirement. Useful when building positions to
 * maximize capital efficiency.
 *
 * ## Same-Block Guarantee
 * Optimization is performed at a single block.
 *
 * Note: Only works for tokenIds with 2+ legs. Single-leg positions return unchanged.
 *
 * @param params - The parameters
 * @returns Optimized TokenId
 */
export async function optimizeTokenIdRiskPartners(
  params: OptimizeTokenIdRiskPartnersParams,
): Promise<bigint> {
  const { client, poolAddress, tokenId, atTick, queryAddress, blockNumber, utilizations } = params

  const targetBlockNumber = blockNumber ?? (await client.getBlockNumber())

  // Get current tick if not provided
  let effectiveTick: bigint
  if (atTick !== undefined) {
    effectiveTick = atTick
  } else {
    const currentTickResult = await client.readContract({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      functionName: 'getCurrentTick',
      blockNumber: targetBlockNumber,
    })
    // Bridge type from panopticPoolV2Abi (number | bigint) to bigint
    effectiveTick = BigInt(currentTickResult)
  }

  if (utilizations !== undefined) {
    const scored = await optimizeRiskPartnersAtUtilization({
      client,
      poolAddress,
      tokenId,
      atTick: effectiveTick,
      utilizations,
      blockNumber: targetBlockNumber,
    })
    if (scored !== undefined) return scored
    // No candidate could be scored: fall back to the on-chain optimizer.
  }

  const optimizedTokenId = await client.readContract({
    address: queryAddress,
    abi: panopticQueryAbi,
    functionName: 'optimizeRiskPartners',
    args: [poolAddress, Number(effectiveTick), tokenId],
    blockNumber: targetBlockNumber,
  })

  return optimizedTokenId
}
