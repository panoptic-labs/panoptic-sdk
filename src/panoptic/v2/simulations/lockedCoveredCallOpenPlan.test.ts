import type { PublicClient } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { quoteExactInputSwap } from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import { AccountInsolventError, NotEnoughTokensError, PanopticError } from '../errors'
import { tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPoolLiquidities } from '../reads/liquidity'
import { DEFAULT_MINT_BUFFER } from '../reads/mintBuffer'
import { getPool, getRiskParameters } from '../reads/pool'
import { decodeTokenId } from '../tokenId/decode'
import type { CoveredCallOpenMarket } from './coveredCallOpenPlan'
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
    expect(simulateDispatch).not.toHaveBeenCalled()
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
    const draft = drafted(MARKET, REQUEST, LOCK).quote
    expect(result.quote.required).toBe(QUOTE_HELD + 60n)
    expect(result.quote.swap).toBe(draft.swap + QUOTE_HELD + 60n - draft.required)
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
})
