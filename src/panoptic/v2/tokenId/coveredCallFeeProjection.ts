import Decimal from 'decimal.js'

/** Project covered-call fees in one quote-token frame using the current fee multiplier. */
export function projectCoveredCallFees({
  baseDailyPremiumQuote,
  currentNotionalQuote,
  spreadMultiplier = 1,
}: {
  baseDailyPremiumQuote?: Decimal.Value
  currentNotionalQuote: Decimal.Value
  spreadMultiplier?: Decimal.Value
}) {
  const basePremium =
    baseDailyPremiumQuote === undefined ? undefined : new Decimal(baseDailyPremiumQuote)
  const multiplier = new Decimal(spreadMultiplier)
  const premium =
    basePremium?.isFinite() && multiplier.isFinite() && multiplier.gte(1)
      ? basePremium.mul(multiplier)
      : undefined
  const notional = new Decimal(currentNotionalQuote)
  const apr =
    premium === undefined || !notional.isFinite() || notional.lte(0)
      ? undefined
      : premium.div(notional).mul(36500)
  return { dailyPremiumQuote: premium, apr }
}
