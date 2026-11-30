/**
 * Tests for read functions.
 * @module v2/reads/reads.test
 */

import type { PublicClient } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import { PanopticValidationError } from '../errors'
import { getAccountCollateral, getLiquidationPrices, getNetLiquidationValue } from './account'
import { getCollateralData, getCurrentRates } from './collateral'
import { getDeltaHedgeParams } from './hedge'
import {
  getOracleRiskParameters,
  getOracleState,
  getOracleStates,
  getPool,
  getRiskParameters,
  getUtilization,
} from './pool'
import { getPosition, getPositionGreeks, getPositions } from './position'
import { getAccountPremia, getPositionsWithPremia } from './premia'
import { getSafeMode } from './safeMode'
// 1e18 - used as a convenient position size representing 1 token in 18-decimal units
const WAD = 10n ** 18n

// Common mock addresses
const POOL_ADDRESS = '0x1111111111111111111111111111111111111111' as const
const ACCOUNT_ADDRESS = '0x2222222222222222222222222222222222222222' as const
const COLLATERAL_TOKEN_0 = '0x3333333333333333333333333333333333333333' as const
const COLLATERAL_TOKEN_1 = '0x4444444444444444444444444444444444444444' as const
const RISK_ENGINE_ADDRESS = '0x5555555555555555555555555555555555555555' as const
const TOKEN_0_ASSET = '0x6666666666666666666666666666666666666666' as const
const TOKEN_1_ASSET = '0x7777777777777777777777777777777777777777' as const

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
    multicall: vi.fn(),
    readContract: vi.fn(),
  } as unknown as PublicClient
}

