import Decimal from 'decimal.js'

import { tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange, getLegTokenInventory } from '../greeks/legLiquidity'
import { type MintBufferRatio, DEFAULT_MINT_BUFFER } from '../reads/mintBuffer'
import type { CollateralTracker, Pool } from '../types'
import { createTokenIdBuilder } from './builder'
import { decodeTokenId } from './decode'

const QuoteDecimal = Decimal.clone({ precision: 80 })

/** Credit-leg optionRatio that fingerprints covered calls; the strike is shifted to keep notional. */
export const COVERED_CALL_CREDIT_RATIO = 89n

export function computeLoanStrikeForNotional({
  positionSize,
  targetNotional,
  assetIdx,
}: {
  positionSize: bigint
  targetNotional: bigint
  assetIdx: 0n | 1n
}) {
  if (positionSize <= 0n || targetNotional <= 0n) return undefined
  const signed = new QuoteDecimal(targetNotional.toString())
    .div(positionSize.toString())
    .ln()
    .div(new QuoteDecimal('1.0001').ln())
    .floor()
  const tick = BigInt(signed.toFixed(0)) * (assetIdx === 0n ? 1n : -1n)
  if (tick < -887272n || tick > 887272n) return undefined
  return tick
}

export function getCoveredCallAdvance(positionSize: bigint, loanStrike: bigint, assetIdx: 0n | 1n) {
  const sqrt = tickToSqrtPriceX96(assetIdx === 0n ? loanStrike : -loanStrike)
  return (positionSize * sqrt * sqrt) / (1n << 192n)
}

/**
 * The quote tokens a covered call's credit leg locks, as the contract moves them: a
 * width-0 leg is priced as a two-spacing range around its strike, rounded up.
 */
export function getCoveredCallCreditNotional({
  positionSize,
  creditStrike,
  assetIdx,
  tickSpacing,
}: {
  positionSize: bigint
  creditStrike: bigint
  assetIdx: 0n | 1n
  tickSpacing: bigint
}) {
  const { sqrtLower, sqrtUpper, liquidity } = getLegLiquidityRange(
    { asset: assetIdx, optionRatio: COVERED_CALL_CREDIT_RATIO, strike: creditStrike, width: 2n },
    positionSize,
    tickSpacing,
  )
  const span = sqrtUpper - sqrtLower
  const divCeil = (numerator: bigint, denominator: bigint) =>
    (numerator + denominator - 1n) / denominator
  return assetIdx === 0n
    ? divCeil(liquidity * span, 1n << 96n)
    : divCeil(divCeil((liquidity << 96n) * span, sqrtUpper), sqrtLower)
}

export function buildCoveredCallTokenId({
  poolId,
  assetIdx,
  strike,
  width,
  loanStrike,
}: {
  poolId: bigint
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  loanStrike: bigint
}) {
  return createTokenIdBuilder(poolId)
    .addCall({ asset: assetIdx, optionRatio: 1n, isLong: false, strike, width })
    .addCredit({ asset: assetIdx, tokenType: assetIdx, strike })
    .addLoan({ asset: assetIdx, tokenType: assetIdx === 0n ? 1n : 0n, strike: loanStrike })
    .build()
}

/** A short call and its quote-token advance share one position and lifecycle. */
export function buildEarnCoveredCallTokenId(args: Parameters<typeof buildCoveredCallTokenId>[0]) {
  return createTokenIdBuilder(args.poolId)
    .addCall({
      asset: args.assetIdx,
      optionRatio: 1n,
      isLong: false,
      strike: args.strike,
      width: args.width,
    })
    .addLoan({
      asset: args.assetIdx,
      tokenType: args.assetIdx === 0n ? 1n : 0n,
      strike: args.loanStrike,
    })
    .build()
}

export function isEarnCoveredCallTokenId(tokenId: bigint): boolean {
  const { legs } = decodeTokenId(tokenId)
  const call = legs.find((leg) => leg.width > 0n)
  const loan = legs.find((leg) => leg.width === 0n)
  return (
    legs.length === 2 &&
    call !== undefined &&
    loan !== undefined &&
    !call.isLong &&
    call.tokenType === call.asset &&
    call.optionRatio === 1n &&
    !loan.isLong &&
    loan.asset === call.asset &&
    loan.tokenType !== call.asset &&
    loan.optionRatio === 1n
  )
}

