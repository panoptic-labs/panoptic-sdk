import { type PublicClient, decodeFunctionData, encodeFunctionResult } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { collateralTrackerV2Abi } from '../../../generated'
import { quoteExactInputSwap } from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import { panopticQueryAbi } from '../abis/panopticQuery'
import { AccountInsolventError, NotEnoughTokensError, PanopticError } from '../errors'
import { tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPoolLiquidities } from '../reads/liquidity'
import { DEFAULT_MINT_BUFFER } from '../reads/mintBuffer'
import { getPool, getRiskParameters } from '../reads/pool'
import { decodeTokenId } from '../tokenId/decode'
import { NO_LOWER_LIQUIDATION_TICK, NO_UPPER_LIQUIDATION_TICK } from '../utils/constants'
import { convertToTokenIndex } from '../utils/priceConvert'
import { type CoveredCallOpenMarket, floorTick } from './coveredCallOpenPlan'
import {
  type LockedCoveredCallOpenRequest,
  draftLockedCoveredCallOpen,
  planLockedCoveredCallOpen,
} from './lockedCoveredCallOpenPlan'
import { simulateDispatch } from './simulateDispatch'
import { PoolLiquidityShortfallError } from './tokenShortfallRecovery'

vi.mock('../reads/pool', () => ({ getPool: vi.fn(), getRiskParameters: vi.fn() }))
vi.mock('../reads/liquidity', () => ({ getPoolLiquidities: vi.fn() }))
vi.mock('./simulateDispatch', () => ({ simulateDispatch: vi.fn() }))

// LINK/USDC 0.3% on mainnet: token0 is the 18-decimal asset, token1 the 6-decimal quote.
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
const MARKET: CoveredCallOpenMarket = {
  poolId: 60n << 48n,
  tickSpacing: 60n,
  currentTick: -254964n,
  sqrtPriceX96: 230515195215611546680341n,
  isV4: false,
  feePips: 3000n,
  idleQuote: 0n,
  profile: PROFILE,
  mintBuffer: DEFAULT_MINT_BUFFER,
  commissionBps: 3n,
}
const LOCK = 100n * 10n ** 18n
const REQUEST: LockedCoveredCallOpenRequest = {
  existingPositionIds: [],
  assetIdx: 0n,
  strike: -254940n,
  width: 10n,
  lockAmount: LOCK,
  slippageBps: 100n,
}
// The same market with the tokens swapped: token1 is the asset, so every tick flips sign.
const MIRRORED_MARKET: CoveredCallOpenMarket = {
  ...MARKET,
  currentTick: 254963n,
  sqrtPriceX96: (1n << 192n) / MARKET.sqrtPriceX96,
  profile: {
    ticks: PROFILE.ticks.map((tick) => -tick).reverse(),
    liquidity: [0n, ...PROFILE.liquidity.slice(0, -1)].reverse(),
  },
}
const MIRRORED_REQUEST: LockedCoveredCallOpenRequest = {
  ...REQUEST,
  assetIdx: 1n,
  strike: 254940n,
}

const drafted = (...args: Parameters<typeof draftLockedCoveredCallOpen>) => {
  const draft = draftLockedCoveredCallOpen(...args)
  if (!draft.available) throw new Error(`${draft.reason}: ${draft.detail}`)
  return draft
}
const commission = (amount: bigint) => (amount * 3n + 9_999n) / 10_000n
/** What the call's range holds once the draft's swap has moved the price. */
const mintedRange = (
  market: CoveredCallOpenMarket,
  request: LockedCoveredCallOpenRequest,
  draft: ReturnType<typeof drafted>,
) => {
  const swap = quoteExactInputSwap({
    sqrtPriceX96: market.sqrtPriceX96,
    profile: market.profile,
    feePips: market.feePips,
    zeroForOne: request.assetIdx === 0n,
    amountIn: draft.swap.amountIn,
  })
  expect(draft.swap.amountOut).toBe(swap.amountOut)
  const range = getLegLiquidityRange(
    { asset: request.assetIdx, optionRatio: 1n, strike: request.strike, width: request.width },
    draft.positionSize,
    market.tickSpacing,
  )
  const held = getAmountsForLiquidity(
    swap.sqrtPriceX96After,
    range.sqrtLower,
    range.sqrtUpper,
    range.liquidity,
  )
  return request.assetIdx === 0n
    ? { asset: held.amount0, quote: held.amount1 }
    : { asset: held.amount1, quote: held.amount0 }
}

