import { describe, expect, it } from 'vitest'

import { rangeTimeDistribution } from './rangeTimeDistribution'

const point = (timestamp: bigint, price: string) => ({ timestamp, price })

describe('rangeTimeDistribution', () => {
  it('weights irregular observations by elapsed time and splits boundary crossings', () => {
    const result = rangeTimeDistribution({
      points: [point(0n, '50'), point(20n, '50'), point(40n, '250'), point(100n, '250')],
      lower: '100',
      upper: '200',
    })
    expect(result?.percentages).toEqual([25, 10, 65])
    expect(result?.histogram.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1)
  })

  it('rounds all three zones to exactly 100%', () => {
    const result = rangeTimeDistribution({
      points: [point(0n, '1'), point(3n, '4')],
      lower: '2',
      upper: '3',
    })
    expect(result?.percentages).toEqual([34, 33, 33])
  })

  it('handles both asset frames and several leg ranges independently', () => {
    for (const inverse of [false, true]) {
      const prices = inverse ? ['4', '1'] : ['1', '4']
      const ranges = inverse
        ? [
            ['1.3333333333333333333', '2'],
            ['2', '4'],
          ]
        : [
            ['2', '3'],
            ['1', '2'],
          ]
      for (const [lower, upper] of ranges) {
        const result = rangeTimeDistribution({
          points: [point(0n, prices[0]), point(100n, prices[1])],
          lower,
          upper,
        })
        expect(result?.percentages.reduce((sum, value) => sum + value, 0)).toBe(100)
        expect(result?.histogram.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1)
      }
    }
  })

  it('includes the lower boundary, excludes the upper, and supports full range', () => {
    for (const [price, expected] of [
      ['100', [0, 100, 0]],
      ['200', [0, 0, 100]],
    ] as const) {
      expect(
        rangeTimeDistribution({
          points: [point(0n, price), point(10n, price)],
          lower: '100',
          upper: '200',
        })?.percentages,
      ).toEqual(expected)
    }
    expect(
      rangeTimeDistribution({ points: [point(0n, '1'), point(10n, '10000')], lower: '0' })
        ?.percentages,
    ).toEqual([0, 100, 0])
  })

  it('rejects invalid or nonchronological observations', () => {
    expect(rangeTimeDistribution({ points: [], lower: '1' })).toBeUndefined()
    expect(
      rangeTimeDistribution({ points: [point(1n, '1'), point(1n, '2')], lower: '1' }),
    ).toBeUndefined()
    expect(
      rangeTimeDistribution({ points: [point(0n, '0'), point(1n, '2')], lower: '1' }),
    ).toBeUndefined()
  })

  it('excludes a stationary upper-bound price without rounding it through addition', () => {
    const upper = '1.000000000000000000001'
    expect(
      rangeTimeDistribution({ points: [point(0n, upper), point(100n, upper)], lower: '1', upper })
        ?.percentages,
    ).toEqual([0, 0, 100])
  })
})
