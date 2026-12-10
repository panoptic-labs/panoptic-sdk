import { type Hex, type PublicClient, decodeFunctionData } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { panopticPoolV2Abi } from '../../../generated'
import {
  AccountInsolventError,
  InputListFailError,
  NotEnoughLiquidityInChunkError,
  NotEnoughTokensError,
  PanopticError,
} from '../errors'
import { getPool } from '../reads/pool'
import { getCurrentPositionSizes } from '../reads/positionSizes'
import { getOpenPositionIds } from '../sync/getTrackedPositionIds'
import { createTokenIdBuilder } from '../tokenId/builder'
import { buildEarnCoveredCallTokenId, buildUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import type { TokenFlow } from '../types'
import {
  getCoveredCallSweepAmount,
  planCoveredCallClose,
  resolveCoveredCallSettlement,
} from './coveredCallClosePlan'
import type { DispatchIntent } from './creditWrap'
import { simulateDispatch } from './simulateDispatch'
import { simulateSettlePremiumBatch } from './simulateSettlePremiumBatch'
import { simulateWithTokenFlow } from './tokenFlow'

vi.mock('../reads/pool', () => ({ getPool: vi.fn() }))
vi.mock('../reads/positionSizes', () => ({ getCurrentPositionSizes: vi.fn() }))
vi.mock('./simulateDispatch', () => ({ simulateDispatch: vi.fn() }))
vi.mock('./simulateSettlePremiumBatch', () => ({ simulateSettlePremiumBatch: vi.fn() }))
vi.mock('../sync/getTrackedPositionIds', () => ({ getOpenPositionIds: vi.fn() }))
vi.mock('./tokenFlow', () => ({ simulateWithTokenFlow: vi.fn() }))

const POOL_ID = 60n << 48n
const TICK_SPACING = 60n
const SIZE = 400n * 10n ** 18n
const call = (assetIdx: 0n | 1n, strike: bigint) =>
  buildUpfrontCoveredCallTokenId({
    poolId: POOL_ID,
    assetIdx,
    strike,
    width: 10n,
    tickSpacing: TICK_SPACING,
    positionSize: SIZE,
    currentTick: strike,
  }).tokenId
const CALL = call(0n, 0n)
const OTHER_CALL = call(0n, 600n)
const PUT = createTokenIdBuilder(POOL_ID)
  .addPut({ asset: 0n, optionRatio: 1n, isLong: false, strike: -600n, width: 10n })
  .build()
const flow = (before: [bigint, bigint], delta: [bigint, bigint], tick = 0n): TokenFlow => ({
  balanceBefore0: before[0],
  balanceBefore1: before[1],
  delta0: delta[0],
  delta1: delta[1],
  balanceAfter0: before[0] + delta[0],
  balanceAfter1: before[1] + delta[1],
  tickBefore: tick,
  tickAfter: tick,
})

describe('resolveCoveredCallSettlement', () => {
  const at = (tokenId: bigint, currentTick: bigint) =>
    resolveCoveredCallSettlement('auto', { tokenId, currentTick, tickSpacing: TICK_SPACING })

  it('settles a token0 call into quote above its range and asset below it', () => {
    expect(at(CALL, 300n)).toBe('quote')
    expect(at(CALL, 299n)).toBe('native')
    expect(at(CALL, -300n)).toBe('native')
    expect(at(CALL, -301n)).toBe('asset')
  })

  it('mirrors the outcome for a token1 call, whose price falls as the tick rises', () => {
    const token1Call = call(1n, 0n)
    expect(at(token1Call, 300n)).toBe('asset')
    expect(at(token1Call, 0n)).toBe('native')
    expect(at(token1Call, -301n)).toBe('quote')
  })

  it('keeps an explicit choice whatever the price', () => {
    for (const settleTo of ['quote', 'asset', 'native'] as const)
      expect(
        resolveCoveredCallSettlement(settleTo, {
          tokenId: CALL,
          currentTick: 0n,
          tickSpacing: TICK_SPACING,
        }),
      ).toBe(settleTo)
  })
})

describe('getCoveredCallSweepAmount', () => {
  // Closing above the range repays the call's asset and frees its quote.
  const above = flow([430n, 5n], [-400n, 3_000n])
  // Closing below the range frees only the credit.
  const below = flow([430n, 5n], [0n, 20n])
  const sweep = (
    burnFlow: TokenFlow,
    sweepIdx: 0n | 1n,
    others: { tokenId: bigint; positionSize: bigint }[] = [],
    assetIdx: 0n | 1n = 0n,
  ) => getCoveredCallSweepAmount({ burnFlow, sweepIdx, assetIdx, positionSize: 400n, others })

  it('sweeps everything left when the call is the only position', () => {
    expect(sweep(above, 0n)).toBe(30n)
    expect(sweep(below, 1n)).toBe(25n)
  })

  it('sweeps the size share of the asset beside other covered calls on it', () => {
    const others = [{ tokenId: OTHER_CALL, positionSize: 400n }]
    // Half of 860 held, less the 400 repaid.
    expect(sweep(flow([860n, 0n], [-400n, 3_000n]), 0n, others)).toBe(30n)
    expect(sweep(flow([860n, 0n], [-400n, 3_000n]), 0n, [...others, ...others])).toBe(0n)
  })

  it('sweeps only the freed quote beside other covered calls', () => {
    expect(sweep(below, 1n, [{ tokenId: OTHER_CALL, positionSize: 400n }])).toBe(20n)
  })

  it('sweeps only what the burn frees beside unrelated positions', () => {
    const others = [{ tokenId: PUT, positionSize: 400n }]
    expect(sweep(above, 0n, others)).toBe(0n)
    expect(sweep(flow([430n, 5n], [12n, 0n]), 0n, others)).toBe(12n)
    expect(sweep(below, 1n, others)).toBe(20n)
  })

  it('never sweeps more than the account holds after the burn', () => {
    const others = [{ tokenId: OTHER_CALL, positionSize: 1n }]
    expect(sweep(flow([430n, 0n], [-420n, 0n]), 0n, others)).toBe(8n)
  })

  it('treats token1 as the asset when the call is on it', () => {
    const token1Calls = [{ tokenId: call(1n, 600n), positionSize: 400n }]
    expect(sweep(flow([0n, 860n], [3_000n, -400n]), 1n, token1Calls, 1n)).toBe(30n)
    expect(sweep(flow([5n, 860n], [20n, 0n]), 0n, token1Calls, 1n)).toBe(20n)
  })
})

describe('planCoveredCallClose', () => {
  const POOL = '0x0000000000000000000000000000000000000030' as const
  const TRACKER = '0x0000000000000000000000000000000000000020' as const
  const META = { blockNumber: 123n, blockTimestamp: 456n, blockHash: '0x01' as const }
  const result = (tokenFlow: TokenFlow | undefined) => ({
    success: true as const,
    data: {} as never,
    gasEstimate: 1n,
    tokenFlow,
    _meta: META,
  })
  const failure = (error: PanopticError) => ({ success: false as const, error, _meta: META })
  const plan = (
    currentTick: bigint,
    settleTo: Parameters<typeof planCoveredCallClose>[0]['settleTo'] = 'auto',
    existingPositionIds = [CALL],
  ) => {
    vi.mocked(getPool).mockResolvedValue({
      poolId: POOL_ID,
      tickSpacing: TICK_SPACING,
      currentTick,
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getCurrentPositionSizes).mockResolvedValue(existingPositionIds.map(() => SIZE))
    return planCoveredCallClose({
      client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      existingPositionIds,
      tokenId: CALL,
      settleTo,
      slippageBps: 100n,
    })
  }
  const burnAbove = flow([430n * 10n ** 18n, 0n], [-SIZE, 3_000n * 10n ** 6n], 600n)
  const swept = flow([430n * 10n ** 18n, 0n], [-430n * 10n ** 18n, 3_250n * 10n ** 6n], 600n)

  beforeEach(() => {
    vi.mocked(simulateDispatch).mockReset()
    vi.mocked(simulateSettlePremiumBatch).mockReset()
    vi.mocked(getOpenPositionIds).mockReset()
  })

  describe("when buyers hold the call's chunk", () => {
    const ACCOUNT = '0x0000000000000000000000000000000000000040' as const
    const BUYER = '0x0000000000000000000000000000000000000050' as const
    const TOKEN1 = '0x0000000000000000000000000000000000000061' as const
    const LONG = 77n
    const exercisePlan = (
      getChunkBuyers = vi
        .fn()
        .mockResolvedValue([{ user: BUYER, positionIdList: [5n, LONG], tokenId: LONG }]),
    ) => {
      vi.mocked(getPool).mockResolvedValue({
        poolId: POOL_ID,
        tickSpacing: TICK_SPACING,
        currentTick: 0n,
        collateralTracker0: {
          address: TRACKER,
          token: '0x0000000000000000000000000000000000000060',
        },
        collateralTracker1: {
          address: '0x0000000000000000000000000000000000000021',
          token: TOKEN1,
        },
      } as unknown as Awaited<ReturnType<typeof getPool>>)
      vi.mocked(getCurrentPositionSizes).mockResolvedValue([SIZE])
      return {
        getChunkBuyers,
        close: planCoveredCallClose({
          client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
          poolAddress: POOL,
          chainId: 1n,
          account: ACCOUNT,
          existingPositionIds: [CALL],
          tokenId: CALL,
          settleTo: 'native',
          slippageBps: 100n,
          getChunkBuyers,
        }),
      }
    }

    it('force exercises the buyers before the burn', async () => {
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.settleSequence).toEqual({
        positionIdListFrom: [CALL],
        targets: [{ user: BUYER, positionIdList: [5n, LONG], tokenId: LONG, exercise: true }],
      })
      expect(close.fundingSwap).toBeUndefined()
      expect(vi.mocked(simulateDispatch).mock.calls[1]?.[0].settleSequence).toEqual(
        close.settleSequence,
      )
    })

    const measured = (delta: [bigint, bigint]) =>
      ({ success: true, tokenFlow: flow([10_000n, 10_000n], delta) }) as Awaited<
        ReturnType<typeof simulateWithTokenFlow>
      >

    it('measures the force-exercise fee the buyers are paid', async () => {
      vi.mocked(simulateWithTokenFlow)
        .mockReset()
        .mockResolvedValueOnce(measured([-30n, -5n]))
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.exerciseFees).toEqual({ fee0: 30n, fee1: 5n })
      expect(vi.mocked(simulateWithTokenFlow).mock.calls[0]?.[0].blockNumber).toBe(123n)
    })

    it('leaves the funding swap out of the force-exercise fee', async () => {
      vi.mocked(simulateWithTokenFlow)
        .mockReset()
        .mockResolvedValueOnce(measured([-530n, 971n]))
        .mockResolvedValueOnce(measured([-500n, 1_011n]))
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(failure(new NotEnoughTokensError(TOKEN1, 1_000n, 0n)))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.exerciseFees).toEqual({ fee0: 30n, fee1: 40n })
      // The fee is the whole sequence less its funding dispatch alone.
      const inner = (call: number) => {
        const outer = decodeFunctionData({
          abi: panopticPoolV2Abi,
          data: vi.mocked(simulateWithTokenFlow).mock.calls[call]?.[0].callData ?? '0x',
        })
        expect(outer.functionName).toBe('multicall')
        return (outer.args?.[0] as readonly Hex[]).map(
          (data) => decodeFunctionData({ abi: panopticPoolV2Abi, data }).functionName,
        )
      }
      expect(inner(0)).toEqual(['dispatch', 'dispatchFrom'])
      expect(inner(1)).toEqual(['dispatch'])
    })

    it('still closes when the force-exercise fee cannot be measured', async () => {
      vi.mocked(simulateWithTokenFlow)
        .mockReset()
        .mockResolvedValueOnce({ success: false, error: 'reverted' } as Awaited<
          ReturnType<typeof simulateWithTokenFlow>
        >)
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      expect(close.available && close.exerciseFees).toBeUndefined()
    })

    it('swaps for the token the exercise fees are short of', async () => {
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(failure(new NotEnoughTokensError(TOKEN1, 1_000n, 0n)))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      // The deficit plus 1% slippage and one unit.
      expect(close.fundingSwap).toEqual({ tokenIndex: 1n, amountOut: 1_011n })
      const leading = close.settleSequence?.leadingDispatch
      expect(leading?.positionIdList).toHaveLength(2)
      expect(leading?.positionSizes[1]).toBe(0n)
      expect(leading?.finalPositionIdList).toEqual([CALL])
      // Exact-out: the mint carries the swap (descending limits), the burn does not.
      const [mint, burn] = leading?.tickAndSpreadLimits ?? []
      expect(mint?.[0]).toBeGreaterThan(mint?.[1] ?? 0n)
      expect(burn?.[0]).toBeLessThan(burn?.[1] ?? 0n)
    })

    const settleResult = (
      targets: { user: `0x${string}`; positionIdList: bigint[]; tokenId: bigint }[],
      outcomes: { canSettle: boolean; premium0?: bigint }[],
    ) =>
      ({
        results: targets.map((target, i) => ({
          target,
          simulation: {
            canSettle: outcomes[i]?.canSettle ?? false,
            premium0: outcomes[i]?.premium0 ?? 0n,
            premium1: 0n,
            settled0: 0n,
            settled1: 0n,
          },
        })),
        settleable: [],
        unsettleableCount: 0,
        premium0: 0n,
        premium1: 0n,
        _meta: META,
      }) as unknown as Awaited<ReturnType<typeof simulateSettlePremiumBatch>>
    const buyer = { user: BUYER, positionIdList: [5n, LONG], tokenId: LONG }

    it('settles the streamia buyers owe before a burn that closes on its own', async () => {
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(result(burnAbove))
        .mockResolvedValueOnce(result(burnAbove))
      vi.mocked(simulateSettlePremiumBatch).mockResolvedValueOnce(
        settleResult([buyer], [{ canSettle: true, premium0: 42n }]),
      )
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.settleSequence).toEqual({ positionIdListFrom: [CALL], targets: [buyer] })
      expect(close.settledPremium).toEqual({ count: 1, premium0: 42n, premium1: 0n })
      expect(close.forfeitedBuyers).toBeUndefined()
    })

    it('skips buyers who owe nothing', async () => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(result(burnAbove))
      vi.mocked(simulateSettlePremiumBatch).mockResolvedValueOnce(
        settleResult([buyer], [{ canSettle: true }]),
      )
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.settleSequence).toBeUndefined()
      expect(close.forfeitedBuyers).toBeUndefined()
      expect(simulateDispatch).toHaveBeenCalledTimes(1)
    })

    it('retries a failed settle with the chain list, then reports the buyer as forfeited', async () => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(result(burnAbove))
      vi.mocked(getOpenPositionIds).mockResolvedValueOnce([LONG])
      vi.mocked(simulateSettlePremiumBatch)
        .mockResolvedValueOnce(settleResult([buyer], [{ canSettle: false }]))
        .mockResolvedValueOnce(
          settleResult([{ ...buyer, positionIdList: [LONG] }], [{ canSettle: false }]),
        )
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(vi.mocked(simulateSettlePremiumBatch).mock.calls[1]?.[0].targets).toEqual([
        { ...buyer, positionIdList: [LONG] },
      ])
      expect(close.settleSequence).toBeUndefined()
      expect(close.forfeitedBuyers).toBe(1)
    })

    it('settles a buyer once the chain list makes the settle succeed', async () => {
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(result(burnAbove))
        .mockResolvedValueOnce(result(burnAbove))
      vi.mocked(getOpenPositionIds).mockResolvedValueOnce([LONG])
      const fresh = { ...buyer, positionIdList: [LONG] }
      vi.mocked(simulateSettlePremiumBatch)
        .mockResolvedValueOnce(settleResult([buyer], [{ canSettle: false }]))
        .mockResolvedValueOnce(settleResult([fresh], [{ canSettle: true, premium0: 5n }]))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.settleSequence?.targets).toEqual([fresh])
      expect(close.forfeitedBuyers).toBeUndefined()
    })

    it('re-reads a buyer list the exercise rejects', async () => {
      vi.mocked(getOpenPositionIds).mockResolvedValueOnce([LONG, 6n])
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(failure(new InputListFailError()))
        .mockResolvedValueOnce(result(burnAbove))
      const close = await exercisePlan().close
      if (!close.available) throw new Error(close.detail)
      expect(close.settleSequence?.targets).toEqual([
        { ...buyer, positionIdList: [LONG, 6n], exercise: true },
      ])
    })

    it('keeps the indexed list when the chain list cannot be read', async () => {
      vi.mocked(getOpenPositionIds).mockRejectedValueOnce(new Error('rpc down'))
      vi.mocked(simulateDispatch)
        .mockResolvedValueOnce(failure(new NotEnoughLiquidityInChunkError()))
        .mockResolvedValueOnce(failure(new InputListFailError()))
        .mockResolvedValueOnce(failure(new InputListFailError()))
      const close = await exercisePlan().close
      expect(close).toMatchObject({ available: false, reason: 'simulation-failed' })
    })

    it("ignores the account's own positions and reports when no buyer is left", async () => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(
        failure(new NotEnoughLiquidityInChunkError()),
      )
      const close = await exercisePlan(
        vi.fn().mockResolvedValue([{ user: ACCOUNT, positionIdList: [CALL], tokenId: 9n }]),
      ).close
      expect(close).toMatchObject({ available: false, reason: 'simulation-failed' })
      expect(simulateDispatch).toHaveBeenCalledTimes(1)
    })
  })

  it('rejects a position that is not an upfront covered call the account holds', async () => {
    expect(await plan(0n, 'auto', [OTHER_CALL])).toMatchObject({
      available: false,
      reason: 'not-covered-call',
    })
    expect(simulateDispatch).not.toHaveBeenCalled()
  })

  it('closes natively inside the range, without a sweep', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(result(burnAbove))
    const close = await plan(0n)
    if (!close.available) throw new Error(close.reason)
    expect(close.expected.positionProceeds).toEqual({
      token0: 30n * 10n ** 18n,
      token1: 3_000n * 10n ** 6n,
    })
    expect(close.settledTo).toBe('native')
    expect(close.swept).toBeUndefined()
    expect(close.dispatch.positionIdList).toEqual([CALL])
    expect(close.dispatch.positionSizes).toEqual([0n])
    expect(simulateDispatch).toHaveBeenCalledTimes(1)
  })

  it('appends an exact-in sale of the leftover asset above the range', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(burnAbove))
      .mockResolvedValueOnce(result(swept))
    const close = await plan(600n, 'auto', [CALL])
    if (!close.available) throw new Error(close.reason)
    expect(close.settledTo).toBe('quote')
    expect(close.swept).toEqual({
      tokenIndex: 0n,
      amountIn: 30n * 10n ** 18n,
      amountOut: 250n * 10n ** 6n,
    })
    const [burn, creditMint, creditBurn] = close.dispatch.tickAndSpreadLimits
    expect(close.dispatch.positionIdList[0]).toBe(CALL)
    expect(close.dispatch.positionIdList[1]).toBe(close.dispatch.positionIdList[2])
    expect(close.dispatch.positionSizes).toEqual([0n, 30n * 10n ** 18n, 0n])
    expect(close.dispatch.finalPositionIdList).toEqual([])
    expect(burn[0]).toBeLessThan(burn[1])
    expect(creditMint[0]).toBeLessThan(creditMint[1])
    expect(creditBurn[0]).toBeGreaterThan(creditBurn[1])
    expect(close.expected.tokenFlow).toBe(swept)
    expect(close.expected.positionProceeds).toEqual({ token0: 0n, token1: 3_250n * 10n ** 6n })
  })

  it('sells the freed quote when settling a below-range call into the asset', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(flow([430n * 10n ** 18n, 0n], [0n, 20n * 10n ** 6n], -600n)))
      .mockResolvedValueOnce(result(flow([430n * 10n ** 18n, 0n], [2n * 10n ** 18n, 0n], -600n)))
    const close = await plan(-600n)
    if (!close.available) throw new Error(close.reason)
    expect(close.settledTo).toBe('asset')
    expect(close.swept).toEqual({
      tokenIndex: 1n,
      amountIn: 20n * 10n ** 6n,
      amountOut: 2n * 10n ** 18n,
    })
  })

  it('shrinks the sweep once by the commission it could not pay', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(burnAbove))
      .mockResolvedValueOnce(failure(new NotEnoughTokensError(TRACKER, 10n ** 16n, 0n)))
      .mockResolvedValueOnce(result(swept))
    const close = await plan(600n)
    if (!close.available) throw new Error(close.reason)
    expect(close.swept?.amountIn).toBe(30n * 10n ** 18n - 10n ** 16n - 1n)
    expect(simulateDispatch).toHaveBeenCalledTimes(3)
  })

  it('reports a sweep still short after one shrink as a sweep the burn cannot carry', async () => {
    const short = failure(new NotEnoughTokensError(TRACKER, 10n ** 16n, 0n))
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(burnAbove))
      .mockResolvedValueOnce(short)
      .mockResolvedValueOnce(short)
    // The burn alone verified: closing in both tokens, with no swap, still works.
    expect(await plan(600n)).toMatchObject({ available: false, reason: 'sweep-failed' })
    expect(simulateDispatch).toHaveBeenCalledTimes(3)
  })

  it('attributes collateral proportionally beside another call, without counting its quote balance', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(result(flow([860n, 70n], [-400n, 30n])))
    const close = await plan(0n, 'native', [CALL, OTHER_CALL])
    if (!close.available) throw new Error(close.reason)
    expect(close.expected.positionProceeds).toEqual({ token0: 30n, token1: 30n })
  })

  it.each([PUT, call(1n, 0n)])(
    'leaves the attributed value unknown beside unrelated or mixed-asset positions (%s)',
    async (other) => {
      vi.mocked(simulateDispatch).mockResolvedValueOnce(result(flow([860n, 70n], [-400n, 30n])))
      const close = await plan(0n, 'native', [CALL, other])
      if (!close.available) throw new Error(close.reason)
      expect(close.expected.positionProceeds).toBeUndefined()
      expect(close.expected.tokenFlow.balanceAfter0).toBe(460n)
    },
  )

  it('reports a close that leaves the account insolvent', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(
        result(flow([860n * 10n ** 18n, 0n], [-SIZE, 3_000n * 10n ** 6n], 600n)),
      )
      .mockResolvedValueOnce(failure(new AccountInsolventError(1n, 2n)))
    expect(await plan(600n, 'quote', [CALL, OTHER_CALL])).toMatchObject({
      available: false,
      reason: 'insolvent',
    })
  })

  it('reports a failed or empty burn simulation', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(failure(new PanopticError('PriceBoundFail')))
    expect(await plan(600n)).toMatchObject({
      available: false,
      reason: 'simulation-failed',
      detail: 'PriceBoundFail',
    })
    vi.mocked(simulateDispatch).mockResolvedValueOnce(result(undefined))
    expect(await plan(600n)).toMatchObject({ available: false, reason: 'simulation-failed' })
  })

  it.each([0n, 1n] as const)(
    'estimates proceeds beside a same-asset earn peer in asset frame %s',
    async (assetIdx) => {
      const selected = call(assetIdx, 0n)
      const peer = buildEarnCoveredCallTokenId({
        poolId: POOL_ID,
        assetIdx,
        strike: 600n,
        width: 10n,
        loanStrike: 1200n,
      })
      vi.mocked(getPool).mockResolvedValue({
        poolId: POOL_ID,
        tickSpacing: TICK_SPACING,
        currentTick: 600n,
      } as Awaited<ReturnType<typeof getPool>>)
      vi.mocked(getCurrentPositionSizes).mockResolvedValue([400n, 400n])
      vi.mocked(simulateDispatch).mockResolvedValueOnce(
        result(
          assetIdx === 0n ? flow([860n, 5n], [-400n, 3000n]) : flow([5n, 860n], [3000n, -400n]),
        ),
      )
      const close = await planCoveredCallClose({
        client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
        poolAddress: POOL,
        chainId: 1n,
        account: '0x0000000000000000000000000000000000000040',
        existingPositionIds: [selected, peer],
        tokenId: selected,
        settleTo: 'native',
        slippageBps: 100n,
      })
      expect(close).toMatchObject({
        available: true,
        expected: {
          positionProceeds: {
            token0: assetIdx === 0n ? 30n : 3000n,
            token1: assetIdx === 1n ? 30n : 3000n,
          },
        },
      })
    },
  )

  it('keeps the other positions and settles without a sweep when nothing is owned', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce(
      result(flow([430n * 10n ** 18n, 0n], [-SIZE, 3_000n * 10n ** 6n], 600n)),
    )
    const close = await plan(600n, 'quote', [CALL, OTHER_CALL])
    if (!close.available) throw new Error(close.reason)
    expect(close.settledTo).toBe('quote')
    expect(close.swept).toBeUndefined()
    expect(close.dispatch.finalPositionIdList).toEqual([OTHER_CALL])
  })

  it('lets the caller amend the burn before it is simulated and swept', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(burnAbove))
      .mockResolvedValueOnce(result(swept))
    vi.mocked(getPool).mockResolvedValue({
      poolId: POOL_ID,
      tickSpacing: TICK_SPACING,
      currentTick: 600n,
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getCurrentPositionSizes).mockResolvedValue([SIZE])
    const settlement = createTokenIdBuilder(POOL_ID)
      .addLoan({ asset: 0n, tokenType: 0n, strike: 0n })
      .build()
    const amendDispatch = vi.fn((dispatch: DispatchIntent) => ({
      ...dispatch,
      positionIdList: [settlement, settlement, ...dispatch.positionIdList],
      positionSizes: [5n, 0n, ...dispatch.positionSizes],
      tickAndSpreadLimits: [
        [0n, 1000n, 0n] as const,
        [0n, 1000n, 0n] as const,
        ...dispatch.tickAndSpreadLimits,
      ],
    }))
    const close = await planCoveredCallClose({
      client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      existingPositionIds: [CALL],
      tokenId: CALL,
      settleTo: 'auto',
      slippageBps: 100n,
      builderCode: 7n,
      amendDispatch,
    })
    if (!close.available) throw new Error(close.reason)
    expect(amendDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ positionIdList: [CALL], builderCode: 7n }),
      {
        poolId: POOL_ID,
        tickSpacing: TICK_SPACING,
        currentTick: 600n,
        tokenId: CALL,
        positionSize: SIZE,
        settledTo: 'quote',
      },
    )
    // The amended burn is what gets simulated, and the sweep follows it.
    expect(vi.mocked(simulateDispatch).mock.calls[0][0].positionIdList).toEqual([
      settlement,
      settlement,
      CALL,
    ])
    expect(close.dispatch.positionIdList.slice(0, 3)).toEqual([settlement, settlement, CALL])
    expect(close.dispatch.positionIdList).toHaveLength(5)
    expect(close.dispatch.builderCode).toBe(7n)
  })

  it('rejects an amendment that also closes another held call before simulation', async () => {
    vi.mocked(getPool).mockResolvedValue({
      poolId: POOL_ID,
      tickSpacing: TICK_SPACING,
      currentTick: 600n,
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getCurrentPositionSizes).mockResolvedValue([SIZE, SIZE])
    const close = await planCoveredCallClose({
      client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      existingPositionIds: [CALL, OTHER_CALL],
      tokenId: CALL,
      settleTo: 'native',
      slippageBps: 100n,
      amendDispatch: (dispatch) => ({
        ...dispatch,
        positionIdList: [CALL, OTHER_CALL],
        positionSizes: [0n, 0n],
        tickAndSpreadLimits: [
          dispatch.tickAndSpreadLimits[0] ?? [0n, 0n, 0n],
          dispatch.tickAndSpreadLimits[0] ?? [0n, 0n, 0n],
        ],
        finalPositionIdList: [],
      }),
    })
    expect(close).toMatchObject({ available: false, reason: 'simulation-failed' })
    expect(simulateDispatch).not.toHaveBeenCalled()
  })

  it('does not amend a burn whose call size it cannot read', async () => {
    vi.mocked(getPool).mockResolvedValue({
      poolId: POOL_ID,
      tickSpacing: TICK_SPACING,
      currentTick: 600n,
    } as Awaited<ReturnType<typeof getPool>>)
    vi.mocked(getCurrentPositionSizes).mockResolvedValue([])
    const amendDispatch = vi.fn((dispatch: DispatchIntent) => dispatch)
    const close = await planCoveredCallClose({
      client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
      poolAddress: POOL,
      chainId: 1n,
      account: '0x0000000000000000000000000000000000000040',
      existingPositionIds: [CALL],
      tokenId: CALL,
      settleTo: 'auto',
      slippageBps: 100n,
      amendDispatch,
    })
    expect(close).toMatchObject({
      available: false,
      reason: 'simulation-failed',
      detail: "The call's size could not be read.",
    })
    expect(amendDispatch).not.toHaveBeenCalled()
    expect(simulateDispatch).not.toHaveBeenCalled()
  })

  it('closes without a sweep when the shrink leaves nothing to sell', async () => {
    vi.mocked(simulateDispatch)
      .mockResolvedValueOnce(result(burnAbove))
      .mockResolvedValueOnce(failure(new NotEnoughTokensError(TRACKER, 30n * 10n ** 18n - 1n, 0n)))
    const close = await plan(600n)
    if (!close.available) throw new Error(close.reason)
    expect(close.settledTo).toBe('quote')
    expect(close.swept).toBeUndefined()
    expect(close.expected.tokenFlow).toBe(burnAbove)
    expect(simulateDispatch).toHaveBeenCalledTimes(2)
  })
})
