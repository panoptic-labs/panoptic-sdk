import { describe, expect, it } from 'vitest'

import { getCoveredCallAdvance } from './coveredCall'
import {
  getCoveredCallDepositReturn,
  getCoveredCallMarkToMarket,
  getCoveredCallPositionProceeds,
} from './coveredCallReturn'

describe('covered call return versus contributed capital', () => {
  it.each([0n, 1n] as const)(
    'values both tokens in asset %s without losing raw precision',
    (assetIdx) => {
      const result = getCoveredCallDepositReturn({
        deposit0: 1_000_000n,
        deposit1: 10n ** 18n,
        balance0: 2_000_000n,
        balance1: 10n ** 18n,
        assetIdx,
        currentTick: 200_000n,
      })
      const converted = getCoveredCallAdvance(
        assetIdx === 0n ? 10n ** 18n : 1_000_000n,
        200_000n,
        assetIdx === 0n ? 1n : 0n,
      )
      expect(result.deposited).toBe((assetIdx === 0n ? 1_000_000n : 10n ** 18n) + converted)
      expect(result.change).toBe(assetIdx === 0n ? 1_000_000n : 484_680_305_025_734n)
      expect(Number(result.percent)).toBeGreaterThan(0)
    },
  )
  it('includes converted premium only once in the closing balance', () => {
    expect(
      getCoveredCallDepositReturn({
        deposit0: 0n,
        deposit1: 10n ** 18n,
        balance0: 0n,
        balance1: 1_004_810_100_000_000_000n,
        assetIdx: 1n,
        currentTick: 200_000n,
      }),
    ).toEqual({
      deposited: 10n ** 18n,
      value: 1_004_810_100_000_000_000n,
      change: 4_810_100_000_000_000n,
      percent: '0.48101',
    })
  })
  it('represents losses and an unknown percentage for zero capital', () => {
    const args = {
      deposit0: 100n,
      deposit1: 0n,
      balance0: 90n,
      balance1: 0n,
      assetIdx: 0n as const,
      currentTick: 0n,
    }
    expect(getCoveredCallDepositReturn(args)).toMatchObject({ change: -10n, percent: '-10' })
    expect(getCoveredCallDepositReturn({ ...args, deposit0: 0n }).percent).toBeUndefined()
    expect(() => getCoveredCallDepositReturn({ ...args, balance1: -1n })).toThrow(RangeError)
  })
})

describe('covered call mark-to-market split', () => {
  it.each([0n, 1n] as const)(
    'separates mixed-decimal premium and balances in asset frame %s',
    (assetIdx) => {
      const result = getCoveredCallMarkToMarket({
        balance0: assetIdx === 0n ? 1_001_000_000_000_000_000n : 7_000_000n,
        balance1: assetIdx === 1n ? 1_001_000_000_000_000_000n : 7_000_000n,
        premium0: assetIdx === 0n ? 1_000_000_000_000_000n : 2_000_000n,
        premium1: assetIdx === 1n ? 1_000_000_000_000_000n : 2_000_000n,
        assetIdx,
        currentTick: assetIdx === 0n ? -200_000n : 200_000n,
      })
      expect(result).toEqual({
        totalAsset: 1_004_392_762_135_180_135n,
        premiumAsset: 1_969_360_610_051_467n,
        premiumQuote: 4_063_215n,
        excludingPremiumAsset: 1_002_423_401_525_128_668n,
        excludingPremiumQuote: 2_068_215_670n,
      })
      expect(result.excludingPremiumAsset + result.premiumAsset).toBe(result.totalAsset)
    },
  )
  it('preserves signed premium adjustments and zero premium without changing the closing value', () => {
    const args = {
      balance0: 100n,
      balance1: 50n,
      premium0: 0n,
      premium1: 0n,
      assetIdx: 0n as const,
      currentTick: 0n,
    }
    expect(getCoveredCallMarkToMarket(args)).toEqual({
      totalAsset: 150n,
      premiumAsset: 0n,
      premiumQuote: 0n,
      excludingPremiumAsset: 150n,
      excludingPremiumQuote: 150n,
    })
    expect(getCoveredCallMarkToMarket({ ...args, premium0: -10n })).toMatchObject({
      premiumAsset: -10n,
      excludingPremiumAsset: 160n,
    })
    expect(() => getCoveredCallMarkToMarket({ ...args, balance1: -1n })).toThrow(RangeError)
  })
})

describe('opening excess through a confirmed settlement', () => {
  it.each([0n, 1n] as const)(
    'excludes converted capital when token %s is fully swept',
    (tokenIndex) => {
      const proceeds = {
        token0: tokenIndex === 0n ? 0n : 1000n,
        token1: tokenIndex === 1n ? 0n : 1000n,
      }
      const capital = {
        excluded0: tokenIndex === 0n ? 20n : 0n,
        excluded1: tokenIndex === 1n ? 20n : 0n,
      }
      expect(
        getCoveredCallPositionProceeds(proceeds, capital, {
          tokenIndex,
          amountIn: 100n,
          amountOut: 1000n,
        }),
      ).toEqual({ token0: tokenIndex === 0n ? 0n : 800n, token1: tokenIndex === 1n ? 0n : 800n })
      expect(getCoveredCallPositionProceeds(proceeds, capital)).toBeUndefined()
    },
  )
  it('preserves native subtraction and divides a partial sweep at its execution rate', () => {
    expect(
      getCoveredCallPositionProceeds(
        { token0: 100n, token1: 0n },
        { excluded0: 20n, excluded1: 0n },
      ),
    ).toEqual({ token0: 80n, token1: 0n })
    expect(
      getCoveredCallPositionProceeds(
        { token0: 50n, token1: 500n },
        { excluded0: 20n, excluded1: 0n },
        { tokenIndex: 0n, amountIn: 50n, amountOut: 500n },
      ),
    ).toEqual({ token0: 40n, token1: 400n })
  })
})
