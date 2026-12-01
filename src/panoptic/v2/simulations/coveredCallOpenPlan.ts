/**
 * Open an upfront covered call from a deposit of the asset alone.
 *
 * The call is sized to fit the deposit, its funding swap is solved offline against
 * the Uniswap pool's liquidity, and one simulation verifies the result.
 *
 * @module v2/simulations/coveredCallOpenPlan
 */

import {
  type Address,
  type Hex,
  type PublicClient,
  encodeFunctionData,
  erc20Abi,
  getAddress,
} from 'viem'

import { UniswapV3PoolAbi } from '../../../abis/UniswapV3Pool'
import { collateralTrackerV2Abi } from '../../../generated'
import { getChainDeployment } from '../../../hypoVault/chainDeployments'
import {
  type LiquidityProfile,
  findMinimumSwapInput,
  quoteExactInputSwap,
} from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import { stateViewAbi } from '../abis/stateView'
import type { PanopticError } from '../errors'
import { PanopticValidationError } from '../errors'
import { sqrtPriceX96ToTick, tickLimits, tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPoolLiquidities } from '../reads/liquidity'
import { getPool, getRiskParameters } from '../reads/pool'
import { buildUpfrontCoveredCallTokenId, getMaxCoveredCallSize } from '../tokenId/coveredCall'
import type { BlockMeta, MintBufferRatio, TokenFlow } from '../types'
import { MAX_TICK } from '../utils/constants'
import { convertToTokenIndex } from '../utils/priceConvert'
import { buildUniqueCredit } from '../writes/loanUtils'
import { type DispatchIntent, buildCreditWrappedDispatch } from './creditWrap'
import { revertedWith } from './revertReason'
import { simulateDispatch } from './simulateDispatch'
import { getNotEnoughTokensError, PoolLiquidityShortfallError } from './tokenShortfallRecovery'

const BPS = 10_000n
/** Collateral kept above the buffered requirement for rounding and interest accrued before the mint lands. */
const SOLVENCY_MARGIN_BPS = 15n
/** The least a call's opening is assumed to cost, as a share of its size. */
const MINIMUM_COST_BPS = 50n

/**
 * Ticks the price may rise between the plan and the mint, by default. A range needs more
 * quote at a higher price, so a prefixed swap buys this much extra; it stays in the account
 * as collateral.
 */
const PRICE_CUSHION_TICKS = 2n
/** Raw units covering Uniswap's rounded-up mint and the tracker's share conversions. */
const SETTLEMENT_ROUNDING = 8n

export type CoveredCallFunding = 'swap-at-mint' | 'prefixed-swap'

export type CoveredCallOpenUnavailableReason =
  | 'out-of-range'
  | 'too-small'
  | 'insolvent'
  | 'pool-cannot-fund'
  | 'simulation-failed'

export interface CoveredCallOpenUnavailable {
  available: false
  reason: CoveredCallOpenUnavailableReason
  detail: string
  error?: PanopticError
}

/** What the planner knows about the market, read once at one block. */
export interface CoveredCallOpenMarket {
  poolId: bigint
  tickSpacing: bigint
  currentTick: bigint
  /** The Uniswap pool's exact price; a tick-derived price mis-sizes a prefixed swap. */
  sqrtPriceX96: bigint
  isV4: boolean
  /**
   * Fee a swap selling the asset pays, in hundredths of a basis point: on a V4 pool, the LP fee
   * in slot0 and the protocol fee for that direction, which V4 charges on top of it.
   */
  feePips: bigint
  /** Quote tokens the PanopticPool can front for the call's range. */
  idleQuote: bigint
  profile: LiquidityProfile
  mintBuffer: MintBufferRatio
  /** Commission on a leg's notional, in basis points. */
  commissionBps: bigint
}

export interface CoveredCallOpenRequest {
  existingPositionIds: bigint[]
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  /** Asset the account holds for this call. */
  deposit: bigint
  slippageBps: bigint
  builderCode?: bigint
  /**
   * Asset the caller's own legs spend, in basis points of the call's size. The call is
   * sized to leave room for it.
   */
  reservedBps?: bigint
  /**
   * The largest call to write. A deposit that backs more than this leaves the rest in the
   * account as collateral, so a caller can fix the call's size and fund its costs on top.
   */
  maxPositionSize?: bigint
  /**
   * Ticks the price may rise between the plan and the mint without leaving the mint short of
   * the quote token (default 2). A wider cushion survives a longer wait before the dispatch
   * lands and leaves more quote in the account, as collateral.
   */
  priceCushionTicks?: bigint
  /** Rewrites the drafted dispatch before it is verified, to add the caller's own legs. */
  amendDispatch?: (dispatch: DispatchIntent, context: CoveredCallOpenAmendment) => DispatchIntent
}

