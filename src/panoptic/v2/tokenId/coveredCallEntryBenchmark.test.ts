import Decimal from 'decimal.js'
import { formatUnits } from 'viem'
import { describe, expect, it } from 'vitest'

import {
  buildUpfrontCoveredCallTokenId,
  getCoveredCallAdvance,
  getCoveredCallOutcome,
} from './coveredCall'
import { getCoveredCallEntryBenchmark } from './coveredCallReturn'
import { decodeTokenId } from './decode'

describe('covered call entry benchmark', () => {
  it('converts mixed funding into the asset at the opening price', () => {
    const result = getCoveredCallEntryBenchmark({ asset: '0.5', quote: '500', price: '2000' })
    expect(result?.asset.toFixed()).toBe('0.75')
    expect(result?.quote.toFixed()).toBe('0')
  })

  it('scales the opening mix to preserve the single-asset entry value', () => {
    const result = getCoveredCallEntryBenchmark({
      asset: '1',
      quote: '0',
      price: '2000',
      openingMix: { asset: '0.4', quote: '600' },
    })
    expect(result?.asset.toFixed(12)).toBe('0.571428571429')
    expect(result?.quote.toFixed(12)).toBe('857.142857142857')
    expect(result?.asset.mul(2000).plus(result.quote).toFixed(18)).toBe('2000.000000000000000000')
  })

  it('preserves balances above Number precision and small quote contributions', () => {
    const result = getCoveredCallEntryBenchmark({
      asset: '9007199254740993',
      quote: '0.000001',
      price: '1',
    })
    expect(result?.asset.toFixed()).toBe('9007199254740993.000001')
  })

  it.each([0n, 1n] as const)(
    'uses the call leg of a mixed-decimal credit-backed position in asset frame %s',
    (assetIdx) => {
      const tick = assetIdx === 0n ? -200000n : 200000n
      const positionSize = 10n ** 18n
      const { tokenId } = buildUpfrontCoveredCallTokenId({
        poolId: 10n << 48n,
        assetIdx,
        strike: tick,
        width: 10n,
        tickSpacing: 10n,
        positionSize,
        currentTick: tick,
      })
      const legs = decodeTokenId(tokenId).legs
      expect(legs).toHaveLength(2)
      const call = legs.find((leg) => leg.width > 0n)
      if (!call) throw new Error('Missing covered call leg')
      const mix = getCoveredCallOutcome({
        positionSize,
        assetIdx,
        strike: call.strike,
        width: call.width,
        tickSpacing: 10n,
        atTick: tick,
      })
      const price = new Decimal(formatUnits(getCoveredCallAdvance(positionSize, tick, assetIdx), 6))
      const result = getCoveredCallEntryBenchmark({
        asset: '1',
        quote: '0',
        price,
        openingMix: { asset: formatUnits(mix.base, 18), quote: formatUnits(mix.quote, 6) },
      })
      expect(result?.asset.gt(0)).toBe(true)
      expect(result?.quote.gt(0)).toBe(true)
      expect(result?.asset.mul(price).plus(result.quote).toFixed(12)).toBe(price.toFixed(12))
    },
  )

  it.each([
    { asset: '0', quote: '0', price: '2000' },
    { asset: '-1', quote: '1', price: '2000' },
    { asset: '1', quote: '-1', price: '2000' },
    { asset: '1', quote: '1', price: '0' },
    { asset: '1', quote: '1', price: 'Infinity' },
    { asset: 'NaN', quote: '1', price: '2000' },
    { asset: '1', quote: '0', price: '2000' },
    { asset: '1', quote: '0', price: '2000', openingMix: { asset: '1', quote: '0' } },
    { asset: '1', quote: '0', price: '2000', openingMix: { asset: '0', quote: '1000' } },
    { asset: '1', quote: '0', price: '2000', openingMix: { asset: '-1', quote: '1000' } },
  ])('does not invent an entry for invalid or one-sided opening data: %j', (input) => {
    expect(getCoveredCallEntryBenchmark(input)).toBeUndefined()
  })
})