/**
 * The largest covered call a deposit of the asset alone can open.
 *
 * An in-range call's requirement is its full size and the mint must clear it times
 * the RiskEngine's mint buffer, after the opening's swap fee, slippage and commission
 * (`costBps` of the size) are paid from the same deposit. The rest of the deposit stays
 * in the account as collateral.
 */
export function getMaxCoveredCallSize(
  deposit: bigint,
  {
    costBps = 50n,
    mintBuffer = DEFAULT_MINT_BUFFER,
  }: { costBps?: bigint; mintBuffer?: MintBufferRatio } = {},
): bigint {
  if (deposit < 0n || costBps < 0n) throw new RangeError('Invalid covered call deposit')
  const { numerator, denominator } = mintBuffer
  // size * (buffer + cost) <= deposit, with the buffer rounded up per token on-chain.
  const size = (deposit * denominator * 10_000n) / (numerator * 10_000n + costBps * denominator)
  return size > 0n ? size - 1n : 0n
}

/**
 * A short call whose mint-time surplus is locked as a quote-token credit until close.
 * Mint with a swap so the asset left over after funding the call's range buys the credit;
 * swap fees and commission are paid from collateral on top.
 */
export function buildUpfrontCoveredCallTokenId({
  poolId,
  assetIdx,
  strike,
  width,
  tickSpacing,
  positionSize,
  currentTick,
  heldTokenIds = [],
  maxCreditNotional,
}: {
  poolId: bigint
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  tickSpacing: bigint
  positionSize: bigint
  currentTick: bigint
  /** Positions the account already holds; the call gets an id that is none of them. */
  heldTokenIds?: readonly bigint[]
  /**
   * The most quote the credit may lock. Given, the credit is the largest the encoding allows
   * that does not exceed it, in place of the surplus valued at `currentTick`.
   */
  maxCreditNotional?: bigint
}) {
  const quoteIdx = assetIdx === 0n ? 1n : 0n
  const call = {
    asset: assetIdx,
    optionRatio: 1n,
    isLong: false,
    tokenType: assetIdx,
    strike,
    width,
  }
  const assetSurplus = -getLegTokenInventory(call, currentTick, positionSize, tickSpacing, assetIdx)
  const quoteOwed = getLegTokenInventory(call, currentTick, positionSize, tickSpacing, quoteIdx)
  const targetNotional =
    maxCreditNotional ?? getCoveredCallAdvance(assetSurplus, currentTick, assetIdx) - quoteOwed
  const creditSize = positionSize * COVERED_CALL_CREDIT_RATIO
  const targetStrike = computeLoanStrikeForNotional({
    positionSize: creditSize,
    targetNotional,
    assetIdx,
  })
  if (targetStrike === undefined)
    throw new RangeError(
      'Upfront covered calls cannot be minted while the call is fully out of the money',
    )
  const encode = (creditStrike: bigint) =>
    createTokenIdBuilder(poolId)
      .addCall({ asset: assetIdx, optionRatio: 1n, isLong: false, strike, width })
      .addCredit({
        asset: assetIdx,
        tokenType: quoteIdx,
        strike: creditStrike,
        optionRatio: COVERED_CALL_CREDIT_RATIO,
      })
      .build()
  // A second call at the same strike and price would reuse the first one's id. Each tick
  // the credit moves changes its notional by a basis point, so take the nearest free one.
  const notionalAt = (creditStrike: bigint) =>
    getCoveredCallCreditNotional({ positionSize, creditStrike, assetIdx, tickSpacing })
  let creditStrike = targetStrike
  let tokenId = encode(creditStrike)
  if (maxCreditNotional === undefined) {
    for (
      let offset = 1n;
      heldTokenIds.includes(tokenId);
      offset = offset > 0n ? -offset : 1n - offset
    ) {
      creditStrike = targetStrike - offset
      tokenId = encode(creditStrike)
    }
  } else {
    // A capped credit only moves toward a smaller notional: the contract rounds the amount
    // it locks up, and a held id is passed over the same way.
    const smaller = assetIdx === 0n ? -1n : 1n
    while (notionalAt(creditStrike) > maxCreditNotional || heldTokenIds.includes(tokenId)) {
      creditStrike += smaller
      if (creditStrike < -887272n || creditStrike > 887272n)
        throw new RangeError('No credit fits under the cap')
      tokenId = encode(creditStrike)
    }
  }
  return { tokenId, creditStrike, upfrontQuote: notionalAt(creditStrike) }
}