describe('Pool Read Functions', () => {
  describe('getOracleRiskParameters', () => {
    it('reads and decodes constants from the selected RiskEngine deployment', async () => {
      const client = createMockClient()
      vi.mocked(client.multicall).mockResolvedValueOnce([
        120n | (240n << 24n) | (600n << 48n) | (1_800n << 72n),
        953n,
        149,
      ])

      const result = await getOracleRiskParameters({
        client,
        riskEngineAddress: RISK_ENGINE_ADDRESS,
        blockNumber: MOCK_BLOCK.number,
      })

      expect(result).toEqual({
        emaPeriods: { spot: 120n, fast: 240n, slow: 600n, eons: 1_800n },
        maxTicksDelta: 953n,
        maxClampDelta: 149n,
        _meta: {
          blockNumber: MOCK_BLOCK.number,
          blockTimestamp: MOCK_BLOCK.timestamp,
          blockHash: MOCK_BLOCK.hash,
        },
      })
      expect(client.multicall).toHaveBeenCalledWith(
        expect.objectContaining({ blockNumber: MOCK_BLOCK.number, allowFailure: false }),
      )
    })

    it('rejects invalid constants returned by the RiskEngine', async () => {
      const client = createMockClient()
      vi.mocked(client.multicall).mockResolvedValueOnce([0n, 953n, 149])

      await expect(
        getOracleRiskParameters({ client, riskEngineAddress: RISK_ENGINE_ADDRESS }),
      ).rejects.toBeInstanceOf(PanopticValidationError)
    })
  })

  describe('getUtilization', () => {
    it('should return utilization for both tokens', async () => {
      const client = createMockClient()

      // First multicall: get collateral tracker addresses
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        // Second multicall: pool data for both tokens, then both total supplies
        .mockResolvedValueOnce([
          [1000000n, 100000n, 900000n, 1000n], // token0 pool data
          [2000000n, 200000n, 1800000n, 2000n], // token1 pool data
          1100000n, // token0 total supply
          2200000n, // token1 total supply
        ])

      const result = await getUtilization({
        client,
        poolAddress: POOL_ADDRESS,
      })

      expect(result.utilization0).toBe(1000n)
      expect(result.utilization1).toBe(2000n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should report assets available to borrow, net of credited shares', async () => {
      const client = createMockClient()

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce([
          // deposited 1_000_000, inAMM 100_000, credited 900_000 shares
          [1000000n, 100000n, 900000n, 1000n],
          // no credited shares -> full deposited balance (less 1 wei) is available
          [2000000n, 200000n, 0n, 2000n],
          1100000n, // share price 1.0: 1_100_000 assets / 1_100_000 shares
          2200000n,
        ])

      const result = await getUtilization({ client, poolAddress: POOL_ADDRESS })

      // 999_999 available - 900_000 credited assets
      expect(result.availableToBorrow0).toBe(99999n)
      expect(result.availableToBorrow1).toBe(1999999n)
    })

    it('should floor available-to-borrow at zero when credits exceed deposits', async () => {
      const client = createMockClient()

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce([[100n, 900n, 1000n, 9000n], [0n, 0n, 0n, 0n], 1000n, 0n])

      const result = await getUtilization({ client, poolAddress: POOL_ADDRESS })

      expect(result.availableToBorrow0).toBe(0n)
      expect(result.availableToBorrow1).toBe(0n)
    })

    it('should use provided block number', async () => {
      const mockBlockAt10M = {
        number: 10000000n,
        hash: '0x1111111111111111111111111111111111111111111111111111111111111111' as const,
        timestamp: 1600000000n,
      }

      const client = createMockClient()
      vi.mocked(client.getBlock).mockResolvedValue(mockBlockAt10M as never)

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce([
          [1000000n, 100000n, 900000n, 500n],
          [2000000n, 200000n, 1800000n, 500n],
          1100000n,
          2200000n,
        ])

      const result = await getUtilization({
        client,
        poolAddress: POOL_ADDRESS,
        blockNumber: 10000000n,
      })

      expect(result._meta.blockNumber).toBe(10000000n)
    })
  })

  describe('getOracleState', () => {
    it('should reuse caller-provided metadata with one aggregate read at the target block', async () => {
      const client = createMockClient()
      const targetBlockNumber = 10000000n
      const targetBlockMeta = {
        blockNumber: targetBlockNumber,
        blockTimestamp: MOCK_BLOCK.timestamp,
        blockHash: MOCK_BLOCK.hash,
      }
      const signed22 = (value: bigint) => value & ((1n << 22n) - 1n)
      const epoch = (MOCK_BLOCK.timestamp / 64n) & ((1n << 24n) - 1n)
      const oraclePack =
        (epoch << 232n) |
        (signed22(-99n) << 96n) |
        (signed22(101n) << 120n) |
        (signed22(-103n) << 142n) |
        (signed22(104n) << 164n) |
        (signed22(-105n) << 186n)

      vi.mocked(client.multicall).mockResolvedValueOnce([
        [
          100, // currentTick
          101, // spotTick
          102, // medianTick
          103, // latestTick
          oraclePack,
        ],
        104,
      ])

      const result = await getOracleState({
        client,
        poolAddress: POOL_ADDRESS,
        blockNumber: targetBlockNumber,
        _meta: targetBlockMeta,
      })

      expect(result.referenceTick).toBe(100n)
      expect(result.currentTick).toBe(100n)
      expect(result.oracleReferenceTick).toBe(-99n)
      expect(result.latestTick).toBe(103n)
      expect(result.twapTick).toBe(104n)
      expect(result.spotEMA).toBe(101n)
      expect(result.fastEMA).toBe(-103n)
      expect(result.slowEMA).toBe(104n)
      expect(result.eonsEMA).toBe(-105n)
      expect(result.medianTick).toBe(102n)
      expect(result.epoch).toBe(epoch)
      expect(result.lastUpdateTimestamp).toBe(MOCK_BLOCK.timestamp - (MOCK_BLOCK.timestamp % 64n))
      expect(result._meta).toEqual(targetBlockMeta)
      expect(client.multicall).toHaveBeenCalledTimes(1)
      expect(client.multicall).toHaveBeenCalledWith({
        contracts: [
          expect.objectContaining({
            address: POOL_ADDRESS,
            functionName: 'getOracleTicks',
          }),
          expect.objectContaining({
            address: POOL_ADDRESS,
            functionName: 'getTWAP',
          }),
        ],
        allowFailure: false,
        blockNumber: targetBlockNumber,
      })
      expect(client.readContract).not.toHaveBeenCalled()
      expect(client.getBlock).not.toHaveBeenCalled()
    })

    it('should fetch complete metadata for the target block when metadata is omitted', async () => {
      const client = createMockClient()
      const targetBlockNumber = 10000000n
      const targetBlock = {
        number: targetBlockNumber,
        timestamp: 1700000010n,
        hash: '0x1111111111111111111111111111111111111111111111111111111111111111' as const,
      }
      vi.mocked(client.getBlock).mockResolvedValue(targetBlock as never)
      vi.mocked(client.multicall).mockResolvedValueOnce([[100, 101, 102, 103, 123n << 232n], 104])

      const result = await getOracleState({
        client,
        poolAddress: POOL_ADDRESS,
        blockNumber: targetBlockNumber,
      })

      expect(result._meta).toEqual({
        blockNumber: targetBlockNumber,
        blockTimestamp: targetBlock.timestamp,
        blockHash: targetBlock.hash,
      })
      expect(client.multicall).toHaveBeenCalledWith(
        expect.objectContaining({ blockNumber: targetBlockNumber }),
      )
      expect(client.getBlock).toHaveBeenCalledWith({
        blockNumber: targetBlockNumber,
        includeTransactions: false,
      })
    })
  })

  describe('getOracleStates', () => {
    const OTHER_POOL = '0x8888888888888888888888888888888888888888' as const
    const meta = {
      blockNumber: 10000000n,
      blockTimestamp: MOCK_BLOCK.timestamp,
      blockHash: MOCK_BLOCK.hash,
    }

    it('reads every pool in one aggregate call and isolates a failed pool', async () => {
      const client = createMockClient()
      const reverted = new Error('execution reverted')
      vi.mocked(client.multicall).mockResolvedValueOnce([
        { status: 'success', result: [100, 101, 102, 103, 123n << 232n] },
        { status: 'success', result: 104 },
        { status: 'success', result: [200, 201, 202, 203, 0n] },
        { status: 'failure', error: reverted },
      ] as never)

      const results = await getOracleStates({
        client,
        poolAddresses: [POOL_ADDRESS, OTHER_POOL],
        blockNumber: meta.blockNumber,
        _meta: meta,
      })

      expect(results).toHaveLength(2)
      expect(results[0].status).toBe('success')
      if (results[0].status !== 'success') throw new Error('unreachable')
      expect(results[0].result.currentTick).toBe(100n)
      expect(results[0].result.twapTick).toBe(104n)
      expect(results[0].result._meta).toEqual(meta)
      expect(results[1]).toEqual({ status: 'failure', error: reverted })
      expect(client.multicall).toHaveBeenCalledTimes(1)
      expect(client.multicall).toHaveBeenCalledWith({
        contracts: [
          expect.objectContaining({ address: POOL_ADDRESS, functionName: 'getOracleTicks' }),
          expect.objectContaining({ address: POOL_ADDRESS, functionName: 'getTWAP' }),
          expect.objectContaining({ address: OTHER_POOL, functionName: 'getOracleTicks' }),
          expect.objectContaining({ address: OTHER_POOL, functionName: 'getTWAP' }),
        ],
        allowFailure: true,
        blockNumber: meta.blockNumber,
      })
      expect(client.getBlock).not.toHaveBeenCalled()
    })

    it('makes no call for no pools', async () => {
      const client = createMockClient()
      await expect(getOracleStates({ client, poolAddresses: [] })).resolves.toEqual([])
      expect(client.multicall).not.toHaveBeenCalled()
    })
  })

  describe('getRiskParameters', () => {
    it('should return risk parameters from RiskEngine', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValue(RISK_ENGINE_ADDRESS)

      vi.mocked(client.multicall).mockResolvedValue([
        2000n, // SELLER_COLLATERAL_RATIO
        1000n, // BUYER_COLLATERAL_RATIO
        500n, // MAINT_MARGIN_RATE
        10, // NOTIONAL_FEE
        5000n, // TARGET_POOL_UTIL
        9000n, // SATURATED_POOL_UTIL
        10_666_667n, // BP_DECREASE_BUFFER
        10_000_000n, // DECIMALS
        [0n, 0], // getRiskParameters result
      ])

      const result = await getRiskParameters({
        client,
        poolAddress: POOL_ADDRESS,
      })

      expect(result.collateralRequirement).toBe(2000n)
      expect(result.maintenanceMargin).toBe(500n)
      expect(result.commissionRate).toBe(10n)
      expect(result.targetUtilization).toBe(5000n)
      expect(result.saturatedUtilization).toBe(9000n)
      expect(result.mintBuffer).toEqual({ numerator: 10_666_667n, denominator: 10_000_000n })
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should fall back to the complete compiled-in ratio when DECIMALS reads 0', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValue(RISK_ENGINE_ADDRESS)

      vi.mocked(client.multicall).mockResolvedValue([
        2000n,
        1000n,
        500n,
        10,
        5000n,
        9000n,
        10_666_667n, // BP_DECREASE_BUFFER
        0n, // DECIMALS — pathological; must not turn into a divide-by-zero
        [0n, 0],
      ])

      const result = await getRiskParameters({
        client,
        poolAddress: POOL_ADDRESS,
      })

      expect(result.mintBuffer).toEqual({ numerator: 10_750_000n, denominator: 10_000_000n })
    })
  })

  describe('getSafeMode', () => {
    it('should map normal status to normal mode', async () => {
      const client = createMockClient()
      vi.mocked(client.readContract).mockResolvedValue(0)

      const result = await getSafeMode({
        client,
        poolAddress: POOL_ADDRESS,
      })

      expect(result.mode).toBe('normal')
      expect(result.level).toBe(0n)
      expect(result.canMint).toBe(true)
      expect(result.canBurn).toBe(true)
      expect(result.canForceExercise).toBe(true)
      expect(result.canLiquidate).toBe(true)
      expect(result.reason).toBeUndefined()
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('composes additive restrictions at level 2', async () => {
      const client = createMockClient()
      vi.mocked(client.readContract).mockResolvedValue(2)

      const result = await getSafeMode({ client, poolAddress: POOL_ADDRESS })

      expect(result.mode).toBe('restricted')
      expect(result.canMint).toBe(true)
      expect(result.canSwapAtMint).toBe(false)
      expect(result.reason).toContain('100% collateral')
      expect(result.reason).toContain('swaps are disabled')
    })

    it('should map close-only status to emergency mode', async () => {
      const client = createMockClient()
      vi.mocked(client.readContract).mockResolvedValue(3)

      const result = await getSafeMode({
        client,
        poolAddress: POOL_ADDRESS,
      })

      expect(result.mode).toBe('emergency')
      expect(result.level).toBe(3n)
      expect(result.canMint).toBe(false)
      expect(result.canBurn).toBe(true)
      expect(result.canForceExercise).toBe(true)
      expect(result.canLiquidate).toBe(true)
      expect(result.reason).toContain('close-only')
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it.each([4, 5, 6])('treats additive status %i as close-only', async (level) => {
      const client = createMockClient()
      vi.mocked(client.readContract).mockResolvedValue(level)

      const result = await getSafeMode({ client, poolAddress: POOL_ADDRESS })

      expect(result.level).toBe(BigInt(level))
      expect(result.mode).toBe('emergency')
      expect(result.canMint).toBe(false)
      expect(result.canSwapAtMint).toBe(false)
    })
  })
})

describe('Position Read Functions', () => {
  // Sample tokenId with one leg
  const SAMPLE_TOKEN_ID = 0x0001000100010001n << 64n // Simplified tokenId

  describe('getPosition', () => {
    it('should return position data', async () => {
      const client = createMockClient()

      // getFullPositionsData returns: [shortPremium, longPremium, positionBalances[], collateralRequirements[], netPremiaPerPosition[]]
      // positionBalances is packed: positionSize | (util0 << 128) | (util1 << 144) | (tickAtMint << 160) | (timestamp << 184) | (block << 216) | (swap << 255)
      const packedBalance =
        1000000n |
        (5000n << 128n) |
        (6000n << 144n) |
        (100n << 160n) |
        (1700000000n << 184n) |
        (12345678n << 216n)
      vi.mocked(client.readContract).mockResolvedValue([
        0n, // shortPremium
        0n, // longPremium
        [packedBalance], // positionBalances
        [0n], // collateralRequirements
        [0n], // netPremiaPerPosition
      ])

      const result = await getPosition({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenId: SAMPLE_TOKEN_ID,
      })

      expect(result.tokenId).toBe(SAMPLE_TOKEN_ID)
      expect(result.positionSize).toBe(1000000n)
      expect(result.owner).toBe(ACCOUNT_ADDRESS)
      expect(result.poolAddress).toBe(POOL_ADDRESS)
      expect(result.tickAtMint).toBe(100n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })
  })

  describe('getPositions', () => {
    it('should return empty array for empty tokenIds', async () => {
      const client = createMockClient()

      const result = await getPositions({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenIds: [],
      })

      expect(result.positions).toHaveLength(0)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return multiple positions', async () => {
      const client = createMockClient()
      const tokenId1 = SAMPLE_TOKEN_ID
      const tokenId2 = SAMPLE_TOKEN_ID + 1n

      // getFullPositionsData returns: [shortPremium, longPremium, positionBalances[], collateralRequirements[], netPremiaPerPosition[]]
      const packed1 =
        1000000n |
        (5000n << 128n) |
        (6000n << 144n) |
        (100n << 160n) |
        (1700000000n << 184n) |
        (12345678n << 216n)
      const packed2 =
        2000000n |
        (5500n << 128n) |
        (6500n << 144n) |
        (200n << 160n) |
        (1700000001n << 184n) |
        (12345679n << 216n) |
        (1n << 255n)
      vi.mocked(client.readContract).mockResolvedValue([
        0n,
        0n,
        [packed1, packed2],
        [0n, 0n],
        [0n, 0n],
      ])

      const result = await getPositions({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenIds: [tokenId1, tokenId2],
      })

      expect(result.positions).toHaveLength(2)
      expect(result.positions[0].positionSize).toBe(1000000n)
      expect(result.positions[1].positionSize).toBe(2000000n)
    })

    it('should skip failed calls', async () => {
      const client = createMockClient()

      // getFullPositionsData with one valid position and one with zero size (simulating failure)
      const packed1 =
        1000000n |
        (5000n << 128n) |
        (6000n << 144n) |
        (100n << 160n) |
        (1700000000n << 184n) |
        (12345678n << 216n)
      vi.mocked(client.readContract).mockResolvedValue([0n, 0n, [packed1, 0n], [0n, 0n], [0n, 0n]])

      const result = await getPositions({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID, SAMPLE_TOKEN_ID + 1n],
      })

      expect(result.positions).toHaveLength(1)
    })

    it('should skip positions with zero size', async () => {
      const client = createMockClient()

      // getFullPositionsData with zero-size position (only upper bits set, lower 128 bits = 0)
      vi.mocked(client.readContract).mockResolvedValue([0n, 0n, [0n], [0n], [0n]])

      const result = await getPositions({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID],
      })

      expect(result.positions).toHaveLength(0)
    })
  })

  describe('getPositionGreeks', () => {
    it('should calculate greeks using client-side implementation', async () => {
      const client = createMockClient()

      // getFullPositionsData returns: [shortPremium, longPremium, positionBalances[], collateralRequirements[], netPremiaPerPosition[]]
      const packedGreeks =
        1000n |
        (5000n << 128n) |
        (5000n << 144n) |
        (0n << 160n) |
        (1700000000n << 184n) |
        (1000n << 216n)
      vi.mocked(client.readContract)
        .mockResolvedValueOnce([0n, 0n, [packedGreeks], [0n], [0n]]) // getFullPositionsData
        .mockResolvedValueOnce(0) // getCurrentTick

      const result = await getPositionGreeks({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenId: SAMPLE_TOKEN_ID,
      })

      // Client-side greeks return WAD-scaled bigint values
      expect(typeof result.value).toBe('bigint')
      expect(typeof result.delta).toBe('bigint')
      expect(typeof result.gamma).toBe('bigint')
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should use provided atTick instead of fetching current tick', async () => {
      const client = createMockClient()

      // getFullPositionsData only (no getCurrentTick call needed)
      const packedGreeks2 =
        1000n |
        (5000n << 128n) |
        (5000n << 144n) |
        (0n << 160n) |
        (1700000000n << 184n) |
        (1000n << 216n)
      vi.mocked(client.readContract).mockResolvedValueOnce([0n, 0n, [packedGreeks2], [0n], [0n]]) // getFullPositionsData

      const result = await getPositionGreeks({
        client,
        poolAddress: POOL_ADDRESS,
        owner: ACCOUNT_ADDRESS,
        tokenId: SAMPLE_TOKEN_ID,
        atTick: 100n,
      })

      expect(typeof result.value).toBe('bigint')
      expect(result._meta.blockNumber).toBe(12345678n)
    })
  })
})

describe('Account Read Functions', () => {
  describe('getAccountCollateral', () => {
    it('should return collateral data for account', async () => {
      const client = createMockClient()

      // First multicall: get collateral tracker addresses
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        // Second multicall: get account collateral data INCLUDING legCount (same-block guarantee)
        .mockResolvedValueOnce([
          1000n, // shares0
          10000n, // assets0
          8000n, // maxWithdraw0
          2000n, // shares1
          20000n, // assets1
          15000n, // maxWithdraw1
          4n, // legCount (now part of same multicall for same-block guarantee)
        ])

      const result = await getAccountCollateral({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
      })

      expect(result.account).toBe(ACCOUNT_ADDRESS)
      expect(result.poolAddress).toBe(POOL_ADDRESS)
      expect(result.token0.assets).toBe(10000n)
      expect(result.token0.shares).toBe(1000n)
      expect(result.token0.availableAssets).toBe(8000n)
      expect(result.token0.lockedAssets).toBe(2000n)
      expect(result.token1.assets).toBe(20000n)
      expect(result.token1.availableAssets).toBe(15000n)
      expect(result.legCount).toBe(4n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should handle zero locked assets', async () => {
      const client = createMockClient()

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce([
          1000n, // shares0
          10000n, // assets0
          10000n, // maxWithdraw0 = assets0 (nothing locked)
          2000n, // shares1
          20000n, // assets1
          20000n, // maxWithdraw1 = assets1 (nothing locked)
          0n, // legCount (included in same multicall)
        ])

      const result = await getAccountCollateral({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
      })

      expect(result.token0.lockedAssets).toBe(0n)
      expect(result.token1.lockedAssets).toBe(0n)
    })
  })

  describe('getNetLiquidationValue', () => {
    it('should use provided atTick', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([[123n], [456n]])

      const result = await getNetLiquidationValue({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [],
        atTick: 500n,
        queryAddress,
      })

      expect(result.atTick).toBe(500n)
      expect(vi.mocked(client.readContract)).toHaveBeenCalledTimes(1)
    })
  })

  describe('getLiquidationPrices', () => {
    // Note: queryAddress is now required by TypeScript, so we can't easily test the runtime error
    // The type system enforces that queryAddress must be provided

    it('should return liquidation prices with queryAddress', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([-50000, 50000]) // getLiquidationPrices returns numbers

      const result = await getLiquidationPrices({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [],
        queryAddress,
      })

      expect(result.lowerTick).toBe(-50000n)
      expect(result.upperTick).toBe(50000n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return null for MIN/MAX tick boundaries', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([-8388608, 8388607])

      const result = await getLiquidationPrices({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [],
        queryAddress,
      })

      expect(result.lowerTick).toBeNull()
      expect(result.upperTick).toBeNull()
      expect(result.hasLiquidationBoundary).toBe(false)
    })

    it('should use PanopticQuery when queryAddress provided', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([-50000n, 50000n]) // getLiquidationPrices

      const result = await getLiquidationPrices({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n, 456n],
        queryAddress,
      })

      expect(result.lowerTick).toBe(-50000n)
      expect(result.upperTick).toBe(50000n)
      expect(result.hasLiquidationBoundary).toBe(true)
      expect(result.isLiquidatable).toBe(true) // Has liquidation prices
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should correctly identify not liquidatable with PanopticQuery', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([-8388608n, 8388607n])

      const result = await getLiquidationPrices({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        queryAddress,
      })

      expect(result.lowerTick).toBeNull()
      expect(result.upperTick).toBeNull()
      expect(result.hasLiquidationBoundary).toBe(false)
      expect(result.isLiquidatable).toBe(false)
    })

    it('should preserve a one-sided boundary and compatibility alias', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract).mockResolvedValueOnce([-8388608n, 50000n])

      const result = await getLiquidationPrices({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        queryAddress,
      })

      expect(result.lowerTick).toBeNull()
      expect(result.upperTick).toBe(50000n)
      expect(result.hasLiquidationBoundary).toBe(true)
      expect(result.isLiquidatable).toBe(result.hasLiquidationBoundary)
    })
  })

  describe('getNetLiquidationValue with PanopticQuery', () => {
    it('should use PanopticQuery when queryAddress provided', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract)
        .mockResolvedValueOnce(100n) // getCurrentTick
        .mockResolvedValueOnce([[5000n], [10000n]]) // getNetLiquidationValue

      const result = await getNetLiquidationValue({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        queryAddress,
      })

      expect(result.value0).toBe(5000n)
      expect(result.value1).toBe(10000n)
      expect(result.atTick).toBe(100n)
      expect(result.includedPendingPremium).toBe(true)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should respect includePendingPremium parameter', async () => {
      const client = createMockClient()
      const queryAddress = '0x7777777777777777777777777777777777777777' as const

      vi.mocked(client.readContract)
        .mockResolvedValueOnce(100) // getCurrentTick
        .mockResolvedValueOnce([[3000n], [6000n]]) // getNetLiquidationValue

      const result = await getNetLiquidationValue({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [123n],
        includePendingPremium: false,
        queryAddress,
      })

      expect(result.includedPendingPremium).toBe(false)
    })
  })
})

