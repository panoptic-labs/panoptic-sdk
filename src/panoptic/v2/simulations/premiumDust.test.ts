import { describe, expect, it } from 'vitest'

import { getPremiumDustTolerance } from './premiumDust'

describe('getPremiumDustTolerance', () => {
  const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  const other = '0x0000000000000000000000000000000000000001'

  it('recognizes Ethereum USDC in either token slot without relaxing other six-decimal assets', () => {
    expect(
      getPremiumDustTolerance(6n, 6n, { chainId: 1, token0Address: usdc, token1Address: other }),
    ).toEqual([4n, 0n])
    expect(
      getPremiumDustTolerance(18n, 6n, { chainId: 1, token0Address: other, token1Address: usdc }),
    ).toEqual([100n, 4n])
  })

  it('requires both the correct chain and precision for USDC', () => {
    const market = { chainId: 1, token0Address: usdc, token1Address: other } as const
    expect(getPremiumDustTolerance(6n, 18n, { ...market, chainId: 8453 })).toEqual([0n, 100n])
    expect(getPremiumDustTolerance(5n, 18n, market)).toEqual([0n, 100n])
  })

  it.each([
    { decimals: [6n, 18n], tolerance: [0n, 100n] },
    { decimals: [18n, 6n], tolerance: [100n, 0n] },
    { decimals: [0n, 8n], tolerance: [0n, 0n] },
    { decimals: [17n, 24n], tolerance: [0n, 100n] },
    { decimals: [18n, 18n], tolerance: [100n, 100n] },
  ] as const)(
    'caps raw dust independently in either token ordering: $decimals',
    ({ decimals, tolerance }) => {
      expect(getPremiumDustTolerance(decimals[0], decimals[1])).toEqual(tolerance)
    },
  )
})
