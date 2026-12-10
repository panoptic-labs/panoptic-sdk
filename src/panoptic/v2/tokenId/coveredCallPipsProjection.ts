import Decimal from 'decimal.js'

/** Recover a chain's fee allocation weights from one matching finalized account day. */
export function inferPipsFeeBaseline({
  totalFeesUsd,
  pot,
  attributedFeesUsd,
  points,
  multiplierBps,
}: {
  totalFeesUsd: Decimal.Value
  pot: Decimal.Value
  attributedFeesUsd: Decimal.Value
  points: Decimal.Value
  multiplierBps: bigint
}) {
  const fees = new Decimal(totalFeesUsd)
  const issued = new Decimal(pot)
  const accountFees = new Decimal(attributedFeesUsd)
  const accountPoints = new Decimal(points)
  if (
    [fees, issued, accountFees, accountPoints].some((value) => !value.isFinite() || value.lte(0)) ||
    multiplierBps <= 0n
  )
    return undefined
  return {
    pointsPerFeeUsd: issued.div(fees),
    totalFeesUsd: fees,
    boostedFeesUsd: issued
      .mul(accountFees)
      .mul(multiplierBps.toString())
      .div(10_000)
      .div(accountPoints),
  }
}

/** Project fee-attributed Pips against a finalized chain's fee and boost weights. */
export function projectCoveredCallPips({
  dailyPremiumQuote,
  openingCommissionQuote,
  quoteUsdPrice,
  premiumFeeBps,
  pointsPerFeeUsd,
  baselineFeesUsd,
  baselineBoostedFeesUsd,
  multiplierBps,
}: {
  dailyPremiumQuote: Decimal.Value
  openingCommissionQuote?: Decimal.Value
  quoteUsdPrice: Decimal.Value
  premiumFeeBps: bigint
  pointsPerFeeUsd: Decimal.Value
  baselineFeesUsd: Decimal.Value
  baselineBoostedFeesUsd: Decimal.Value
  multiplierBps: bigint
}) {
  const premium = new Decimal(dailyPremiumQuote)
  const price = new Decimal(quoteUsdPrice)
  const rate = new Decimal(pointsPerFeeUsd)
  const fees = new Decimal(baselineFeesUsd)
  const boostedFees = new Decimal(baselineBoostedFeesUsd)
  if (
    [premium, price, rate, fees, boostedFees].some((value) => !value.isFinite()) ||
    premium.isNegative() ||
    price.lte(0) ||
    rate.isNegative() ||
    fees.lte(0) ||
    boostedFees.lte(0) ||
    premiumFeeBps < 0n ||
    premiumFeeBps > 10_000n ||
    multiplierBps <= 0n
  )
    return undefined
  const multiplier = new Decimal(multiplierBps.toString()).div(10_000)
  const project = (eligibleFees: Decimal) => {
    const weight = eligibleFees.mul(multiplier)
    return fees.plus(eligibleFees).mul(rate).mul(weight).div(boostedFees.plus(weight))
  }
  const dailyFeesUsd = premium.mul(price).mul(premiumFeeBps.toString()).div(10_000)
  const opening =
    openingCommissionQuote === undefined
      ? undefined
      : new Decimal(openingCommissionQuote).mul(price)
  return {
    dailyPips: project(dailyFeesUsd),
    dailyFeesUsd,
    openingPips: opening?.isFinite() && opening.gte(0) ? project(opening) : undefined,
  }
}