describe('draftLockedCoveredCallOpen', () => {
  it.each([
    ['token0', MARKET, REQUEST],
    ['token1', MIRRORED_MARKET, MIRRORED_REQUEST],
  ] as const)(
    'sells what the mint hands back, less the asset commission (asset is %s)',
    (_asset, market, request) => {
      const draft = drafted(market, request, LOCK)
      const freed = draft.positionSize - mintedRange(market, request, draft).asset
      const spent = draft.swap.amountIn + commission(LOCK) + commission(draft.swap.amountIn)
      // The account's asset ends no lower than it started, and within rounding of it.
      expect(spent).toBeLessThanOrEqual(freed)
      expect(freed - spent).toBeLessThan(20n)
    },
  )

  it.each([
    ['token0', MARKET, REQUEST],
    ['token1', MIRRORED_MARKET, MIRRORED_REQUEST],
  ] as const)(
    'asks for the quote the swap leaves the mint short of (asset is %s)',
    (_asset, market, request) => {
      const draft = drafted(market, request, LOCK)
      const { quote } = draft
      expect(quote.required).toBe(quote.swap + quote.commission + quote.cushion + quote.reserved)
      expect(quote.reserved).toBe(0n)
      // The mint takes the range's quote, the credit and the credit's commission.
      const charged =
        mintedRange(market, request, draft).quote +
        draft.upfrontQuote +
        commission(draft.upfrontQuote)
      const uncushioned = charged - draft.swap.amountOut
      expect(quote.required).toBeGreaterThanOrEqual(uncushioned)
      expect(quote.required - quote.cushion).toBeLessThanOrEqual(uncushioned + 16n)
      expect(quote.swap).toBeGreaterThan(0n)
      expect(quote.cushion).toBeGreaterThan(0n)
    },
  )

  it('costs about the same whichever token is the asset', () => {
    const direct = drafted(MARKET, REQUEST, LOCK).quote.required
    const mirrored = drafted(MIRRORED_MARKET, MIRRORED_REQUEST, LOCK).quote.required
    const gap = direct > mirrored ? direct - mirrored : mirrored - direct
    expect(gap * 100n).toBeLessThan(direct)
  })

  it.each([
    ['token0', 'partial', MARKET, REQUEST, 10n ** 18n],
    ['token1', 'partial', MIRRORED_MARKET, MIRRORED_REQUEST, 10n ** 19n],
    ['token0', 'covered', MARKET, REQUEST, LOCK],
    ['token1', 'covered', MIRRORED_MARKET, MIRRORED_REQUEST, LOCK],
  ] as const)(
    'counts all commissions when swap output leaves %s with a %s commission shortfall',
    (_asset, funding, market, request, size) => {
      const reserved = 17n
      const reservedQuote = vi.fn().mockReturnValue(reserved)
      const draft = drafted(
        { ...market, commissionBps: 1n, feePips: 0n },
        { ...request, priceCushionTicks: 0n, reservedQuote },
        size,
        'prefixed-swap',
      )
      const oneBasisPoint = (amount: bigint) => (amount + 9_999n) / 10_000n
      const fullCommission =
        oneBasisPoint(draft.upfrontQuote) +
        convertToTokenIndex(
          oneBasisPoint(size) + oneBasisPoint(draft.swap.amountIn),
          request.assetIdx,
          request.assetIdx === 0n ? 1n : 0n,
          market.sqrtPriceX96,
        )
      const shortfall = draft.quote.required - reserved
      const needed =
        mintedRange({ ...market, feePips: 0n }, request, draft).quote +
        draft.upfrontQuote +
        oneBasisPoint(draft.upfrontQuote) +
        8n
      expect(shortfall).toBe(needed > draft.swap.amountOut ? needed - draft.swap.amountOut : 0n)
      if (funding === 'covered') expect(shortfall).toBe(0n)
      else {
        expect(shortfall).toBeGreaterThan(0n)
        expect(shortfall).toBeLessThan(fullCommission)
      }
      expect(draft.quote.commission).toBeLessThan(fullCommission)
      expect(draft.quote.swap).toBe(0n)
      expect(draft.quote.cushion).toBe(0n)
      expect(shortfall).toBe(draft.quote.commission)
      expect(draft.openingCost).toBe(fullCommission + reserved)
      expect(reservedQuote).toHaveBeenCalledWith(expect.objectContaining({ spent: fullCommission }))
    },
  )

  it('prefixes the swap and mints without swapping', () => {
    const { dispatch, tokenId } = drafted(MARKET, REQUEST, LOCK)
    expect(dispatch.positionIdList).toHaveLength(3)
    expect(dispatch.positionIdList[0]).toBe(dispatch.positionIdList[1])
    expect(dispatch.positionIdList[2]).toBe(tokenId)
    expect(dispatch.finalPositionIdList).toEqual([tokenId])
    const [low, high] = dispatch.tickAndSpreadLimits[2]
    expect(low).toBeLessThan(high)
    // The swap's credit is in the asset; the call's own credit is in the quote token.
    expect(decodeTokenId(dispatch.positionIdList[0]).legs[0].tokenType).toBe(0n)
    expect(decodeTokenId(tokenId).legs.find((leg) => leg.width === 0n)?.tokenType).toBe(1n)
  })

  it('widens the cushion and nothing else when asked for more ticks', () => {
    const narrow = drafted(MARKET, REQUEST, LOCK)
    const wide = drafted(MARKET, { ...REQUEST, priceCushionTicks: 10n }, LOCK)
    expect(wide.swap).toEqual(narrow.swap)
    expect(wide.quote.cushion).toBeGreaterThan(narrow.quote.cushion)
    expect(wide.quote.swap).toBe(narrow.quote.swap)
  })

  it('adds what the caller’s legs spend and lets it amend the dispatch', () => {
    const plain = drafted(MARKET, REQUEST, LOCK)
    const reservedQuote = vi.fn().mockReturnValue(4_500_000n)
    const draft = drafted(
      MARKET,
      {
        ...REQUEST,
        reservedQuote,
        amendDispatch: (dispatch, call) => ({
          ...dispatch,
          positionIdList: [call.quoteValue, ...dispatch.positionIdList],
        }),
      },
      LOCK,
    )
    expect(draft.quote.reserved).toBe(4_500_000n)
    expect(draft.quote.required).toBe(plain.quote.required + 4_500_000n)
    // 100 LINK at about 8.47 USDC.
    expect(draft.quoteValue).toBeGreaterThan(840_000_000n)
    expect(draft.quoteValue).toBeLessThan(850_000_000n)
    expect(reservedQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        positionSize: LOCK,
        quoteValue: draft.quoteValue,
        spent: plain.quote.swap + plain.quote.commission,
      }),
    )
    expect(draft.dispatch.positionIdList[0]).toBe(draft.quoteValue)
  })

  it('scales the quote it asks for with the call', () => {
    const whole = drafted(MARKET, REQUEST, LOCK).quote.required
    const half = drafted(MARKET, REQUEST, LOCK / 2n).quote.required
    expect(half).toBeLessThan(whole)
    expect(half * 3n).toBeGreaterThan(whole)
  })

  it('refuses a call the price is outside of, and an empty one', () => {
    expect(draftLockedCoveredCallOpen(MARKET, { ...REQUEST, strike: -250020n }, LOCK)).toEqual(
      expect.objectContaining({ available: false, reason: 'out-of-range' }),
    )
    expect(draftLockedCoveredCallOpen(MARKET, REQUEST, 0n)).toEqual(
      expect.objectContaining({ available: false, reason: 'too-small' }),
    )
  })

  it('refuses a call the pool cannot fund within the slippage limit', () => {
    expect(draftLockedCoveredCallOpen(MARKET, { ...REQUEST, slippageBps: 1n }, LOCK * 50n)).toEqual(
      expect.objectContaining({ available: false, reason: 'pool-cannot-fund' }),
    )
  })
})

