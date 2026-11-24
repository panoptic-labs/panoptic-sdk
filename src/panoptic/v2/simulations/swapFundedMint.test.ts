import type { PublicClient } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PanopticError, TransferFailedError } from '../errors'
import { getPool } from '../reads/pool'
import { simulateDispatch } from './simulateDispatch'
import { quoteSwapFundedMint } from './swapFundedMint'
import { quoteTokenShortfallRecovery } from './tokenShortfallRecovery'

vi.mock('../reads/pool', () => ({ getPool: vi.fn() }))
vi.mock('./simulateDispatch', () => ({ simulateDispatch: vi.fn() }))
vi.mock(import('./tokenShortfallRecovery'), async (original) => ({
  ...(await original()),
  quoteTokenShortfallRecovery: vi.fn(),
}))

const POOL = '0x0000000000000000000000000000000000000030' as const
const TOKEN = '0x0000000000000000000000000000000000000010' as const
const META = { blockNumber: 123n, blockTimestamp: 456n, blockHash: '0x01' as const }
const FLOW = {
  delta0: -5n,
  delta1: 0n,
  balanceBefore0: 10n,
  balanceBefore1: 0n,
  balanceAfter0: 5n,
  balanceAfter1: 0n,
  tickBefore: 0n,
  tickAfter: 0n,
}

const quote = () =>
  quoteSwapFundedMint({
    client: { getBlockNumber: vi.fn().mockResolvedValue(123n) } as unknown as PublicClient,
    poolAddress: POOL,
    account: '0x0000000000000000000000000000000000000040',
    chainId: 1n,
    existingPositionIds: [9n],
    tokenId: 11n,
    positionSize: 100n,
    slippageBps: 100n,
  })

describe('quoteSwapFundedMint', () => {
  beforeEach(() => {
    vi.mocked(simulateDispatch).mockReset()
    vi.mocked(quoteTokenShortfallRecovery).mockReset()
    vi.mocked(getPool).mockResolvedValue({ currentTick: 0n } as Awaited<ReturnType<typeof getPool>>)
  })

  it('returns the swap-at-mint dispatch when it funds itself', async () => {
    vi.mocked(simulateDispatch).mockResolvedValueOnce({
      success: true,
      data: {} as never,
      gasEstimate: 1n,
      tokenFlow: FLOW,
      _meta: META,
    })
    const result = await quote()
    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.quote.funding).toBeUndefined()
    expect(result.quote.dispatch.finalPositionIdList).toEqual([9n, 11n])
    const [[high, low]] = result.quote.dispatch.tickAndSpreadLimits
    expect(high).toBeGreaterThan(low)
    expect(quoteTokenShortfallRecovery).not.toHaveBeenCalled()
  })

  it('funds a pool liquidity shortfall with a collateral swap', async () => {
    const error = new TransferFailedError(TOKEN, POOL, 50n, 1n)
    vi.mocked(simulateDispatch).mockResolvedValueOnce({ success: false, error, _meta: META })
    vi.mocked(quoteTokenShortfallRecovery).mockResolvedValueOnce({
      available: true,
      quote: { dispatch: { positionIdList: [7n, 7n, 11n] }, tokenFlow: FLOW, _meta: META },
    } as unknown as Awaited<ReturnType<typeof quoteTokenShortfallRecovery>>)
    const result = await quote()
    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.quote.funding).toBeDefined()
    expect(result.quote.dispatch.positionIdList).toEqual([7n, 7n, 11n])
    expect(vi.mocked(quoteTokenShortfallRecovery).mock.calls[0]?.[0]).toMatchObject({
      error,
      blockNumber: 123n,
    })
  })

  it('does not try to fund a mint that fails for another reason', async () => {
    const error = new PanopticError('AccountInsolvent')
    vi.mocked(simulateDispatch).mockResolvedValueOnce({ success: false, error, _meta: META })
    await expect(quote()).resolves.toEqual({ available: false, reason: 'mint-unavailable', error })
    expect(quoteTokenShortfallRecovery).not.toHaveBeenCalled()
  })
})