describe('Collateral Read Functions', () => {
  describe('getCollateralData', () => {
    it('should return collateral tracker data for token 0', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValue(COLLATERAL_TOKEN_0)

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([
          TOKEN_0_ASSET, // asset
          [1000000n, 100000n, 900000n, 1000n], // getPoolData
          900000n, // totalSupply
          5000n, // interestRate
        ])
        .mockResolvedValueOnce([
          'USDC', // symbol
          6, // decimals
        ])

      const result = await getCollateralData({
        client,
        poolAddress: POOL_ADDRESS,
        tokenIndex: 0,
      })

      expect(result.address).toBe(COLLATERAL_TOKEN_0)
      expect(result.token).toBe(TOKEN_0_ASSET)
      expect(result.symbol).toBe('USDC')
      expect(result.decimals).toBe(6n)
      expect(result.totalAssets).toBe(1100000n)
      expect(result.totalShares).toBe(900000n)
      expect(result.utilization).toBe(1000n)
      expect(result.borrowRate).toBe(5000n * 31_536_000n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return collateral tracker data for token 1', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValue(COLLATERAL_TOKEN_1)

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([
          TOKEN_1_ASSET,
          [2000000n, 200000n, 1800000n, 2000n],
          1800000n,
          6000n,
        ])
        .mockResolvedValueOnce(['WETH', 18])

      const result = await getCollateralData({
        client,
        poolAddress: POOL_ADDRESS,
        tokenIndex: 1,
      })

      expect(result.address).toBe(COLLATERAL_TOKEN_1)
      expect(result.symbol).toBe('WETH')
      expect(result.decimals).toBe(18n)
      expect(result.totalAssets).toBe(2200000n)
    })
  })

  describe('getCurrentRates', () => {
    it('should return interest rates for both tokens', async () => {
      const client = createMockClient()

      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce([
          5000n, // interestRate0
          [1000000n, 100000n, 900000n, 1000n], // poolData0
          6000n, // interestRate1
          [2000000n, 200000n, 1800000n, 2000n], // poolData1
        ])

      const result = await getCurrentRates({
        client,
        poolAddress: POOL_ADDRESS,
      })

      const SPY = 31_536_000n
      expect(result.borrowRate0).toBe(5000n * SPY)
      expect(result.borrowRate1).toBe(6000n * SPY)
      // supplyRate = borrowRate * utilization / 10000
      expect(result.supplyRate0).toBe((5000n * SPY * 1000n) / 10000n)
      expect(result.supplyRate1).toBe((6000n * SPY * 2000n) / 10000n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('reads the immutable collateral tracker addresses once per pool', async () => {
      const client = createMockClient()
      const rates = [
        5000n,
        [1000000n, 100000n, 900000n, 1000n],
        6000n,
        [2000000n, 200000n, 1800000n, 2000n],
      ]
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce(rates)
        .mockResolvedValueOnce(rates)

      await getCurrentRates({ client, poolAddress: POOL_ADDRESS })
      const second = await getCurrentRates({ client, poolAddress: POOL_ADDRESS })

      expect(client.multicall).toHaveBeenCalledTimes(3)
      expect(second.borrowRate0).toBe(5000n * 31_536_000n)
    })

    it('retries the collateral tracker addresses after a failed read', async () => {
      const client = createMockClient()
      const rates = [
        5000n,
        [1000000n, 100000n, 900000n, 1000n],
        6000n,
        [2000000n, 200000n, 1800000n, 2000n],
      ]
      vi.mocked(client.multicall)
        .mockRejectedValueOnce(new Error('rpc down'))
        .mockResolvedValueOnce([COLLATERAL_TOKEN_0, COLLATERAL_TOKEN_1])
        .mockResolvedValueOnce(rates)

      await expect(getCurrentRates({ client, poolAddress: POOL_ADDRESS })).rejects.toThrow(
        'rpc down',
      )
      const result = await getCurrentRates({ client, poolAddress: POOL_ADDRESS })
      expect(result.borrowRate1).toBe(6000n * 31_536_000n)
    })
  })
})

describe('Premia Read Functions', () => {
  // Sample tokenId with one leg
  const SAMPLE_TOKEN_ID = 0x0001000100010001n << 64n

  describe('getAccountPremia', () => {
    it('should return zero premia for empty position list', async () => {
      const client = createMockClient()

      const result = await getAccountPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [],
      })

      expect(result.shortPremium0).toBe(0n)
      expect(result.shortPremium1).toBe(0n)
      expect(result.longPremium0).toBe(0n)
      expect(result.longPremium1).toBe(0n)
      expect(result.includePendingPremium).toBe(true)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return premia from contract', async () => {
      const client = createMockClient()

      // getFullPositionsData returns:
      // [shortPremiumPacked, longPremiumPacked, balances[], collateralRequirements[], netPremiaPerPosition[]]
      // LeftRightUnsigned: right (bits 0-127) = token0, left (bits 128-255) = token1
      const shortPremium = (2000n << 128n) | 1000n // token1=2000, token0=1000
      const longPremium = (400n << 128n) | 300n // token1=400, token0=300
      const balances = [0n] // dummy balance

      vi.mocked(client.readContract).mockResolvedValue([
        shortPremium,
        longPremium,
        balances,
        [],
        [],
      ])

      const result = await getAccountPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID],
        includePendingPremium: true,
      })

      expect(result.shortPremium0).toBe(1000n)
      expect(result.shortPremium1).toBe(2000n)
      expect(result.longPremium0).toBe(300n)
      expect(result.longPremium1).toBe(400n)
      expect(result.includePendingPremium).toBe(true)
    })

    it('should pass includePendingPremium=false to contract', async () => {
      const client = createMockClient()

      vi.mocked(client.readContract).mockResolvedValue([0n, 0n, [], [], []])

      const result = await getAccountPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID],
        includePendingPremium: false,
      })

      expect(result.includePendingPremium).toBe(false)

      // Verify includePendingPremium=false was passed
      expect(vi.mocked(client.readContract)).toHaveBeenCalledWith(
        expect.objectContaining({
          functionName: 'getFullPositionsData',
          args: [ACCOUNT_ADDRESS, false, [SAMPLE_TOKEN_ID]],
        }),
      )
    })
  })

  describe('getPositionsWithPremia', () => {
    it('should return empty result for empty position list', async () => {
      const client = createMockClient()

      const result = await getPositionsWithPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [],
      })

      expect(result.positions).toHaveLength(0)
      expect(result.shortPremium0).toBe(0n)
      expect(result.shortPremium1).toBe(0n)
      expect(result.longPremium0).toBe(0n)
      expect(result.longPremium1).toBe(0n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return positions with per-position premia via multicall', async () => {
      const client = createMockClient()

      // Build a PositionBalance packed value:
      // positionSize (bits 0-127), util0 (128-143), util1 (144-159), tickAtMint (160-183),
      // timestampAtMint (184-215), blockAtMint (216-254), swapAtMint (255)
      const positionSize = 1000000n
      const util0 = 5000n
      const util1 = 6000n
      const tickAtMint = 100n
      const timestampAtMint = 1700000000n
      const blockAtMint = 12345678n
      const swapAtMint = 0n

      const balanceData =
        positionSize |
        (util0 << 128n) |
        (util1 << 144n) |
        (tickAtMint << 160n) |
        (timestampAtMint << 184n) |
        (blockAtMint << 216n) |
        (swapAtMint << 255n)

      // Per-position premia: shortPremium=1000/2000, longPremium=300/400
      const shortPremium = (2000n << 128n) | 1000n
      const longPremium = (400n << 128n) | 300n

      // Mock multicall - one call per tokenId
      vi.mocked(client.multicall).mockResolvedValue([
        {
          status: 'success',
          result: [shortPremium, longPremium, [balanceData]],
        },
      ])

      const result = await getPositionsWithPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID],
      })

      expect(result.positions).toHaveLength(1)
      expect(result.positions[0].positionSize).toBe(1000000n)
      expect(result.positions[0].poolUtilization0AtMint).toBe(5000n)
      expect(result.positions[0].poolUtilization1AtMint).toBe(6000n)
      expect(result.positions[0].tickAtMint).toBe(100n)
      expect(result.positions[0].swapAtMint).toBe(false)
      // Per-position premia: net = short - long
      expect(result.positions[0].premiaOwed0).toBe(700n) // 1000 - 300
      expect(result.positions[0].premiaOwed1).toBe(1600n) // 2000 - 400
      // Totals
      expect(result.shortPremium0).toBe(1000n)
      expect(result.shortPremium1).toBe(2000n)
      expect(result.longPremium0).toBe(300n)
      expect(result.longPremium1).toBe(400n)
    })

    it('should handle multiple positions with individual premia', async () => {
      const client = createMockClient()
      const tokenId1 = SAMPLE_TOKEN_ID
      const tokenId2 = SAMPLE_TOKEN_ID + 1n

      // Position 1 balance
      const balance1 =
        1000000n | // positionSize
        (5000n << 128n) | // util0
        (6000n << 144n) | // util1
        (100n << 160n) | // tickAtMint
        (1700000000n << 184n) | // timestampAtMint
        (12345678n << 216n) // blockAtMint

      // Position 2 balance
      const balance2 =
        2000000n | // positionSize
        (5500n << 128n) | // util0
        (6500n << 144n) | // util1
        (200n << 160n) | // tickAtMint
        (1700000001n << 184n) | // timestampAtMint
        (12345679n << 216n) // blockAtMint

      // Position 1 premia
      const short1 = (1000n << 128n) | 500n
      const long1 = (200n << 128n) | 100n

      // Position 2 premia
      const short2 = (2000n << 128n) | 1000n
      const long2 = (400n << 128n) | 200n

      vi.mocked(client.multicall).mockResolvedValue([
        { status: 'success', result: [short1, long1, [balance1]] },
        { status: 'success', result: [short2, long2, [balance2]] },
      ])

      const result = await getPositionsWithPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [tokenId1, tokenId2],
      })

      expect(result.positions).toHaveLength(2)

      // Position 1 premia
      expect(result.positions[0].premiaOwed0).toBe(400n) // 500 - 100
      expect(result.positions[0].premiaOwed1).toBe(800n) // 1000 - 200

      // Position 2 premia
      expect(result.positions[1].premiaOwed0).toBe(800n) // 1000 - 200
      expect(result.positions[1].premiaOwed1).toBe(1600n) // 2000 - 400

      // Totals (sum of all positions)
      expect(result.shortPremium0).toBe(1500n) // 500 + 1000
      expect(result.shortPremium1).toBe(3000n) // 1000 + 2000
      expect(result.longPremium0).toBe(300n) // 100 + 200
      expect(result.longPremium1).toBe(600n) // 200 + 400
    })

    it('should skip positions with zero size', async () => {
      const client = createMockClient()

      // Balance with zero position size
      const balanceData = 0n // positionSize = 0

      vi.mocked(client.multicall).mockResolvedValue([
        { status: 'success', result: [0n, 0n, [balanceData]] },
      ])

      const result = await getPositionsWithPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID],
      })

      expect(result.positions).toHaveLength(0)
    })

    it('should skip failed multicall results', async () => {
      const client = createMockClient()

      const balance =
        1000000n |
        (5000n << 128n) |
        (6000n << 144n) |
        (100n << 160n) |
        (1700000000n << 184n) |
        (12345678n << 216n)

      const shortPremium = (2000n << 128n) | 1000n
      const longPremium = 0n

      vi.mocked(client.multicall).mockResolvedValue([
        { status: 'success', result: [shortPremium, longPremium, [balance]] },
        { status: 'failure', error: new Error('Position not found') },
      ])

      const result = await getPositionsWithPremia({
        client,
        poolAddress: POOL_ADDRESS,
        account: ACCOUNT_ADDRESS,
        tokenIds: [SAMPLE_TOKEN_ID, SAMPLE_TOKEN_ID + 1n],
      })

      // Only first position should be included
      expect(result.positions).toHaveLength(1)
      expect(result.positions[0].premiaOwed0).toBe(1000n)
      expect(result.positions[0].premiaOwed1).toBe(2000n)
    })
  })
})

