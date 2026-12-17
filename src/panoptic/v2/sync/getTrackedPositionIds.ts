/**
 * Get tracked position IDs from local cache.
 * @module v2/sync/getTrackedPositionIds
 */

import type { Address, Hash, PublicClient } from 'viem'

import { panopticPoolV2Abi } from '../../../generated'
import { PanopticError } from '../errors'
import type { StorageAdapter } from '../storage'
import { getPositionsKey, jsonSerializer } from '../storage'
import { countLegs } from '../tokenId/encoding'
import { reconstructFromEvents } from './eventReconstruction'
import { recoverSnapshotFromTx, recoverSnapshotWithStatus } from './snapshotRecovery'

type SnapshotQuery = GetOpenPositionIdsParams & { toBlock: bigint; legCount: bigint }

async function isPositionListComplete(
  { client, poolAddress, account, toBlock, legCount }: SnapshotQuery,
  positionIds: bigint[],
): Promise<boolean> {
  if (new Set(positionIds).size !== positionIds.length) return false
  if (positionIds.reduce((sum, id) => sum + countLegs(id), 0n) !== legCount) return false
  if (positionIds.length === 0) return true

  // Equal leg counts alone cannot distinguish a closed position from its replacement.
  try {
    await client.readContract({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      functionName: 'getFullPositionsData',
      args: [account, false, positionIds],
      blockNumber: toBlock,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Parameters for getTrackedPositionIds.
 */
export interface GetTrackedPositionIdsParams {
  /** Chain ID */
  chainId: bigint
  /** Pool address */
  poolAddress: Address
  /** Account to get positions for */
  account: Address
  /** Storage adapter */
  storage: StorageAdapter
}

/**
 * Get all tracked position IDs for an account from local cache.
 *
 * This function reads from the storage adapter without making RPC calls.
 * The positions returned may include closed positions if the cache is stale.
 * Use `getPositions()` for authoritative on-chain data.
 *
 * @param params - Query parameters
 * @returns Array of position token IDs
 */
export async function getTrackedPositionIds(
  params: GetTrackedPositionIdsParams,
): Promise<bigint[]> {
  const { chainId, poolAddress, account, storage } = params

  const key = getPositionsKey(chainId, poolAddress, account)
  const data = await storage.get(key)

  if (!data) {
    return []
  }

  try {
    const positionIds = jsonSerializer.parse(data) as bigint[]
    return positionIds
  } catch {
    // Corrupted data, return empty
    return []
  }
}

/**
 * Check if a specific position ID is tracked.
 *
 * @param params - Query parameters
 * @param tokenId - Token ID to check
 * @returns Whether the position is tracked
 */
export async function isPositionTracked(
  params: GetTrackedPositionIdsParams,
  tokenId: bigint,
): Promise<boolean> {
  const positionIds = await getTrackedPositionIds(params)
  return positionIds.some((id) => id === tokenId)
}

/**
 * Clear all tracked positions for an account.
 *
 * @param params - Query parameters
 */
export async function clearTrackedPositions(params: GetTrackedPositionIdsParams): Promise<void> {
  const { chainId, poolAddress, account, storage } = params

  const key = getPositionsKey(chainId, poolAddress, account)
  await storage.delete(key)
}

/**
 * Parameters for getOpenPositionIds.
 */
export interface GetOpenPositionIdsParams {
  /** viem PublicClient */
  client: PublicClient
  /** Chain ID */
  chainId: bigint
  /** Pool address */
  poolAddress: Address
  /** Account to get positions for */
  account: Address
  /** Storage adapter (used to update local cache with the authoritative list) */
  storage?: StorageAdapter
  /**
   * Transaction hash of a known dispatch() call. When provided, the position
   * list is decoded directly from this tx's calldata (O(1)) instead of
   * scanning events to find the most recent dispatch.
   */
  lastDispatchTxHash?: Hash
  /**
   * Earliest block to include in event recovery. Use the pool deployment
   * block to include every mint that may still be open.
   */
  fromBlock?: bigint
  /** Upper bound for fallback event recovery. */
  toBlock?: bigint
  /** Expected Zodiac Roles wrapper for a bot-relayed Safe dispatch. */
  rolesContext?: {
    modifier: Address
    member: Address
    roleKey: Hash
  }
}

/**
 * Get the authoritative list of open position IDs from the chain.
 *
 * Validate dispatch calldata against the pool at one block. When the latest
 * transaction hides its dispatch, rebuild the list from mint and burn events.
 * Only verified lists are written to storage.
 *
 * @returns Open token IDs, or null when there is no position history.
 * @throws PanopticError if the event history cannot establish a complete list.
 */
export async function getOpenPositionIds(
  params: GetOpenPositionIdsParams,
): Promise<bigint[] | null> {
  const { client, poolAddress, account, chainId, storage, fromBlock = 0n } = params
  const toBlock = params.toBlock ?? (await client.getBlockNumber())
  const legCount = await client.readContract({
    address: poolAddress,
    abi: panopticPoolV2Abi,
    functionName: 'numberOfLegs',
    args: [account],
    blockNumber: toBlock,
  })
  const pinned = { ...params, toBlock, legCount }
  let positionIds = await getSnapshotPositionIds(pinned)
  if (positionIds === null && legCount > 0n) {
    const { openPositions } = await reconstructFromEvents({
      client,
      poolAddress,
      account,
      fromBlock,
      toBlock,
    })
    if (!(await isPositionListComplete(pinned, openPositions))) {
      throw new PanopticError(
        `Incomplete position history for ${account} in pool ${poolAddress} at block ${toBlock}`,
      )
    }
    positionIds = openPositions
  }
  if (storage) {
    await storage.set(
      getPositionsKey(chainId, poolAddress, account),
      jsonSerializer.stringify(positionIds ?? []),
    )
  }
  return positionIds
}

// Incremental sync has its own full-history lower bound and progress reporting for reconstruction.
export async function getSnapshotPositionIds(params: SnapshotQuery): Promise<bigint[] | null> {
  const { client, poolAddress, account, chainId, storage, lastDispatchTxHash, fromBlock, toBlock } =
    params
  if (lastDispatchTxHash) {
    const candidate = await recoverSnapshotFromTx({
      client,
      transactionHash: lastDispatchTxHash,
      account,
      pool: poolAddress,
      rolesContext: params.rolesContext,
    }).catch(() => null)
    if (
      candidate &&
      candidate.blockNumber <= toBlock &&
      (await isPositionListComplete(params, candidate.positionIds))
    ) {
      return candidate.positionIds
    }
  }

  const { snapshot, sawEvents } = await recoverSnapshotWithStatus({
    client,
    poolAddress,
    account,
    fromBlock,
    toBlock,
  })
  if (sawEvents && params.legCount === 0n) return []
  if (snapshot) {
    return (await isPositionListComplete(params, snapshot.positionIds))
      ? snapshot.positionIds
      : null
  }
  if (!sawEvents && storage && fromBlock !== undefined) {
    const cachedIds = await getTrackedPositionIds({ chainId, poolAddress, account, storage })
    if (cachedIds.length > 0 && (await isPositionListComplete(params, cachedIds))) return cachedIds
  }
  return null
}
