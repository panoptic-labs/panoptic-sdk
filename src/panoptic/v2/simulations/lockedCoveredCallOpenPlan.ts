/**
 * Open an upfront covered call that leaves the locked asset whole.
 *
 * The asset sold to fund the call is what the mint hands back, less the commission the
 * dispatch charges in the asset, so the account holds the amount it locked once the call
 * is open. The mint's own swap does the selling where the pool allows it, and the upfront
 * credit takes the swap's cost; otherwise a swap ahead of the mint does, and the account
 * pays that cost in the quote token.
 *
 * @module v2/simulations/lockedCoveredCallOpenPlan
 */

import { type Address, type PublicClient, encodeFunctionData, erc20Abi } from 'viem'

import { collateralTrackerV2Abi } from '../../../generated'
import { getChainDeployment } from '../../../hypoVault/chainDeployments'
import { findMinimumSwapInput, quoteExactInputSwap } from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import type { PanopticError } from '../errors'
import { PanopticValidationError } from '../errors'
import { tickLimits, tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { buildUpfrontCoveredCallTokenId, getMaxCoveredCallSize } from '../tokenId/coveredCall'
import type { BlockMeta, TokenFlow } from '../types'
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
/**
 * Sizes tried between the buffered call and the whole lock when the whole lock is refused,
 * evenly spaced from the buffered call up. The plan is the largest that opens, not a search.
 */
const SIZE_STEPS = 4n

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
  /** Quote tokens the caller's own legs spend for the drafted call. */
  reservedQuote?: (call: LockedCoveredCallAmendment) => bigint
  /** Rewrites the drafted dispatch before it is verified, to add the caller's own legs. */
  amendDispatch?: (dispatch: DispatchIntent, call: LockedCoveredCallAmendment) => DispatchIntent
}