describe('draftLockedCoveredCallOpen, funded from both tokens', () => {
  it.each([
    ['token0', MARKET, REQUEST],
    ['token1', MIRRORED_MARKET, MIRRORED_REQUEST],
  ] as const)(
    'mints without a swap and asks for the range’s share of each token (asset is %s)',
    (_asset, market, request) => {
      const draft = drafted(market, request, LOCK, 'two-sided')
      expect(draft.funding).toBe('two-sided')
      expect(draft.swap.amountIn).toBe(0n)
      expect(draft.absorbed).toBe(0n)
      // A single mint with ascending limits: no swap ahead of it and none inside it.
      expect(draft.dispatch.positionIdList).toEqual([draft.tokenId])
      const [low, high] = draft.dispatch.tickAndSpreadLimits[0]
      expect(low).toBeLessThan(high)
      const atSpot = mintedRange(market, request, draft)
      // The account brings the range's asset (plus the asset commission and a price cushion)
      // and the mint hands back the rest, so the account then holds the call's size.
      const assetRequired = draft.assetRequired ?? 0n
      expect(assetRequired).toBeGreaterThanOrEqual(atSpot.asset + commission(LOCK))
      expect(assetRequired).toBeLessThan(LOCK)
      expect(draft.quote.range).toBeGreaterThanOrEqual(atSpot.quote + draft.upfrontQuote)
      expect(draft.quote.swap).toBe(0n)
      const { swap, commission: fee, cushion, range, reserved } = draft.quote
      expect(draft.quote.required).toBe(swap + fee + cushion + range + reserved)
    },
  )

  it('keeps the whole lock in the account when the call is smaller than it', () => {
    const size = (LOCK * 9n) / 10n
    const whole = drafted(MARKET, REQUEST, LOCK, 'two-sided')
    const reduced = drafted(MARKET, REQUEST, size, 'two-sided')
    const atSpot = mintedRange(MARKET, REQUEST, reduced)
    // What the mint hands back of the smaller call, plus the asset brought, comes to the lock.
    const handedBack = size - atSpot.asset
    const brought = reduced.assetRequired ?? 0n
    expect(brought + handedBack - commission(size)).toBeGreaterThanOrEqual(LOCK)
    // Above it by what the price cushion adds: the range's asset at a slightly lower price.
    expect(brought + handedBack - commission(size) - LOCK).toBeLessThan(LOCK / 100n)
    // A smaller call takes less of the range's asset back, so more is brought for it.
    expect(brought).toBeGreaterThan(whole.assetRequired ?? 0n)
  })

  it.each([
    [MARKET, REQUEST],
    [MIRRORED_MARKET, MIRRORED_REQUEST],
  ])(
    'counts asset-paid commissions and excludes collateral from opening costs',
    (market, request) => {
      const spent: bigint[] = []
      const fee = 123n
      const draft = drafted(
        market,
        {
          ...request,
          reservedQuote: (call) => {
            spent.push(call.spent)
            return fee
          },
        },
        LOCK,
        'two-sided',
      )
      const commissionInQuote = (commission(LOCK) * draft.quoteValue) / LOCK
      expect(spent[0] - draft.quote.commission).toBeGreaterThanOrEqual(commissionInQuote - 1n)
      expect(spent[0] - draft.quote.commission).toBeLessThanOrEqual(commissionInQuote + 1n)
      expect(draft.openingCost).toBe(spent[0] + fee)
      expect(draft.openingCost).toBeLessThan(draft.quote.range)
      expect(draft.absorbed).toBe(0n)
    },
  )

  it('leaves the other modes with no range cost', () => {
    expect(drafted(MARKET, REQUEST, LOCK).quote.range).toBe(0n)
    expect(drafted(MARKET, REQUEST, LOCK, 'prefixed-swap').quote.range).toBe(0n)
    expect(drafted(MARKET, REQUEST, LOCK).assetRequired).toBeUndefined()
  })
})

describe('draftLockedCoveredCallOpen, funded by the mint’s own swap', () => {
  // A PanopticPool holding enough idle quote to front the call's range.
  const liquid = (market: CoveredCallOpenMarket) => ({ ...market, idleQuote: 10n ** 12n })
  const spotRange = (market: CoveredCallOpenMarket, request: LockedCoveredCallOpenRequest) => {
    const range = getLegLiquidityRange(
      { asset: request.assetIdx, optionRatio: 1n, strike: request.strike, width: request.width },
      LOCK,
      market.tickSpacing,
    )
    const held = getAmountsForLiquidity(
      market.sqrtPriceX96,
      range.sqrtLower,
      range.sqrtUpper,
      range.liquidity,
    )
    return request.assetIdx === 0n
      ? { asset: held.amount0, quote: held.amount1 }
      : { asset: held.amount1, quote: held.amount0 }
  }
  const out = (
    market: CoveredCallOpenMarket,
    request: LockedCoveredCallOpenRequest,
    amountIn: bigint,
  ) =>
    quoteExactInputSwap({
      sqrtPriceX96: market.sqrtPriceX96,
      profile: market.profile,
      feePips: market.feePips,
      zeroForOne: request.assetIdx === 0n,
      amountIn,
    }).amountOut

  it.each([
    ['token0', liquid(MARKET), REQUEST],
    ['token1', liquid(MIRRORED_MARKET), MIRRORED_REQUEST],
  ] as const)(
    'mints with a swap that buys the range and the credit and leaves the lock whole (asset is %s)',
    (_asset, market, request) => {
      const draft = drafted(market, request, LOCK)
      expect(draft.funding).toBe('swap-at-mint')
      // One mint, with descending limits: no swap ahead of it.
      expect(draft.dispatch.positionIdList).toEqual([draft.tokenId])
      const [first, second] = draft.dispatch.tickAndSpreadLimits[0]
      expect(first).toBeGreaterThan(second)

      const spot = spotRange(market, request)
      // The mint's swap is the least asset that buys the range's quote and the credit.
      const wanted = spot.quote + draft.upfrontQuote
      expect(out(market, request, draft.swap.amountIn)).toBeGreaterThanOrEqual(wanted)
      expect(out(market, request, draft.swap.amountIn - 10n ** 12n)).toBeLessThan(wanted)
      // It sells no more than the range frees, less the call's commission: the lock is whole,
      // and what the price cushion holds back is a sliver of it.
      const left = LOCK - spot.asset - draft.swap.amountIn - commission(LOCK)
      expect(left).toBeGreaterThanOrEqual(0n)
      expect(left).toBeLessThan(LOCK / 1_000n)
    },
  )

  it('asks the account for the credit’s commission alone and counts the rest as absorbed', () => {
    const atMint = drafted(liquid(MARKET), REQUEST, LOCK)
    const prefixed = drafted(MARKET, REQUEST, LOCK)
    expect(prefixed.funding).toBe('prefixed-swap')
    expect(prefixed.absorbed).toBe(0n)
    expect(atMint.quote).toMatchObject({ swap: 0n, cushion: 0n, reserved: 0n })
    expect(atMint.quote.required).toBe(atMint.quote.commission)
    expect(atMint.quote.commission).toBeLessThan(10_000n)
    // The swap's cost comes out of the credit instead: it is smaller than the prefixed one.
    expect(atMint.upfrontQuote).toBeLessThan(prefixed.upfrontQuote)
    expect(atMint.absorbed).toBeGreaterThan(prefixed.upfrontQuote - atMint.upfrontQuote)
    expect(atMint.absorbed).toBeLessThan(3_000_000n)
  })

  it('tells the caller’s legs everything the opening costs, absorbed or not', () => {
    const spent: bigint[] = []
    const reservedQuote = (call: { spent: bigint }) => {
      spent.push(call.spent)
      return 7n
    }
    const draft = drafted(liquid(MARKET), { ...REQUEST, reservedQuote }, LOCK)
    expect(spent).toEqual([draft.absorbed + draft.quote.commission])
    expect(draft.quote.required).toBe(draft.quote.commission + 7n)
  })

  it('holds back more of the credit for a wider price cushion', () => {
    const narrow = drafted(liquid(MARKET), { ...REQUEST, priceCushionTicks: 0n }, LOCK)
    const wide = drafted(liquid(MARKET), { ...REQUEST, priceCushionTicks: 10n }, LOCK)
    expect(wide.upfrontQuote).toBeLessThan(narrow.upfrontQuote)
    expect(wide.swap.amountIn).toBeLessThan(narrow.swap.amountIn)
  })

  it('gives the call an id the account does not hold', () => {
    const first = drafted(liquid(MARKET), REQUEST, LOCK)
    const second = drafted(
      liquid(MARKET),
      { ...REQUEST, existingPositionIds: [first.tokenId] },
      LOCK,
    )
    expect(second.tokenId).not.toBe(first.tokenId)
    expect(second.upfrontQuote).toBeLessThan(first.upfrontQuote)
  })

  it('swaps ahead of the mint when a V3 pool cannot front the range, and never needs to on V4', () => {
    expect(drafted(MARKET, REQUEST, LOCK).funding).toBe('prefixed-swap')
    expect(drafted({ ...MARKET, isV4: true }, REQUEST, LOCK).funding).toBe('swap-at-mint')
  })

  it('funds the call the way it is told to', () => {
    expect(drafted(liquid(MARKET), REQUEST, LOCK, 'prefixed-swap').funding).toBe('prefixed-swap')
    expect(draftLockedCoveredCallOpen(MARKET, REQUEST, LOCK, 'swap-at-mint')).toMatchObject({
      available: false,
      reason: 'pool-cannot-fund',
    })
  })
})

