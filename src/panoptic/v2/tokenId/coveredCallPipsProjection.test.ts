import { describe, expect, it } from 'vitest'

import { inferPipsFeeBaseline, projectCoveredCallPips } from './coveredCallPipsProjection'

const inputs = {
  dailyPremiumQuote: '4',
  quoteUsdPrice: '1',
  premiumFeeBps: 250n,
  pointsPerFeeUsd: '16000',
  baselineFeesUsd: '100',
  baselineBoostedFeesUsd: '100',
  multiplierBps: 10_000n,
}

describe('Pips fee baseline from published rewards', () => {
  it('recovers the boosted denominator without treating a wallet boost as extra issuance', () => {
    const baseline = inferPipsFeeBaseline({
      totalFeesUsd: '100',
      pot: '1600000',
      attributedFeesUsd: '15',
      points: '320000',
      multiplierBps: 20_000n,
    })
    expect(baseline?.pointsPerFeeUsd.toFixed()).toBe('16000')
    expect(baseline?.boostedFeesUsd.toFixed()).toBe('150')
  })

  it('preserves a boost shared by all accounts as a no-op', () => {
    const baseline = inferPipsFeeBaseline({
      totalFeesUsd: '100',
      pot: '1600000',
      attributedFeesUsd: '10',
      points: '160000',
      multiplierBps: 20_000n,
    })
    expect(baseline?.boostedFeesUsd.toFixed()).toBe('200')
    expect(
      projectCoveredCallPips({
        ...inputs,
        baselineBoostedFeesUsd: baseline?.boostedFeesUsd ?? '0',
        multiplierBps: 20_000n,
      })?.dailyPips.toFixed(),
    ).toBe('1600')
  })

  it.each([
    { totalFeesUsd: '0' },
    { pot: '0' },
    { attributedFeesUsd: '0' },
    { points: '0' },
    { points: 'NaN' },
    { multiplierBps: 0n },
  ])('withholds an unusable sample for case %#', (override) => {
    expect(
      inferPipsFeeBaseline({
        totalFeesUsd: '100',
        pot: '1600000',
        attributedFeesUsd: '10',
        points: '160000',
        multiplierBps: 10_000n,
        ...override,
      }),
    ).toBeUndefined()
  })
})

describe('covered call Pips projection', () => {
  it('awards Pips on protocol fees instead of the whole streaming premium', () => {
    const result = projectCoveredCallPips({ ...inputs, openingCommissionQuote: '0.45' })
    expect(result?.dailyFeesUsd.toFixed()).toBe('0.1')
    expect(result?.dailyPips.toFixed()).toBe('1600')
    expect(result?.openingPips?.toFixed()).toBe('7200')
  })

  it('a boost shared by every account leaves the Pips rate unchanged', () => {
    const result = projectCoveredCallPips({
      ...inputs,
      baselineBoostedFeesUsd: '200',
      multiplierBps: 20_000n,
    })
    expect(result?.dailyPips.toFixed()).toBe('1600')
  })

  it('accounts for a large new position changing both the pot and boosted denominator', () => {
    const result = projectCoveredCallPips({
      ...inputs,
      dailyPremiumQuote: '4000',
      multiplierBps: 20_000n,
    })
    expect(result?.dailyPips.toNumber()).toBeCloseTo((200 * 16000 * 200) / 300)
  })

  it.each(['2000', '0.5'])(
    'converts a quote token worth $%s to the same USD fee frame',
    (quoteUsdPrice) => {
      const result = projectCoveredCallPips({
        ...inputs,
        dailyPremiumQuote: String(4 / Number(quoteUsdPrice)),
        quoteUsdPrice,
      })
      expect(result?.dailyPips.toFixed()).toBe('1600')
    },
  )

  it('preserves a known zero without manufacturing an opening reward', () => {
    const result = projectCoveredCallPips({ ...inputs, dailyPremiumQuote: '0' })
    expect(result?.dailyPips.toFixed()).toBe('0')
    expect(result?.openingPips).toBeUndefined()
  })

  it.each([
    { dailyPremiumQuote: '-1' },
    { dailyPremiumQuote: 'NaN' },
    { quoteUsdPrice: '0' },
    { quoteUsdPrice: 'Infinity' },
    { baselineBoostedFeesUsd: '0' },
    { baselineFeesUsd: '0' },
    { pointsPerFeeUsd: '-1' },
    { premiumFeeBps: -1n },
    { premiumFeeBps: 10001n },
    { multiplierBps: 0n },
  ])('keeps invalid projection inputs unavailable for case %#', (override) => {
    expect(projectCoveredCallPips({ ...inputs, ...override })).toBeUndefined()
  })
})
