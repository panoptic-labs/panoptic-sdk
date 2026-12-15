import { type PublicClient, encodeFunctionResult } from 'viem'
import { simulateCalls } from 'viem/actions'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { panopticQueryAbi } from '../abis/panopticQuery'
import { getBlockMeta } from '../clients'
import { NO_LOWER_LIQUIDATION_TICK, NO_UPPER_LIQUIDATION_TICK } from '../utils/constants'
import { getPostDispatchLiquidationPrices } from './liquidationPreview'

vi.mock('viem/actions', () => ({
  simulateCalls: vi.fn(),
}))

vi.mock('../clients', () => ({
  getBlockMeta: vi.fn(),
}))

const mockClient = {} as PublicClient

const baseParams = {
  client: mockClient,
  poolAddress: '0x1111111111111111111111111111111111111111' as const,
  queryAddress: '0x2222222222222222222222222222222222222222' as const,
  account: '0x3333333333333333333333333333333333333333' as const,
  positionIdList: [101n],
  finalPositionIdList: [101n],
  positionSizes: [1_000_000n],
  tickLimits: [[-887272, 887272, 0]] as const,
}

const mockMeta = {
  blockNumber: 12345n,
  blockHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const,
  blockTimestamp: 1700000000n,
}

const encodeLiqResult = (down: number, up: number) =>
  ({
    results: [
      { status: 'success', data: '0x', gasUsed: 100_000n },
      {
        status: 'success',
        data: encodeFunctionResult({
          abi: panopticQueryAbi,
          functionName: 'getLiquidationPrices',
          result: [down, up],
        }),
        gasUsed: 50_000n,
      },
    ],
  }) as unknown as Awaited<ReturnType<typeof simulateCalls>>

describe('getPostDispatchLiquidationPrices', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getBlockMeta).mockResolvedValue(mockMeta)
  })

  it('short-circuits with null ticks when finalPositionIdList is empty', async () => {
    const result = await getPostDispatchLiquidationPrices({
      ...baseParams,
      finalPositionIdList: [],
    })

    expect(simulateCalls).not.toHaveBeenCalled()
    expect(result).toEqual({
      lowerTick: null,
      upperTick: null,
      hasLiquidationBoundary: false,
      isLiquidatable: false,
      _meta: mockMeta,
    })
  })

  it('decodes two-sided liquidation ticks from simulated post-dispatch state', async () => {
    vi.mocked(simulateCalls).mockResolvedValue(encodeLiqResult(-200000, -190000))

    const result = await getPostDispatchLiquidationPrices(baseParams)

    expect(simulateCalls).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      lowerTick: -200000n,
      upperTick: -190000n,
      hasLiquidationBoundary: true,
      isLiquidatable: true,
      _meta: mockMeta,
    })
  })

  it('maps lower and upper sentinel ticks to null', async () => {
    vi.mocked(simulateCalls).mockResolvedValueOnce(
      encodeLiqResult(Number(NO_LOWER_LIQUIDATION_TICK), -190000),
    )
    const upperOnly = await getPostDispatchLiquidationPrices(baseParams)
    expect(upperOnly.lowerTick).toBeNull()
    expect(upperOnly.upperTick).toBe(-190000n)
    expect(upperOnly.hasLiquidationBoundary).toBe(true)

    vi.mocked(simulateCalls).mockResolvedValueOnce(
      encodeLiqResult(-200000, Number(NO_UPPER_LIQUIDATION_TICK)),
    )
    const lowerOnly = await getPostDispatchLiquidationPrices(baseParams)
    expect(lowerOnly.lowerTick).toBe(-200000n)
    expect(lowerOnly.upperTick).toBeNull()
    expect(lowerOnly.hasLiquidationBoundary).toBe(true)

    vi.mocked(simulateCalls).mockResolvedValueOnce(
      encodeLiqResult(Number(NO_LOWER_LIQUIDATION_TICK), Number(NO_UPPER_LIQUIDATION_TICK)),
    )
    const none = await getPostDispatchLiquidationPrices(baseParams)
    expect(none.lowerTick).toBeNull()
    expect(none.upperTick).toBeNull()
    expect(none.hasLiquidationBoundary).toBe(false)
    expect(none.isLiquidatable).toBe(false)
  })

  it('throws when dispatch simulation fails or results are incomplete', async () => {
    vi.mocked(simulateCalls).mockResolvedValueOnce({
      results: [
        { status: 'failure', error: new Error('NotEnoughTokens') },
        { status: 'success', data: '0x' },
      ],
    } as unknown as Awaited<ReturnType<typeof simulateCalls>>)

    await expect(getPostDispatchLiquidationPrices(baseParams)).rejects.toThrow('NotEnoughTokens')

    vi.mocked(simulateCalls).mockResolvedValueOnce({
      results: [{ status: 'success', data: '0x' }],
    } as unknown as Awaited<ReturnType<typeof simulateCalls>>)

    await expect(getPostDispatchLiquidationPrices(baseParams)).rejects.toThrow('Incomplete')
  })
})
