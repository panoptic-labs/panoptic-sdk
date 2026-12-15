/**
 * Open an upfront covered call that leaves the locked asset whole.
 *
 * The asset sold to fund the call is what the mint hands back, less the commission the
 * dispatch charges in the asset, so the account holds the amount it locked once the call
 * is open. The mint's own swap does the selling where the pool allows it, and the upfront
 * credit takes the swap's cost; otherwise a swap ahead of the mint does, and the account
 * pays that cost in the quote token.
 *
 * Two-sided funding (`funding: 'two-sided'`) runs no swap at all, for sizes the pool cannot swap:
 * the account brings the range's quote and the part of the lock the mint does not hand back,
 * so it holds the lock in the asset once the call is open, as with a swap.
 *
 * An account short of the quote token an opening with a swap takes can buy it in the same
 * dispatch, with asset it holds beyond the lock (`quotePurchase` on the draft).
 *
 * @module v2/simulations/lockedCoveredCallOpenPlan
 */

import {
  type Address,
  type PublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
} from 'viem'

import { collateralTrackerV2Abi } from '../../../generated'
import { getChainDeployment } from '../../../hypoVault/chainDeployments'
import { findMinimumSwapInput, quoteExactInputSwap } from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import { panopticQueryAbi } from '../abis/panopticQuery'
import type { PanopticError } from '../errors'
import { PanopticValidationError } from '../errors'
import { tickLimits, tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { buildUpfrontCoveredCallTokenId, getMaxCoveredCallSize } from '../tokenId/coveredCall'
import type { BlockMeta, TokenFlow } from '../types'
import { NO_LOWER_LIQUIDATION_TICK, NO_UPPER_LIQUIDATION_TICK } from '../utils/constants'
import { convertToTokenIndex } from '../utils/priceConvert'
import { buildUniqueCredit } from '../writes/loanUtils'
import {
  type CoveredCallFunding,
  type CoveredCallOpenAmendment,
  type CoveredCallOpenMarket,
  type CoveredCallOpenUnavailable,
  floorTick,
  readCoveredCallOpenMarket,
} from './coveredCallOpenPlan'
import { type DispatchIntent, buildCreditWrappedDispatch } from './creditWrap'
import { revertedWith } from './revertReason'
import { simulateDispatch } from './simulateDispatch'
import { getNotEnoughTokensError, PoolLiquidityShortfallError } from './tokenShortfallRecovery'

const BPS = 10_000n
/** Collateral kept above the buffered requirement when the call cannot be the whole lock. */
const SOLVENCY_MARGIN_BPS = 15n
/** Ticks the price may rise between the plan and the mint, by default. */
const PRICE_CUSHION_TICKS = 2n
/** Raw units covering Uniswap's rounded-up mint and the tracker's share conversions. */
const SETTLEMENT_ROUNDING = 8n
/** The credit a swap-at-mint opening funded by an asset top-up locks: the least the encoding allows. */
const MIN_TOP_UP_CREDIT = 1n
/**
 * Sizes tried between the buffered call and the whole lock when the whole lock is refused,
 * evenly spaced from the buffered call up. The plan is the largest that opens, not a search.
 */
const SIZE_STEPS = 4n
/** Ticks the PanopticQuery's liquidation-price search resolves to (its `TICK_PRECISION`). */
const LIQUIDATION_TICK_PRECISION = 1n

/**
 * How an opening funds the range's quote: the mint's own swap, a swap ahead of the mint, or
 * (`two-sided`) the account's own quote, with no swap.
 */
export type LockedCoveredCallFunding = CoveredCallFunding | 'two-sided'

/** The call a drafted dispatch opens, for a caller adding its own legs. */
export interface LockedCoveredCallAmendment extends CoveredCallOpenAmendment {
  /** The call's size valued in the quote token at the price it was drafted at. */
  quoteValue: bigint
  /**
   * What the opening costs before the caller's legs, in quote tokens: its swap cost and
   * commission, whether the account pays them or the upfront credit takes them.
   */
  spent: bigint
}

export interface LockedCoveredCallOpenRequest {
  existingPositionIds: bigint[]
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  /** Asset the account holds for this call; it holds the same amount once the call is open. */
  lockAmount: bigint
  slippageBps: bigint
  builderCode?: bigint
  /**
   * Ticks the price may rise between the plan and the mint without leaving the mint short of
   * the quote token (default 2). What the cushion buys stays in the account.
   */
  priceCushionTicks?: bigint
  /**
   * Quote tokens the account holds free for this opening. With `assetTopUp`, an opening with a
   * swap that takes more buys the rest with the asset, in a swap ahead of everything else.
   */
  quoteAvailable?: bigint
  /** Quote tokens the caller's own legs spend for the drafted call. */
  reservedQuote?: (call: LockedCoveredCallAmendment) => bigint
  /** Rewrites the drafted dispatch before it is verified, to add the caller's own legs. */
  amendDispatch?: (dispatch: DispatchIntent, call: LockedCoveredCallAmendment) => DispatchIntent
  /**
   * Asset the opening may spend beyond the lock (`assetTopUp` on the draft): the cost of a
   * mint's own swap whose range leaves too little surplus to pay it, instead of the call
   * falling back to a swap ahead of the mint, and the quote the account lacks
   * (`quoteAvailable`). `held` is asset the account already holds beyond the lock, used first;
   * `wallet` is the most it may deposit beyond the lock, with the deposit's approval and
   * native flags.
   */
  assetTopUp?: { held: bigint; wallet: bigint; approves?: boolean; isNative?: boolean }
}

/** Quote tokens an opening takes from the account, by what they pay for. */
export interface LockedCoveredCallQuoteCosts {
  /** What the swap delivers short of the mint's needs: its fee and its price impact. */
  swap: bigint
  /** Commission funded from the account's quote tokens. */
  commission: bigint
  /** Bought against a price rise before the mint; stays in the account as collateral. */
  cushion: bigint
  /**
   * Two-sided funding only: the range's quote and the upfront credit, paid from the account
   * instead of bought with the asset. The credit comes back with the call at its close.
   */
  range: bigint
  /** What the caller's own legs spend. */
  reserved: bigint
  /** Quote tokens the account must hold before the dispatch: the sum of the above. */
  required: bigint
}

export interface LockedCoveredCallOpenDraft {
  available: true
  positionSize: bigint
  /** The call's size valued in the quote token at the current price. */
  quoteValue: bigint
  /** Nominal opening commissions and swap costs in quote tokens, including caller-reserved fees. */
  openingCost: bigint
  tokenId: bigint
  creditStrike: bigint
  upfrontQuote: bigint
  dispatch: DispatchIntent
  funding: LockedCoveredCallFunding
  /**
   * Two-sided funding only: the asset the account must hold before the mint, so it holds the
   * lock once the call is open: the lock, less what the mint hands back (the call's size less
   * the range's share at a price lowered by the cushion), plus the asset commission.
   */
  assetRequired?: bigint
  /**
   * Asset the account brings beyond the lock, which the opening may spend: the quote purchase,
   * and with swap-at-mint the swap's cost the credit cannot take and a price fall before the
   * mint. What the opening does not spend stays in the account.
   */
  assetTopUp?: bigint
  /**
   * The quote the account lacks, bought with the asset by a swap ahead of everything else:
   * `amountOut` is what it buys after the price falls by the cushion, and counts toward
   * `quote.required`.
   */
  quotePurchase?: { amountIn: bigint; amountOut: bigint }
  /** The asset sold to fund the call, ahead of the mint or inside it; zero for two-sided. */
  swap: { amountIn: bigint; amountOut: bigint; tickAfter: bigint }
  /** Quote tokens the opening takes from the account. */
  quote: LockedCoveredCallQuoteCosts
  /**
   * Costs the upfront credit takes in place of the account, valued in the quote token: the
   * swap's fee and price impact and the call's commission, when the mint's own swap funds
   * the call. The position gets that much less back at its close.
   */
  absorbed: bigint
}

function divCeil(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

function cushionTicksOf(request: LockedCoveredCallOpenRequest) {
  return request.priceCushionTicks !== undefined && request.priceCushionTicks >= 0n
    ? request.priceCushionTicks
    : PRICE_CUSHION_TICKS
}

/** How often the mint is drafted again at the price a quote purchase leaves. */
const QUOTE_PURCHASE_PASSES = 3

/**
 * Draft the dispatch that opens a covered call of `positionSize` and leaves the account's
 * asset unchanged. Pure: every input comes from `market`, and the caller verifies the draft.
 *
 * The call is funded by the mint's own swap where the pool can front the range's quote and
 * the credit can take the swap's cost, and by a swap ahead of the mint otherwise; `funding`
 * forces one of the two, or two-sided funding with no swap. A draft with a swap that takes
 * more quote than `quoteAvailable` buys the rest with asset beyond the lock, where
 * `assetTopUp` leaves room for it.
 */
export function draftLockedCoveredCallOpen(
  market: CoveredCallOpenMarket,
  request: LockedCoveredCallOpenRequest,
  positionSize: bigint,
  funding?: LockedCoveredCallFunding,
): LockedCoveredCallOpenDraft | CoveredCallOpenUnavailable {
  const draft = draftHeldQuoteOpen(market, request, positionSize, funding)
  if (!draft.available || funding === 'two-sided') return draft
  return withQuotePurchase(market, request, positionSize, funding, draft) ?? draft
}

/**
 * `draft` with a swap ahead of everything else that buys, with asset beyond the lock, the
 * quote the account lacks. The swap moves the price, so the call is drafted again at the
 * price it leaves, and the purchase grows while that draft takes more. Undefined where the
 * account holds the quote already or the purchase does not fit the top-up or the slippage.
 */
function withQuotePurchase(
  market: CoveredCallOpenMarket,
  request: LockedCoveredCallOpenRequest,
  positionSize: bigint,
  funding: LockedCoveredCallFunding | undefined,
  draft: LockedCoveredCallOpenDraft,
): LockedCoveredCallOpenDraft | undefined {
  const { quoteAvailable, assetTopUp: topUp, assetIdx } = request
  if (quoteAvailable === undefined || topUp === undefined) return undefined
  if (draft.quote.required <= quoteAvailable) return undefined
  const sellsToken0 = assetIdx === 0n
  const limits = tickLimits(market.currentTick, request.slippageBps)
  const cushionTicks = cushionTicksOf(request)
  const fallen =
    (market.sqrtPriceX96 * tickToSqrtPriceX96(sellsToken0 ? -cushionTicks : cushionTicks)) >> 96n
  const swapFrom = (sqrtPriceX96: bigint, amountIn: bigint) =>
    quoteExactInputSwap({
      sqrtPriceX96,
      profile: market.profile,
      feePips: market.feePips,
      zeroForOne: sellsToken0,
      amountIn,
    })
  const room = topUp.held + topUp.wallet
  const commissionOn = (amountIn: bigint) => divCeil(amountIn * market.commissionBps, BPS)

  let required = draft.quote.required
  for (let pass = 0; pass < QUOTE_PURCHASE_PASSES; pass++) {
    const wanted = required - quoteAvailable + SETTLEMENT_ROUNDING
    const amountIn = findMinimumSwapInput(room, (input) => {
      const bought = swapFrom(fallen, input)
      return bought.amountOut >= wanted
    })
    if (amountIn === undefined) return undefined
    const bought = swapFrom(fallen, amountIn)
    if (bought.amountInRemaining !== 0n || amountIn + commissionOn(amountIn) > room)
      return undefined
    const sold = swapFrom(market.sqrtPriceX96, amountIn)
    if (sold.amountInRemaining !== 0n) return undefined
    const tickAfter = floorTick(sold.sqrtPriceX96After)
    if (tickAfter < limits.low || tickAfter > limits.high) return undefined
    const mint = draftHeldQuoteOpen(
      { ...market, sqrtPriceX96: sold.sqrtPriceX96After, currentTick: tickAfter },
      request,
      positionSize,
      funding,
    )
    if (!mint.available) return undefined
    if (mint.quote.required > quoteAvailable + wanted) {
      required = mint.quote.required
      continue
    }
    const assetTopUp = (mint.assetTopUp ?? 0n) + amountIn + commissionOn(amountIn)
    if (assetTopUp > room) return undefined
    const inQuote = (assets: bigint) =>
      convertToTokenIndex(assets, assetIdx, assetIdx === 0n ? 1n : 0n, market.sqrtPriceX96)
    const purchaseCost = inQuote(amountIn) - sold.amountOut
    const credit = buildUniqueCredit(
      market.poolId,
      assetIdx,
      assetIdx,
      market.currentTick,
      market.tickSpacing,
      [...mint.dispatch.finalPositionIdList, ...mint.dispatch.positionIdList],
      amountIn,
    )
    return {
      ...mint,
      openingCost:
        mint.openingCost +
        (purchaseCost > 0n ? purchaseCost : 0n) +
        inQuote(commissionOn(amountIn)),
      dispatch: buildCreditWrappedDispatch({
        dispatch: mint.dispatch,
        creditTokenId: credit.tokenId,
        creditPositionSize: credit.adjustedSize,
        tickLimitLow: limits.low,
        tickLimitHigh: limits.high,
        direction: 'exact-in',
        placement: 'prepend',
      }),
      assetTopUp,
      quotePurchase: { amountIn, amountOut: bought.amountOut },
    }
  }
  return undefined
}

/** The draft of an opening that pays the quote it takes from what the account holds. */
function draftHeldQuoteOpen(
  market: CoveredCallOpenMarket,
  request: LockedCoveredCallOpenRequest,
  positionSize: bigint,
  funding?: LockedCoveredCallFunding,
): LockedCoveredCallOpenDraft | CoveredCallOpenUnavailable {
  const { assetIdx, strike, width, slippageBps } = request
  const { tickSpacing, currentTick, poolId, commissionBps } = market
  const quoteIdx = assetIdx === 0n ? 1n : 0n
  const sellsToken0 = assetIdx === 0n
  const call = { asset: assetIdx, optionRatio: 1n, strike, width }
  if (positionSize <= 0n)
    return { available: false, reason: 'too-small', detail: 'The lock backs no call.' }
  const range = getLegLiquidityRange(call, positionSize, tickSpacing)
  if (currentTick < range.lowerTick || currentTick >= range.upperTick)
    return {
      available: false,
      reason: 'out-of-range',
      detail: `Tick ${currentTick} is outside the call's range [${range.lowerTick}, ${range.upperTick}).`,
    }
  const limits = tickLimits(currentTick, slippageBps)
  const cannotFund: CoveredCallOpenUnavailable = {
    available: false,
    reason: 'pool-cannot-fund',
    detail: `The pool cannot swap enough of the asset within ${slippageBps} bps of the current price.`,
  }

  const swap = (amountIn: bigint) =>
    quoteExactInputSwap({
      sqrtPriceX96: market.sqrtPriceX96,
      profile: market.profile,
      feePips: market.feePips,
      zeroForOne: sellsToken0,
      amountIn,
    })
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
  const cushionTicks = cushionTicksOf(request)
  const quoteValue = convertToTokenIndex(positionSize, assetIdx, quoteIdx, market.sqrtPriceX96)
  const callCommission = divCeil(positionSize * commissionBps, BPS)
  const inQuote = (asset: bigint) =>
    convertToTokenIndex(asset, assetIdx, quoteIdx, market.sqrtPriceX96)
  const mintOf = (tokenId: bigint, swapsAtMint: boolean): DispatchIntent => ({
    positionIdList: [tokenId],
    finalPositionIdList: [...request.existingPositionIds, tokenId],
    positionSizes: [positionSize],
    // Descending limits turn swap-at-mint on; ascending ones leave the mint without a swap.
    tickAndSpreadLimits: [
      swapsAtMint ? [limits.high, limits.low, 0n] : [limits.low, limits.high, 0n],
    ],
    usePremiaAsCollateral: false,
    builderCode: request.builderCode ?? 0n,
  })
  const finish = (
    upfront: ReturnType<typeof buildUpfrontCoveredCallTokenId>,
    drafted: {
      funding: LockedCoveredCallFunding
      dispatch: DispatchIntent
      assetRequired?: bigint
      assetTopUp?: bigint
      /** Total nominal opening costs in quote tokens, before caller-reserved fees. */
      spent: bigint
      swap: LockedCoveredCallOpenDraft['swap']
      /** Quote the account pays, before the caller's own legs. */
      costs: Omit<LockedCoveredCallQuoteCosts, 'reserved' | 'required'>
      absorbed: bigint
    },
  ): LockedCoveredCallOpenDraft => {
    const { costs, absorbed } = drafted
    const amendment: LockedCoveredCallAmendment = {
      poolId,
      tickSpacing,
      currentTick,
      quoteValue,
      spent: drafted.spent,
      assetIdx,
      tokenId: upfront.tokenId,
      positionSize,
    }
    const reserved = request.reservedQuote?.(amendment) ?? 0n
    return {
      available: true,
      positionSize,
      quoteValue,
      openingCost: amendment.spent + reserved,
      tokenId: upfront.tokenId,
      creditStrike: upfront.creditStrike,
      upfrontQuote: upfront.upfrontQuote,
      funding: drafted.funding,
      ...(drafted.assetRequired !== undefined && { assetRequired: drafted.assetRequired }),
      ...(drafted.assetTopUp !== undefined && { assetTopUp: drafted.assetTopUp }),
      dispatch: request.amendDispatch?.(drafted.dispatch, amendment) ?? drafted.dispatch,
      swap: drafted.swap,
      absorbed,
      quote: {
        ...costs,
        reserved,
        required: costs.swap + costs.commission + costs.cushion + costs.range + reserved,
      },
    }
  }

  // Swap-at-mint buys, inside the mint, exactly the quote the range and the credit take, and
  // pays for it in the asset. Sizing the credit to what the freed asset buys, less the call's
  // commission, leaves the account's asset unchanged: the swap's cost comes out of the credit
  // the position gets back at its close instead of out of the account.
  const atMint = (): LockedCoveredCallOpenDraft | undefined => {
    const spot = rangeAt(market.sqrtPriceX96)
    // A V3 PanopticPool fronts the range's quote before the swap returns it.
    if (!market.isV4 && market.idleQuote <= spot.quote) return undefined
    const budget = positionSize - spot.asset - callCommission - SETTLEMENT_ROUNDING
    if (budget <= 0n) return undefined
    const bought = swap(budget)
    if (bought.amountInRemaining > 0n) return undefined
    // A price that falls before the mint frees less asset. The credit gives up what the
    // freed asset loses in value over the cushion; at the planned price it stays in the
    // account as asset.
    const lowered =
      (market.sqrtPriceX96 * tickToSqrtPriceX96(sellsToken0 ? -cushionTicks : cushionTicks)) >> 96n
    const freed = positionSize - spot.asset
    const cushion =
      inQuote(freed) - convertToTokenIndex(freed, assetIdx, quoteIdx, lowered) + SETTLEMENT_ROUNDING
    const surplus = bought.amountOut - spot.quote - cushion
    // Where the surplus cannot pay the swap's cost, the account may bring that cost in the
    // asset: the credit is then the smallest there is, and the swap sells past the budget.
    const topUp = request.assetTopUp
    if (surplus <= 0n && topUp === undefined) return undefined
    const maxCreditNotional = surplus > 0n ? surplus : MIN_TOP_UP_CREDIT
    let upfront: ReturnType<typeof buildUpfrontCoveredCallTokenId>
    try {
      upfront = buildUpfrontCoveredCallTokenId({
        poolId,
        assetIdx,
        strike,
        width,
        tickSpacing,
        positionSize,
        currentTick,
        heldTokenIds: request.existingPositionIds,
        maxCreditNotional,
      })
    } catch (error) {
      if (error instanceof RangeError) return undefined
      throw error
    }
    // The mint's own swap: the least asset that buys the range's quote and the credit.
    const wanted = spot.quote + upfront.upfrontQuote + SETTLEMENT_ROUNDING
    const amountIn = findMinimumSwapInput(surplus > 0n ? budget : positionSize, (input) => {
      const quoted = swap(input)
      return quoted.amountInRemaining === 0n && quoted.amountOut >= wanted
    })
    if (amountIn === undefined) return undefined
    const sold = swap(amountIn)
    const tickAfter = floorTick(sold.sqrtPriceX96After)
    if (tickAfter < limits.low || tickAfter > limits.high) return undefined
    // What the swap sells past the budget, and against a price fall the cushion's worth more
    // (the credit no longer gives it up): both brought by the account in the asset.
    const overspent = amountIn > budget ? amountIn - budget : 0n
    const assetTopUp =
      surplus > 0n
        ? undefined
        : overspent +
          convertToTokenIndex(cushion, quoteIdx, assetIdx, lowered) +
          SETTLEMENT_ROUNDING
    // Only what the mint spends must be there: the cushion is deposited where the wallet can,
    // and a quote made once the top-up is held does not ask for its cushion a second time.
    if (
      assetTopUp !== undefined &&
      topUp !== undefined &&
      overspent + SETTLEMENT_ROUNDING > topUp.held + topUp.wallet
    )
      return undefined
    const creditCommission = divCeil(upfront.upfrontQuote * commissionBps, BPS)
    const swapCost = inQuote(amountIn) > sold.amountOut ? inQuote(amountIn) - sold.amountOut : 0n
    // The top-up's part of the swap's cost is paid in the asset now, not taken from the credit.
    const paidInAsset = inQuote(overspent)
    const absorbed = swapCost + inQuote(callCommission)
    const paidFromCredit = absorbed > paidInAsset ? absorbed - paidInAsset : 0n
    return finish(upfront, {
      funding: 'swap-at-mint',
      dispatch: mintOf(upfront.tokenId, true),
      spent: creditCommission + SETTLEMENT_ROUNDING + paidFromCredit + paidInAsset,
      swap: { amountIn, amountOut: sold.amountOut, tickAfter },
      ...(assetTopUp !== undefined && { assetTopUp }),
      // The account pays the credit's commission; the mint's swap settles everything else.
      costs: {
        swap: 0n,
        commission: creditCommission + SETTLEMENT_ROUNDING,
        cushion: 0n,
        range: 0n,
      },
      absorbed: paidFromCredit,
    })
  }
  // Two-sided: the mint runs without a swap. It takes the range's quote and the credit from
  // the account and hands back the asset the range does not deploy, so the account brings only
  // the range's asset share and holds the call's size once it opens. Nothing moves the price,
  // so the size is bounded by the account's collateral and not by the pool's depth.
  if (funding === 'two-sided') {
    let upfront: ReturnType<typeof buildUpfrontCoveredCallTokenId>
    try {
      upfront = buildUpfrontCoveredCallTokenId({
        poolId,
        assetIdx,
        strike,
        width,
        tickSpacing,
        positionSize,
        currentTick,
        heldTokenIds: request.existingPositionIds,
      })
    } catch (error) {
      if (error instanceof RangeError)
        return { available: false, reason: 'too-small', detail: 'The call is too small to credit.' }
      throw error
    }
    const shifted = (ticks: bigint) => (market.sqrtPriceX96 * tickToSqrtPriceX96(ticks)) >> 96n
    const minted = rangeAt(market.sqrtPriceX96)
    // A price rise before the mint deploys more quote; a fall deploys more asset.
    const risen = rangeAt(shifted(sellsToken0 ? cushionTicks : -cushionTicks))
    const fallen = rangeAt(shifted(sellsToken0 ? -cushionTicks : cushionTicks))
    const cushion = risen.quote > minted.quote ? risen.quote - minted.quote : 0n
    const creditCommission = divCeil(upfront.upfrontQuote * commissionBps, BPS)
    // The mint hands back the asset the range does not deploy. The account brings the rest of
    // the lock, so it holds the whole lock once the call opens, as the swap fundings leave it:
    // a call smaller than the lock keeps the difference as collateral.
    const handedBack = positionSize > fallen.asset ? positionSize - fallen.asset : 0n
    return finish(upfront, {
      funding: 'two-sided',
      dispatch: mintOf(upfront.tokenId, false),
      assetRequired: request.lockAmount - handedBack + callCommission + SETTLEMENT_ROUNDING,
      spent: creditCommission + inQuote(callCommission),
      swap: { amountIn: 0n, amountOut: 0n, tickAfter: currentTick },
      costs: {
        swap: 0n,
        commission: creditCommission,
        cushion,
        range: minted.quote + upfront.upfrontQuote + SETTLEMENT_ROUNDING,
      },
      absorbed: 0n,
    })
  }

  if (funding !== 'prefixed-swap') {
    const drafted = atMint()
    if (drafted !== undefined) return drafted
    if (funding === 'swap-at-mint')
      return {
        available: false,
        reason: 'pool-cannot-fund',
        detail: 'The mint cannot fund the call with its own swap.',
      }
  }

  // The dispatch charges commission in the asset on the call and on the swap's credit.
  const assetCommission = (amountIn: bigint) =>
    callCommission + divCeil(amountIn * commissionBps, BPS)

  // The mint hands back the asset its range does not deploy at the price the swap leaves.
  // Selling exactly that, less the asset commission, leaves the account's asset unchanged;
  // selling a unit more would eat into it, so take the last input that does not.
  const oversells = (amountIn: bigint) => {
    const quote = swap(amountIn)
    const freed = positionSize - rangeAt(quote.sqrtPriceX96After).asset
    return (
      quote.amountInRemaining > 0n ||
      amountIn + assetCommission(amountIn) + SETTLEMENT_ROUNDING > freed
    )
  }
  const firstOversold = findMinimumSwapInput(positionSize, oversells)
  if (firstOversold === undefined) return cannotFund
  const amountIn = firstOversold - 1n
  const sold = swap(amountIn)
  const tickAfter = floorTick(sold.sqrtPriceX96After)
  if (sold.amountInRemaining > 0n || tickAfter < limits.low || tickAfter > limits.high)
    return cannotFund

  let upfront: ReturnType<typeof buildUpfrontCoveredCallTokenId>
  try {
    upfront = buildUpfrontCoveredCallTokenId({
      poolId,
      assetIdx,
      strike,
      width,
      tickSpacing,
      positionSize,
      currentTick: tickAfter,
      heldTokenIds: request.existingPositionIds,
    })
  } catch (error) {
    if (error instanceof RangeError) return cannotFund
    throw error
  }

  const minted = rangeAt(sold.sqrtPriceX96After)
  // The quote-per-asset price rises with the tick when the asset is token0.
  const cushioned = rangeAt(
    (sold.sqrtPriceX96After * tickToSqrtPriceX96(sellsToken0 ? cushionTicks : -cushionTicks)) >>
      96n,
  ).quote
  const cushion = cushioned > minted.quote ? cushioned - minted.quote : 0n
  const creditCommission = divCeil(upfront.upfrontQuote * commissionBps, BPS)
  // The mint charges the range's quote, the credit and the credit's commission.
  const needed = cushioned + upfront.upfrontQuote + creditCommission + SETTLEMENT_ROUNDING
  const short = needed > sold.amountOut ? needed - sold.amountOut : 0n
  const commission = creditCommission + inQuote(assetCommission(amountIn))

  const paidCushion = short < cushion ? short : cushion
  const paidCommission = short - paidCushion < commission ? short - paidCushion : commission
  const swapCost = short - paidCushion - paidCommission

  const mint = mintOf(upfront.tokenId, false)
  const credit = buildUniqueCredit(
    poolId,
    assetIdx,
    assetIdx,
    currentTick,
    tickSpacing,
    mint.finalPositionIdList,
    amountIn,
  )
  const funded =
    amountIn > 0n
      ? buildCreditWrappedDispatch({
          dispatch: mint,
          creditTokenId: credit.tokenId,
          creditPositionSize: credit.adjustedSize,
          tickLimitLow: limits.low,
          tickLimitHigh: limits.high,
          direction: 'exact-in',
          placement: 'prepend',
        })
      : mint
  return finish(upfront, {
    funding: 'prefixed-swap',
    dispatch: funded,
    spent: swapCost + commission,
    swap: { amountIn, amountOut: sold.amountOut, tickAfter },
    // The shortfall is split so its parts never add up to more than it: the cushion first,
    // then the commission, and whatever is left is the swap's own cost.
    costs: {
      swap: swapCost,
      commission: paidCommission,
      cushion: paidCushion,
      range: 0n,
    },
    absorbed: 0n,
  })
}

/** A token the account has yet to deposit; the plan is verified as if it had landed. */
export interface PendingCollateralDeposit {
  assets: bigint
  approves?: boolean
  isNative?: boolean
}

/** An account's liquidation prices as ticks; null where the price can move without limit. */
export interface LiquidationTicks {
  down: bigint | null
  up: bigint | null
}

/** How far the account's liquidation prices must stay from the current tick after the mint. */
export interface LiquidationGuard {
  /**
   * Each liquidation price must be at least this many ticks from the current tick after the
   * mint. One already closer than this must not move any closer.
   */
  minDistanceTicks: bigint
}

export interface PlanLockedCoveredCallOpenParams extends LockedCoveredCallOpenRequest {
  client: PublicClient
  poolAddress: Address
  chainId: bigint
  account: Address
  /** Quote tokens the account holds free for this opening, counting `pendingDeposits.quote`. */
  quoteAvailable: bigint
  /** `lockAmount` and `quoteAvailable` already count these. */
  pendingDeposits?: { asset?: PendingCollateralDeposit; quote?: PendingCollateralDeposit }
  /**
   * Fund the call one way only; by default the mint's own swap, then a swap ahead of it. With
   * `two-sided`, `lockAmount` is the call's size, `pendingDeposits.asset` is the most the
   * account may deposit, and the plan deposits only the range's asset share (`assetToDeposit`).
   */
  funding?: LockedCoveredCallFunding
  /**
   * Two-sided funding: asset the account already holds free for this call, before any deposit
   * (default `lockAmount` less `pendingDeposits.asset`). Below zero where the account owes asset
   * elsewhere first (e.g. to back calls already open): the deposit then makes that up too.
   */
  assetHeld?: bigint
  /** Defaults to the chain's deployed PanopticQuery. */
  queryAddress?: Address
  blockNumber?: bigint
  /**
   * Offer only openings that keep the account's liquidation prices this far from the current
   * tick, as read by PanopticQuery after the simulated mint. Without it, an opening is
   * offered wherever the mint's solvency check passes, however close that brings them.
   */
  liquidationGuard?: LiquidationGuard
}

export type LockedCoveredCallOpenPlan =
  | (LockedCoveredCallOpenDraft & {
      /**
       * Whether the call is the whole lock, or the largest the account's collateral backs at
       * the pool's utilization, with its other positions counted.
       */
      sizing: 'whole' | 'reduced'
      expected: { assetLeft: bigint; quoteLeft: bigint; quoteSpent: bigint; tokenFlow: TokenFlow }
      simulations: number
      gasEstimate: bigint
      /** Gas the pending approvals and deposits use, in the order they are sent. */
      pendingDepositGas?: bigint[]
      /**
       * Two-sided funding: the asset to deposit before the mint, at most the pending deposit.
       * Swap-at-mint with a top-up: the pending deposit plus the top-up the account lacks.
       */
      assetToDeposit?: bigint
      /** With a liquidation guard: the account's liquidation prices before and after the mint. */
      liquidation?: {
        currentTick: bigint
        minDistanceTicks: bigint
        before: LiquidationTicks
        after: LiquidationTicks
      }
      _meta: BlockMeta
    })
  | CoveredCallOpenUnavailable
  | {
      available: false
      /** The account holds less quote than the opening takes. */
      reason: 'quote-short'
      detail: string
      /** The unverified draft of the whole lock, for telling the user what to deposit. */
      positionSize: bigint
      quoteValue: bigint
      /**
       * Nominal opening costs, excluding collateral and cushion; distinct from `quote.required`.
       * Uses the draft estimate until simulation identifies additional costs.
       */
      openingCost: bigint
      quote: LockedCoveredCallQuoteCosts
      absorbed: bigint
    }
  | {
      available: false
      /** Two-sided funding: the account and the allowed deposit hold less asset than the range takes. */
      reason: 'asset-short'
      detail: string
      positionSize: bigint
      /** Asset the account must hold before the mint, and what it holds with the deposit. */
      assetRequired: bigint
      assetAvailable: bigint
    }
  | {
      available: false
      /** Every call the lock backs brings a liquidation price closer than the guard allows. */
      reason: 'liquidation-closer'
      detail: string
      /** The smallest call tried, which still breached the guard. */
      positionSize: bigint
      liquidation: {
        currentTick: bigint
        minDistanceTicks: bigint
        /** Before the opening; undefined where the read failed (nothing was then tried). */
        before?: LiquidationTicks
        /** After the smallest call tried; undefined where the read failed. */
        after?: LiquidationTicks
      }
    }

/**
 * Plan the single dispatch that opens an in-range upfront covered call on `lockAmount` of
 * the asset and leaves that asset whole. The mint's own swap funds the call where it can,
 * with its cost taken from the upfront credit; otherwise a swap ahead of the mint does, with
 * its cost paid from the account's quote token.
 *
 * The call is the whole lock when the pool's utilization lets the lock back it. Otherwise a
 * few sizes between the lock less the mint buffer and the whole lock are tried, and the call
 * is the largest of those that opens: it can be smaller than the largest call the lock backs,
 * by up to a quarter of the mint buffer.
 */
export async function planLockedCoveredCallOpen(
  params: PlanLockedCoveredCallOpenParams,
): Promise<LockedCoveredCallOpenPlan> {
  const { client, poolAddress, chainId, account, lockAmount } = params
  const queryAddress =
    params.queryAddress ?? getChainDeployment(Number(chainId))?.panoptic.v2.panopticQuery
  if (queryAddress === undefined)
    throw new PanopticValidationError(`No PanopticQuery deployment for chain ${chainId}`)
  const { market, assetTracker, quoteTracker, blockNumber } = await readCoveredCallOpenMarket({
    ...params,
    queryAddress,
  })

  const guard = params.liquidationGuard
  const liquidationRead = (positionIdList: readonly bigint[]) => ({
    to: queryAddress,
    data: encodeFunctionData({
      abi: panopticQueryAbi,
      functionName: 'getLiquidationPrices',
      args: [poolAddress, account, [...positionIdList]],
    }),
  })
  const decodeLiquidation = (data: `0x${string}`): LiquidationTicks => {
    const [down, up] = decodeFunctionResult({
      abi: panopticQueryAbi,
      functionName: 'getLiquidationPrices',
      data,
    })
    return {
      down: BigInt(down) === NO_LOWER_LIQUIDATION_TICK ? null : BigInt(down),
      up: BigInt(up) === NO_UPPER_LIQUIDATION_TICK ? null : BigInt(up),
    }
  }
  // Where the account stands before this opening, at the block the plan is priced at; null
  // where the read failed, which fails the guard closed (see `attempt`).
  const liquidationBefore: LiquidationTicks | null | undefined = !guard
    ? undefined
    : params.existingPositionIds.length === 0
      ? { down: null, up: null }
      : await client
          .call({ ...liquidationRead(params.existingPositionIds), account, blockNumber })
          .then(({ data }) => (data === undefined ? null : decodeLiquidation(data)))
          .catch(() => null)
  /** The liquidation prices a verified opening leaves, where the guard read them. */
  const liquidationAfter = (result: {
    followingCallResults?: (`0x${string}` | undefined)[]
  }): LiquidationTicks | undefined => {
    const data = result.followingCallResults?.[0]
    if (data === undefined) return undefined
    try {
      return decodeLiquidation(data)
    } catch {
      return undefined
    }
  }
  /**
   * The liquidation prices a verified opening leaves, where they break the guard; undefined
   * where it keeps them far enough. A read that failed breaks it: the guard fails closed.
   */
  const liquidationBreach = (result: {
    followingCallResults?: (`0x${string}` | undefined)[]
    tokenFlow?: { tickAfter: bigint | null }
  }): { after?: LiquidationTicks } | undefined => {
    if (!guard || !liquidationBefore) return undefined
    const after = liquidationAfter(result)
    if (after === undefined) return { after: undefined }
    // The before-distance is from the spot the plan read; the after-distance is from the spot
    // the opening's own swap leaves, read in the same simulation as `after`.
    const tickBefore = market.currentTick
    const tickAfter = result.tokenFlow?.tickAfter ?? market.currentTick
    const keeps = (before: bigint | null, now: bigint | null, below: boolean) => {
      if (now === null) return true
      const distance = below ? tickAfter - now : now - tickAfter
      const had = before === null ? undefined : below ? tickBefore - before : before - tickBefore
      const floor =
        had === undefined || had >= guard.minDistanceTicks
          ? guard.minDistanceTicks
          : had - LIQUIDATION_TICK_PRECISION
      return distance >= floor
    }
    return keeps(liquidationBefore.down, after.down, true) &&
      keeps(liquidationBefore.up, after.up, false)
      ? undefined
      : { after }
  }

  const pendingAsset = params.pendingDeposits?.asset
  const purchased = (draft: LockedCoveredCallOpenDraft) => draft.quotePurchase?.amountOut ?? 0n
  const assetHeld = params.assetHeld ?? lockAmount - (pendingAsset?.assets ?? 0n)
  /**
   * The asset deposit a draft makes: two-sided drafts deposit only what their range takes,
   * and a swap-at-mint draft with a top-up deposits the lock's shortfall plus the part of the
   * top-up the account does not already hold.
   */
  const assetDepositFor = (
    draft: LockedCoveredCallOpenDraft,
    /**
     * The whole lock's draft. A smaller call's top-up is deposited at least as large as the
     * whole lock's, so the quote made once the deposits land, which drafts the whole lock
     * first, finds its top-up held.
     */
    whole?: LockedCoveredCallOpenDraft,
  ): PendingCollateralDeposit | undefined => {
    if (draft.assetTopUp !== undefined) {
      const topUp = params.assetTopUp
      const held = topUp?.held ?? 0n
      const target =
        whole?.assetTopUp !== undefined && whole.assetTopUp > draft.assetTopUp
          ? whole.assetTopUp
          : draft.assetTopUp
      const wanted = target > held ? target - held : 0n
      // The wallet brings what it can: what the mint spends always fits (see the draft).
      const room = topUp?.wallet ?? wanted
      const fromWallet = wanted < room ? wanted : room
      if (fromWallet === 0n) return pendingAsset
      return {
        assets: (pendingAsset?.assets ?? 0n) + fromWallet,
        approves: pendingAsset?.approves ?? topUp?.approves,
        isNative: pendingAsset?.isNative ?? topUp?.isNative,
      }
    }
    if (pendingAsset === undefined || draft.assetRequired === undefined) return pendingAsset
    const wanted = draft.assetRequired > assetHeld ? draft.assetRequired - assetHeld : 0n
    return { ...pendingAsset, assets: wanted < pendingAsset.assets ? wanted : pendingAsset.assets }
  }

  const attempt = async (
    funding?: LockedCoveredCallFunding,
  ): Promise<LockedCoveredCallOpenPlan> => {
    const whole = draftLockedCoveredCallOpen(market, params, lockAmount, funding)
    if (!whole.available) return whole
    const assetAvailable = assetHeld + (pendingAsset?.assets ?? 0n)
    /** A two-sided draft the account and its deposit cannot bring the asset for. */
    const assetShort = (draft: LockedCoveredCallOpenDraft) =>
      draft.assetRequired !== undefined && assetAvailable < draft.assetRequired
    if (whole.assetRequired !== undefined) {
      if (assetShort(whole))
        return {
          available: false,
          reason: 'asset-short',
          detail: `The range takes ${whole.assetRequired} of the asset and the account holds ${assetAvailable}.`,
          positionSize: whole.positionSize,
          assetRequired: whole.assetRequired,
          assetAvailable,
        }
    }
    if (guard && liquidationBefore === null)
      return {
        available: false,
        reason: 'liquidation-closer',
        detail: 'The liquidation prices before the opening could not be read.',
        positionSize: whole.positionSize,
        liquidation: { currentTick: market.currentTick, minDistanceTicks: guard.minDistanceTicks },
      }
    if (params.quoteAvailable + purchased(whole) < whole.quote.required)
      return {
        available: false,
        reason: 'quote-short',
        detail: `The opening takes ${whole.quote.required} of the quote token and the account holds ${params.quoteAvailable}.`,
        positionSize: whole.positionSize,
        quoteValue: whole.quoteValue,
        openingCost: whole.openingCost,
        quote: whole.quote,
        absorbed: whole.absorbed,
      }

    const depositCalls = (
      tracker: { address: Address; token: Address },
      pending: PendingCollateralDeposit | undefined,
    ) =>
      pending === undefined || pending.assets <= 0n
        ? []
        : [
            ...(pending.approves
              ? [
                  {
                    to: tracker.token,
                    data: encodeFunctionData({
                      abi: erc20Abi,
                      functionName: 'approve',
                      args: [tracker.address, pending.assets],
                    }),
                  },
                ]
              : []),
            {
              to: tracker.address,
              data: encodeFunctionData({
                abi: collateralTrackerV2Abi,
                functionName: 'deposit',
                args: [pending.assets, account],
              }),
              value: pending.isNative ? pending.assets : undefined,
            },
          ]
    const precedingCallsFor = (draft: LockedCoveredCallOpenDraft) => {
      const calls = [
        ...depositCalls(assetTracker, assetDepositFor(draft, whole)),
        ...depositCalls(quoteTracker, params.pendingDeposits?.quote),
      ]
      return calls.length > 0 ? calls : undefined
    }
    const verify = (draft: LockedCoveredCallOpenDraft) =>
      simulateDispatch({
        client,
        poolAddress,
        account,
        existingPositionIdList: params.existingPositionIds,
        ...draft.dispatch,
        blockNumber,
        precedingCalls: precedingCallsFor(draft),
        followingCalls: guard ? [liquidationRead(draft.dispatch.finalPositionIdList)] : undefined,
      })
    type Verified = Extract<Awaited<ReturnType<typeof verify>>, { success: true }>
    const settle = (
      draft: LockedCoveredCallOpenDraft,
      result: Verified,
      sizing: 'whole' | 'reduced',
      simulations: number,
    ): LockedCoveredCallOpenPlan => {
      const { tokenFlow } = result
      if (tokenFlow === undefined)
        return {
          available: false,
          reason: 'simulation-failed',
          detail: 'The simulation returned no token flow.',
        }
      const assetFirst = params.assetIdx === 0n
      // The plan's promise is that the lock stays whole: an opening that takes asset from
      // the account, beyond rounding, is not offered. Interest the account's other positions
      // already owe is settled by any mint; paying it is not the opening taking the lock.
      const interestOwed = (assetFirst ? tokenFlow.interestOwed0 : tokenFlow.interestOwed1) ?? 0n
      const assetTaken = -(assetFirst ? tokenFlow.delta0 : tokenFlow.delta1) - interestOwed
      // A top-up is brought for the mint to spend: only asset beyond it comes from the lock.
      if (assetTaken > (draft.assetTopUp ?? 0n) + SETTLEMENT_ROUNDING)
        return {
          available: false,
          reason: 'simulation-failed',
          detail: `The opening would take ${assetTaken} of the locked asset.`,
        }
      return {
        ...draft,
        sizing,
        expected: {
          assetLeft: assetFirst ? tokenFlow.balanceAfter0 : tokenFlow.balanceAfter1,
          quoteLeft: assetFirst ? tokenFlow.balanceAfter1 : tokenFlow.balanceAfter0,
          quoteSpent: -(assetFirst ? tokenFlow.delta1 : tokenFlow.delta0),
          tokenFlow,
        },
        simulations,
        gasEstimate: result.gasEstimate,
        ...(result.precedingGasUsed ? { pendingDepositGas: result.precedingGasUsed } : {}),
        ...((draft.assetRequired !== undefined || draft.assetTopUp !== undefined) && {
          assetToDeposit: assetDepositFor(draft, whole)?.assets ?? 0n,
        }),
        ...(() => {
          const after = guard && liquidationBefore ? liquidationAfter(result) : undefined
          return guard && liquidationBefore && after
            ? {
                liquidation: {
                  currentTick: market.currentTick,
                  minDistanceTicks: guard.minDistanceTicks,
                  before: liquidationBefore,
                  after,
                },
              }
            : {}
        })(),
        _meta: result._meta,
      }
    }
    /** Why verifying `draft` failed; a quote shortfall is reported with that draft's costs. */
    const failed = (
      error: PanopticError,
      draft: LockedCoveredCallOpenDraft = whole,
    ): LockedCoveredCallOpenPlan => {
      if (revertedWith(error, 'AccountInsolvent'))
        return {
          available: false,
          reason: 'insolvent',
          detail: 'The lock does not cover the call at the current price.',
          error,
        }
      const shortfall = getNotEnoughTokensError(error, poolAddress)
      const token = shortfall?.tokenAddress.toLowerCase()
      if (
        shortfall !== null &&
        shortfall.deficit > 0n &&
        (token === quoteTracker.token.toLowerCase() || token === quoteTracker.address.toLowerCase())
      ) {
        // The PanopticPool itself could not front the range's quote: no deposit by the
        // account fixes that, and a swap ahead of the mint may.
        if (shortfall instanceof PoolLiquidityShortfallError)
          return {
            available: false,
            reason: 'pool-cannot-fund',
            detail: 'The pool does not hold the quote token the mint needs before its swap.',
            error,
          }
        // The account ran short with everything it holds, which can be more than the draft
        // asked for: what it needs is what it has plus the deficit. The part the draft did
        // not foresee is the swap's, like any cost that is neither commission nor cushion.
        const required = params.quoteAvailable + purchased(draft) + shortfall.deficit
        const unforeseen = required > draft.quote.required ? required - draft.quote.required : 0n
        return {
          available: false,
          reason: 'quote-short',
          detail: `The opening was ${shortfall.deficit} of the quote token short.`,
          positionSize: draft.positionSize,
          quoteValue: draft.quoteValue,
          openingCost: draft.openingCost + unforeseen,
          quote: {
            ...draft.quote,
            swap: draft.quote.swap + unforeseen,
            required: draft.quote.required + unforeseen,
          },
          absorbed: draft.absorbed,
        }
      }
      return { available: false, reason: 'simulation-failed', detail: error.message, error }
    }

    /** The smallest verified call that broke the liquidation guard. */
    let breached: { draft: LockedCoveredCallOpenDraft; after?: LiquidationTicks } | undefined
    const closer = (): LockedCoveredCallOpenPlan | undefined =>
      (breached &&
        guard &&
        liquidationBefore && {
          available: false,
          reason: 'liquidation-closer',
          detail:
            breached.after === undefined
              ? 'The liquidation prices after the opening could not be read.'
              : `The opening brings a liquidation price within ${guard.minDistanceTicks} ticks of the current tick.`,
          positionSize: breached.draft.positionSize,
          liquidation: {
            currentTick: market.currentTick,
            minDistanceTicks: guard.minDistanceTicks,
            before: liquidationBefore,
            after: breached.after,
          },
        }) ||
      undefined

    const first = await verify(whole)
    if (first.success) {
      const breach = liquidationBreach(first)
      if (!breach) return settle(whole, first, 'whole', 1)
      breached = { draft: whole, ...breach }
    } else if (!revertedWith(first.error, 'AccountInsolvent')) return failed(first.error)

    // The account cannot back the whole lock: the pool's utilization asks for more than the
    // call's size in collateral, the account's other positions use part of it, or the call
    // brings a liquidation price too close. The buffered call fits where the lock is all the
    // account backs, and anything between it and the whole lock may.
    const buffered = getMaxCoveredCallSize(lockAmount, {
      costBps: SOLVENCY_MARGIN_BPS,
      mintBuffer: market.mintBuffer,
    })
    const drafts = Array.from({ length: Number(SIZE_STEPS) }, (_, step) =>
      draftLockedCoveredCallOpen(
        market,
        params,
        buffered + ((lockAmount - buffered) * BigInt(step)) / SIZE_STEPS,
        funding,
      ),
    ).reverse()
    // A smaller two-sided call needs more asset brought (the mint hands back less of it): one
    // the account cannot bring is skipped, not simulated short of it.
    const results = await Promise.all(
      drafts.map((draft) => (draft.available && !assetShort(draft) ? verify(draft) : undefined)),
    )
    for (const [index, draft] of drafts.entries()) {
      const result = results[index]
      if (!draft.available || !result?.success) continue
      const breach = liquidationBreach(result)
      if (!breach) return settle(draft, result, 'reduced', 1 + drafts.length)
      breached = { draft, ...breach }
    }
    const refused = closer()
    if (refused) return refused
    const smallest = drafts[drafts.length - 1]
    if (!smallest.available) return smallest
    if (assetShort(smallest) && smallest.assetRequired !== undefined)
      return {
        available: false,
        reason: 'asset-short',
        detail: `The smallest call takes ${smallest.assetRequired} of the asset and the account holds ${assetAvailable}.`,
        positionSize: smallest.positionSize,
        assetRequired: smallest.assetRequired,
        assetAvailable,
      }
    const last = results[results.length - 1]
    if (last !== undefined && !last.success) return failed(last.error, smallest)
    // A whole lock that verified was refused only by the guard, and `closer` reported it.
    return first.success
      ? { available: false, reason: 'simulation-failed', detail: 'No smaller call verified.' }
      : failed(first.error)
  }

  if (params.funding !== undefined) return attempt(params.funding)
  const plan = await attempt()
  // The mint's own swap is tried first. Where the chain refuses it, the swap ahead of the
  // mint still opens the call, at a cost paid from the account's quote.
  if (
    plan.available ||
    (plan.reason !== 'simulation-failed' && plan.reason !== 'pool-cannot-fund') ||
    market.isV4
  )
    return plan
  const preferred = draftLockedCoveredCallOpen(market, params, lockAmount)
  if (!preferred.available || preferred.funding !== 'swap-at-mint') return plan
  return attempt('prefixed-swap')
}
