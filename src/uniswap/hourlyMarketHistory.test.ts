import { expect, it } from 'vitest'

import { hourlyMarketHistory, realizedSigmaAnnual } from './hourlyMarketHistory'
import { pInRangeAt, pStayBelow } from './rangeProbability'

const endTime = 3600 * 1000
const samples = Array.from({ length: 720 }, (_, i) => ({
  timestamp: endTime - (720 - i) * 3600,
  tick: i % 2 === 0 ? 10 : 20,
}))
const input = { samples, endTime, currentTick: 30, baseIsToken0: true }
it('annualizes squared log returns by actual elapsed time', () => {
  const result = hourlyMarketHistory(input)
  expect(result.sigmaAnnual).toBeCloseTo(10 * Math.log(1.0001) * Math.sqrt(365 * 24), 10)
  expect(result.coveragePercent).toBe('100.0')
})
it('is independent of token decimals and handles both token orderings', () => {
  const direct = hourlyMarketHistory(input)
  const inverse = hourlyMarketHistory({ ...input, baseIsToken0: false })
  expect(inverse.sigmaAnnual).toBe(direct.sigmaAnnual)
  expect((1 + (direct.change24h ?? 0) / 100) * (1 + (inverse.change24h ?? 0) / 100)).toBeCloseTo(1)
})
it('deduplicates, excludes partial hours and invalid ticks, and retains gaps in time', () => {
  expect(
    hourlyMarketHistory({
      ...input,
      samples: [
        ...samples,
        ...samples,
        { timestamp: endTime, tick: 100 },
        { timestamp: endTime - 1, tick: NaN },
      ],
    }),
  ).toEqual(hourlyMarketHistory(input))
  const sparse = hourlyMarketHistory({ ...input, samples: samples.filter((_, i) => i !== 1) })
  expect(sparse.sampleCount).toBe(719)
  expect(sparse.sigmaAnnual).toBeLessThan(hourlyMarketHistory(input).sigmaAnnual ?? 0)
})
it('flags sparse, short or stale history as incomplete but still measures its volatility', () => {
  for (const subset of [
    samples.slice(4),
    samples.slice(0, -3),
    samples.filter((_, i) => i % 4 !== 0),
  ]) {
    const result = hourlyMarketHistory({ ...input, samples: subset })
    expect(result.complete).toBe(false)
    expect(result.sigmaAnnual).toBeGreaterThan(0)
  }
  expect(hourlyMarketHistory(input).complete).toBe(true)
})
it('measures volatility from two observations and none from fewer', () => {
  const two = samples.slice(-2)
  const result = hourlyMarketHistory({ ...input, samples: two })
  expect(result.sigmaAnnual).toBeCloseTo(10 * Math.log(1.0001) * Math.sqrt(365 * 24), 10)
  expect(result.measuredDays).toBeCloseTo(1 / 24)
  expect(hourlyMarketHistory({ ...input, samples: samples.slice(-1) }).sigmaAnnual).toBeUndefined()
  expect(hourlyMarketHistory({ ...input, samples: [] }).sigmaAnnual).toBeUndefined()
})
it('annualizes minute closes by their elapsed time', () => {
  const minutes = Array.from({ length: 61 }, (_, i) => ({ timestamp: i * 60, tick: i % 2 ? 1 : 0 }))
  expect(realizedSigmaAnnual(minutes)).toBeCloseTo(Math.log(1.0001) * Math.sqrt(365 * 24 * 60), 10)
  expect(realizedSigmaAnnual(minutes.slice(0, 1))).toBeUndefined()
  expect(realizedSigmaAnnual(minutes.map((point) => ({ ...point, tick: 5 })))).toBeUndefined()
})
it('omits 24h change when the reference close is missing', () => {
  expect(
    hourlyMarketHistory({
      ...input,
      samples: samples.filter((point) => point.timestamp !== endTime - 25 * 3600),
    }).change24h,
  ).toBeUndefined()
})
it('distinguishes staying below throughout from ending below', () => {
  const args = { spot: 100, strike: Math.exp(0.2) * 100, sigmaAnnual: 0.2, tYears: 1 }
  expect(pStayBelow(args)).toBeCloseTo(0.68268949, 6)
  expect(pStayBelow(args)).toBeLessThan(pInRangeAt({ ...args, lower: 0, upper: args.strike }))
})
it('handles crossed barriers, zero volatility, short horizons and invalid inputs', () => {
  const args = { spot: 100, strike: 110, sigmaAnnual: 0.5, tYears: 1 }
  expect(pStayBelow({ ...args, strike: 100 })).toBe(0)
  expect(pStayBelow({ ...args, strike: 90 })).toBe(0)
  expect(pStayBelow({ ...args, sigmaAnnual: 0 })).toBe(1)
  expect(pStayBelow({ ...args, tYears: 0 })).toBe(1)
  expect(pStayBelow({ ...args, sigmaAnnual: NaN })).toBeUndefined()
  expect(pStayBelow({ ...args, tYears: -1 })).toBeUndefined()
  expect(pStayBelow({ ...args, sigmaAnnual: 1 })).toBeLessThan(pStayBelow(args) ?? 0)
  expect(pStayBelow({ ...args, tYears: 2 })).toBeLessThan(pStayBelow(args) ?? 0)
})

it('allows small edge gaps without discarding otherwise sufficient history', () => {
  for (const subset of [samples.slice(1), samples.slice(0, -1)]) {
    const result = hourlyMarketHistory({ ...input, samples: subset })
    expect(result.complete).toBe(true)
    expect(result.change24h).toBeDefined()
  }
})

it('measures a pool created inside the window from its creation', () => {
  const listed = samples.slice(-291)
  const createdAt = (listed[0]?.timestamp ?? 0) - 1800
  const result = hourlyMarketHistory({ ...input, samples: listed, createdAt })
  expect(result.sigmaAnnual).toBeCloseTo(10 * Math.log(1.0001) * Math.sqrt(365 * 24), 10)
  expect(result.expectedCount).toBe(291)
  expect(result.historyDays).toBeCloseTo(291 / 24)
  expect(result.coveragePercent).toBe('100.0')
  const week = samples.slice(-168)
  expect(
    hourlyMarketHistory({ ...input, samples: week, createdAt: week[0]?.timestamp }).complete,
  ).toBe(true)
  const young = hourlyMarketHistory({
    ...input,
    samples: samples.slice(-167),
    createdAt: samples.at(-167)?.timestamp,
  })
  expect(young.complete).toBe(false)
  expect(young.sigmaAnnual).toBeGreaterThan(0)
  expect(hourlyMarketHistory({ ...input, createdAt: 0 }).historyDays).toBe(30)
})
it('treats late-starting history of an established or unknown-age pool as incomplete', () => {
  const late = samples.slice(-291)
  for (const createdAt of [undefined, endTime - 720 * 3600 - 1]) {
    const result = hourlyMarketHistory({ ...input, samples: late, createdAt })
    expect(result.complete).toBe(false)
    expect(result.sigmaAnnual).toBeGreaterThan(0)
    expect(result.historyDays).toBe(30)
    expect(result.coveragePercent).toBe('40.4')
  }
})
it('reports zero coverage for a pool created within the current hour', () => {
  for (const createdAt of [endTime - 600, endTime + 600]) {
    const result = hourlyMarketHistory({ ...input, samples: [], createdAt })
    expect(result.sigmaAnnual).toBeUndefined()
    expect(result.historyDays).toBe(0)
    expect(result.coveragePercent).toBe('0.0')
  }
})