describe('draftLockedCoveredCallOpen, the mint’s own swap with an asset top-up', () => {
  // A pool whose fee eats more than the surplus the range leaves for the credit.
  const COSTLY = { ...MARKET, idleQuote: 10n ** 12n, feePips: 100_000n }
  const ROOM = { held: 0n, wallet: LOCK }
  /** The asset the call's range holds at the market's price. */
  const spotAssetOf = (market: CoveredCallOpenMarket, request: LockedCoveredCallOpenRequest) => {
    const range = getLegLiquidityRange(
      { asset: request.assetIdx, optionRatio: 1n, strike: request.strike, width: request.width },
      LOCK,
      market.tickSpacing,
    )
    const held = getAmountsForLiquidity(
      market.sqrtPriceX96,
      range.sqrtLower,
      range.sqrtUpper,
      range.liquidity,
    )
    return request.assetIdx === 0n ? held.amount0 : held.amount1
  }

  it('falls back to a swap ahead of the mint where the account brings no top-up', () => {
    expect(drafted(COSTLY, REQUEST, LOCK).funding).toBe('prefixed-swap')
  })

  it('keeps the mint’s swap, with the least credit, and asks for the swap’s cost in the asset', () => {
    const draft = drafted(COSTLY, { ...REQUEST, assetTopUp: ROOM }, LOCK)
    expect(draft.funding).toBe('swap-at-mint')
    expect(draft.upfrontQuote).toBe(1n)
    const topUp = draft.assetTopUp ?? 0n
    expect(topUp).toBeGreaterThan(0n)
    // The swap sells past what the range frees by no more than the top-up: the lock stays whole.
    const freed = LOCK - spotAssetOf(COSTLY, REQUEST)
    expect(draft.swap.amountIn).toBeGreaterThan(freed)
    expect(draft.swap.amountIn - freed).toBeLessThan(topUp)
    // Nothing is asked in the quote token but the credit's commission.
    expect(draft.quote.cushion).toBe(0n)
    expect(draft.quote.swap).toBe(0n)
  })

  it('swaps ahead of the mint where the top-up is more than the account can bring', () => {
    const draft = drafted(COSTLY, { ...REQUEST, assetTopUp: { held: 0n, wallet: 1n } }, LOCK)
    expect(draft.funding).toBe('prefixed-swap')
    expect(draft.assetTopUp).toBeUndefined()
  })

  it('keeps the mint’s swap once the top-up is held, without asking for its cushion again', () => {
    const first = drafted(COSTLY, { ...REQUEST, assetTopUp: ROOM }, LOCK)
    const freed = LOCK - spotAssetOf(COSTLY, REQUEST)
    // Held: just what the mint spends past the budget, none of the cushion; the wallet adds nothing.
    const spent = first.swap.amountIn - (freed - commission(LOCK) - 8n) + 8n
    expect(spent).toBeLessThan(first.assetTopUp ?? 0n)
    const again = drafted(COSTLY, { ...REQUEST, assetTopUp: { held: spent, wallet: 0n } }, LOCK)
    expect(again.funding).toBe('swap-at-mint')
    const short = { held: spent - 2n, wallet: 0n }
    expect(drafted(COSTLY, { ...REQUEST, assetTopUp: short }, LOCK).funding).toBe('prefixed-swap')
  })

  it('asks for no top-up where the surplus pays the swap', () => {
    const cheap = { ...MARKET, idleQuote: 10n ** 12n }
    const draft = drafted(cheap, { ...REQUEST, assetTopUp: ROOM }, LOCK)
    expect(draft.funding).toBe('swap-at-mint')
    expect(draft.assetTopUp).toBeUndefined()
  })
})

