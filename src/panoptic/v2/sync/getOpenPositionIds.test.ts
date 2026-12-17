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
import { getOpenPositionIds, getSnapshotPositionIds } from './getTrackedPositionIds'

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

const SINGLE = 0x1e0031600303000a0888e6a0c2ddn
const STRADDLE = 0xf003156a7030f003156a103000a0888e6a0c2ddn
const EXERCISED = 0xf0031696303000a0888e6a0c2ddn
const LIVE_LIST = [SINGLE, STRADDLE]
const STALE_LIST = [EXERCISED, STRADDLE]

function createClient(staleList: bigint[] = STALE_LIST, closedId?: bigint) {
  const getTransaction = vi.fn(async ({ hash }: { hash: Hash }) => {
    // Fast path: the stored (possibly stale) dispatch tx.
    if (hash === STALE_HASH) {
      return { blockNumber: 19_000n, from: ACCOUNT, to: POOL, input: dispatchInput(staleList) }
    }
    // Event-scan path: the authoritative most-recent dispatch.
    return { blockNumber: 19_500n, from: ACCOUNT, to: POOL, input: dispatchInput(LIVE_LIST) }
  })

  return {
    getBlockNumber: vi.fn(async () => 30_000n),
    getBlock: vi.fn(async () => ({ hash: BLOCK_HASH })),
    getTransaction,
    readContract: vi.fn(
      async ({
        functionName,
        args,
      }: {
        functionName: string
        args: [Address, boolean, bigint[]]
      }) => {
        if (functionName === 'numberOfLegs') return 3n
        if (closedId !== undefined && args[2].includes(closedId))
          throw new Error('PositionNotOwned')
        return [0n, 0n, [], [], []]
      },
    ),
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
    const client = createClient()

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
    const client = createClient([SINGLE])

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
    const client = createClient(STALE_LIST, EXERCISED)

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

  it('rebuilds the vault list after opaque force-exercises and verifies it at the scan head', async () => {
    const exercisedStraddle = 0xf0031e8e7030f0031e8e103000a0888e6a0c2ddn
    const live = [...LIVE_LIST, 0x31ee8003000a0888e6a0c2ddn, 0x31b64203000a0888e6a0c2ddn]
    const before = [EXERCISED, ...live, exercisedStraddle]
    const storage = createMemoryStorage()
    const key = getPositionsKey(1n, POOL, ACCOUNT)
    await storage.set(key, jsonSerializer.stringify(before))
    const burns = [exercisedStraddle, EXERCISED].map((tokenId, index) => ({
      transactionHash: index === 0 ? EVENT_TX_HASH : BLOCK_HASH,
      blockNumber: index === 0 ? 26_650_796n : 26_650_800n,
      logIndex: 1,
      args: { tokenId, positionSize: 100n },
    }))
    const getLogs = vi.fn(async ({ event }: { event: { name: string } }) => {
      if (event.name === 'OptionMinted') {
        return before.map((tokenId, logIndex) => ({
          transactionHash: STALE_HASH,
          blockNumber: 26_649_672n,
          logIndex,
          args: { tokenId, balanceData: 100n },
        }))
      }
      if (event.name === 'OptionBurnt') return burns
      if (event.name === 'ForcedExercised') return burns.map((burn) => ({ ...burn, logIndex: 2 }))
      return []
    })
    const getTransaction = vi.fn(async ({ hash }: { hash: Hash }) => ({
      from: ACCOUNT,
      input: hash === STALE_HASH ? dispatchInput(before) : '0x304f312f',
    }))
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) =>
      functionName === 'numberOfLegs' ? 5n : [0n, 0n, [], [], []],
    )
    const blockNumber = 26_652_066n
    const client = {
      getBlockNumber: vi.fn(async () => blockNumber),
      getBlock: vi.fn(async () => ({ hash: BLOCK_HASH })),
      getLogs,
      getTransaction,
      readContract,
    } as unknown as PublicClient

    const ids = await getOpenPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 26_173_664n,
    })

    expect(ids).toEqual(live)
    expect(await storage.get(key)).toEqual(jsonSerializer.stringify(live))
    expect(getTransaction).toHaveBeenCalledTimes(1)
    expect(getTransaction).toHaveBeenCalledWith({ hash: BLOCK_HASH })
    expect(client.getBlockNumber).toHaveBeenCalledTimes(1)
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: 'getFullPositionsData',
        args: [ACCOUNT, false, live],
        blockNumber,
      }),
    )
    for (const [request] of getLogs.mock.calls) {
      expect(request).toMatchObject({ fromBlock: 26_173_664n, toBlock: blockNumber })
    }
  })

  it('rejects a same-leg-count snapshot and an incomplete replay without overwriting storage', async () => {
    const client = createClient(STALE_LIST, SINGLE)
    const storage = createMemoryStorage()
    const key = getPositionsKey(1n, POOL, ACCOUNT)
    await storage.set(key, jsonSerializer.stringify(STALE_LIST))
    vi.mocked(client.getLogs).mockImplementation(async ({ event }) =>
      event?.name === 'OptionMinted'
        ? [
            {
              transactionHash: EVENT_TX_HASH,
              blockNumber: 19_500n,
              logIndex: 0,
              args: { tokenId: STRADDLE, balanceData: 100n },
            },
          ]
        : [],
    )
    await expect(
      getOpenPositionIds({
        client,
        chainId: 1n,
        poolAddress: POOL,
        account: ACCOUNT,
        storage,
        fromBlock: 19_000n,
        toBlock: 30_000n,
      }),
    ).rejects.toThrow('Incomplete position history')
    expect(await storage.get(key)).toBe(jsonSerializer.stringify(STALE_LIST))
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

    const ids = await getSnapshotPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 29_999n,
      toBlock: 30_000n,
      legCount: expectedLegs,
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

    const ids = await getSnapshotPositionIds({
      client,
      chainId: 1n,
      poolAddress: POOL,
      account: ACCOUNT,
      storage,
      fromBlock: 29_999n,
      toBlock: 30_000n,
      legCount: expectedLegs + 1n,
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