export function isUpfrontCoveredCallTokenId(tokenId: bigint): boolean {
  const { legs } = decodeTokenId(tokenId)
  const call = legs.find((leg) => leg.width > 0n)
  const credit = legs.find((leg) => leg.width === 0n)
  return (
    legs.length === 2 &&
    call !== undefined &&
    credit !== undefined &&
    !call.isLong &&
    call.tokenType === call.asset &&
    call.optionRatio === 1n &&
    credit.isLong &&
    credit.asset === call.asset &&
    credit.tokenType !== call.asset &&
    (credit.optionRatio === 1n || credit.optionRatio === COVERED_CALL_CREDIT_RATIO)
  )
}

/** True when the token carries the credit-leg optionRatio that only covered call builders mint. */
export function hasCoveredCallFingerprint(tokenId: bigint): boolean {
  return decodeTokenId(tokenId).legs.some(
    (leg) => leg.width === 0n && leg.isLong && leg.optionRatio === COVERED_CALL_CREDIT_RATIO,
  )
}

/** Fingerprinted covered calls in a positionIdList; ratio-1 credits minted earlier are excluded. */
export function findCoveredCallTokenIds(positionIdList: readonly bigint[]): Set<bigint> {
  return new Set(positionIdList.filter(hasCoveredCallFingerprint))
}

type FundingTracker = Pick<CollateralTracker, 'totalAssets' | 'insideAMM' | 'symbol' | 'decimals'>

/** Quote reserves needed to fund the call's LP inventory and withdraw its linked advance. */
export function getEarnCoveredCallLiquidity({
  pool,
  tokenId,
  positionSize,
}: {
  pool: Pick<Pool, 'currentTick' | 'tickSpacing'> & {
    collateralTracker0: FundingTracker
    collateralTracker1: FundingTracker
  }
  tokenId: bigint
  positionSize: bigint
}) {
  const { legs } = decodeTokenId(tokenId)
  const call = legs.find((leg) => leg.width > 0n)
  const loan = legs.find((leg) => leg.width === 0n)
  if (!isEarnCoveredCallTokenId(tokenId) || !call || !loan || positionSize <= 0n)
    throw new RangeError('Expected a positive Earn covered call position')
  const assetIdx = call.asset === 0n ? 0n : 1n
  const quoteIndex = assetIdx === 0n ? 1n : 0n
  const tracker = quoteIndex === 0n ? pool.collateralTracker0 : pool.collateralTracker1
  const inventory = getLegTokenInventory(
    call,
    pool.currentTick,
    positionSize,
    pool.tickSpacing,
    quoteIndex,
  )
  const advance = getCoveredCallAdvance(positionSize, loan.strike, assetIdx)
  // Reserve one raw unit for Uniswap's upward mint rounding.
  const requiredQuote = inventory + 1n + advance
  // Each tracker starts with one virtual asset that cannot fund a swap or withdrawal.
  const idle = tracker.totalAssets - tracker.insideAMM - 1n
  const availableQuote = idle > 0n ? idle : 0n
  return {
    requiredQuote,
    availableQuote,
    shortfall: requiredQuote > availableQuote ? requiredQuote - availableQuote : 0n,
    symbol: tracker.symbol,
    decimals: tracker.decimals,
  }
}

/** Separate positions allow the call to zap at mint while the advance remains in quote tokens. */
export function buildCoveredCallPositions({
  poolId,
  assetIdx,
  strike,
  width,
  loanStrike,
}: {
  poolId: bigint
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  loanStrike: bigint
}) {
  return {
    tokenId: createTokenIdBuilder(poolId)
      .addCall({ asset: assetIdx, optionRatio: 1n, isLong: false, strike, width })
      .build(),
    loanTokenId: createTokenIdBuilder(poolId)
      .addLoan({ asset: assetIdx, tokenType: assetIdx === 0n ? 1n : 0n, strike: loanStrike })
      .build(),
  }
}

