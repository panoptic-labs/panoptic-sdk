import { type PublicClient, encodeAbiParameters, encodeEventTopics } from 'viem'
import { expect, it } from 'vitest'

import { UniswapV3PoolAbi } from '../../../abis/UniswapV3Pool'
import { panopticPoolV2Abi } from '../../../generated'
import { poolManagerAbi } from '../abis/poolManager'
import { createTokenIdBuilder } from '../tokenId/builder'
import { getCoveredCallSettlement } from './coveredCallSettlement'

const pool = '0x0000000000000000000000000000000000000001'
const account = '0x0000000000000000000000000000000000000002'
const sfpm = '0x0000000000000000000000000000000000000003'
const underlying = '0x0000000000000000000000000000000000000004'
const id = `0x${'ab'.repeat(32)}` as const
const credit = createTokenIdBuilder(10n << 48n)
  .addCredit({ asset: 0n, tokenType: 0n, strike: 0n })
  .build()
const mint = {
  address: pool,
  logIndex: 2,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionMinted',
    args: { recipient: account, tokenId: credit },
  }),
  data: encodeAbiParameters([{ type: 'uint256' }], [100n]),
}
const burn = {
  address: pool,
  logIndex: 4,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionBurnt',
    args: { recipient: account, tokenId: credit },
  }),
  data: encodeAbiParameters([{ type: 'uint128' }, { type: 'int256[4]' }], [100n, [0n, 0n, 0n, 0n]]),
}
it.each([false, true].flatMap((isV4) => [0n, 1n].map((tokenIndex) => ({ isV4, tokenIndex }))))(
  'uses confirmed $isV4 execution amounts in direction $tokenIndex',
  ({ isV4, tokenIndex }) => {
    const paid0 = tokenIndex === 0n ? 100n : -1000n,
      paid1 = tokenIndex === 1n ? 100n : -1000n
    const swap = isV4
      ? {
          address: underlying,
          logIndex: 3,
          topics: encodeEventTopics({
            abi: poolManagerAbi,
            eventName: 'Swap',
            args: { id, sender: sfpm },
          }),
          data: encodeAbiParameters(
            [
              { type: 'int128' },
              { type: 'int128' },
              { type: 'uint160' },
              { type: 'uint128' },
              { type: 'int24' },
              { type: 'uint24' },
            ],
            [-paid0, -paid1, 2n ** 96n, 1n, 0, 500],
          ),
        }
      : {
          address: underlying,
          logIndex: 3,
          topics: encodeEventTopics({
            abi: UniswapV3PoolAbi,
            eventName: 'Swap',
            args: { sender: sfpm, recipient: pool },
          }),
          data: encodeAbiParameters(
            [
              { type: 'int256' },
              { type: 'int256' },
              { type: 'uint160' },
              { type: 'uint128' },
              { type: 'int24' },
            ],
            [paid0, paid1, 2n ** 96n, 1n, 0],
          ),
        }
    const receipt = { logs: [mint, swap, burn] } as unknown as Awaited<
      ReturnType<PublicClient['getTransactionReceipt']>
    >
    const metadata = {
      isV4,
      underlyingPoolId: isV4 ? id : underlying,
      poolManagerAddress: underlying,
      sfpmAddress: sfpm,
    } satisfies Parameters<typeof getCoveredCallSettlement>[0]['metadata']
    const params: Parameters<typeof getCoveredCallSettlement>[0] = {
      receipt,
      metadata,
      poolAddress: pool,
      account,
      burnLogIndex: 1,
    }
    expect(getCoveredCallSettlement(params)).toEqual({
      tokenIndex,
      amountIn: 100n,
      amountOut: 1000n,
    })
    expect(getCoveredCallSettlement({ ...params, account: sfpm })).toBeUndefined()
    expect(getCoveredCallSettlement({ ...params, burnLogIndex: 4 })).toBeUndefined()
    const withLogs = (logs: (typeof mint)[]) =>
      getCoveredCallSettlement({
        ...params,
        receipt: { ...receipt, logs } as unknown as typeof receipt,
      })
    expect(withLogs([mint, swap, { ...swap, logIndex: 4 }, { ...burn, logIndex: 5 }])).toBeNull()
    expect(
      withLogs([
        mint,
        burn,
        { ...swap, logIndex: 5 },
        { ...mint, logIndex: 6 },
        { ...burn, logIndex: 8 },
      ]),
      'a swap between lifetimes has no matching settlement',
    ).toBeUndefined()
    expect(
      withLogs([mint, burn, { ...mint, logIndex: 6 }, { ...swap, logIndex: 7 }]),
      'the latest lifetime must have its own burn',
    ).toBeUndefined()
    expect(
      withLogs([
        mint,
        burn,
        { ...mint, logIndex: 6 },
        { ...swap, logIndex: 7 },
        { ...burn, logIndex: 8 },
      ]),
    ).toEqual({ tokenIndex, amountIn: 100n, amountOut: 1000n })
  },
)
