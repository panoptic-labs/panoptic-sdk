import { describe, expect, it } from 'vitest'

import { projectCoveredCallFees } from './coveredCallFeeProjection'

describe('covered call fee projection', () => {
  it('includes the current fee boost in both daily fees and APR', () => {
    const projection = projectCoveredCallFees({
      baseDailyPremiumQuote: '0.811',
      currentNotionalQuote: '365',
      spreadMultiplier: '1.25',
    })
    expect(projection.dailyPremiumQuote?.toFixed()).toBe('1.01375')
    expect(projection.apr?.toFixed()).toBe('101.375')
    expect(projection.apr?.toFixed(1)).toBe('101.4')
  })

  it('retains the base rate when no multiplier is available', () => {
    const projection = projectCoveredCallFees({
      baseDailyPremiumQuote: '0.811',
      currentNotionalQuote: '365',
    })
    expect(projection.dailyPremiumQuote?.toFixed()).toBe('0.811')
    expect(projection.apr?.toFixed()).toBe('81.1')
  })

  it.each(['0', '-0.811'])(
    'preserves a zero or negative daily estimate of %s',
    (baseDailyPremiumQuote) => {
      const projection = projectCoveredCallFees({
        baseDailyPremiumQuote,
        currentNotionalQuote: '365',
        spreadMultiplier: '1.25',
      })
      expect(projection.apr?.toFixed()).toBe(baseDailyPremiumQuote === '0' ? '0' : '-101.375')
    },
  )

  it.each(['0', '0.5', 'NaN', 'Infinity'])(
    'does not quote an invalid covered-call multiplier of %s',
    (spreadMultiplier) => {
      expect(
        projectCoveredCallFees({
          baseDailyPremiumQuote: '0.811',
          currentNotionalQuote: '365',
          spreadMultiplier,
        }),
      ).toEqual({ dailyPremiumQuote: undefined, apr: undefined })
    },
  )

  it.each(['0', '-1', 'NaN', 'Infinity'])(
    'keeps known fees without manufacturing APR for notional %s',
    (currentNotionalQuote) => {
      const projection = projectCoveredCallFees({
        baseDailyPremiumQuote: '0.811',
        currentNotionalQuote,
        spreadMultiplier: '1.25',
      })
      expect(projection.dailyPremiumQuote?.toFixed()).toBe('1.01375')
      expect(projection.apr).toBeUndefined()
    },
  )

  it.each([undefined, 'NaN', 'Infinity'])(
    'keeps unavailable or invalid base fees %s unknown',
    (baseDailyPremiumQuote) => {
      expect(
        projectCoveredCallFees({
          baseDailyPremiumQuote,
          currentNotionalQuote: '365',
          spreadMultiplier: '1.25',
        }),
      ).toEqual({ dailyPremiumQuote: undefined, apr: undefined })
    },
  )
})
