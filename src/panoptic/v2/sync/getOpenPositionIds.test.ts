/**
 * Tests for getOpenPositionIds fast-path validation + event-scan fallback.
 * @module v2/sync/getOpenPositionIds.test
 */

import type { Address, Hash, PublicClient } from 'viem'
import { encodeFunctionData, parseAbi, zeroAddress } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import { panopticPoolV2Abi } from '../../../generated'
import { createMemoryStorage, getPositionsKey, jsonSerializer } from '../storage'
import { countLegs } from '../tokenId/encoding'
import { getOpenPositionIds } from './getTrackedPositionIds'

const POOL = '0x00000000563b70d704f4c6675a5f6ac989fbae13' as Address
const ACCOUNT = '0x236d0558f06cd60780b232d4Ec4c92d2cb7e4D18' as Address
const STALE_HASH = `0x${'9'.repeat(64)}` as Hash
const EVENT_TX_HASH = `0x${'1'.repeat(64)}` as Hash
const BLOCK_HASH = `0x${'2'.repeat(64)}` as Hash

function dispatchInput(positionIds: bigint[]) {
  return encodeFunctionData({
    abi: panopticPoolV2Abi,
    functionName: 'dispatch',
    args: [[], positionIds, [], [], false, 0n],
  })
}

const STALE_LIST = [11n, 22n, 33n]
const LIVE_LIST = [11n, 22n]

/**
 * Build a mock client. `readContractLive` controls whether the fast-path
 * validation call (`getFullPositionsData`) succeeds or reverts; `onChainLegCount`
 * overrides `numberOfLegs` (defaults to `STALE_LIST`'s leg count).
 */
function createClient(readContractLive: boolean, onChainLegCount?: bigint) {
  const expectedStaleLegs = STALE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)
  const getTransaction = vi.fn(async ({ hash }: { hash: Hash }) => {
    // Fast path: the stored (possibly stale) dispatch tx.
    if (hash === STALE_HASH) {
      return { blockNumber: 19_000n, from: ACCOUNT, to: POOL, input: dispatchInput(STALE_LIST) }
    }
    // Event-scan path: the authoritative most-recent dispatch.
    return { blockNumber: 19_500n, from: ACCOUNT, to: POOL, input: dispatchInput(LIVE_LIST) }
  })

  return {
    getBlockNumber: vi.fn(async () => 30_000n),
    getBlock: vi.fn(async () => ({ hash: BLOCK_HASH })),
    getTransaction,
    readContract: vi.fn(async ({ functionName }: { functionName?: string }) => {
      if (functionName === 'numberOfLegs') {
        return onChainLegCount ?? expectedStaleLegs
      }
      if (!readContractLive) throw new Error('execution reverted')
      return [0n, 0n, [], [], []]
    }),
    getLogs: vi.fn(async ({ event }: { event: { name: string } }) => {
      if (event.name === 'OptionMinted') {
        return [{ transactionHash: EVENT_TX_HASH, blockNumber: 19_500n, logIndex: 0 }]
      }
      return []
    }),
  } as unknown as PublicClient & {
    getTransaction: ReturnType<typeof vi.fn>
    readContract: ReturnType<typeof vi.fn>
    getLogs: ReturnType<typeof vi.fn>
  }
}

