import { describe, expect, it } from 'vitest'

import { priceToTick } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { inRangeLadderStrikes, ladderStrikeSequence } from './ladder'

describe('in-range ladder strikes', () => {
  it.each([0n, 1n] as const)('includes every in-range strike for asset %s', (asset) => {
    for (const [price, assetDecimals, quoteDecimals] of [
      ['1739', 18n, 6n],
      ['0.037', 18n, 18n],
      ['715', 18n, 6n],
    ] as const) {
      for (const [width, tickSpacing] of [
        [72n, 10n],
        [240n, 10n],
        [480n, 10n],
        [3n, 60n],
        [1n, 1n],
      ] as const) {
        const currentTick =
          (asset === 0n ? 1n : -1n) * priceToTick(price, assetDecimals, quoteDecimals)
        const geometry = { width, tickSpacing, orient: { asset, assetDecimals, quoteDecimals } }
        const expected = ladderStrikeSequence({
          ...geometry,
          centerTick: currentTick,
          count: 401,
        })?.filter(({ tick }) => {
          const range = getLegLiquidityRange(
            { asset, strike: tick, width, optionRatio: 1n },
            0n,
            tickSpacing,
          )
          return range.lowerTick < currentTick && currentTick < range.upperTick
        })
        expect(inRangeLadderStrikes({ ...geometry, currentTick })).toEqual(expected)
      }
    }
  })

  it.each([0n, 1n] as const)(
    'excludes exact boundaries and includes strikes on both sides of spot for asset %s',
    (asset) => {
      const orient = { asset, assetDecimals: 18n, quoteDecimals: 6n }
      const currentTick = (asset === 0n ? 1n : -1n) * priceToTick('1739', 18n, 6n)
      const geometry = { orient, width: 240n, tickSpacing: 10n }
      const strikes = inRangeLadderStrikes({ ...geometry, currentTick })
      expect(strikes?.some(({ tick }) => tick < currentTick)).toBe(true)
      expect(strikes?.some(({ tick }) => tick > currentTick)).toBe(true)
      const strike = strikes?.[0]
      if (!strike) throw new Error('Missing in-range strike')
      const range = getLegLiquidityRange(
        { asset, strike: strike.tick, width: geometry.width, optionRatio: 1n },
        0n,
        geometry.tickSpacing,
      )
      for (const boundary of [range.lowerTick, range.upperTick])
        expect(
          inRangeLadderStrikes({ ...geometry, currentTick: boundary })?.some(
            ({ tick }) => tick === strike.tick,
          ),
        ).toBe(false)
    },
  )

  it.each([0n, 1n] as const)('includes reciprocal rungs across price one for asset %s', (asset) => {
    const strikes = inRangeLadderStrikes({
      currentTick: 0n,
      width: 240n,
      tickSpacing: 10n,
      orient: { asset, assetDecimals: 18n, quoteDecimals: 18n },
    })
    const ticks = strikes?.map(({ tick }) => tick)
    expect(ticks).toContain(-100n)
    expect(ticks).toContain(0n)
    expect(ticks).toContain(100n)
  })

  it('returns null outside the canonical ladder', () => {
    expect(
      inRangeLadderStrikes({
        currentTick: priceToTick('2000000', 18n, 6n),
        width: 240n,
        tickSpacing: 10n,
        orient: { asset: 0n, assetDecimals: 18n, quoteDecimals: 6n },
      }),
    ).toBeNull()
  })
})