describe('Delta Hedge Functions', () => {
  // Build a sample tokenId with a short put
  // PoolId in lower 64 bits + one leg
  const POOL_ID = 0x123456789abcdef0n // 64-bit poolId

  // Leg encoding: optionRatio=1, asset=0, isLong=0, tokenType=1 (put), strike=-1200, width=10
  const buildShortPutTokenId = (): bigint => {
    const optionRatio = 1n
    const asset = 0n
    const isLong = 0n
    const tokenType = 1n // put
    const riskPartner = 0n
    const strike = BigInt(-1200 & 0xffffff) // Mask to 24 bits
    const width = 10n

    // Leg encoding (48 bits total starting at bit 64)
    const leg =
      (optionRatio << 0n) | // bits 0-6
      (asset << 7n) | // bit 7
      (isLong << 8n) | // bit 8
      (tokenType << 9n) | // bit 9
      (riskPartner << 10n) | // bits 10-11
      (strike << 12n) | // bits 12-35
      (width << 36n) // bits 36-47

    return POOL_ID | (leg << 64n)
  }

  const HEDGE_TOKEN_ID = buildShortPutTokenId()

  // Helper to mock getPool multicalls (5 multicalls total)
  // getPoolMetadata: 4 multicalls, getPool: 1 multicall
  const mockGetPoolCalls = (
    client: PublicClient,
    currentTick = 0,
    token0Decimals = 18,
    token1Decimals = 6,
  ) => {
    // poolKeyBytes: 256-bit hex with currency0, currency1, fee, tickSpacing, hooks
    // Format: [currency0:160][currency1:160][fee:24][tickSpacing:24][hooks:160] = 528 bits
    // Simplified: just make it long enough for parsePoolKey
    const mockPoolKeyBytes =
      '0x' +
      '0000000000000000000000006666666666666666666666666666666666666666' + // currency0 (padded)
      '0000000000000000000000007777777777777777777777777777777777777777' + // currency1 (padded)
      '00000000000000000000000000000000000000000000000000000000000001f4' + // fee = 500
      '000000000000000000000000000000000000000000000000000000000000003c' + // tickSpacing = 60
      '0000000000000000000000000000000000000000000000000000000000000000' // hooks

    vi.mocked(client.multicall)
      // 1. getPoolMetadata: basic results (poolKey, poolId, collateral trackers, riskEngine)
      .mockResolvedValueOnce([
        mockPoolKeyBytes, // poolKeyBytes
        POOL_ID,
        COLLATERAL_TOKEN_0,
        COLLATERAL_TOKEN_1,
        RISK_ENGINE_ADDRESS,
        '0x0000000000000000000000000000000000000000', // poolManager (zero = V3)
        60, // panopticTickSpacing
      ])
      // 2. getPoolMetadata: asset addresses from collateral trackers
      .mockResolvedValueOnce([TOKEN_0_ASSET, TOKEN_1_ASSET])
      // 3. getPoolMetadata: token symbols/decimals/names
      .mockResolvedValueOnce([
        'WETH', // token0Symbol
        token0Decimals,
        'Wrapped Ether', // token0Name
        'USDC', // token1Symbol
        token1Decimals,
        'USD Coin', // token1Name
      ])
      // 4. getPoolMetadata: V3 pool fee() and tickSpacing()
      .mockResolvedValueOnce([500, 60])
      // 5. getPool: dynamic data (14 core values, allowFailure: true returns {status, result})
      .mockResolvedValueOnce([
        { status: 'success', result: currentTick }, // getCurrentTick
        { status: 'success', result: 0 }, // isSafeMode (0 = active)
        { status: 'success', result: [1000000n, 100000n, 900000n, 1000n] }, // token0 poolData
        { status: 'success', result: 1000000n }, // token0TotalSupply
        { status: 'success', result: 100n }, // token0InterestRate
        { status: 'success', result: [2000000n, 200000n, 1800000n, 2000n] }, // token1 poolData
        { status: 'success', result: 2000000n }, // token1TotalSupply
        { status: 'success', result: 200n }, // token1InterestRate
        { status: 'success', result: 2000n }, // sellerCollateralRatio
        { status: 'success', result: 1000n }, // maintMarginRate
        { status: 'success', result: 10n }, // notionalFee
        { status: 'success', result: 250n }, // premiumFee
        { status: 'success', result: 8n }, // vegoid
        { status: 'success', result: 3250n }, // maxSpread (3.25x in bps-like encoding)
      ])
  }

  describe('getDeltaHedgeParams', () => {
    it('preserves arbitrary 8- and 18-decimal token metadata', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 0, 8, 18)

      const pool = await getPool({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
      })

      expect(pool.metadata.token0Decimals).toBe(8n)
      expect(pool.metadata.token1Decimals).toBe(18n)
    })

    it('should always return a loan with swapAtMint', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 0)

      const result = await getDeltaHedgeParams({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
        tokenId: HEDGE_TOKEN_ID,
        positionSize: WAD, // 1e18
        targetDelta: 0n, // Delta neutral
      })

      // Always returns a loan + swapAtMint; tokenType controls delta direction
      expect(result.hedgeType).toBe('loan')
      expect(result.swapAtMint).toBe(true)
      expect(result.hedgeLeg).toBeDefined()
      expect(result.hedgeLeg.isLong).toBe(false) // Loan = isLong: false
      expect(result.hedgeLeg.width).toBe(0n) // width 0 for loan
      expect(typeof result.hedgeAmount).toBe('bigint')
      expect(typeof result.currentDelta).toBe('bigint')
      expect(result.targetDelta).toBe(0n)
      expect(result._meta.blockNumber).toBe(12345678n)
    })

    it('should return loan of numeraire when position has negative delta', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 0)

      // Provide a negative currentDelta to simulate short call
      const result = await getDeltaHedgeParams({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
        tokenId: HEDGE_TOKEN_ID,
        positionSize: WAD,
        targetDelta: 0n,
        currentDelta: -WAD / 2n, // -0.5 delta
      })

      // Negative delta needs loan of numeraire + swapAtMint to add positive delta
      expect(result.hedgeType).toBe('loan')
      expect(result.swapAtMint).toBe(true)
      expect(result.hedgeLeg.isLong).toBe(false) // Loan = isLong: false
      expect(result.hedgeLeg.width).toBe(0n)
      expect(result.deltaAdjustment).toBeGreaterThan(0n) // Needs positive adjustment
    })

    it('should return zero hedge amount when already at target', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 0)

      const result = await getDeltaHedgeParams({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
        tokenId: HEDGE_TOKEN_ID,
        positionSize: WAD,
        targetDelta: 0n,
        currentDelta: 0n, // Already delta-neutral
      })

      expect(result.hedgeAmount).toBe(0n)
      expect(result.deltaAdjustment).toBe(0n)
    })

    it('should use mintTick for ITM calculations when provided', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 100) // currentTick = 100

      const result = await getDeltaHedgeParams({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
        tokenId: HEDGE_TOKEN_ID,
        positionSize: WAD,
        targetDelta: 0n,
        mintTick: -100n, // Minted when tick was -100
      })

      expect(result._meta).toBeDefined()
      // Function should complete without error
    })

    it('should handle non-zero target delta', async () => {
      const client = createMockClient()
      mockGetPoolCalls(client, 0)

      // Target +0.3 delta instead of delta-neutral
      const targetDelta = (WAD * 3n) / 10n

      const result = await getDeltaHedgeParams({
        client,
        poolAddress: POOL_ADDRESS,
        chainId: 1n,
        tokenId: HEDGE_TOKEN_ID,
        positionSize: WAD,
        targetDelta,
        currentDelta: WAD / 2n, // +0.5 delta
      })

      // currentDelta (0.5) > targetDelta (0.3), so need to reduce
      expect(result.targetDelta).toBe(targetDelta)
      // deltaAdjustment = 0.3 - 0.5 = -0.2 (negative = need loan)
      expect(result.deltaAdjustment).toBe(targetDelta - WAD / 2n)
      expect(result.hedgeType).toBe('loan')
    })
  })
})