/** The call a drafted dispatch opens, for a caller adding its own legs. */
export interface CoveredCallOpenAmendment {
  poolId: bigint
  tickSpacing: bigint
  currentTick: bigint
  assetIdx: 0n | 1n
  tokenId: bigint
  positionSize: bigint
}

/** What a failed verification showed the first draft was missing. */
export interface CoveredCallOpenCorrection {
  /** A V3 PanopticPool could not front the range, so the swap must precede the mint. */
  swapBeforeMint?: boolean
  /** Quote tokens the account was short of. */
  missingQuote?: bigint
}

export interface CoveredCallOpenDraft {
  available: true
  positionSize: bigint
  tokenId: bigint
  creditStrike: bigint
  upfrontQuote: bigint
  dispatch: DispatchIntent
  funding: CoveredCallFunding
  /** The asset sold ahead of the mint: the whole funding, or what swap-at-mint leaves uncovered. */
  swap: { amountIn: bigint; amountOut: bigint; tickAfter: bigint }
}

/** Uniswap's tick for a price: the greatest tick whose price does not exceed it. */
export function floorTick(sqrtPriceX96: bigint): bigint {
  let tick = sqrtPriceX96ToTick(sqrtPriceX96)
  while (tickToSqrtPriceX96(tick) > sqrtPriceX96) tick--
  // The highest tick has no next one to compare with.
  while (tick < MAX_TICK && tickToSqrtPriceX96(tick + 1n) <= sqrtPriceX96) tick++
  return tick
}

