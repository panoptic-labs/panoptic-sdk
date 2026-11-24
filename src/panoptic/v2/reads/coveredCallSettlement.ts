import { type Address, type PublicClient, parseEventLogs } from 'viem'

import { UniswapV3PoolAbi } from '../../../abis/UniswapV3Pool'
import { panopticPoolV2Abi } from '../../../generated'
import { poolManagerAbi } from '../abis/poolManager'
import { decodeTokenId } from '../tokenId/decode'
import type { PoolMetadata } from './pool'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Execution amounts after the call burn; null means settlement cannot be resolved uniquely. */
export function getCoveredCallSettlement({
  receipt,
  metadata,
  poolAddress,
  account,
  burnLogIndex,
}: {
  receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>
  metadata: Pick<PoolMetadata, 'isV4' | 'poolManagerAddress' | 'underlyingPoolId' | 'sfpmAddress'>
  poolAddress: Address
  account: Address
  burnLogIndex: number
}) {
  const events = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: ['OptionMinted', 'OptionBurnt'],
    logs: receipt.logs,
  }).filter(
    (log) =>
      same(log.address, poolAddress) &&
      same(log.args.recipient, account) &&
      decodeTokenId(log.args.tokenId).legs.every((leg) => leg.width === 0n),
  )
  const inSettlement = (index: number) =>
    index > burnLogIndex &&
    events.some((event) => {
      if (event.eventName !== 'OptionMinted' || event.logIndex >= index) return false
      const lifetime = events
        .filter((log) => log.args.tokenId === event.args.tokenId)
        .sort((a, b) => a.logIndex - b.logIndex)
      const mint = lifetime
        .filter((log) => log.eventName === 'OptionMinted' && log.logIndex < index)
        .at(-1)
      const burn =
        mint &&
        lifetime.find((log) => log.eventName === 'OptionBurnt' && log.logIndex > mint.logIndex)
      return burn !== undefined && burn.logIndex > index
    })
  const swaps = metadata.isV4
    ? parseEventLogs({ abi: poolManagerAbi, eventName: 'Swap', logs: receipt.logs })
        .filter(
          (log) =>
            metadata.poolManagerAddress &&
            same(log.address, metadata.poolManagerAddress) &&
            same(log.args.id, metadata.underlyingPoolId) &&
            same(log.args.sender, metadata.sfpmAddress) &&
            inSettlement(log.logIndex),
        )
        .map((log) => ({ amount0: -log.args.amount0, amount1: -log.args.amount1 }))
    : parseEventLogs({ abi: UniswapV3PoolAbi, eventName: 'Swap', logs: receipt.logs })
        .filter(
          (log) =>
            same(log.address, metadata.underlyingPoolId) &&
            same(log.args.sender, metadata.sfpmAddress) &&
            same(log.args.recipient, poolAddress) &&
            inSettlement(log.logIndex),
        )
        .map((log) => ({ amount0: log.args.amount0, amount1: log.args.amount1 }))
  const swap = swaps[0]
  if (swaps.length === 0) return undefined
  if (swaps.length !== 1 || !swap) return null
  if (swap.amount0 > 0n && swap.amount1 < 0n)
    return { tokenIndex: 0n as const, amountIn: swap.amount0, amountOut: -swap.amount1 }
  if (swap.amount1 > 0n && swap.amount0 < 0n)
    return { tokenIndex: 1n as const, amountIn: swap.amount1, amountOut: -swap.amount0 }
  return null
}
