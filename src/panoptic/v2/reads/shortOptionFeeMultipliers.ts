import Decimal from 'decimal.js'

import { PanopticValidationError } from '../errors'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPositionChunkData } from '../sync/chunkTracking'
import { DEFAULT_VEGOID } from '../tokenId/constants'
import { decodeTokenId } from '../tokenId/decode'

/** Quote seller fee multipliers for each alternative position after its liquidity is added. */
export async function getShortOptionFeeMultipliers({
  positions,
  ...params
}: Omit<Parameters<typeof getPositionChunkData>[0], 'tokenIds' | 'vegoid'> & {
  positions: { tokenId: bigint; positionSize: bigint }[]
}) {
  const data = await getPositionChunkData({
    ...params,
    tokenIds: [...new Set(positions.map((position) => position.tokenId))],
  })
  const chunks = new Map(data.positions.map((position) => [position.tokenId, position.legs]))
  return {
    _meta: data._meta,
    positions: positions.map(({ tokenId, positionSize }) => {
      if (positionSize <= 0n) throw new PanopticValidationError('Position size must be positive')
      const decoded = decodeTokenId(tokenId)
      if (decoded.legs.some((leg) => leg.isLong && leg.width > 0n))
        throw new PanopticValidationError('Fee-boost quotes require short option legs')
      const vegoid = decoded.vegoid || DEFAULT_VEGOID
      const legs = decoded.legs
        .filter((leg) => !leg.isLong && leg.width > 0n)
        .map((leg) => {
          const range = getLegLiquidityRange(leg, positionSize, decoded.tickSpacing)
          return { leg, ...range, key: `${range.lowerTick}:${range.upperTick}:${leg.tokenType}` }
        })
      const added = new Map<string, bigint>()
      for (const leg of legs) added.set(leg.key, (added.get(leg.key) ?? 0n) + leg.liquidity)
      return {
        tokenId,
        legs: legs.map(({ leg, key }) => {
          const chunk = chunks.get(tokenId)?.find((item) => item.legIndex === Number(leg.index))
          const net = chunk?.netLiquidity ?? 0n
          const removed = chunk?.removedLiquidity ?? 0n
          const denominator = vegoid * (net + (added.get(key) ?? 0n)) * (net + removed)
          if (removed > 0n && denominator <= 0n)
            throw new PanopticValidationError('Seller fee multiplier is unavailable')
          const multiplier =
            removed === 0n
              ? new Decimal(1)
              : new Decimal(removed.toString()).pow(2).div(denominator.toString()).plus(1)
          return { legIndex: Number(leg.index), multiplier: multiplier.toFixed() }
        }),
      }
    }),
  }
}