function divCeil(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

/**
 * Draft the dispatch that opens the largest covered call `request.deposit` can back.
 * Pure: every input comes from `market`, and the caller verifies the draft by simulation.
 */
export function draftCoveredCallOpen(
  market: CoveredCallOpenMarket,
  request: CoveredCallOpenRequest,
  correction: CoveredCallOpenCorrection = {},
): CoveredCallOpenDraft | CoveredCallOpenUnavailable {
  const { assetIdx, strike, width, deposit, slippageBps } = request
  const { tickSpacing, currentTick, poolId } = market
  const quoteIdx = assetIdx === 0n ? 1n : 0n
  const sellsToken0 = assetIdx === 0n
  const call = { asset: assetIdx, optionRatio: 1n, strike, width }
  const unitRange = getLegLiquidityRange(call, 1n, tickSpacing)
  if (currentTick < unitRange.lowerTick || currentTick >= unitRange.upperTick)
    return {
      available: false,
      reason: 'out-of-range',
      detail: `Tick ${currentTick} is outside the call's range [${unitRange.lowerTick}, ${unitRange.upperTick}).`,
    }
  const limits = tickLimits(currentTick, slippageBps)
  const missingQuote = correction.missingQuote ?? 0n

  const swap = (amountIn: bigint) =>
    quoteExactInputSwap({
      sqrtPriceX96: market.sqrtPriceX96,
      profile: market.profile,
      feePips: market.feePips,
      zeroForOne: sellsToken0,
      amountIn,
    })
  const upfrontAt = (positionSize: bigint, tick: bigint) => {
    try {
      return buildUpfrontCoveredCallTokenId({
        poolId,
        assetIdx,
        strike,
        width,
        tickSpacing,
        positionSize,
        currentTick: tick,
        heldTokenIds: request.existingPositionIds,
      })
    } catch (error) {
      if (error instanceof RangeError) return undefined
      throw error
    }
  }

  // Swap-at-mint buys the range and the credit but not the credit's commission.
  const uncovered = (upfrontQuote: bigint) =>
    divCeil(upfrontQuote * market.commissionBps, BPS) + SETTLEMENT_ROUNDING + missingQuote

  const cushionTicks =
    request.priceCushionTicks !== undefined && request.priceCushionTicks >= 0n
      ? request.priceCushionTicks
      : PRICE_CUSHION_TICKS
  const fund = (positionSize: bigint) => {
    const range = getLegLiquidityRange(call, positionSize, tickSpacing)
    const rangeAt = (sqrtPriceX96: bigint) => {
      const held = getAmountsForLiquidity(
        sqrtPriceX96,
        range.sqrtLower,
        range.sqrtUpper,
        range.liquidity,
      )
      return sellsToken0
        ? { asset: held.amount0, quote: held.amount1 }
        : { asset: held.amount1, quote: held.amount0 }
    }
    const atSpot = rangeAt(market.sqrtPriceX96)
    // The quote-per-asset price rises with the tick when the asset is token0.
    const cushionedQuote = (sqrtPriceX96: bigint) =>
      rangeAt(
        (sqrtPriceX96 * tickToSqrtPriceX96(sellsToken0 ? cushionTicks : -cushionTicks)) >> 96n,
      ).quote
    const prefixed =
      !market.isV4 && (correction.swapBeforeMint === true || market.idleQuote <= atSpot.quote)

    // The mint charges the range's quote, the credit and the credit's commission; a
    // prefixed swap must deliver all three at the price it leaves behind, plus the cushion.
    const mintTick = (sqrtPriceX96After: bigint) =>
      prefixed ? floorTick(sqrtPriceX96After) : currentTick
    const quoteNeeded = (sqrtPriceX96After: bigint) => {
      const upfront = upfrontAt(positionSize, mintTick(sqrtPriceX96After))
      if (upfront === undefined) return undefined
      const rangeQuote = prefixed ? cushionedQuote(sqrtPriceX96After) : atSpot.quote
      return rangeQuote + upfront.upfrontQuote + uncovered(upfront.upfrontQuote)
    }
    // An input the pool cannot absorb is accepted here and rejected below, which keeps
    // the search monotonic.
    const funded = (amountIn: bigint) => {
      const quote = swap(amountIn)
      const needed = quoteNeeded(quote.sqrtPriceX96After)
      return quote.amountInRemaining > 0n || needed === undefined || quote.amountOut >= needed
    }
    const amountIn = findMinimumSwapInput(2n * positionSize, funded)
    if (amountIn === undefined) return undefined
    const quote = swap(amountIn)
    const tickAfter = floorTick(quote.sqrtPriceX96After)
    const upfront = upfrontAt(positionSize, mintTick(quote.sqrtPriceX96After))
    if (
      upfront === undefined ||
      quote.amountInRemaining > 0n ||
      tickAfter < limits.low ||
      tickAfter > limits.high
    )
      return undefined
    const minted = prefixed ? rangeAt(quote.sqrtPriceX96After) : atSpot
    const freed = positionSize - minted.asset
    // The credit and the unspent cushion remain collateral, so neither is a cost.
    const cushion = prefixed ? cushionedQuote(quote.sqrtPriceX96After) - minted.quote : 0n
    const kept = convertToTokenIndex(
      upfront.upfrontQuote + cushion,
      quoteIdx,
      assetIdx,
      market.sqrtPriceX96,
    )
    const cost = amountIn + divCeil(amountIn * market.commissionBps, BPS) - freed - kept
    return { prefixed, amountIn, quote, tickAfter, upfront, cost: cost > 0n ? cost : 0n }
  }

  const sizeFor = (costBps: bigint) =>
    getMaxCoveredCallSize(deposit, { costBps, mintBuffer: market.mintBuffer })
  const feeBps = divCeil(market.feePips, 100n)
  const reservedBps = request.reservedBps ?? 0n
  // A capped call is judged at its cap from the first trial: the pool may fund that size
  // and not the larger one the deposit could back.
  const capped = (size: bigint) =>
    request.maxPositionSize !== undefined && request.maxPositionSize < size
      ? request.maxPositionSize
      : size
  const trialSize = capped(sizeFor(feeBps + SOLVENCY_MARGIN_BPS + reservedBps))
  if (trialSize <= 0n)
    return { available: false, reason: 'too-small', detail: 'The deposit backs no call.' }
  const cannotFund: CoveredCallOpenUnavailable = {
    available: false,
    reason: 'pool-cannot-fund',
    detail: `The pool cannot swap enough of the asset within ${slippageBps} bps of the current price.`,
  }
  const trial = fund(trialSize)
  if (trial === undefined) return cannotFund
  const costBps = divCeil(trial.cost * BPS, trialSize) + SOLVENCY_MARGIN_BPS
  // The reserve is the caller's to spend, so it comes on top of the opening's own minimum.
  const positionSize = capped(
    sizeFor((costBps > MINIMUM_COST_BPS ? costBps : MINIMUM_COST_BPS) + reservedBps),
  )
  if (positionSize <= 0n)
    return { available: false, reason: 'too-small', detail: 'The deposit backs no call.' }
  const plan = fund(positionSize)
  if (plan === undefined) return cannotFund

  const { tokenId, creditStrike, upfrontQuote } = plan.upfront
  const finalPositionIdList = [...request.existingPositionIds, tokenId]
  const mint: DispatchIntent = {
    positionIdList: [tokenId],
    finalPositionIdList,
    positionSizes: [positionSize],
    // Descending limits turn swap-at-mint on.
    tickAndSpreadLimits: [
      plan.prefixed ? [limits.low, limits.high, 0n] : [limits.high, limits.low, 0n],
    ],
    usePremiaAsCollateral: false,
    builderCode: request.builderCode ?? 0n,
  }
  const prefixedInput = plan.prefixed
    ? plan.amountIn
    : findMinimumSwapInput(positionSize, (amountIn) => {
        const quote = swap(amountIn)
        return quote.amountInRemaining > 0n || quote.amountOut >= uncovered(upfrontQuote)
      })
  if (prefixedInput === undefined) return cannotFund
  const prefixedQuote = swap(prefixedInput)
  const credit = buildUniqueCredit(
    poolId,
    assetIdx,
    assetIdx,
    currentTick,
    tickSpacing,
    finalPositionIdList,
    prefixedInput,
  )
  const dispatch = buildCreditWrappedDispatch({
    dispatch: mint,
    creditTokenId: credit.tokenId,
    creditPositionSize: credit.adjustedSize,
    tickLimitLow: limits.low,
    tickLimitHigh: limits.high,
    direction: 'exact-in',
    placement: 'prepend',
  })
  return {
    available: true,
    positionSize,
    tokenId,
    creditStrike,
    upfrontQuote,
    dispatch:
      request.amendDispatch?.(dispatch, {
        poolId,
        tickSpacing,
        currentTick,
        assetIdx,
        tokenId,
        positionSize,
      }) ?? dispatch,
    funding: plan.prefixed ? 'prefixed-swap' : 'swap-at-mint',
    swap: {
      amountIn: prefixedInput,
      amountOut: prefixedQuote.amountOut,
      tickAfter: floorTick(prefixedQuote.sqrtPriceX96After),
    },
  }
}

/** The market a covered call opening is planned against, read at one block. */
export async function readCoveredCallOpenMarket(params: {
  client: PublicClient
  poolAddress: Address
  chainId: bigint
  queryAddress: Address
  assetIdx: 0n | 1n
  slippageBps: bigint
  builderCode?: bigint
  blockNumber?: bigint
}) {
  const { client, poolAddress, chainId, queryAddress } = params
  const blockNumber = params.blockNumber ?? (await client.getBlockNumber())
  const [pool, risk] = await Promise.all([
    getPool({ client, poolAddress, chainId, blockNumber }),
    getRiskParameters({ client, poolAddress, builderCode: params.builderCode, blockNumber }),
  ])
  const { isV4, fee } = pool.metadata
  const stateView = isV4 ? getChainDeployment(Number(chainId))?.infrastructure.stateView : undefined
  const [liquidities, slot0] = await Promise.all([
    getPoolLiquidities({
      client,
      poolAddress,
      queryAddress,
      startTick: pool.currentTick,
      // The tick limits stop any swap within `slippageBps` ticks of the current one.
      nTicks: params.slippageBps / pool.tickSpacing + 2n,
      blockNumber,
    }),
    // The pool's own price, not one derived from the tick, and on V4 the fees slot0 holds.
    isV4 && stateView !== undefined
      ? client
          .readContract({
            address: stateView,
            abi: stateViewAbi,
            functionName: 'getSlot0',
            args: [pool.metadata.underlyingPoolId as Hex],
            blockNumber,
          })
          .then(([price, , protocolFee, lpFee]) => ({
            sqrtPriceX96: price,
            feePips: getV4SwapFee(BigInt(protocolFee), BigInt(lpFee), params.assetIdx === 0n),
          }))
      : isV4
        ? { sqrtPriceX96: pool.sqrtPriceX96, feePips: fee }
        : client
            .readContract({
              address: getAddress(pool.metadata.underlyingPoolId),
              abi: UniswapV3PoolAbi,
              functionName: 'slot0',
              blockNumber,
            })
            // A V3 protocol fee is a share of the LP fee: the swapper pays the fee tier.
            .then(([price]) => ({ sqrtPriceX96: price, feePips: fee })),
  ])
  const { sqrtPriceX96, feePips } = slot0
  const quoteTracker = params.assetIdx === 0n ? pool.collateralTracker1 : pool.collateralTracker0
  const assetTracker = params.assetIdx === 0n ? pool.collateralTracker0 : pool.collateralTracker1
  // Each tracker starts with one virtual asset it can never pay out.
  const idleQuote = quoteTracker.totalAssets - quoteTracker.insideAMM - 1n
  const market: CoveredCallOpenMarket = {
    poolId: pool.poolId,
    tickSpacing: pool.tickSpacing,
    currentTick: pool.currentTick,
    sqrtPriceX96,
    isV4,
    feePips,
    idleQuote: idleQuote > 0n ? idleQuote : 0n,
    profile: { ticks: liquidities.ticks, liquidity: liquidities.liquidityNets },
    mintBuffer: risk.mintBuffer,
    commissionBps: risk.commissionRate,
  }
  return { market, assetTracker, quoteTracker, blockNumber }
}

/**
 * The fee a Uniswap V4 swap pays, in pips: the protocol fee for its direction (12 bits each in
 * `protocolFee`, zero-for-one in the low bits) on top of the LP fee, as `ProtocolFeeLibrary`
 * computes it.
 */
export function getV4SwapFee(protocolFee: bigint, lpFee: bigint, zeroForOne: boolean): bigint {
  const directional = zeroForOne ? protocolFee & 0xfffn : (protocolFee >> 12n) & 0xfffn
  return directional + lpFee - (directional * lpFee) / 1_000_000n
}

export interface PlanAssetOnlyCoveredCallOpenParams extends CoveredCallOpenRequest {
  client: PublicClient
  poolAddress: Address
  chainId: bigint
  account: Address
  /** Defaults to the chain's deployed PanopticQuery. */
  queryAddress?: Address
  blockNumber?: bigint
  /**
   * Asset the account has yet to deposit. The plan is verified as if the deposit, and the
   * approval for it when `approves` is set, had landed first; `deposit` already counts it.
   */
  pendingDeposit?: { assets: bigint; approves?: boolean; isNative?: boolean }
}

export type AssetOnlyCoveredCallOpenPlan =
  | (CoveredCallOpenDraft & {
      expected: { assetSpent: bigint; assetLeft: bigint; tokenFlow: TokenFlow }
      /** Simulations spent verifying the plan: one, or two after a correction. */
      simulations: 1 | 2
      gasEstimate: bigint
      /** Gas the pending approval and deposit use, in the order they are sent. */
      pendingDepositGas?: bigint[]
      _meta: BlockMeta
    })
  | CoveredCallOpenUnavailable

/**
 * Plan the single dispatch that opens an in-range upfront covered call backed by
 * `deposit` of the asset and nothing else.
 *
 * A V4 pool, or a V3 pool whose idle quote covers the call's range, funds the call
 * through swap-at-mint. Any other V3 pool sells the asset first, sized so the mint
 * leaves no quote behind.
 */
export async function planAssetOnlyCoveredCallOpen(
  params: PlanAssetOnlyCoveredCallOpenParams,
): Promise<AssetOnlyCoveredCallOpenPlan> {
  const { client, poolAddress, chainId, account } = params
  const queryAddress =
    params.queryAddress ?? getChainDeployment(Number(chainId))?.panoptic.v2.panopticQuery
  if (queryAddress === undefined)
    throw new PanopticValidationError(`No PanopticQuery deployment for chain ${chainId}`)
  const { market, assetTracker, quoteTracker, blockNumber } = await readCoveredCallOpenMarket({
    ...params,
    queryAddress,
  })

  const pending = params.pendingDeposit
  const precedingCalls =
    pending === undefined || pending.assets <= 0n
      ? undefined
      : [
          ...(pending.approves
            ? [
                {
                  to: assetTracker.token,
                  data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: 'approve',
                    args: [assetTracker.address, pending.assets],
                  }),
                },
              ]
            : []),
          {
            to: assetTracker.address,
            data: encodeFunctionData({
              abi: collateralTrackerV2Abi,
              functionName: 'deposit',
              args: [pending.assets, account],
            }),
            value: pending.isNative ? pending.assets : undefined,
          },
        ]
  const verify = (draft: CoveredCallOpenDraft) =>
    simulateDispatch({
      client,
      poolAddress,
      account,
      existingPositionIdList: params.existingPositionIds,
      ...draft.dispatch,
      blockNumber,
      precedingCalls,
    })
  const settle = (
    draft: CoveredCallOpenDraft,
    tokenFlow: TokenFlow,
    simulations: 1 | 2,
    {
      gasEstimate,
      precedingGasUsed,
      _meta,
    }: { gasEstimate: bigint; precedingGasUsed?: bigint[]; _meta: BlockMeta },
  ): AssetOnlyCoveredCallOpenPlan => ({
    ...draft,
    expected: {
      assetSpent: -(params.assetIdx === 0n ? tokenFlow.delta0 : tokenFlow.delta1),
      assetLeft: params.assetIdx === 0n ? tokenFlow.balanceAfter0 : tokenFlow.balanceAfter1,
      tokenFlow,
    },
    simulations,
    gasEstimate,
    ...(precedingGasUsed ? { pendingDepositGas: precedingGasUsed } : {}),
    _meta,
  })
  /** The quote the dispatch was short of, or null for any other failure. */
  const quoteShortfall = (error: PanopticError) => {
    const shortfall = getNotEnoughTokensError(error, poolAddress)
    const token = shortfall?.tokenAddress.toLowerCase()
    return shortfall !== null &&
      shortfall.deficit > 0n &&
      (token === quoteTracker.token.toLowerCase() || token === quoteTracker.address.toLowerCase())
      ? shortfall
      : null
  }
  const failed = (error: PanopticError): CoveredCallOpenUnavailable =>
    revertedWith(error, 'AccountInsolvent')
      ? {
          available: false,
          reason: 'insolvent',
          detail: 'The deposit does not cover the call at the current price.',
          error,
        }
      : quoteShortfall(error) !== null
        ? {
            available: false,
            reason: 'pool-cannot-fund',
            detail: 'The funding swap still left the mint short of the quote token.',
            error,
          }
        : { available: false, reason: 'simulation-failed', detail: error.message, error }

  const draft = draftCoveredCallOpen(market, params)
  if (!draft.available) return draft
  const first = await verify(draft)
  if (first.success && first.tokenFlow !== undefined)
    return settle(draft, first.tokenFlow, 1, first)
  if (first.success)
    return {
      available: false,
      reason: 'simulation-failed',
      detail: 'The simulation returned no token flow.',
    }

  const shortfall = quoteShortfall(first.error)
  if (shortfall === null) return failed(first.error)
  const frontsRange = shortfall instanceof PoolLiquidityShortfallError
  // A tracker reports the account's balance after the mint's credit has diluted its
  // shares, while it compares them undiluted: scale the balance back before trusting it.
  const trackerAssets = quoteTracker.totalAssets + draft.swap.amountOut
  const heldQuote = frontsRange
    ? shortfall.assetBalance
    : (shortfall.assetBalance * (trackerAssets + draft.upfrontQuote)) / trackerAssets
  const missingQuote = shortfall.assetsRequested - heldQuote
  const corrected = draftCoveredCallOpen(
    market,
    params,
    frontsRange && draft.funding === 'swap-at-mint'
      ? { swapBeforeMint: true }
      : { missingQuote: (missingQuote > 0n ? missingQuote : 0n) + SETTLEMENT_ROUNDING },
  )
  if (!corrected.available) return corrected
  const second = await verify(corrected)
  if (second.success && second.tokenFlow !== undefined)
    return settle(corrected, second.tokenFlow, 2, second)
  return second.success
    ? {
        available: false,
        reason: 'simulation-failed',
        detail: 'The simulation returned no token flow.',
      }
    : failed(second.error)
}
