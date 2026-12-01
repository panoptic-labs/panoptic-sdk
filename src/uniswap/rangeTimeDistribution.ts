import Decimal from 'decimal.js'

/** Candle-based time estimates, with linear price movement between recorded observations. */
export function rangeTimeDistribution({
  points,
  lower,
  upper,
}: {
  points: readonly { timestamp: bigint; price: string }[]
  lower: string
  upper?: string
}) {
  if (points.length < 2) return undefined
  const observations = points.map((point) => ({ ...point, value: new Decimal(point.price) }))
  if (observations.some((point) => !point.value.isFinite() || point.value.lte(0))) return undefined
  const low = new Decimal(lower)
  const high = upper === undefined ? new Decimal(Infinity) : new Decimal(upper)
  if (!low.isFinite() || low.lt(0) || high.isNaN() || high.lte(low)) return undefined
  const total = observations.at(-1)?.timestamp
  const first = observations[0]
  if (total === undefined || total <= first.timestamp) return undefined
  const duration = new Decimal((total - first.timestamp).toString())
  const prices = observations.map((point) => point.value)
  const domainLow = Decimal.min(...prices, low.gt(0) ? low : prices[0])
  const domainHigh = Decimal.max(...prices, high.isFinite() ? high : prices[0])
  const padding = domainHigh.minus(domainLow).mul('0.04').add(domainHigh.mul('0.000001'))
  const min = Decimal.max(0, domainLow.minus(padding))
  const max = domainHigh.plus(padding)
  const bins = Array.from({ length: 18 }, () => new Decimal(0))
  const zones = [new Decimal(0), new Decimal(0), new Decimal(0)]
  const edges = Array.from({ length: bins.length - 1 }, (_, index) =>
    min.plus(
      max
        .minus(min)
        .mul(index + 1)
        .div(bins.length),
    ),
  )
  for (let index = 1; index < observations.length; index++) {
    const before = observations[index - 1]
    const after = observations[index]
    if (after.timestamp <= before.timestamp) return undefined
    const seconds = new Decimal((after.timestamp - before.timestamp).toString())
    const delta = after.value.minus(before.value)
    const crossings = delta.isZero()
      ? []
      : [...edges, low, high]
          .filter(
            (bound) =>
              bound.gt(Decimal.min(before.value, after.value)) &&
              bound.lt(Decimal.max(before.value, after.value)),
          )
          .map((bound) => bound.minus(before.value).div(delta))
    const fractions = [new Decimal(0), ...crossings, new Decimal(1)].sort((a, b) => a.cmp(b))
    for (let part = 1; part < fractions.length; part++) {
      const start = fractions[part - 1]
      const end = fractions[part]
      const price = delta.isZero()
        ? before.value
        : before.value.plus(delta.mul(start.plus(end).div(2)))
      const elapsed = seconds.mul(end.minus(start))
      const zone = price.lt(low) ? 0 : price.gte(high) ? 2 : 1
      zones[zone] = zones[zone].plus(elapsed)
      const bin = Math.min(
        bins.length - 1,
        Math.max(0, price.minus(min).div(max.minus(min)).mul(bins.length).floor().toNumber()),
      )
      bins[bin] = bins[bin].plus(elapsed)
    }
  }
  const exact = zones.map((seconds) => seconds.div(duration).mul(100))
  const percentages = exact.map((value) => value.floor().toNumber())
  const remainder = 100 - percentages.reduce((sum, value) => sum + value, 0)
  const order = exact
    .map((value, index) => ({ index, fraction: value.minus(value.floor()) }))
    .sort((a, b) => b.fraction.cmp(a.fraction))
  for (const { index } of order.slice(0, remainder)) percentages[index] += 1
  return {
    percentages,
    histogram: bins.map((seconds) => seconds.div(duration).toNumber()),
    domain: [min.toNumber(), max.toNumber()],
  }
}
