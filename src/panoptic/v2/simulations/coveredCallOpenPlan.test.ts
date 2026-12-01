import type { PublicClient } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { quoteExactInputSwap } from '../../../uniswap/exactInputSwap'
import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import {
  AccountInsolventError,
  NotEnoughTokensError,
  PanopticError,
  TransferFailedError,
} from '../errors'
import { tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPoolLiquidities } from '../reads/liquidity'
import { DEFAULT_MINT_BUFFER } from '../reads/mintBuffer'
import { getPool, getRiskParameters } from '../reads/pool'
import { decodeTokenId } from '../tokenId/decode'
import {
  type CoveredCallOpenMarket,
  type CoveredCallOpenRequest,
  draftCoveredCallOpen,
  getV4SwapFee,
  planAssetOnlyCoveredCallOpen,
} from './coveredCallOpenPlan'
import type { DispatchIntent } from './creditWrap'
import { simulateDispatch } from './simulateDispatch'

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
const REQUEST: CoveredCallOpenRequest = {
  existingPositionIds: [],
  assetIdx: 0n,
  strike: -254940n,
  width: 10n,
  deposit: 500n * 10n ** 18n,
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
const MIRRORED_REQUEST: CoveredCallOpenRequest = { ...REQUEST, assetIdx: 1n, strike: 254940n }

const drafted = (...args: Parameters<typeof draftCoveredCallOpen>) => {
  const draft = draftCoveredCallOpen(...args)
  if (!draft.available) throw new Error(`${draft.reason}: ${draft.detail}`)
  return draft
}
const commission = (upfrontQuote: bigint) => (upfrontQuote * 3n + 9_999n) / 10_000n
/** Quote the draft's swap delivers beyond the range at the price it leaves, the credit and its commission. */
const surplus = (
  market: CoveredCallOpenMarket,
  request: CoveredCallOpenRequest,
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
  return (
    swap.amountOut -
    rangeQuote(market, request, draft.positionSize, swap.sqrtPriceX96After) -
    draft.upfrontQuote -
    commission(draft.upfrontQuote)
  )
}
const rangeQuote = (
  market: CoveredCallOpenMarket,
  request: CoveredCallOpenRequest,
  positionSize: bigint,
  sqrtPriceX96: bigint,
) => {
  const range = getLegLiquidityRange(
    { asset: request.assetIdx, optionRatio: 1n, strike: request.strike, width: request.width },
    positionSize,
    market.tickSpacing,
  )
  const held = getAmountsForLiquidity(
    sqrtPriceX96,
    range.sqrtLower,
    range.sqrtUpper,
    range.liquidity,
  )
  return request.assetIdx === 0n ? held.amount1 : held.amount0
}

describe('draftCoveredCallOpen', () => {
  it('sizes the call to the deposit less the mint buffer and at least 50 bps of costs', () => {
    const draft = drafted(MARKET, REQUEST)
    expect(draft.positionSize).toBe(462962962962962962961n)
    expect(draft.positionSize * 10_800n).toBeLessThanOrEqual(REQUEST.deposit * 10_000n)
  })

  it('sizes the call smaller when the swap costs more than 50 bps', () => {
    const cheap = drafted(MARKET, REQUEST)
    const costly = drafted({ ...MARKET, feePips: 30_000n }, REQUEST)
    expect(costly.positionSize).toBeLessThan(cheap.positionSize)
  })

  it.each([
    ['token0', MARKET, REQUEST],
    ['token1', MIRRORED_MARKET, MIRRORED_REQUEST],
  ] as const)(
    'sells the %s asset ahead of the mint when a V3 pool cannot front the range',
    (_, market, request) => {
      const draft = drafted(market, request)
      expect(draft.funding).toBe('prefixed-swap')
      const [creditMint, creditBurn, mint] = draft.dispatch.tickAndSpreadLimits
      expect(draft.dispatch.positionIdList).toHaveLength(3)
      expect(draft.dispatch.positionIdList[0]).toBe(draft.dispatch.positionIdList[1])
      expect(draft.dispatch.positionIdList[2]).toBe(draft.tokenId)
      // Only the credit's burn swaps; the call mints with swap-at-mint off.
      expect(creditMint[0]).toBeLessThan(creditMint[1])
      expect(creditBurn[0]).toBeGreaterThan(creditBurn[1])
      expect(mint[0]).toBeLessThan(mint[1])

      // What is left over is two ticks of the range's quote: about a third of a percent.
      const left = surplus(market, request, draft)
      const twoTicksUp = (draft.swap.amountOut * 2n) / 10_000n
      expect(left).toBeGreaterThan(twoTicksUp)
      expect(left).toBeLessThan(draft.swap.amountOut / 100n)
    },
  )

  it('builds the credit at the tick the funding swap leaves', () => {
    const draft = drafted(MARKET, REQUEST)
    expect(draft.swap.tickAfter).toBe(-255011n)
    const atSpot = drafted({ ...MARKET, idleQuote: 10n ** 12n }, REQUEST)
    expect(draft.upfrontQuote).toBeLessThan(atSpot.upfrontQuote)
    expect(decodeTokenId(draft.tokenId).legs).toHaveLength(2)
  })

  it.each([
    ['a V4 pool', { ...MARKET, isV4: true }],
    ['a V3 pool that can front the range', { ...MARKET, idleQuote: 5_000n * 10n ** 6n }],
  ] as const)('funds %s through swap-at-mint and buys only the commission ahead', (_, market) => {
    const draft = drafted(market, REQUEST)
    expect(draft.funding).toBe('swap-at-mint')
    const mint = draft.dispatch.tickAndSpreadLimits[2]
    expect(mint[0]).toBeGreaterThan(mint[1])
    expect(draft.swap.amountOut).toBeGreaterThanOrEqual(commission(draft.upfrontQuote))
    expect(draft.swap.amountOut).toBeLessThan(commission(draft.upfrontQuote) + 100n)
  })

  it('swaps ahead of the mint once a V3 pool is known not to front the range', () => {
    const market = { ...MARKET, idleQuote: 5_000n * 10n ** 6n }
    expect(drafted(market, REQUEST, { swapBeforeMint: true }).funding).toBe('prefixed-swap')
    expect(drafted({ ...market, isV4: true }, REQUEST, { swapBeforeMint: true }).funding).toBe(
      'swap-at-mint',
    )
  })

  it('buys a reported quote shortfall on top of the plan', () => {
    const corrected = drafted(MARKET, REQUEST, { missingQuote: 5_000_000n })
    expect(corrected.swap.amountIn).toBeGreaterThan(drafted(MARKET, REQUEST).swap.amountIn)
    const added =
      surplus(MARKET, REQUEST, corrected) - surplus(MARKET, REQUEST, drafted(MARKET, REQUEST))
    expect(added).toBeGreaterThanOrEqual(4_900_000n)
    expect(added).toBeLessThan(5_100_000n)
  })

  it('sizes the call to leave room for what the caller reserves', () => {
    const plain = drafted(MARKET, REQUEST)
    const reserved = drafted(MARKET, { ...REQUEST, reservedBps: 48n })
    expect(reserved.positionSize).toBeLessThan(plain.positionSize)
    // The buffer, the opening's 50 bps minimum and the 48 bps reserved on top of it.
    expect(reserved.positionSize * 10_848n).toBeLessThanOrEqual(REQUEST.deposit * 10_000n)
    expect(reserved.positionSize * 10_849n).toBeGreaterThan(REQUEST.deposit * 10_000n)
  })

  it('writes no more than the largest call asked for, leaving the rest as collateral', () => {
    const plain = drafted(MARKET, REQUEST)
    const cap = (plain.positionSize * 9n) / 10n
    expect(drafted(MARKET, { ...REQUEST, maxPositionSize: cap }).positionSize).toBe(cap)
    // A cap above what the deposit backs changes nothing.
    expect(
      drafted(MARKET, { ...REQUEST, maxPositionSize: plain.positionSize * 2n }).positionSize,
    ).toBe(plain.positionSize)
  })

  it('funds a capped call from a deposit the pool could not fund in full', () => {
    const deposit = 10n ** 24n
    expect(draftCoveredCallOpen(MARKET, { ...REQUEST, deposit })).toMatchObject({
      available: false,
      reason: 'pool-cannot-fund',
    })
    const cap = drafted(MARKET, REQUEST).positionSize
    expect(drafted(MARKET, { ...REQUEST, deposit, maxPositionSize: cap }).positionSize).toBe(cap)
  })

  it('buys more quote for a wider price cushion', () => {
    const narrow = drafted(MARKET, REQUEST)
    const wide = drafted(MARKET, { ...REQUEST, priceCushionTicks: 10n })
    expect(narrow.funding).toBe('prefixed-swap')
    expect(wide.swap.amountIn).toBeGreaterThan(narrow.swap.amountIn)
    expect(wide.swap.amountOut).toBeGreaterThan(narrow.swap.amountOut)
    // The default is two ticks.
    expect(drafted(MARKET, { ...REQUEST, priceCushionTicks: 2n }).swap).toEqual(narrow.swap)
  })

  it('hands the drafted dispatch and its call to the caller to amend', () => {
    const amendDispatch = vi.fn((dispatch: DispatchIntent) => ({
      ...dispatch,
      positionIdList: [1n, ...dispatch.positionIdList],
    }))
    const plain = drafted(MARKET, REQUEST)
    const draft = drafted(MARKET, { ...REQUEST, amendDispatch })
    expect(draft.dispatch.positionIdList).toEqual([1n, ...plain.dispatch.positionIdList])
    expect(amendDispatch).toHaveBeenLastCalledWith(plain.dispatch, {
      poolId: MARKET.poolId,
      tickSpacing: MARKET.tickSpacing,
      currentTick: MARKET.currentTick,
      assetIdx: 0n,
      tokenId: plain.tokenId,
      positionSize: plain.positionSize,
    })
  })

  it('opens a second call beside an identical one under a new id', () => {
    const held = drafted(MARKET, REQUEST)
    const draft = drafted(MARKET, { ...REQUEST, existingPositionIds: [held.tokenId] })
    expect(draft.tokenId).not.toBe(held.tokenId)
    expect(draft.dispatch.finalPositionIdList).toEqual([held.tokenId, draft.tokenId])
    expect(surplus(MARKET, REQUEST, draft)).toBeGreaterThan(0n)
  })

  it('keeps existing positions in the final list and avoids their credit ids', () => {
    const base = drafted(MARKET, REQUEST)
    const taken = base.dispatch.positionIdList[0]
    const draft = drafted(MARKET, { ...REQUEST, existingPositionIds: [taken] })
    expect(draft.dispatch.finalPositionIdList).toEqual([taken, draft.tokenId])
    expect(draft.dispatch.positionIdList[0]).not.toBe(taken)
  })

  it.each([
    ['below', -255300n],
    ['above', -254640n],
  ] as const)('is out of range with the price %s the call', (_, currentTick) => {
    const draft = draftCoveredCallOpen(
      { ...MARKET, currentTick, sqrtPriceX96: tickToSqrtPriceX96(currentTick) },
      REQUEST,
    )
    expect(draft).toMatchObject({ available: false, reason: 'out-of-range' })
  })

  it.each([0n, 1n])('is too small for a deposit of %s', (deposit) => {
    expect(draftCoveredCallOpen(MARKET, { ...REQUEST, deposit })).toMatchObject({
      available: false,
      reason: 'too-small',
    })
  })

  it.each([
    [
      'has no liquidity',
      { ...MARKET, profile: { ticks: PROFILE.ticks, liquidity: PROFILE.liquidity.map(() => 0n) } },
      REQUEST,
    ],
    ['is too thin for the slippage limit', MARKET, { ...REQUEST, slippageBps: 10n }],
    ['is too thin for the deposit', MARKET, { ...REQUEST, deposit: 10n ** 24n }],
  ] as const)('cannot fund the call when the pool %s', (_, market, request) => {
    expect(draftCoveredCallOpen(market, request)).toMatchObject({
      available: false,
      reason: 'pool-cannot-fund',
    })
  })
})

describe('getV4SwapFee', () => {
  it('adds the directional protocol fee to the LP fee, as Uniswap V4 does', () => {
    // 1000 pips one-for-zero, 500 pips zero-for-one
    const protocolFee = (1000n << 12n) | 500n
    expect(getV4SwapFee(protocolFee, 9000n, false)).toBe(1000n + 9000n - 9n)
    expect(getV4SwapFee(protocolFee, 9000n, true)).toBe(500n + 9000n - 4n)
    expect(getV4SwapFee(0n, 3000n, true)).toBe(3000n)
  })
})

describe('planAssetOnlyCoveredCallOpen', () => {
  const POOL = '0x0000000000000000000000000000000000000030' as const
  const QUOTE_TOKEN = '0x0000000000000000000000000000000000000011' as const
  const QUOTE_TRACKER = '0x0000000000000000000000000000000000000021' as const
  const ASSET_TOKEN = '0x0000000000000000000000000000000000000012' as const
  const ASSET_TRACKER = '0x0000000000000000000000000000000000000020' as const
  const META = { blockNumber: 123n, blockTimestamp: 456n, blockHash: '0x01' as const }
  const FLOW = {
    delta0: -(10n ** 17n),
    delta1: 6n,
    balanceBefore0: REQUEST.deposit,
    balanceBefore1: 0n,
    balanceAfter0: REQUEST.deposit - 10n ** 17n,
    balanceAfter1: 6n,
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
  const readContract = vi.fn()
  const plan = (
    idleQuote = 0n,
    pendingDeposit?: { assets: bigint; approves?: boolean; isNative?: boolean },
    metadata: Record<string, unknown> = { isV4: false, fee: 3000n, underlyingPoolId: POOL },
  ) => {
    vi.mocked(getPool).mockResolvedValue({
      poolId: MARKET.poolId,
      tickSpacing: MARKET.tickSpacing,
      currentTick: MARKET.currentTick,
      sqrtPriceX96: tickToSqrtPriceX96(MARKET.currentTick),
      collateralTracker0: {
        address: ASSET_TRACKER,
        token: ASSET_TOKEN,
        totalAssets: REQUEST.deposit,
        insideAMM: 0n,
      },
      collateralTracker1: {
        address: QUOTE_TRACKER,
        token: QUOTE_TOKEN,
        totalAssets: idleQuote + 1n,
        insideAMM: 0n,
      },
      metadata,
    } as unknown as Awaited<ReturnType<typeof getPool>>)
    return planAssetOnlyCoveredCallOpen({
      ...REQUEST,
      client: {
        getBlockNumber: vi.fn().mockResolvedValue(123n),
        readContract,
      } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      pendingDeposit,
    })
  }

  beforeEach(() => {
    vi.mocked(simulateDispatch).mockReset()
    readContract.mockReset().mockResolvedValue([MARKET.sqrtPriceX96, -254964, 0, 0, 0, 0, true])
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

  it('verifies a plan after the approval and deposit still to be sent', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({ ...success, precedingGasUsed: [46n, 90n] })
    const result = await plan(0n, { assets: 5n, approves: true })
    if (!result.available) throw new Error(result.reason)
    expect(result.pendingDepositGas).toEqual([46n, 90n])
    const calls = vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls
    expect(calls?.map((call) => call.to)).toEqual([ASSET_TOKEN, ASSET_TRACKER])
    expect(calls?.[1]?.value).toBeUndefined()
  })

  it('sends a native deposit as value and skips an approval that is not needed', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
    await plan(0n, { assets: 5n, isNative: true })
    expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toEqual([
      expect.objectContaining({ to: ASSET_TRACKER, value: 5n }),
    ])
  })

  it('simulates the dispatch alone when nothing is left to deposit', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
    const result = await plan(0n, { assets: 0n, approves: true })
    if (!result.available) throw new Error(result.reason)
    expect(vi.mocked(simulateDispatch).mock.calls[0][0].precedingCalls).toBeUndefined()
    expect(result.pendingDepositGas).toBeUndefined()
  })

  it('verifies the plan with one simulation at the block it was read from', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.simulations).toBe(1)
    expect(result.funding).toBe('prefixed-swap')
    expect(result.expected).toEqual({
      assetSpent: 10n ** 17n,
      assetLeft: REQUEST.deposit - 10n ** 17n,
      tokenFlow: FLOW,
    })
    expect(simulateDispatch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(simulateDispatch).mock.calls[0][0]).toMatchObject({
      blockNumber: 123n,
      existingPositionIdList: [],
      ...result.dispatch,
    })
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: POOL, functionName: 'slot0', blockNumber: 123n }),
    )
  })

  it('prices a V4 swap at the slot0 price and LP fee, with the protocol fee on top', async () => {
    const V4_POOL_ID = `0x${'ab'.repeat(32)}` as const
    // getSlot0: price, tick, packed protocol fee (1000 pips each way), LP fee
    readContract.mockReset().mockResolvedValue([MARKET.sqrtPriceX96, -254964, 4_097_000, 3000])
    vi.mocked(simulateDispatch).mockResolvedValue(success)
    const result = await plan(0n, undefined, {
      isV4: true,
      fee: 3000n,
      underlyingPoolId: V4_POOL_ID,
    })
    if (!result.available) throw new Error(result.reason)
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
        functionName: 'getSlot0',
        args: [V4_POOL_ID],
        blockNumber: 123n,
      }),
    )
    const lpFeeOnly = draftCoveredCallOpen({ ...MARKET, isV4: true }, REQUEST)
    const withProtocolFee = draftCoveredCallOpen({ ...MARKET, isV4: true, feePips: 3997n }, REQUEST)
    if (!lpFeeOnly.available || !withProtocolFee.available) throw new Error('expected drafts')
    expect(withProtocolFee.swap).not.toEqual(lpFeeOnly.swap)
    expect(result.swap).toEqual(withProtocolFee.swap)
  })

  it('undoes the share dilution in a reported quote shortfall before correcting once', async () => {
    const first = draftCoveredCallOpen(MARKET, REQUEST)
    if (!first.available) throw new Error(first.reason)
    // The tracker holds only the swap's proceeds, diluted by the credit just minted.
    const assets = 1n + first.swap.amountOut
    const held = first.swap.amountOut - 1_000n
    const reported = (held * assets) / (assets + first.upfrontQuote)
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(
        failure(new NotEnoughTokensError(QUOTE_TRACKER, first.swap.amountOut, reported)),
      )
      .mockResolvedValueOnce(success)
    const result = await plan()
    if (!result.available) throw new Error(result.reason)
    expect(result.simulations).toBe(2)
    const added = surplus(MARKET, REQUEST, result) - surplus(MARKET, REQUEST, first)
    expect(added).toBeGreaterThanOrEqual(900n)
    expect(added).toBeLessThan(1_200n)
  })

  it('swaps ahead of the mint when the pool turns out not to front the range', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(
        failure(new TransferFailedError(QUOTE_TOKEN, POOL, 2_000n * 10n ** 6n, 1n)),
      )
      .mockResolvedValueOnce(success)
    const result = await plan(5_000n * 10n ** 6n)
    if (!result.available) throw new Error(result.reason)
    expect(result.simulations).toBe(2)
    expect(result.funding).toBe('prefixed-swap')
  })

  it('never simulates a third time', async () => {
    const short = failure(new NotEnoughTokensError(QUOTE_TRACKER, 100n, 1n))
    vi.mocked(simulateDispatch).mockResolvedValue(short)
    expect(await plan()).toMatchObject({ available: false, reason: 'pool-cannot-fund' })
    expect(simulateDispatch).toHaveBeenCalledTimes(2)
  })

  it('reports an insolvent mint without retrying', async () => {
    vi.mocked(simulateDispatch).mockResolvedValue(failure(new AccountInsolventError(1n, 2n)))
    expect(await plan()).toMatchObject({ available: false, reason: 'insolvent' })
    expect(simulateDispatch).toHaveBeenCalledTimes(1)
  })

  it('reports any other revert, and a shortfall of the asset, as a failed simulation', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(failure(new PanopticError('PriceBoundFail')))
    expect(await plan()).toMatchObject({
      available: false,
      reason: 'simulation-failed',
      detail: 'PriceBoundFail',
    })
    vi.mocked(simulateDispatch).mockResolvedValueOnce({ ...success, tokenFlow: undefined })
    expect(await plan()).toMatchObject({ available: false, reason: 'simulation-failed' })
    vi.mocked(simulateDispatch).mockReset()
    vi.mocked(simulateDispatch).mockResolvedValue(
      failure(new NotEnoughTokensError(ASSET_TRACKER, 100n, 1n)),
    )
    expect(await plan()).toMatchObject({ available: false, reason: 'simulation-failed' })
    expect(simulateDispatch).toHaveBeenCalledTimes(1)
  })

  it('returns a draft failure without simulating', async () => {
    vi.mocked(getPoolLiquidities).mockResolvedValue({
      ticks: [...PROFILE.ticks],
      liquidityNets: PROFILE.liquidity.map(() => 0n),
      _meta: META,
    })
    expect(await plan()).toMatchObject({ available: false, reason: 'pool-cannot-fund' })
    expect(simulateDispatch).not.toHaveBeenCalled()
  })
})