describe('draftLockedCoveredCallOpen, buying the quote the account lacks', () => {
  const liquid = (market: CoveredCallOpenMarket) => ({ ...market, idleQuote: 10n ** 12n })
  // An opening fee the account pays in the quote token, as a caller's own legs would.
  const FEE = 4_500_000n
  const ROOM = { held: 2n * 10n ** 18n, wallet: 0n }
  const short = (request: LockedCoveredCallOpenRequest) => ({
    ...request,
    reservedQuote: () => FEE,
    quoteAvailable: 0n,
    assetTopUp: ROOM,
  })

  it.each([
    ['token0', liquid(MARKET), REQUEST, 'swap-at-mint'],
    ['token1', liquid(MIRRORED_MARKET), MIRRORED_REQUEST, 'swap-at-mint'],
    ['token0', MARKET, REQUEST, 'prefixed-swap'],
    ['token1', MIRRORED_MARKET, MIRRORED_REQUEST, 'prefixed-swap'],
  ] as const)(
    'sells asset beyond the lock ahead of the mint for the quote it takes (asset is %s, %s)',
    (_, market, request, funding) => {
      const draft = drafted(market, short(request), LOCK)
      expect(draft.funding).toBe(funding)
      const purchase = draft.quotePurchase
      if (purchase === undefined) throw new Error('expected a quote purchase')
      expect(purchase.amountOut).toBeGreaterThanOrEqual(draft.quote.required)
      // The purchase and its commission come out of the top-up, never out of the lock.
      expect(draft.assetTopUp ?? 0n).toBeGreaterThanOrEqual(
        purchase.amountIn + commission(purchase.amountIn),
      )
      expect(draft.assetTopUp ?? 0n).toBeLessThanOrEqual(ROOM.held)
      // An exact-in credit opened then closed with the swap, ahead of the fee and the call.
      const [opened, closed] = draft.dispatch.positionIdList
      expect(closed).toBe(opened)
      expect(draft.dispatch.positionSizes[1]).toBe(0n)
      const [[openLow, openHigh], [closeFirst, closeSecond]] = draft.dispatch.tickAndSpreadLimits
      expect(openLow).toBeLessThan(openHigh)
      expect(closeFirst).toBeGreaterThan(closeSecond)
      expect(decodeTokenId(opened).legs[0].asset).toBe(request.assetIdx)
      expect(draft.dispatch.positionIdList.slice(2)).toContain(draft.tokenId)
      expect(draft.dispatch.finalPositionIdList).not.toContain(opened)
      const boughtAtSpot = quoteExactInputSwap({
        sqrtPriceX96: market.sqrtPriceX96,
        profile: market.profile,
        feePips: market.feePips,
        zeroForOne: request.assetIdx === 0n,
        amountIn: purchase.amountIn,
      })
      const mintOnly = drafted(
        {
          ...market,
          sqrtPriceX96: boughtAtSpot.sqrtPriceX96After,
          currentTick: floorTick(boughtAtSpot.sqrtPriceX96After),
        },
        { ...short(request), quoteAvailable: 10n ** 12n },
        LOCK,
        funding,
      )
      const purchaseLoss =
        convertToTokenIndex(
          purchase.amountIn + commission(purchase.amountIn),
          request.assetIdx,
          request.assetIdx === 0n ? 1n : 0n,
          market.sqrtPriceX96,
        ) - boughtAtSpot.amountOut
      const additionalCost = draft.openingCost - mintOnly.openingCost
      expect(additionalCost).toBeGreaterThan(0n)
      expect(additionalCost).toBeGreaterThanOrEqual(purchaseLoss - 1n)
      expect(additionalCost).toBeLessThanOrEqual(purchaseLoss)
    },
  )

  it.each([
    [MARKET, REQUEST],
    [MIRRORED_MARKET, MIRRORED_REQUEST],
  ])(
    'buys an affordable shortfall when the full budget exceeds pool liquidity',
    (market, request) => {
      const room = 10n ** 30n
      const full = quoteExactInputSwap({
        sqrtPriceX96: market.sqrtPriceX96,
        profile: market.profile,
        feePips: market.feePips,
        zeroForOne: request.assetIdx === 0n,
        amountIn: room,
      })
      expect(full.amountInRemaining).toBeGreaterThan(0n)
      const draft = drafted(
        liquid(market),
        { ...short(request), assetTopUp: { held: room, wallet: 0n } },
        LOCK,
      )
      expect(draft.quotePurchase?.amountOut).toBeGreaterThanOrEqual(draft.quote.required)
      expect(draft.assetTopUp).toBeLessThan(room)
    },
  )

  it('buys nothing where the account holds the quote', () => {
    const plain = drafted(liquid(MARKET), { ...REQUEST, reservedQuote: () => FEE }, LOCK)
    const held = drafted(
      liquid(MARKET),
      { ...short(REQUEST), quoteAvailable: plain.quote.required },
      LOCK,
    )
    expect(held.quotePurchase).toBeUndefined()
    expect(held.dispatch).toEqual(plain.dispatch)
  })

  it('buys nothing where the top-up cannot pay for it, leaving the quote to deposit', () => {
    const draft = drafted(
      liquid(MARKET),
      { ...short(REQUEST), assetTopUp: { held: 10n ** 15n, wallet: 0n } },
      LOCK,
    )
    expect(draft.quotePurchase).toBeUndefined()
    expect(draft.quote.required).toBeGreaterThan(FEE)
  })

  it('buys nothing with no swap', () => {
    const draft = drafted(liquid(MARKET), short(REQUEST), LOCK, 'two-sided')
    expect(draft.quotePurchase).toBeUndefined()
  })
})