describe('getOpenPositionIds', () => {
  it('accepts the fast-path list when it is still live on-chain', async () => {
    const client = createClient(true)

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      lastDispatchTxHash: STALE_HASH,
      toBlock: 30_000n,
    })

    expect(ids).toEqual(STALE_LIST)
    // Validated completeness (numberOfLegs + getFullPositionsData), never fell back to an event scan.
    expect(
      (client as unknown as { readContract: ReturnType<typeof vi.fn> }).readContract,
    ).toHaveBeenCalledTimes(2)
    expect(
      (client as unknown as { getLogs: ReturnType<typeof vi.fn> }).getLogs,
    ).not.toHaveBeenCalled()
  })

  it('falls back to the event scan when the fast-path list is incomplete (leg count mismatch)', async () => {
    const staleLegs = STALE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)
    const client = createClient(true, staleLegs + 1n)

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      lastDispatchTxHash: STALE_HASH,
      toBlock: 30_000n,
    })

    expect(ids).toEqual(LIVE_LIST)
    expect((client as unknown as { getLogs: ReturnType<typeof vi.fn> }).getLogs).toHaveBeenCalled()
  })

  it('falls back to the event scan when the fast-path list is stale (reverts)', async () => {
    const client = createClient(false)

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      lastDispatchTxHash: STALE_HASH,
      toBlock: 30_000n,
    })

    // Stale list discarded; authoritative on-chain list returned instead.
    expect(ids).toEqual(LIVE_LIST)
    expect((client as unknown as { getLogs: ReturnType<typeof vi.fn> }).getLogs).toHaveBeenCalled()
  })

  it('reuses live cached positions when incremental scan finds no new events and leg count matches', async () => {
    const storage = createMemoryStorage()
    await storage.set(getPositionsKey(1n, POOL, ACCOUNT), jsonSerializer.stringify(LIVE_LIST))
    const expectedLegs = LIVE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)

    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'numberOfLegs') return expectedLegs
      return [[], []]
    })
    const client = {
      getBlockNumber: vi.fn(async () => 30_000n),
      getLogs: vi.fn(async () => []),
      getTransaction: vi.fn(),
      getBlock: vi.fn(),
      readContract,
    } as unknown as PublicClient

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 29_999n,
      toBlock: 30_000n,
    })

    expect(ids).toEqual(LIVE_LIST)
    expect(readContract).toHaveBeenCalledTimes(2)
  })

  it('returns null when an undecodable in-window event was seen even if cached positions are live', async () => {
    const storage = createMemoryStorage()
    await storage.set(getPositionsKey(1n, POOL, ACCOUNT), jsonSerializer.stringify(LIVE_LIST))
    const expectedLegs = LIVE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)

    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'numberOfLegs') return expectedLegs
      return [[], []]
    })
    const client = {
      getBlockNumber: vi.fn(async () => 30_000n),
      getLogs: vi.fn(async ({ event }: { event?: { name?: string } }) =>
        event?.name === 'OptionMinted'
          ? [{ blockNumber: 30_000n, transactionHash: EVENT_TX_HASH, logIndex: 0 }]
          : [],
      ),
      getTransaction: vi.fn(async () => ({
        blockNumber: 30_000n,
        from: ACCOUNT,
        to: POOL,
        // Undecodable manager/router calldata
        input: '0xdeadbeef' as `0x${string}`,
      })),
      getBlock: vi.fn(),
      readContract,
    } as unknown as PublicClient

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 29_999n,
      toBlock: 30_000n,
    })

    expect(ids).toBeNull()
  })

  it('returns null when on-chain leg count disagrees with cached positions', async () => {
    const storage = createMemoryStorage()
    await storage.set(getPositionsKey(1n, POOL, ACCOUNT), jsonSerializer.stringify(LIVE_LIST))
    const expectedLegs = LIVE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)

    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'numberOfLegs') return expectedLegs + 1n
      return [[], []]
    })
    const client = {
      getBlockNumber: vi.fn(async () => 30_000n),
      getLogs: vi.fn(async () => []),
      getTransaction: vi.fn(),
      getBlock: vi.fn(),
      readContract,
    } as unknown as PublicClient

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 29_999n,
      toBlock: 30_000n,
    })

    expect(ids).toBeNull()
  })

  it('decodes Safe execTransaction sent by a different keeper/owner EOA on the fast path', async () => {
    const keeper = '0x000000000000000000000000000000000000cafe' as Address
    const safeAbi = parseAbi([
      'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
    ])
    const safeInput = encodeFunctionData({
      abi: safeAbi,
      functionName: 'execTransaction',
      args: [POOL, 0n, dispatchInput(LIVE_LIST), 0, 0n, 0n, 0n, zeroAddress, zeroAddress, '0x1234'],
    })
    const expectedLegs = LIVE_LIST.reduce((sum, id) => sum + countLegs(id), 0n)
    const getLogs = vi.fn(async () => [])
    const client = {
      getBlockNumber: vi.fn(async () => 30_000n),
      getBlock: vi.fn(async () => ({ hash: BLOCK_HASH })),
      getTransaction: vi.fn(async () => ({
        blockNumber: 19_500n,
        from: keeper,
        to: ACCOUNT,
        input: safeInput,
      })),
      readContract: vi.fn(async ({ functionName }: { functionName?: string }) => {
        if (functionName === 'numberOfLegs') return expectedLegs
        return [0n, 0n, [], [], []]
      }),
      getLogs,
    } as unknown as PublicClient

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      lastDispatchTxHash: EVENT_TX_HASH,
      toBlock: 30_000n,
    })

    expect(ids).toEqual(LIVE_LIST)
    expect(getLogs).not.toHaveBeenCalled()
  })
})