export function getCoveredCallOutcome({
  positionSize,
  assetIdx,
  strike,
  width,
  tickSpacing,
  atTick,
  outstandingAdvance = 0n,
  contributedAsset = positionSize,
}: {
  positionSize: bigint
  assetIdx: 0n | 1n
  strike: bigint
  width: bigint
  tickSpacing: bigint
  atTick: bigint
  outstandingAdvance?: bigint
  contributedAsset?: bigint
}) {
  if (
    positionSize < 0n ||
    contributedAsset < 0n ||
    outstandingAdvance < 0n ||
    width <= 0n ||
    tickSpacing <= 0n
  )
    throw new RangeError('Invalid covered call inputs')
  const leg = {
    asset: assetIdx,
    optionRatio: 1n,
    strike,
    width,
    tokenType: assetIdx,
    isLong: false,
  }
  const range = getLegLiquidityRange(leg, positionSize, tickSpacing)
  const base =
    contributedAsset + getLegTokenInventory(leg, atTick, positionSize, tickSpacing, assetIdx)
  const quote = getLegTokenInventory(
    leg,
    atTick,
    positionSize,
    tickSpacing,
    assetIdx === 0n ? 1n : 0n,
  )
  const netQuote = quote - outstandingAdvance
  return { base, quote, netQuote, repayment: netQuote < 0n ? -netQuote : 0n, ...range }
}

/** Same range-derived premium model used by the trade UI, in quote smallest units. */
export function estimateCoveredCallPremium({
  positionSize,
  assetIdx,
  currentTick,
  strike,
  width,
  tickSpacing,
}: {
  positionSize: bigint
  assetIdx: 0n | 1n
  currentTick: bigint
  strike: bigint
  width: bigint
  tickSpacing: bigint
}) {
  if (positionSize <= 0n || width <= 0n || tickSpacing <= 0n) return 0n
  const tickBase = new QuoteDecimal('1.0001')
  const sign = assetIdx === 0n ? 1n : -1n
  const price = tickBase.pow((sign * currentTick).toString())
  const strikePrice = tickBase.pow((sign * strike).toString())
  const r = tickBase.pow(new QuoteDecimal((width * tickSpacing).toString()).div(4))
  const ivSqrtT = new QuoteDecimal('1.25').mul('2.50662827463').mul(r.minus(1)).div(r.plus(1))
  const d1 = price.div(strikePrice).ln().plus(ivSqrtT.pow(2).div(2)).div(ivSqrtT)
  const theta = price.mul(d1.pow(2).div(-2).exp()).mul(ivSqrtT).div(2).div('2.50662827463')
  return BigInt(
    new QuoteDecimal(positionSize.toString())
      .mul(theta.plus(price.div(1000)))
      .floor()
      .toFixed(0),
  )
}

/** Recognizes short-call strategy shapes; collateral coverage is an account-level constraint. */
export function isCoveredCallTokenId(tokenId: bigint): boolean {
  if (isEarnCoveredCallTokenId(tokenId) || isUpfrontCoveredCallTokenId(tokenId)) return true
  const { legs } = decodeTokenId(tokenId)
  if (legs.length !== 1 && legs.length !== 3) return false
  const call = legs.find((leg) => leg.width > 0n)
  if (!call || call.isLong || call.tokenType !== call.asset || call.optionRatio !== 1n) return false
  if (legs.length === 1) return true
  const credit = legs.find((leg) => leg.width === 0n && leg.isLong)
  const loan = legs.find((leg) => leg.width === 0n && !leg.isLong)
  return (
    credit !== undefined &&
    loan !== undefined &&
    credit.asset === call.asset &&
    credit.tokenType === call.asset &&
    credit.optionRatio === 1n &&
    loan.asset === call.asset &&
    loan.tokenType !== call.asset &&
    loan.optionRatio === 1n
  )
}