describe('planLockedCoveredCallOpen', () => {
  const POOL = '0x0000000000000000000000000000000000000030' as const
  const QUOTE_TOKEN = '0x0000000000000000000000000000000000000011' as const
  const QUOTE_TRACKER = '0x0000000000000000000000000000000000000021' as const
  const ASSET_TOKEN = '0x0000000000000000000000000000000000000012' as const
  const ASSET_TRACKER = '0x0000000000000000000000000000000000000020' as const
  const META = { blockNumber: 123n, blockTimestamp: 456n, blockHash: '0x01' as const }
  const QUOTE_HELD = 50_000_000n
  const FLOW = {
    delta0: 3n,
    delta1: -1_300_000n,
    balanceBefore0: LOCK,
    balanceBefore1: QUOTE_HELD,
    balanceAfter0: LOCK + 3n,
    balanceAfter1: QUOTE_HELD - 1_300_000n,
    tickBefore: -254964n,
    tickAfter: -255011n,
  }
  const success = {
    success: true as const,
    data: {} as never,
    gasEstimate: 1n,
    tokenFlow: FLOW,
    _meta: META,
  }
  const failure = (error: PanopticError) => ({ success: false as const, error, _meta: META })
  const insolvent = failure(new AccountInsolventError(1n, 2n))
  const readContract = vi.fn()
  const plan = (overrides: Partial<Parameters<typeof planLockedCoveredCallOpen>[0]> = {}) =>
    planLockedCoveredCallOpen({
      ...REQUEST,
      client: {
        getBlockNumber: vi.fn().mockResolvedValue(123n),
        readContract,
      } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      quoteAvailable: QUOTE_HELD,
      ...overrides,
    })
  /** The call each simulated dispatch would open. */
  const simulatedSizes = () =>
    vi.mocked(simulateDispatch).mock.calls.map(([params]) => params.positionSizes.at(-1) ?? 0n)

  beforeEach(() => {
    vi.mocked(simulateDispatch).mockReset()
    readContract.mockReset().mockResolvedValue([MARKET.sqrtPriceX96, -254964, 0, 0, 0, 0, true])
    vi.mocked(getPool).mockResolvedValue({
      poolId: MARKET.poolId,
      tickSpacing: MARKET.tickSpacing,
      currentTick: MARKET.currentTick,
      sqrtPriceX96: tickToSqrtPriceX96(MARKET.currentTick),
      collateralTracker0: {
        address: ASSET_TRACKER,
        token: ASSET_TOKEN,
        totalAssets: LOCK,
        insideAMM: 0n,
      },
      collateralTracker1: {
        address: QUOTE_TRACKER,
        token: QUOTE_TOKEN,
        totalAssets: 1n,
        insideAMM: 0n,
      },
      metadata: { isV4: false, fee: 3000n, underlyingPoolId: POOL },
    } as unknown as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getRiskParameters).mockResolvedValue({
      mintBuffer: DEFAULT_MINT_BUFFER,
      commissionRate: 3n,
    } as Awaited<ReturnType<typeof getRiskParameters>>)
    vi.mocked(getPoolLiquidities).mockResolvedValue({
      ticks: [...PROFILE.ticks],
      liquidityNets: [...PROFILE.liquidity],
      _meta: META,
    })
  })

  it('writes the whole lock when the pool lets the lock back it', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.sizing).toBe('whole')
    expect(result.positionSize).toBe(LOCK)
    expect(result.simulations).toBe(1)
    expect(result.expected).toEqual({
      assetLeft: LOCK + 3n,
      quoteLeft: QUOTE_HELD - 1_300_000n,
      quoteSpent: 1_300_000n,
      tokenFlow: FLOW,
    })
    expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toBeUndefined()
  })

  it('says what quote to deposit, without simulating, when the account holds too little', async () => {
    const result = await plan({ quoteAvailable: 0n })
    if (result.available || result.reason !== 'quote-short') throw new Error('expected quote-short')
    expect(result.positionSize).toBe(LOCK)
    expect(result.quote).toEqual(drafted(MARKET, REQUEST, LOCK).quote)
    expect(result.openingCost).toBe(drafted(MARKET, REQUEST, LOCK).openingCost)
    expect(simulateDispatch).not.toHaveBeenCalled()
  })

  it('buys the quote the account lacks with asset beyond the lock, in the one dispatch', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      ...success,
      tokenFlow: { ...FLOW, delta0: -(10n ** 16n) },
    })
    const result = await plan({
      quoteAvailable: 0n,
      reservedQuote: () => 4_500_000n,
      assetTopUp: { held: 2n * 10n ** 18n, wallet: 0n },
    })
    if (!result.available) throw new Error(`${result.reason}: ${result.detail}`)
    expect(result.quotePurchase?.amountOut).toBeGreaterThanOrEqual(result.quote.required)
    // Held beyond the lock, so nothing is deposited for it.
    expect(result.assetToDeposit).toBe(0n)
    expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toBeUndefined()
  })

  it('writes the largest of the sizes it tries when the whole lock is refused', async () => {
    // The pool accepts any call up to 97 of the 100 locked.
    vi.mocked(simulateDispatch).mockImplementation(async (params) =>
      (params.positionSizes.at(-1) ?? 0n) <= 97n * 10n ** 18n ? success : insolvent,
    )
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.sizing).toBe('reduced')
    expect(result.simulations).toBe(5)
    const sizes = simulatedSizes()
    expect(sizes[0]).toBe(LOCK)
    // Four more, from the buffered call up to just under the whole lock.
    const tried = sizes.slice(1).sort((a, b) => (a < b ? -1 : 1))
    expect(tried[0] * 10_765n).toBeLessThanOrEqual(LOCK * 10_000n)
    expect(tried[3]).toBeLessThan(LOCK)
    expect(result.positionSize).toBe(tried.filter((size) => size <= 97n * 10n ** 18n).at(-1))
    expect(result.positionSize).toBeGreaterThan(tried[0])
  })

  it('falls back to the buffered call when nothing larger fits', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(insolvent)
      .mockResolvedValueOnce(insolvent)
      .mockResolvedValueOnce(insolvent)
      .mockResolvedValueOnce(insolvent)
      .mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.positionSize).toBe(simulatedSizes().at(-1))
    expect(result.positionSize * 10_765n).toBeLessThanOrEqual(LOCK * 10_000n)
  })

  it('reports an account that cannot back even the buffered call', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(insolvent)
    expect(await plan()).toEqual(expect.objectContaining({ available: false, reason: 'insolvent' }))
  })

  it('raises the quote to deposit by what a simulation was short of', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(
      failure(new NotEnoughTokensError(QUOTE_TRACKER, 100n, 40n)),
    )
    const result = await plan()
    if (result.available || result.reason !== 'quote-short') throw new Error('expected quote-short')
    // The account ran 60 short with all it held, which was more than the draft asked for:
    // it needs what it held and the 60, and the part the draft missed is counted as swap cost.
    const original = drafted(MARKET, REQUEST, LOCK)
    const draft = original.quote
    expect(result.quote.required).toBe(QUOTE_HELD + 60n)
    expect(result.quote.swap).toBe(draft.swap + QUOTE_HELD + 60n - draft.required)
    expect(result.openingCost).toBe(original.openingCost + QUOTE_HELD + 60n - draft.required)
    expect(result.quote.required).toBe(
      result.quote.swap + result.quote.commission + result.quote.cushion + result.quote.reserved,
    )
  })

  it('does not offer an opening that would take from the locked asset', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      ...success,
      tokenFlow: { ...FLOW, delta0: -1_000n },
    })
    expect(await plan()).toEqual(
      expect.objectContaining({ available: false, reason: 'simulation-failed' }),
    )
  })

  it('does not count interest the account already owed, which the mint settles, as taken', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      ...success,
      tokenFlow: { ...FLOW, delta0: -1_000n, interestOwed0: 1_000n },
    })
    expect((await plan()).available).toBe(true)
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      ...success,
      tokenFlow: { ...FLOW, delta0: -1_009n, interestOwed0: 1_000n },
    })
    expect(await plan()).toEqual(
      expect.objectContaining({ available: false, reason: 'simulation-failed' }),
    )
  })

  it('swaps ahead of the mint when the pool cannot front the quote the mint needs', async () => {
    const base = await vi.mocked(getPool).getMockImplementation()?.({} as never)
    vi.mocked(getPool).mockResolvedValue({
      ...base,
      collateralTracker1: { ...base?.collateralTracker1, totalAssets: 10n ** 12n },
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(failure(new PoolLiquidityShortfallError(QUOTE_TOKEN, 100n, 40n)))
      .mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.funding).toBe('prefixed-swap')
  })

  it('swaps ahead of the mint when the chain refuses the mint’s own swap', async () => {
    const base = await vi.mocked(getPool).getMockImplementation()?.({} as never)
    vi.mocked(getPool).mockResolvedValue({
      ...base,
      collateralTracker1: { ...base?.collateralTracker1, totalAssets: 10n ** 12n },
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(failure(new PanopticError('NotEnoughLiquidityInChunk')))
      .mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.funding).toBe('prefixed-swap')
    const [refused, opened] = vi.mocked(simulateDispatch).mock.calls.map(([params]) => params)
    expect(refused.positionIdList).toHaveLength(1)
    expect(opened.positionIdList).toHaveLength(3)
  })

  it('reports any other failure as it is', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(failure(new PanopticError('PriceBoundFail')))
    expect(await plan()).toEqual(
      expect.objectContaining({ available: false, reason: 'simulation-failed' }),
    )
  })

  it('verifies the plan after the deposits of both tokens still to be sent', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      ...success,
      precedingGasUsed: [46n, 90n, 91n],
    })
    const result = await plan({
      pendingDeposits: {
        asset: { assets: LOCK, approves: true },
        quote: { assets: QUOTE_HELD },
      },
    })
    if (!result.available) throw new Error(result.reason)
    expect(result.pendingDepositGas).toEqual([46n, 90n, 91n])
    const calls = vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls
    expect(calls?.map((call) => call.to)).toEqual([ASSET_TOKEN, ASSET_TRACKER, QUOTE_TRACKER])
  })

  describe('with the mint’s own swap and an asset top-up', () => {
    // A pool that fronts the range but whose fee eats the surplus the credit would take.
    const costlyPool = async () => {
      const pool = await getPool({} as never)
      vi.mocked(getPool).mockResolvedValue({
        ...pool,
        collateralTracker1: { ...pool.collateralTracker1, totalAssets: 10n ** 12n },
        metadata: { ...pool.metadata, fee: 100_000n },
      } as Awaited<ReturnType<typeof getPool>>)
    }
    const depositedAsset = () => {
      const call = vi
        .mocked(simulateDispatch)
        .mock.calls[0][0].precedingCalls?.find((item) => item.to === ASSET_TRACKER)
      if (call === undefined) return 0n
      const { args } = decodeFunctionData({ abi: collateralTrackerV2Abi, data: call.data })
      return args[0] as bigint
    }
    const topUpPlan = (held = 0n) =>
      plan({
        funding: 'swap-at-mint',
        quoteAvailable: QUOTE_HELD,
        assetTopUp: { held, wallet: LOCK, approves: true },
      })

    it('deposits the top-up the account lacks, and lets the mint spend no more than it', async () => {
      await costlyPool()
      vi.mocked(simulateDispatch).mockImplementation(async () => success)
      const drafted = await topUpPlan()
      if (!drafted.available) throw new Error(drafted.reason)
      const topUp = drafted.assetTopUp ?? 0n
      expect(topUp).toBeGreaterThan(0n)
      expect(drafted.assetToDeposit).toBe(topUp)
      expect(depositedAsset()).toBe(topUp)
      const [low, high] = vi.mocked(simulateDispatch).mock.calls[0][0].tickAndSpreadLimits[0]
      expect(low).toBeGreaterThan(high)

      vi.mocked(simulateDispatch).mockReset()
      vi.mocked(simulateDispatch).mockResolvedValue({
        ...success,
        tokenFlow: { ...FLOW, delta0: -topUp },
      })
      expect((await topUpPlan()).available).toBe(true)
      vi.mocked(simulateDispatch).mockResolvedValue({
        ...success,
        tokenFlow: { ...FLOW, delta0: -topUp - 1_000n },
      })
      expect(await topUpPlan()).toEqual(
        expect.objectContaining({ available: false, reason: 'simulation-failed' }),
      )
    })

    it('deposits the whole lock’s top-up for a smaller call, so the quote after it opens', async () => {
      await costlyPool()
      // The whole lock is refused; the largest smaller call opens.
      vi.mocked(simulateDispatch).mockImplementation(async (params) =>
        params.positionSizes.at(-1) === LOCK ? insolvent : success,
      )
      const result = await topUpPlan()
      if (!result.available) throw new Error(result.reason)
      expect(result.sizing).toBe('reduced')
      const whole = drafted(
        { ...MARKET, idleQuote: 10n ** 12n - 1n, feePips: 100_000n },
        { ...REQUEST, assetTopUp: { held: 0n, wallet: LOCK } },
        LOCK,
      )
      expect(whole.assetTopUp).toBeGreaterThan(result.assetTopUp ?? 0n)
      expect(result.assetToDeposit).toBe(whole.assetTopUp)
    })

    it('deposits nothing where the account already holds the top-up beyond the lock', async () => {
      await costlyPool()
      vi.mocked(simulateDispatch).mockResolvedValue(success)
      const result = await topUpPlan(LOCK)
      if (!result.available) throw new Error(result.reason)
      expect(result.assetToDeposit).toBe(0n)
      expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toBeUndefined()
    })
  })

  describe('with two-sided funding', () => {
    const twoSided = drafted(MARKET, REQUEST, LOCK, 'two-sided')
    const assetRequired = twoSided.assetRequired ?? 0n
    const depositedAsset = (index = 0) => {
      const call = vi
        .mocked(simulateDispatch)
        .mock.calls[index][0].precedingCalls?.find((item) => item.to === ASSET_TRACKER)
      if (call === undefined) return 0n
      const { args } = decodeFunctionData({ abi: collateralTrackerV2Abi, data: call.data })
      return args[0] as bigint
    }

    it('deposits only the asset the range takes, and opens with no swap', async () => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
      const result = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: 0n,
        pendingDeposits: { asset: { assets: LOCK } },
      })
      if (!result.available) throw new Error(result.reason)
      expect(result.funding).toBe('two-sided')
      expect(result.assetToDeposit).toBe(assetRequired)
      expect(depositedAsset()).toBe(assetRequired)
      const [params] = vi.mocked(simulateDispatch).mock.calls[0]
      // One mint, no prepended swap leg, with ascending limits: no swap at mint.
      expect(params.positionIdList).toHaveLength(1)
      const [low, high] = params.tickAndSpreadLimits[0]
      expect(low).toBeLessThan(high)
    })

    it('deposits nothing where the account already holds the range’s asset', async () => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
      const result = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: assetRequired,
        pendingDeposits: { asset: { assets: LOCK } },
      })
      if (!result.available) throw new Error(result.reason)
      expect(result.assetToDeposit).toBe(0n)
      expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toBeUndefined()
    })

    it('refuses, without simulating, where the account cannot bring the range’s asset', async () => {
      const result = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: 0n,
        pendingDeposits: { asset: { assets: assetRequired - 1n } },
      })
      expect(result).toMatchObject({
        available: false,
        reason: 'asset-short',
        assetRequired,
        assetAvailable: assetRequired - 1n,
      })
      expect(simulateDispatch).not.toHaveBeenCalled()
    })

    it('makes up asset the account owes elsewhere in the same deposit', async () => {
      const owed = 5n * 10n ** 18n
      vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
      const result = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: -owed,
        pendingDeposits: { asset: { assets: LOCK } },
      })
      if (!result.available) throw new Error(result.reason)
      expect(result.assetToDeposit).toBe(assetRequired + owed)
      expect(depositedAsset()).toBe(assetRequired + owed)
      // Without room for what is owed, the opening is not offered.
      const short = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: -owed,
        pendingDeposits: { asset: { assets: assetRequired } },
      })
      expect(short).toMatchObject({
        available: false,
        reason: 'asset-short',
        assetAvailable: assetRequired - owed,
      })
    })

    it('skips smaller calls the account cannot bring the asset for', async () => {
      // The whole lock is insolvent; every smaller call needs more asset than is available.
      vi.mocked(simulateDispatch).mockResolvedValue(insolvent)
      const result = await plan({
        funding: 'two-sided',
        quoteAvailable: twoSided.quote.required,
        assetHeld: 0n,
        pendingDeposits: { asset: { assets: assetRequired } },
      })
      expect(result).toMatchObject({ available: false, reason: 'asset-short' })
      if (result.available || result.reason !== 'asset-short') return
      expect(result.assetRequired).toBeGreaterThan(assetRequired)
      expect(result.positionSize).toBeLessThan(LOCK)
      // Only the whole lock was simulated.
      expect(simulateDispatch).toHaveBeenCalledTimes(1)
    })

    it('asks for the range’s quote, and falls back to no other funding', async () => {
      const result = await plan({ funding: 'two-sided', quoteAvailable: 0n })
      expect(result).toMatchObject({ available: false, reason: 'quote-short' })
      if (result.available || result.reason !== 'quote-short') return
      expect(result.quote.range).toBeGreaterThan(0n)
      vi.mocked(simulateDispatch).mockResolvedValue(failure(new PanopticError('reverted')))
      const failed = await plan({ funding: 'two-sided', quoteAvailable: twoSided.quote.required })
      expect(failed).toMatchObject({ available: false, reason: 'simulation-failed' })
      expect(
        vi
          .mocked(simulateDispatch)
          .mock.calls.every(([params]) => params.positionIdList.length === 1),
      ).toBe(true)
    })
  })
})