/** Quote tokens an opening takes from the account, by what they pay for. */
export interface LockedCoveredCallQuoteCosts {
  /** What the swap delivers short of the mint's needs: its fee and its price impact. */
  swap: bigint
  /** Commission on the call, the swap and the credit, at the current price. */
  commission: bigint
  /** Bought against a price rise before the mint; stays in the account as collateral. */
  cushion: bigint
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
  tokenId: bigint
  creditStrike: bigint
  upfrontQuote: bigint
  dispatch: DispatchIntent
  funding: CoveredCallFunding
  /** The asset sold to fund the call, ahead of the mint or inside it. */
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

/**
 * Draft the dispatch that opens a covered call of `positionSize` and leaves the account's
 * asset unchanged. Pure: every input comes from `market`, and the caller verifies the draft.
 *
 * The call is funded by the mint's own swap where the pool can front the range's quote and
 * the credit can take the swap's cost, and by a swap ahead of the mint otherwise; `funding`
 * forces one of the two.
 */
export function draftLockedCoveredCallOpen(
  market: CoveredCallOpenMarket,
  request: LockedCoveredCallOpenRequest,
  positionSize: bigint,
  funding?: CoveredCallFunding,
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
  const cushionTicks =
    request.priceCushionTicks !== undefined && request.priceCushionTicks >= 0n
      ? request.priceCushionTicks
      : PRICE_CUSHION_TICKS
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
      funding: CoveredCallFunding
      dispatch: DispatchIntent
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
      spent: costs.swap + costs.commission + absorbed,
      assetIdx,
      tokenId: upfront.tokenId,
      positionSize,
    }
    const reserved = request.reservedQuote?.(amendment) ?? 0n
    return {
      available: true,
      positionSize,
      quoteValue,
      tokenId: upfront.tokenId,
      creditStrike: upfront.creditStrike,
      upfrontQuote: upfront.upfrontQuote,
      funding: drafted.funding,
      dispatch: request.amendDispatch?.(drafted.dispatch, amendment) ?? drafted.dispatch,
      swap: drafted.swap,
      absorbed,
      quote: {
        ...costs,
        reserved,
        required: costs.swap + costs.commission + costs.cushion + reserved,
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
    const maxCreditNotional = bought.amountOut - spot.quote - cushion
    if (maxCreditNotional <= 0n) return undefined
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
    const amountIn = findMinimumSwapInput(budget, (input) => swap(input).amountOut >= wanted)
    if (amountIn === undefined) return undefined
    const sold = swap(amountIn)
    const tickAfter = floorTick(sold.sqrtPriceX96After)
    if (tickAfter < limits.low || tickAfter > limits.high) return undefined
    const creditCommission = divCeil(upfront.upfrontQuote * commissionBps, BPS)
    const swapCost = inQuote(amountIn) > sold.amountOut ? inQuote(amountIn) - sold.amountOut : 0n
    return finish(upfront, {
      funding: 'swap-at-mint',
      dispatch: mintOf(upfront.tokenId, true),
      swap: { amountIn, amountOut: sold.amountOut, tickAfter },
      // The account pays the credit's commission; the mint's swap settles everything else.
      costs: { swap: 0n, commission: creditCommission + SETTLEMENT_ROUNDING, cushion: 0n },
      absorbed: swapCost + inQuote(callCommission),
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
    swap: { amountIn, amountOut: sold.amountOut, tickAfter },
    // The shortfall is split so its parts never add up to more than it: the cushion first,
    // then the commission, and whatever is left is the swap's own cost.
    costs: {
      swap: short - paidCushion - paidCommission,
      commission: paidCommission,
      cushion: paidCushion,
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

export interface PlanLockedCoveredCallOpenParams extends LockedCoveredCallOpenRequest {
  client: PublicClient
  poolAddress: Address
  chainId: bigint
  account: Address
  /** Quote tokens the account holds free for this opening, counting `pendingDeposits.quote`. */
  quoteAvailable: bigint
  /** `lockAmount` and `quoteAvailable` already count these. */
  pendingDeposits?: { asset?: PendingCollateralDeposit; quote?: PendingCollateralDeposit }
  /** Defaults to the chain's deployed PanopticQuery. */
  queryAddress?: Address
  blockNumber?: bigint
}

export type LockedCoveredCallOpenPlan =
  | (LockedCoveredCallOpenDraft & {
      /** Whether the call is the whole lock, or the largest the pool's utilization allows. */
      sizing: 'whole' | 'reduced'
      expected: { assetLeft: bigint; quoteLeft: bigint; quoteSpent: bigint; tokenFlow: TokenFlow }
      simulations: number
      gasEstimate: bigint
      /** Gas the pending approvals and deposits use, in the order they are sent. */
      pendingDepositGas?: bigint[]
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
      quote: LockedCoveredCallQuoteCosts
      absorbed: bigint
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

  const attempt = async (funding?: CoveredCallFunding): Promise<LockedCoveredCallOpenPlan> => {
    const whole = draftLockedCoveredCallOpen(market, params, lockAmount, funding)
    if (!whole.available) return whole
    if (params.quoteAvailable < whole.quote.required)
      return {
        available: false,
        reason: 'quote-short',
        detail: `The opening takes ${whole.quote.required} of the quote token and the account holds ${params.quoteAvailable}.`,
        positionSize: whole.positionSize,
        quoteValue: whole.quoteValue,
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
    const pendingCalls = [
      ...depositCalls(assetTracker, params.pendingDeposits?.asset),
      ...depositCalls(quoteTracker, params.pendingDeposits?.quote),
    ]
    const precedingCalls = pendingCalls.length > 0 ? pendingCalls : undefined
    const verify = (draft: LockedCoveredCallOpenDraft) =>
      simulateDispatch({
        client,
        poolAddress,
        account,
        existingPositionIdList: params.existingPositionIds,
        ...draft.dispatch,
        blockNumber,
        precedingCalls,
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
      // the account, beyond rounding, is not offered.
      const assetTaken = -(assetFirst ? tokenFlow.delta0 : tokenFlow.delta1)
      if (assetTaken > SETTLEMENT_ROUNDING)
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
        const required = params.quoteAvailable + shortfall.deficit
        const unforeseen = required > draft.quote.required ? required - draft.quote.required : 0n
        return {
          available: false,
          reason: 'quote-short',
          detail: `The opening was ${shortfall.deficit} of the quote token short.`,
          positionSize: draft.positionSize,
          quoteValue: draft.quoteValue,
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

    const first = await verify(whole)
    if (first.success) return settle(whole, first, 'whole', 1)
    if (!revertedWith(first.error, 'AccountInsolvent')) return failed(first.error)

    // The pool's utilization asks for more than the call's size in collateral: the buffered
    // call always fits, and anything between it and the whole lock may.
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
    const results = await Promise.all(
      drafts.map((draft) => (draft.available ? verify(draft) : undefined)),
    )
    for (const [index, draft] of drafts.entries()) {
      const result = results[index]
      if (draft.available && result?.success)
        return settle(draft, result, 'reduced', 1 + drafts.length)
    }
    const smallest = drafts[drafts.length - 1]
    if (!smallest.available) return smallest
    const last = results[results.length - 1]
    return last !== undefined && !last.success ? failed(last.error, smallest) : failed(first.error)
  }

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
