import Decimal from 'decimal.js'

const HOUR = 3600
const WINDOW_HOURS = 720
/** A pool younger than the window qualifies once it has traded for a week. */
const MIN_HISTORY_HOURS = 168
const LOG_TICK = Math.log(1.0001)
const YEAR = 365 * 86400

/**
 * Annualized realized volatility of time-ordered closes: the sum of squared log returns over
 * the time they span. Gaps need no filling: a flat (forward-filled) bucket adds nothing to
 * either. Defined from two observations at different times, however noisy that is, once the
 * price has moved: a flat series has no measurable volatility, and a zero would collapse every
 * forecast onto the spot price.
 */
export function realizedSigmaAnnual(
  observations: readonly { timestamp: number; tick: number }[],
): number | undefined {
  const first = observations[0]
  const last = observations.at(-1)
  const elapsed = first && last ? last.timestamp - first.timestamp : 0
  if (!(elapsed > 0)) return undefined
  let sumSquares = 0
  for (let i = 1; i < observations.length; i++) {
    const previous = observations[i - 1]
    const point = observations[i]
    if (previous && point) sumSquares += ((point.tick - previous.tick) * LOG_TICK) ** 2
  }
  return sumSquares > 0 ? Math.sqrt((sumSquares * YEAR) / elapsed) : undefined
}

/**
 * Analyze recorded hourly ticks without inventing observations for missing hours.
 *
 * The window is the last 30 days, or the time since the pool was created when `createdAt`
 * (seconds) puts its creation inside that window: coverage is judged against that span, which
 * must be at least a week long. Without `createdAt`, history starting late in the window is a
 * gap (e.g. an incomplete index), not a young pool. `complete` reports that check; it decides
 * whether the caller should verify and fill the history, never whether volatility is measured:
 * `sigmaAnnual` uses whatever hours were recorded, from two of them.
 */
export function hourlyMarketHistory({
  samples,
  endTime,
  currentTick,
  baseIsToken0,
  createdAt,
}: {
  samples: readonly { timestamp: number; tick: number }[]
  endTime: number
  currentTick: number
  baseIsToken0: boolean
  /** On-chain creation time of the pool, in seconds, when known. */
  createdAt?: number
}) {
  const end = Math.floor(endTime / HOUR) * HOUR
  const windowStart = end - WINDOW_HOURS * HOUR
  // A pool created inside the window has no earlier history to miss: start at its first full hour.
  const listedInWindow =
    createdAt !== undefined && Number.isFinite(createdAt) && createdAt > windowStart
  const start = listedInWindow ? Math.min(end, Math.ceil(createdAt / HOUR) * HOUR) : windowStart
  const historyHours = (end - start) / HOUR
  const hours = new Map<number, number>()
  for (const { timestamp, tick } of samples) {
    if (
      !Number.isSafeInteger(timestamp) ||
      timestamp % HOUR !== 0 ||
      timestamp < start ||
      timestamp >= end ||
      !Number.isInteger(tick) ||
      Math.abs(tick) > 887272
    )
      continue
    hours.set(timestamp, tick)
  }
  const observations = [...hours].sort(([a], [b]) => a - b)
  const first = observations[0]
  const last = observations.at(-1)
  const fresh = last !== undefined && last[0] >= end - 3 * HOUR
  // A young pool may open quietly; an established one must have history from the window start.
  const spansWindow = first !== undefined && (listedInWindow || first[0] <= start + 3 * HOUR)
  const complete =
    historyHours >= MIN_HISTORY_HOURS && hours.size >= historyHours * 0.9 && spansWindow && fresh
  const sigmaAnnual = realizedSigmaAnnual(
    observations.map(([timestamp, tick]) => ({ timestamp, tick })),
  )
  const elapsed = first && last ? last[0] - first[0] : 0
  const priorTick = hours.get(end - 25 * HOUR)
  const direction = baseIsToken0 ? 1 : -1
  const change24h =
    priorTick !== undefined &&
    fresh &&
    Number.isInteger(currentTick) &&
    Math.abs(currentTick) <= 887272
      ? Math.expm1(direction * (currentTick - priorTick) * LOG_TICK) * 100
      : undefined
  const chart = observations
    .filter(([timestamp]) => timestamp >= end - 24 * HOUR)
    .map(([timestamp, tick]) => ({
      timestamp,
      value: Math.exp(direction * (tick - (first?.[1] ?? tick)) * LOG_TICK),
    }))
  return {
    sigmaAnnual,
    complete,
    /** Days between the first and last recorded hour: the span `sigmaAnnual` is measured over. */
    measuredDays: elapsed / 86400,
    change24h,
    chart,
    sampleCount: hours.size,
    expectedCount: historyHours,
    /** Days of history the volatility is measured over: 30, or fewer for a pool created since. */
    historyDays: historyHours / 24,
    // A pool created within the current hour has an empty window: no coverage yet, not NaN.
    coveragePercent:
      historyHours > 0 ? new Decimal(hours.size).div(historyHours).mul(100).toFixed(1) : '0.0',
  }
}
