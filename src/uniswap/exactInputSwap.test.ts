import { describe, expect, it } from 'vitest'

import { tickToSqrtPriceX96 } from '../panoptic/v2/formatters/tick'
import { findMinimumSwapInput, quoteExactInputSwap } from './exactInputSwap'

// LINK/USDC 0.3% on mainnet, with the amounts QuoterV2 returned for the same state.
const SQRT_PRICE = 230515195215611546680341n
const PROFILE = {
  ticks: [-255180n, -255120n, -255060n, -255000n, -254940n, -254880n, -254820n],
  liquidity: [
    195125610325106439n,
    212612929963462210n,
    212612929963462210n,
    221842905359947731n,
    231817516047507944n,
    231817450933755822n,
    0n,
  ],
}
const quote = (zeroForOne: boolean, amountIn: bigint, profile = PROFILE) =>
  quoteExactInputSwap({ sqrtPriceX96: SQRT_PRICE, profile, feePips: 3000n, zeroForOne, amountIn })

describe('quoteExactInputSwap', () => {
  it('matches the quoter selling token0 across an initialized tick', () => {
    expect(quote(true, 180n * 10n ** 18n)).toEqual({
      amountOut: 1515599735n,
      sqrtPriceX96After: 229968787266391189571989n,
      amountInRemaining: 0n,
    })
  })

  it('matches the quoter selling token1 across an initialized tick', () => {
    expect(quote(false, 2500n * 10n ** 6n)).toEqual({
      amountOut: 293329956662881574439n,
      sqrtPriceX96After: 231378596830112328870781n,
      amountInRemaining: 0n,
    })
  })

  it('returns more for a larger input at a worse average price', () => {
    const small = quote(true, 10n ** 18n)
    const large = quote(true, 100n * 10n ** 18n)
    expect(large.amountOut).toBeGreaterThan(small.amountOut)
    expect(large.amountOut).toBeLessThan(small.amountOut * 100n)
    expect(large.sqrtPriceX96After).toBeLessThan(small.sqrtPriceX96After)
  })

  it('reports the input a profile cannot absorb', () => {
    const down = quote(true, 10n ** 24n)
    expect(down.amountInRemaining).toBeGreaterThan(0n)
    expect(down.sqrtPriceX96After).toBe(tickToSqrtPriceX96(-255180n))
    const up = quote(false, 10n ** 15n)
    expect(up.amountInRemaining).toBeGreaterThan(0n)
    expect(up.sqrtPriceX96After).toBe(tickToSqrtPriceX96(-254820n))
  })

  it('moves through a bucket without liquidity for free', () => {
    const gapped = {
      ticks: PROFILE.ticks,
      liquidity: PROFILE.liquidity.map((value, index) => (index === 2 ? 0n : value)),
    }
    const input = 400n * 10n ** 18n
    const result = quote(true, input, gapped)
    expect(result.sqrtPriceX96After).toBeLessThan(tickToSqrtPriceX96(-255060n))
    expect(result.amountOut).toBeLessThan(quote(true, input).amountOut)
  })

  it('quotes nothing for no input and rejects invalid requests', () => {
    expect(quote(true, 0n)).toEqual({
      amountOut: 0n,
      sqrtPriceX96After: SQRT_PRICE,
      amountInRemaining: 0n,
    })
    expect(() => quote(true, -1n)).toThrow(RangeError)
  })
})

describe('findMinimumSwapInput', () => {
  it('finds the smallest accepted input', () => {
    expect(findMinimumSwapInput(1_000n, (amountIn) => amountIn >= 617n)).toBe(617n)
    expect(findMinimumSwapInput(1n, () => true)).toBe(1n)
  })

  it('finds the smallest input that buys a target output', () => {
    const target = 1_000n * 10n ** 6n
    const input = findMinimumSwapInput(
      10n ** 21n,
      (amountIn) => quote(true, amountIn).amountOut >= target,
    )
    if (input === undefined) throw new Error('expected an input')
    expect(quote(true, input).amountOut).toBeGreaterThanOrEqual(target)
    expect(quote(true, input - 1n).amountOut).toBeLessThan(target)
  })

  it('returns undefined when even the largest input is rejected', () => {
    expect(findMinimumSwapInput(1_000n, () => false)).toBeUndefined()
    expect(findMinimumSwapInput(0n, () => true)).toBeUndefined()
  })
})
