import type { Address, PublicClient } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import { getPanopticPoolDeployments } from './poolDeployments'

const V3_FACTORY: Address = '0x0000000000000aDC9A108591e718F2aee963a2a7'
const V4_FACTORY: Address = '0x0000000000000c51d0f8cf4bd9adE7191372a625'
const ENGINE: Address = '0x000000000000ffE5eFdB5AE76b9200263C58b4c0'

type EventQuery = { address: Address; fromBlock: bigint; toBlock: bigint }

function event(factory: Address, poolAddress: Address, blockNumber: bigint, logIndex = 0) {
  return {
    address: factory,
    blockNumber,
    logIndex,
    args: {
      poolAddress,
      ...(factory === V3_FACTORY
        ? { uniswapPool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640' }
        : { idV4: '0xdce6394339af00981949f5f3baf27e3610c76326a700af57e4b3e3ae4977f78d' }),
      collateralTracker0: '0x3E24E4Ab1e097F35C910eb9242a8C1530ee9C482',
      collateralTracker1: '0xE1e01ac7E6b2671b82Aea4Db812a5c444523a039',
      riskEngine: ENGINE,
    },
  }
}

function fakeClient({
  deployedAt,
  events,
  maxRange,
}: {
  deployedAt: Partial<Record<Address, bigint>>
  events: ReturnType<typeof event>[]
  maxRange?: bigint
}) {
  const queries: EventQuery[] = []
  const client = {
    getBlockNumber: vi.fn(async () => 1_000n),
    getCode: vi.fn(async ({ address, blockNumber }: { address: Address; blockNumber: bigint }) => {
      const block = deployedAt[address]
      return block !== undefined && blockNumber >= block ? '0x60' : undefined
    }),
    getContractEvents: vi.fn(async (query: EventQuery) => {
      queries.push(query)
      if (maxRange !== undefined && query.toBlock - query.fromBlock + 1n > maxRange) {
        throw new Error(
          'Log response size exceeded. You can make eth_getLogs requests with up to a 500 block range',
        )
      }
      return events.filter(
        (log) =>
          log.address === query.address &&
          log.blockNumber >= query.fromBlock &&
          log.blockNumber <= query.toBlock,
      )
    }),
  }
  return { client: client as unknown as PublicClient, queries }
}

describe('getPanopticPoolDeployments', () => {
  it('scans each factory from its own deployment block and merges oldest first', async () => {
    const { client, queries } = fakeClient({
      deployedAt: { [V3_FACTORY]: 300n, [V4_FACTORY]: 120n },
      events: [
        event(V3_FACTORY, '0x00000000000E98f6c5aE16835bAdF2f7cC0d49D7', 700n),
        event(V4_FACTORY, '0x00000000563b70d704f4C6675a5f6Ac989FbAe13', 400n, 3),
        event(V4_FACTORY, '0x0000000003219dce0C6824f263353F8fC3Bf674E', 400n, 1),
      ],
    })

    const result = await getPanopticPoolDeployments({
      client,
      factories: { v3: V3_FACTORY, v4: V4_FACTORY },
    })

    expect(queries.map(({ address, fromBlock }) => [address, fromBlock])).toEqual([
      [V3_FACTORY, 300n],
      [V4_FACTORY, 120n],
    ])
    expect(result.scannedToBlock).toBe(1_000n)
    expect(result.deployments.map(({ poolAddress, version }) => [poolAddress, version])).toEqual([
      ['0x0000000003219dce0C6824f263353F8fC3Bf674E', 'v4'],
      ['0x00000000563b70d704f4C6675a5f6Ac989FbAe13', 'v4'],
      ['0x00000000000E98f6c5aE16835bAdF2f7cC0d49D7', 'v3'],
    ])
    expect(result.deployments[2]).toMatchObject({
      uniswapPoolId: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640',
      riskEngine: ENGINE,
      blockNumber: 700n,
    })
    expect(result.deployments[0]?.uniswapPoolId).toBe(
      '0xdce6394339af00981949f5f3baf27e3610c76326a700af57e4b3e3ae4977f78d',
    )
  })

  it('returns nothing for a factory that is not deployed yet', async () => {
    const { client, queries } = fakeClient({ deployedAt: {}, events: [] })

    const result = await getPanopticPoolDeployments({
      client,
      factories: { v3: V3_FACTORY, v4: V4_FACTORY },
    })

    expect(result.deployments).toEqual([])
    expect(queries).toEqual([])
  })

  it('splits a range the provider rejects as too large', async () => {
    const { client, queries } = fakeClient({
      deployedAt: { [V3_FACTORY]: 0n, [V4_FACTORY]: 0n },
      events: [event(V3_FACTORY, '0x00000000000E98f6c5aE16835bAdF2f7cC0d49D7', 900n)],
      maxRange: 300n,
    })

    const result = await getPanopticPoolDeployments({
      client,
      factories: { v3: V3_FACTORY, v4: V4_FACTORY },
      fromBlock: 0n,
    })

    expect(result.deployments).toHaveLength(1)
    const succeeded = queries.filter(({ fromBlock, toBlock }) => toBlock - fromBlock + 1n <= 300n)
    const v3Covered = succeeded
      .filter(({ address }) => address === V3_FACTORY)
      .reduce((blocks, { fromBlock, toBlock }) => blocks + (toBlock - fromBlock + 1n), 0n)
    expect(v3Covered).toBe(1_001n)
  })

  it('resumes from fromBlock without searching for the deployment block', async () => {
    const { client, queries } = fakeClient({
      deployedAt: { [V3_FACTORY]: 0n, [V4_FACTORY]: 0n },
      events: [],
    })

    await getPanopticPoolDeployments({
      client,
      factories: { v3: V3_FACTORY, v4: V4_FACTORY },
      fromBlock: 801n,
      toBlock: 900n,
    })

    expect(queries.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([
      [801n, 900n],
      [801n, 900n],
    ])
    expect(vi.mocked(client.getCode)).not.toHaveBeenCalled()
  })

  it('does not split on rate limits', async () => {
    const { client } = fakeClient({
      deployedAt: { [V3_FACTORY]: 0n, [V4_FACTORY]: 0n },
      events: [],
    })
    vi.mocked(client.getContractEvents).mockRejectedValue(new Error('429 Too Many Requests'))

    await expect(
      getPanopticPoolDeployments({
        client,
        factories: { v3: V3_FACTORY, v4: V4_FACTORY },
        fromBlock: 0n,
      }),
    ).rejects.toThrow('Too Many Requests')
    expect(vi.mocked(client.getContractEvents)).toHaveBeenCalledTimes(2)
  })
})