describe('planLockedCoveredCallOpen, keeping liquidation prices away', () => {
  const POOL = '0x0000000000000000000000000000000000000030' as const
  const META = { blockNumber: 123n, blockTimestamp: 456n, blockHash: '0x01' as const }
  const HELD = [9n]
  const TICK = MARKET.currentTick
  const GUARD = { minDistanceTicks: 2_000n }
  const ticks = (down: bigint | null, up: bigint | null) =>
    encodeFunctionResult({
      abi: panopticQueryAbi,
      functionName: 'getLiquidationPrices',
      result: [
        Number(down === null ? NO_LOWER_LIQUIDATION_TICK : TICK - down),
        Number(up === null ? NO_UPPER_LIQUIDATION_TICK : TICK + up),
      ],
    })
  const FLOW = {
    delta0: 3n,
    delta1: -1_300_000n,
    balanceBefore0: LOCK,
    balanceBefore1: 50_000_000n,
    balanceAfter0: LOCK + 3n,
    balanceAfter1: 48_700_000n,
    tickBefore: TICK,
    tickAfter: TICK,
  }
  /** A verified mint leaving liquidation prices `down` and `up` ticks from the current tick. */
  const leaves = (after?: `0x${string}`) => ({
    success: true as const,
    data: {} as never,
    gasEstimate: 1n,
    tokenFlow: FLOW,
    followingCallResults: [after],
    _meta: META,
  })
  const call = vi.fn()
  const plan = (before: `0x${string}`) => {
    call.mockResolvedValue({ data: before })
    return planLockedCoveredCallOpen({
      ...REQUEST,
      existingPositionIds: HELD,
      client: {
        getBlockNumber: vi.fn().mockResolvedValue(123n),
        readContract: vi.fn().mockResolvedValue([MARKET.sqrtPriceX96, -254964, 0, 0, 0, 0, true]),
        call,
      } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      quoteAvailable: 50_000_000n,
      liquidationGuard: GUARD,
    })
  }
  const sizeOf = (params: Parameters<typeof simulateDispatch>[0]) =>
    params.positionSizes.at(-1) ?? 0n

  beforeEach(() => {
    vi.mocked(simulateDispatch).mockReset()
    vi.mocked(getPool).mockResolvedValue({
      poolId: MARKET.poolId,
      tickSpacing: MARKET.tickSpacing,
      currentTick: MARKET.currentTick,
      sqrtPriceX96: tickToSqrtPriceX96(MARKET.currentTick),
      collateralTracker0: {
        address: '0x0000000000000000000000000000000000000020',
        token: '0x0000000000000000000000000000000000000012',
        totalAssets: LOCK,
        insideAMM: 0n,
      },
      collateralTracker1: {
        address: '0x0000000000000000000000000000000000000021',
        token: '0x0000000000000000000000000000000000000011',
        totalAssets: 1n,
        insideAMM: 0n,
      },
      metadata: { isV4: false, fee: 3000n, underlyingPoolId: POOL },
    } as unknown as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getRiskParameters).mockResolvedValue({
      mintBuffer: DEFAULT_MINT_BUFFER,
      commissionRate: 3n,
    } as Awaited<ReturnType<typeof getRiskParameters>>)
    vi.mocked(getPoolLiquidities).mockResolvedValue({
      ticks: [...PROFILE.ticks],
      liquidityNets: [...PROFILE.liquidity],
      _meta: META,
    })
  })

  it('reads the liquidation prices after the mint it verifies', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(ticks(5_000n, 5_000n)))
    const result = await plan(ticks(null, null))
    if (!result.available) throw new Error(result.reason)
    expect(result.sizing).toBe('whole')
    expect(result.liquidation).toEqual({
      currentTick: TICK,
      minDistanceTicks: 2_000n,
      before: { down: null, up: null },
      after: { down: TICK - 5_000n, up: TICK + 5_000n },
    })
    const [params] = vi.mocked(simulateDispatch).mock.calls[0]
    expect(params.followingCalls).toHaveLength(1)
    expect(params.followingCalls?.[0].to).toBe('0x0000000000000e1aE9c66C1c3B0A547D23389C93')
    // Before, the account's own positions; after, the list the dispatch leaves.
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 123n }))
  })

  it('refuses without simulating where the prices before the opening cannot be read', async () => {
    call.mockRejectedValue(new Error('execution reverted'))
    const reverted = await planLockedCoveredCallOpen({
      ...REQUEST,
      existingPositionIds: HELD,
      client: {
        getBlockNumber: vi.fn().mockResolvedValue(123n),
        readContract: vi.fn().mockResolvedValue([MARKET.sqrtPriceX96, -254964, 0, 0, 0, 0, true]),
        call,
      } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      quoteAvailable: 50_000_000n,
      liquidationGuard: GUARD,
    })
    expect(reverted).toMatchObject({
      available: false,
      reason: 'liquidation-closer',
      liquidation: { currentTick: TICK, minDistanceTicks: 2_000n },
    })
    if (!reverted.available && reverted.reason === 'liquidation-closer')
      expect(reverted.liquidation.before).toBeUndefined()
    expect(simulateDispatch).not.toHaveBeenCalled()
    // An empty answer (no data) fails closed the same way.
    expect(await plan('0x')).toMatchObject({ reason: 'liquidation-closer' })
  })

  it('writes a smaller call where the whole lock brings a liquidation price too close', async () => {
    // The closer the call's size to the lock, the closer the price that liquidates it.
    vi.mocked(simulateDispatch).mockImplementation(async (params) =>
      leaves(ticks(sizeOf(params) <= 96n * 10n ** 18n ? 2_000n : 1_999n, null)),
    )
    const result = await plan(ticks(null, null))
    if (!result.available) throw new Error(result.reason)
    expect(result.sizing).toBe('reduced')
    expect(result.positionSize).toBeLessThanOrEqual(96n * 10n ** 18n)
  })

  it('lets a price already closer than the guard stay where it is, and no closer', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(ticks(500n, null)))
    const kept = await plan(ticks(500n, null))
    expect(kept.available).toBe(true)
    // The search resolves to a tick: one tick closer is the same price.
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(ticks(499n, null)))
    expect((await plan(ticks(500n, null))).available).toBe(true)
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(ticks(498n, null)))
    const moved = await plan(ticks(500n, null))
    if (moved.available || moved.reason !== 'liquidation-closer')
      throw new Error('expected refusal')
  })

  it('refuses when every call it tries breaks the guard, with the prices before and after', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(ticks(3_000n, 1_500n)))
    const result = await plan(ticks(null, 4_000n))
    if (result.available || result.reason !== 'liquidation-closer')
      throw new Error('expected refusal')
    expect(result.liquidation).toEqual({
      currentTick: TICK,
      minDistanceTicks: 2_000n,
      before: { down: null, up: TICK + 4_000n },
      after: { down: TICK - 3_000n, up: TICK + 1_500n },
    })
    // The smallest call tried is the one reported.
    expect(result.positionSize).toBe(
      vi
        .mocked(simulateDispatch)
        .mock.calls.map(([params]) => sizeOf(params))
        .reduce((a, b) => (a < b ? a : b)),
    )
  })

  it('fails closed when the prices after the mint cannot be read', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(leaves(undefined))
    const result = await plan(ticks(null, null))
    if (result.available || result.reason !== 'liquidation-closer')
      throw new Error('expected refusal')
    expect(result.liquidation.after).toBeUndefined()
  })
})
