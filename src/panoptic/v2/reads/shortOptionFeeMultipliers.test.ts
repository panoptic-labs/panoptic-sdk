import { createPublicClient, custom } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPositionChunkData } from '../sync/chunkTracking'
import { createTokenIdBuilder } from '../tokenId/builder'
import { decodeTokenId } from '../tokenId/decode'
import { getShortOptionFeeMultipliers } from './shortOptionFeeMultipliers'

vi.mock('../sync/chunkTracking', () => ({ getPositionChunkData: vi.fn() }))

const client = createPublicClient({ transport: custom({ request: vi.fn() }) })
const address = '0x1111111111111111111111111111111111111111'
const poolId = (10n << 48n) | (4n << 40n) | 123n
const meta = {
  blockNumber: 100n,
  blockTimestamp: 1000n,
  blockHash: `0x${'ab'.repeat(32)}` as const,
}
const size = 10n ** 18n
const token = (asset: 0n | 1n) =>
  createTokenIdBuilder(poolId)
    .addCall({ asset, optionRatio: 1n, isLong: false, strike: 0n, width: 240n })
    .addCredit({ asset, tokenType: asset === 0n ? 1n : 0n, strike: 0n })
    .build()

function seed(tokenId: bigint) {
  const decoded = decodeTokenId(tokenId)
  const legs = decoded.legs.filter((leg) => leg.width > 0n)
  const chunks = legs.map((leg) => {
    const { liquidity } = getLegLiquidityRange(leg, size, decoded.tickSpacing)
    return {
      legIndex: Number(leg.index),
      netLiquidity: liquidity,
      removedLiquidity: liquidity,
      spreadWad: 1250000000000000000n,
    }
  })
  vi.mocked(getPositionChunkData).mockResolvedValue({
    _meta: meta,
    positions: [{ tokenId, legs: chunks }],
  })
}

beforeEach(() => vi.clearAllMocks())

describe('short option fee multipliers', () => {
  it.each([0n, 1n] as const)(
    'quotes the seller multiplier after adding liquidity for asset %s, ignoring the buyer multiplier',
    async (asset) => {
      const tokenId = token(asset)
      seed(tokenId)
      const result = await getShortOptionFeeMultipliers({
        client,
        poolAddress: address,
        queryAddress: address,
        positions: [{ tokenId, positionSize: size }],
      })
      expect(result.positions[0]?.legs).toEqual([{ legIndex: 0, multiplier: '1.0625' }])
      expect(result._meta).toBe(meta)
    },
  )

  it('prices alternative sizes independently without adding their liquidity together', async () => {
    const tokenId = token(0n)
    seed(tokenId)
    const result = await getShortOptionFeeMultipliers({
      client,
      poolAddress: address,
      queryAddress: address,
      positions: [
        { tokenId, positionSize: size },
        { tokenId, positionSize: size * 2n },
      ],
    })
    expect(result.positions[0]?.legs[0]?.multiplier).toBe('1.0625')
    expect(Number(result.positions[1]?.legs[0]?.multiplier)).toBeCloseTo(1 + 1 / 24, 12)
    expect(getPositionChunkData).toHaveBeenCalledWith(
      expect.objectContaining({ tokenIds: [tokenId] }),
    )
  })

  it('shares newly added liquidity across repeated chunks', async () => {
    const tokenId = createTokenIdBuilder(poolId)
      .addCall({ asset: 0n, optionRatio: 1n, isLong: false, strike: 0n, width: 240n })
      .addCall({ asset: 0n, optionRatio: 1n, isLong: false, strike: 0n, width: 240n })
      .build()
    seed(tokenId)
    const result = await getShortOptionFeeMultipliers({
      client,
      poolAddress: address,
      queryAddress: address,
      positions: [{ tokenId, positionSize: size }],
    })
    expect(result.positions[0]?.legs).toHaveLength(2)
    for (const leg of result.positions[0]?.legs ?? [])
      expect(Number(leg.multiplier)).toBeCloseTo(1 + 1 / 24, 12)
  })

  it('keeps mixed asset chunks separate', async () => {
    const tokenId = createTokenIdBuilder(poolId)
      .addCall({ asset: 0n, optionRatio: 1n, isLong: false, strike: 0n, width: 240n })
      .addCall({ asset: 1n, optionRatio: 1n, isLong: false, strike: 0n, width: 240n })
      .build()
    seed(tokenId)
    const result = await getShortOptionFeeMultipliers({
      client,
      poolAddress: address,
      queryAddress: address,
      positions: [{ tokenId, positionSize: size }],
    })
    expect(result.positions[0]?.legs).toEqual([
      { legIndex: 0, multiplier: '1.0625' },
      { legIndex: 1, multiplier: '1.0625' },
    ])
  })

  it('quotes no boost for a new chunk and surfaces RPC failures', async () => {
    const tokenId = token(0n)
    vi.mocked(getPositionChunkData).mockResolvedValue({
      _meta: meta,
      positions: [{ tokenId, legs: [] }],
    })
    const params = {
      client,
      poolAddress: address,
      queryAddress: address,
      positions: [{ tokenId, positionSize: size }],
    } as const
    const result = await getShortOptionFeeMultipliers({
      ...params,
      positions: [...params.positions],
    })
    expect(result.positions[0]?.legs).toEqual([{ legIndex: 0, multiplier: '1' }])
    vi.mocked(getPositionChunkData).mockRejectedValue(new Error('RPC unavailable'))
    await expect(
      getShortOptionFeeMultipliers({ ...params, positions: [...params.positions] }),
    ).rejects.toThrow('RPC unavailable')
  })
})
