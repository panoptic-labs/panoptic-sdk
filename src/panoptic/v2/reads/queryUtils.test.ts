/**
 * Tests for PanopticQuery utility functions.
 * @module v2/reads/queryUtils.test
 */

import type { PublicClient } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import {
  checkCollateralAcrossTicks,
  getPortfolioValue,
  optimizeTokenIdRiskPartners,
  riskPartnerCandidates,
} from './queryUtils'

// Common mock addresses
const POOL_ADDRESS = '0x1111111111111111111111111111111111111111' as const
const ACCOUNT_ADDRESS = '0x2222222222222222222222222222222222222222' as const
const QUERY_ADDRESS = '0x3333333333333333333333333333333333333333' as const

// Common mock block
const MOCK_BLOCK = {
  number: 12345678n,
  hash: '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' as const,
  timestamp: 1700000000n,
}

// Mock PublicClient factory
function createMockClient(): PublicClient {
  return {
    getBlock: vi.fn().mockResolvedValue(MOCK_BLOCK),
    getBlockNumber: vi.fn().mockResolvedValue(MOCK_BLOCK.number),
    readContract: vi.fn(),
    multicall: vi.fn(),
  } as unknown as PublicClient
}

describe('PanopticQuery Utility Functions', () => {
  describe('getPortfolioValue', () => {
    it('should return portfolio value at current tick', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract)
        .mockResolvedValueOnce(100n) // getCurrentTick
        .mockResolvedValueOnce([1000n, 2000n]) // getPortfolioValue

      const result = await getPortfolioValue({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n, 456n],
        queryAddress: QUERY_ADDRESS,
      })

      expect(result.value0).toBe(1000n)
      expect(result.value1).toBe(2000n)
      expect(result.atTick).toBe(100n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should use provided atTick parameter', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValueOnce([1500n, 2500n]) // getPortfolioValue (getCurrentTick skipped when atTick provided)

      const result = await getPortfolioValue({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        atTick: 200n,
        queryAddress: QUERY_ADDRESS,
      })

      expect(result.atTick).toBe(200n)
      expect(result.value0).toBe(1500n)
      expect(result.value1).toBe(2500n)
    })
  })

  describe('checkCollateralAcrossTicks', () => {
    it('should return collateral data across tick range', async () => {
      const client = createMockClient()

      // Mock checkCollateralListOutput return
      const mockBalanceRequired = Array(301).fill([1000n, 800n])
      const mockTickData = Array(301).fill(100n)
      const mockLiquidationPrices = [-200n, 300n] // int24 values as bigint

      vi.mocked(client.readContract).mockResolvedValueOnce([
        mockBalanceRequired,
        mockTickData,
        mockLiquidationPrices,
      ])

      const result = await checkCollateralAcrossTicks({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        queryAddress: QUERY_ADDRESS,
      })

      expect(result.dataPoints).toHaveLength(301)
      expect(result.dataPoints[0].balance).toBe(1000n)
      expect(result.dataPoints[0].required).toBe(800n)
      expect(result.liquidationPriceDown).toBe(-200n)
      expect(result.liquidationPriceUp).toBe(300n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should handle no liquidation prices', async () => {
      const client = createMockClient()

      const MIN_TICK = -8388608n
      const MAX_TICK = 8388607n

      const mockBalanceRequired = Array(301).fill([1000n, 500n])
      const mockTickData = Array(301).fill(0n)
      const mockLiquidationPrices = [MIN_TICK, MAX_TICK]

      vi.mocked(client.readContract).mockResolvedValueOnce([
        mockBalanceRequired,
        mockTickData,
        mockLiquidationPrices,
      ])

      const result = await checkCollateralAcrossTicks({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        queryAddress: QUERY_ADDRESS,
      })

      expect(result.liquidationPriceDown).toBeNull()
      expect(result.liquidationPriceUp).toBeNull()
    })
  })

  describe('optimizeTokenIdRiskPartners', () => {
    it('should return optimized tokenId', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract)
        .mockResolvedValueOnce(100n) // getCurrentTick
        .mockResolvedValueOnce(999n) // optimizeRiskPartners

      const result = await optimizeTokenIdRiskPartners({
        client,
        poolAddress: POOL_ADDRESS,
        tokenId: 123n,
        queryAddress: QUERY_ADDRESS,
      })

      expect(result).toBe(999n)
    })

    it('should use provided atTick parameter', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValueOnce(888n) // optimizeRiskPartners

      const result = await optimizeTokenIdRiskPartners({
        client,
        poolAddress: POOL_ADDRESS,
        tokenId: 123n,
        atTick: 200n,
        queryAddress: QUERY_ADDRESS,
      })

      expect(result).toBe(888n)
    })
  })
  describe('riskPartnerCandidates', () => {
    // The user-reported 1700/2125 call spread: leg 0 short 1700, leg 1 long 2125, unpartnered.
    const SPREAD = 0xf0030c1e7030f00314d4203000a0888e6a0c2ddn
    const partnerOf = (id: bigint, leg: number) => Number((id >> BigInt(64 + 48 * leg + 10)) & 3n)

    it('returns the unpartnered layout first, then the swapped one, for two legs', () => {
      const candidates = riskPartnerCandidates(SPREAD)
      expect(candidates).toHaveLength(2)
      expect(candidates[0]).toBe(SPREAD)
      expect([partnerOf(candidates[1], 0), partnerOf(candidates[1], 1)]).toEqual([1, 0])
      // Only the risk-partner bits change.
      const partnerMask = (3n << 74n) | (3n << 122n)
      expect(candidates[1] & ~partnerMask).toBe(SPREAD & ~partnerMask)
    })

    it('returns the tokenId unchanged for a single leg', () => {
      const single = SPREAD & ((1n << 112n) - 1n)
      expect(riskPartnerCandidates(single)).toEqual([single])
    })
  })

  describe('optimizeTokenIdRiskPartners with utilizations', () => {
    const SPREAD = 0xf0030c1e7030f00314d4203000a0888e6a0c2ddn
    const ENGINE = '0x4444444444444444444444444444444444444444'
    const CT0 = '0x5555555555555555555555555555555555555555'
    const CT1 = '0x6666666666666666666666666666666666666666'
    const required = (amount: bigint) => amount << 128n

    it('picks the partnered spread when it is cheaper at live utilization', async () => {
      const client = createMockClient()
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([ENGINE, CT0, CT1] as never)
        .mockResolvedValueOnce([
          { status: 'success', result: [0n, required(3_200n), 0n] },
          { status: 'success', result: [0n, required(750n), 0n] },
        ] as never)

      const result = await optimizeTokenIdRiskPartners({
        client,
        poolAddress: POOL_ADDRESS,
        tokenId: SPREAD,
        atTick: 202252n,
        queryAddress: QUERY_ADDRESS,
        utilizations: { utilization0: 9_500n, utilization1: 9_500n },
      })

      expect(result).toBe(riskPartnerCandidates(SPREAD)[1])
      expect(client.readContract).not.toHaveBeenCalled()
      const scoring = vi.mocked(client.multicall).mock.calls[1][0] as {
        contracts: { functionName: string; args: readonly unknown[] }[]
      }
      expect(scoring.contracts[0].functionName).toBe('getMargin')
      const balance = (scoring.contracts[0].args[0] as bigint[])[0]
      expect((balance >> 128n) & 0xffffn).toBe(9_500n)
      expect((balance >> 144n) & 0xffffn).toBe(9_500n)
    })

    it('keeps the unpartnered layout on a tie, like the contract', async () => {
      const client = createMockClient()
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([ENGINE, CT0, CT1] as never)
        .mockResolvedValueOnce([
          { status: 'success', result: [0n, required(700n), 0n] },
          { status: 'success', result: [0n, required(700n), 0n] },
        ] as never)

      const result = await optimizeTokenIdRiskPartners({
        client,
        poolAddress: POOL_ADDRESS,
        tokenId: SPREAD,
        atTick: 202252n,
        queryAddress: QUERY_ADDRESS,
        utilizations: { utilization0: 0n, utilization1: 0n },
      })

      expect(result).toBe(SPREAD)
    })

    it('falls back to the on-chain optimizer when no candidate can be scored', async () => {
      const client = createMockClient()
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([ENGINE, CT0, CT1] as never)
        .mockResolvedValueOnce([
          { status: 'failure', error: new Error('revert') },
          { status: 'failure', error: new Error('revert') },
        ] as never)
      vi.mocked(client.readContract).mockResolvedValueOnce(777n) // optimizeRiskPartners

      const result = await optimizeTokenIdRiskPartners({
        client,
        poolAddress: POOL_ADDRESS,
        tokenId: SPREAD,
        atTick: 202252n,
        queryAddress: QUERY_ADDRESS,
        utilizations: { utilization0: 5_000n, utilization1: 5_000n },
      })

      expect(result).toBe(777n)
    })
  })
})
