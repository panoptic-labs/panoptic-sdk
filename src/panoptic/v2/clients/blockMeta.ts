/**
 * Block metadata utilities for the Panoptic v2 SDK.
 * @module v2/clients/blockMeta
 */

import type { PublicClient } from 'viem'

import type { BlockMeta } from '../types'

/**
 * Parameters for getBlockMeta.
 */
export interface GetBlockMetaParams {
  /**
   * viem PublicClient. With `getBlockNumber`, the latest block resolves through viem's
   * cached block number, so concurrent reads share one block fetch.
   */
  client: Pick<PublicClient, 'getBlock'> & Partial<Pick<PublicClient, 'getBlockNumber'>>
  /** Optional block number (defaults to latest) */
  blockNumber?: bigint
}

/** Most block numbers remembered per client. */
const MAX_CACHED_BLOCKS = 64

/**
 * Blocks behind the newest seen before a block's hash is kept. A block that recent can still
 * be reorganized, and its metadata is a same-block consistency proof, so its hash must not
 * outlive a reorg. 64 blocks is two Ethereum epochs, past finality.
 */
const FINALITY_DEPTH = 64n

/**
 * Metadata per client and block number. Every read tags its result with the block it was
 * pinned to, so a page of reads at one block used to fetch that block once per read; reads in
 * flight together now share one request. A completed fetch is kept only for a block
 * {@link FINALITY_DEPTH} behind the newest block seen; a newer one is fetched again, so its
 * hash follows a reorg. A failed fetch is dropped so the next call retries.
 */
const blockMetaCache = new WeakMap<object, Map<bigint, Promise<BlockMeta>>>()
/** Newest block number seen per client. */
const newestBlock = new WeakMap<object, bigint>()

function seeBlock(client: object, blockNumber: bigint) {
  const newest = newestBlock.get(client)
  if (newest === undefined || blockNumber > newest) newestBlock.set(client, blockNumber)
}

function isFinal(client: object, blockNumber: bigint) {
  const newest = newestBlock.get(client)
  return newest !== undefined && blockNumber + FINALITY_DEPTH <= newest
}

async function fetchBlockMeta(params: GetBlockMetaParams): Promise<BlockMeta> {
  const block = await params.client.getBlock({
    blockNumber: params.blockNumber,
    includeTransactions: false,
  })
  return {
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
  }
}

/**
 * Get block metadata for a given block.
 * Used to tag all read results with same-block consistency proof.
 *
 * Concurrent reads of one block share a fetch, and a final block is fetched once per client.
 * The latest block is resolved to a number first (viem caches it for a few seconds), so
 * reads started together share it.
 *
 * @param params - The parameters
 * @returns Block metadata
 */
export async function getBlockMeta(params: GetBlockMetaParams): Promise<BlockMeta> {
  const { client } = params
  const blockNumber =
    params.blockNumber ?? (client.getBlockNumber ? await client.getBlockNumber() : undefined)
  if (blockNumber === undefined) return fetchBlockMeta(params)
  if (params.blockNumber === undefined) seeBlock(client, blockNumber)

  let blocks = blockMetaCache.get(client)
  if (!blocks) {
    blocks = new Map()
    blockMetaCache.set(client, blocks)
  }
  const cached = blocks.get(blockNumber)
  if (cached) return cached

  const pending = fetchBlockMeta({ client, blockNumber })
  blocks.set(blockNumber, pending)
  if (blocks.size > MAX_CACHED_BLOCKS) blocks.delete(blocks.keys().next().value as bigint)
  const owner = blocks
  pending.then(
    () => {
      // Not final yet: drop it once settled, so a later read sees a reorganized hash.
      if (!isFinal(client, blockNumber) && owner.get(blockNumber) === pending)
        owner.delete(blockNumber)
    },
    () => {
      if (owner.get(blockNumber) === pending) owner.delete(blockNumber)
    },
  )
  return pending
}
