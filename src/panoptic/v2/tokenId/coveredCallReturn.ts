import Decimal from 'decimal.js'

import {
  getCoveredCallAdvance,
  isEarnCoveredCallTokenId,
  isUpfrontCoveredCallTokenId,
} from './coveredCall'
import { decodeTokenId } from './decode'

const BenchmarkDecimal = Decimal.clone({ precision: 80 })

/** Opposite funding benchmark at the same opening value; excludes hypothetical swap costs. */
export function getCoveredCallEntryBenchmark({
  asset,
  quote,
  price,
  openingMix,
}: {
  asset: Decimal.Value
  quote: Decimal.Value
  price: Decimal.Value
  openingMix?: { asset: Decimal.Value; quote: Decimal.Value }
}) {
  const base = new BenchmarkDecimal(asset)
  const other = new BenchmarkDecimal(quote)
  const openingPrice = new BenchmarkDecimal(price)
  if (
    !base.isFinite() ||
    base.lt(0) ||
    !other.isFinite() ||
    other.lt(0) ||
    !openingPrice.isFinite() ||
    openingPrice.lte(0)
  )
    return undefined
  const value = base.mul(openingPrice).plus(other)
  if (value.lte(0)) return undefined
  if (other.gt(0)) return { asset: value.div(openingPrice), quote: new BenchmarkDecimal(0) }
  if (!openingMix) return undefined
  const mixAsset = new BenchmarkDecimal(openingMix.asset)
  const mixQuote = new BenchmarkDecimal(openingMix.quote)
  if (!mixAsset.isFinite() || mixAsset.lte(0) || !mixQuote.isFinite() || mixQuote.lte(0))
    return undefined
  const scale = value.div(mixAsset.mul(openingPrice).plus(mixQuote))
  return { asset: mixAsset.mul(scale), quote: mixQuote.mul(scale) }
}

/** The asset amount sold by the call, independent of its funding deposits. */
export function getCoveredCallNotional(tokenId: bigint, positionSize: bigint) {
  if (
    !(isEarnCoveredCallTokenId(tokenId) || isUpfrontCoveredCallTokenId(tokenId)) ||
    positionSize <= 0n
  )
    throw new RangeError('Expected a covered-call notional')
  const call = decodeTokenId(tokenId).legs.find((leg) => leg.width > 0n)
  if (!call) throw new RangeError('Missing covered-call leg')
  return {
    assetIdx: call.asset === 0n ? (0n as const) : (1n as const),
    amount: positionSize * call.optionRatio,
  }
}

/** Exclude opening collateral outside the call's notional from its closing estimate. */
export function getCoveredCallPositionProceeds(
  proceeds: { token0: bigint; token1: bigint },
  capital: { excluded0: bigint; excluded1: bigint },
  settlement?: { tokenIndex: 0n | 1n; amountIn: bigint; amountOut: bigint },
) {
  let { excluded0, excluded1 } = capital
  if (excluded0 < 0n || excluded1 < 0n) return undefined
  if (settlement) {
    if (settlement.amountIn <= 0n || settlement.amountOut < 0n) return undefined
    const exclusion = settlement.tokenIndex === 0n ? excluded0 : excluded1
    const remaining = settlement.tokenIndex === 0n ? proceeds.token0 : proceeds.token1
    const total = remaining + settlement.amountIn
    if (exclusion > total) return undefined
    const sold = (exclusion * settlement.amountIn + total - 1n) / total
    const converted = (sold * settlement.amountOut + settlement.amountIn - 1n) / settlement.amountIn
    if (settlement.tokenIndex === 0n) {
      excluded0 -= sold
      excluded1 += converted
    } else {
      excluded1 -= sold
      excluded0 += converted
    }
  }
  if (proceeds.token0 < excluded0 || proceeds.token1 < excluded1) return undefined
  return { token0: proceeds.token0 - excluded0, token1: proceeds.token1 - excluded1 }
}

/** Asset-denominated change against contributed capital, valued at the same tick. */
export function getCoveredCallDepositReturn({
  deposit0,
  deposit1,
  balance0,
  balance1,
  assetIdx,
  currentTick,
}: {
  deposit0: bigint
  deposit1: bigint
  balance0: bigint
  balance1: bigint
  assetIdx: 0n | 1n
  currentTick: bigint
}) {
  if ([deposit0, deposit1, balance0, balance1].some((amount) => amount < 0n))
    throw new RangeError('Covered call balances must not be negative')
  const inAsset = (token0: bigint, token1: bigint) =>
    assetIdx === 0n
      ? token0 + getCoveredCallAdvance(token1, currentTick, 1n)
      : token1 + getCoveredCallAdvance(token0, currentTick, 0n)
  const deposited = inAsset(deposit0, deposit1)
  const value = inAsset(balance0, balance1)
  const change = value - deposited
  const percent =
    deposited > 0n
      ? new Decimal(change.toString()).div(deposited.toString()).mul(100).toFixed()
      : undefined
  return { deposited, value, change, percent }
}

/** Subtract earned premium from the asset-denominated closing value. */
export function getCoveredCallMarkToMarket({
  balance0,
  balance1,
  premium0,
  premium1,
  assetIdx,
  currentTick,
}: {
  balance0: bigint
  balance1: bigint
  premium0: bigint
  premium1: bigint
  assetIdx: 0n | 1n
  currentTick: bigint
}) {
  if (balance0 < 0n || balance1 < 0n)
    throw new RangeError('Covered call balances must not be negative')
  const assetValue = (token0: bigint, token1: bigint) =>
    assetIdx === 0n
      ? token0 + getCoveredCallAdvance(token1, currentTick, 1n)
      : token1 + getCoveredCallAdvance(token0, currentTick, 0n)
  const totalAsset = assetValue(balance0, balance1)
  const premiumAsset = assetValue(premium0, premium1)
  const premiumQuote =
    assetIdx === 0n
      ? premium1 + getCoveredCallAdvance(premium0, currentTick, 0n)
      : premium0 + getCoveredCallAdvance(premium1, currentTick, 1n)
  const totalQuote =
    assetIdx === 0n
      ? balance1 + getCoveredCallAdvance(balance0, currentTick, 0n)
      : balance0 + getCoveredCallAdvance(balance1, currentTick, 1n)
  return {
    totalAsset,
    excludingPremiumAsset: totalAsset - premiumAsset,
    excludingPremiumQuote: totalQuote - premiumQuote,
    premiumAsset,
    premiumQuote,
  }
}
