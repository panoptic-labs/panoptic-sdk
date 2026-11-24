import { type PublicClient, encodeAbiParameters, encodeEventTopics, zeroAddress } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { panopticPoolV2Abi } from '../../../generated'
import { createTokenIdBuilder } from '../tokenId/builder'
import { getAccountCollateral } from './account'
import { getCoveredCallOpeningDeposit } from './coveredCallOpeningDeposit'
import { getPoolMetadata } from './pool'

vi.mock('./account', () => ({ getAccountCollateral: vi.fn() }))
vi.mock('./pool', () => ({ getPoolMetadata: vi.fn() }))
const owner = '0x0000000000000000000000000000000000000001'
const pool = '0x0000000000000000000000000000000000000002'
const tracker0 = '0x0000000000000000000000000000000000000003'
const tracker1 = '0x0000000000000000000000000000000000000004'
const hash = `0x${'ab'.repeat(32)}` as const
const mint = {
  address: pool,
  blockNumber: 6000n,
  logIndex: 20,
  transactionHash: hash,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionMinted',
    args: { recipient: owner, tokenId: 77n },
  }),
  data: encodeAbiParameters([{ type: 'uint256' }], [100n | (5000n << 128n)]),
}
const deposit = (assets: bigint, blockNumber = 5990n) => ({
  blockNumber,
  logIndex: 5,
  args: { assets },
  transactionHash: hash,
})
let prior = { token0: { assets: 0n }, token1: { assets: 0n }, legCount: 0n }
let deposits0 = [deposit(1_000_000n)]
let deposits1 = [deposit(10n ** 18n)]
const events = vi.fn(
  async ({
    eventName,
    address,
  }: {
    eventName: string
    address: string
    args?: { from?: string; to?: string }
  }) => (eventName === 'Deposit' ? (address === tracker0 ? deposits0 : deposits1) : []),
)
const receipt = vi.fn()
const read = (positionSize?: bigint) =>
  getCoveredCallOpeningDeposit({
    client: {
      getTransactionReceipt: receipt,
      getContractEvents: events,
    } as unknown as PublicClient,
    poolAddress: pool,
    account: owner,
    tokenId: 77n,
    mintHash: hash,
    positionSize,
  })
beforeEach(() => {
  prior = { token0: { assets: 0n }, token1: { assets: 0n }, legCount: 0n }
  deposits0 = [deposit(1_000_000n)]
  deposits1 = [deposit(10n ** 18n)]
  events.mockClear()
  events.mockImplementation(async ({ eventName, address }) =>
    eventName === 'Deposit' ? (address === tracker0 ? deposits0 : deposits1) : [],
  )
  receipt.mockReset().mockResolvedValue({ status: 'success', blockNumber: 6000n, logs: [mint] })
  vi.mocked(getPoolMetadata).mockResolvedValue({
    collateralToken0Address: tracker0,
    collateralToken1Address: tracker1,
  } as unknown as Awaited<ReturnType<typeof getPoolMetadata>>)
  vi.mocked(getAccountCollateral).mockImplementation(
    async () => prior as Awaited<ReturnType<typeof getAccountCollateral>>,
  )
})
describe('verified covered-call opening deposits', () => {
  it('sums fresh deposits in native units for both token decimals', async () => {
    expect(await read()).toEqual({ deposit0: 1_000_000n, deposit1: 10n ** 18n })
    expect(getAccountCollateral).toHaveBeenCalledWith(
      expect.objectContaining({ blockNumber: 5989n }),
    )
  })
  it('includes deposits in the opening transaction only before its mint', async () => {
    deposits0 = [deposit(42n, 6000n), { ...deposit(99n, 6000n), logIndex: 21 }]
    expect(await read()).toMatchObject({ deposit0: 42n })
  })
  it.each(['token0', 'token1', 'legs'] as const)(
    'does not invent a basis for pre-existing %s collateral',
    async (field) => {
      if (field === 'legs') prior.legCount = 2n
      else prior[field].assets = 1n
      expect(await read()).toBeUndefined()
    },
  )
  it.each(['OptionMinted', 'Withdraw', 'Transfer'])(
    'rejects intervening %s activity',
    async (eventName) => {
      events.mockImplementation(async (params) =>
        params.eventName === eventName
          ? [{ ...deposit(1n), args: { assets: 1n, from: owner, tokenId: 99n } }]
          : params.eventName === 'Deposit'
            ? deposits0
            : [],
      )
      expect(await read()).toBeUndefined()
    },
  )
  it('ignores collateral share issuance from zero address', async () => {
    events.mockImplementation(async (params) =>
      params.eventName === 'Transfer'
        ? [{ ...deposit(1n), args: { assets: 1n, from: zeroAddress } }]
        : params.eventName === 'Deposit'
          ? deposits0
          : [],
    )
    expect(await read()).toBeDefined()
  })
  it.each([
    {
      label: 'burn after mint',
      mintIndex: 10,
      burnIndex: 11,
      remint: false,
      burnSize: 100n,
      valid: true,
    },
    {
      label: 'burn before mint',
      mintIndex: 10,
      burnIndex: 9,
      remint: false,
      burnSize: 100n,
      valid: false,
    },
    {
      label: 'burn after target',
      mintIndex: 10,
      burnIndex: 21,
      remint: false,
      burnSize: 100n,
      valid: false,
    },
    {
      label: 'partial credit burn',
      mintIndex: 10,
      burnIndex: 11,
      remint: false,
      burnSize: 50n,
      valid: false,
    },
    {
      label: 'credit reminted after burn',
      mintIndex: 10,
      burnIndex: 11,
      remint: true,
      burnSize: 100n,
      valid: false,
    },
  ])(
    'attributes temporary credit only after it is closed: $label',
    async ({ mintIndex, burnIndex, remint, burnSize, valid }) => {
      const credit = createTokenIdBuilder(10n << 48n)
        .addCredit({ asset: 0n, tokenType: 0n, strike: 0n, optionRatio: 1n })
        .build()
      const transientMint = {
        ...mint,
        logIndex: mintIndex,
        topics: encodeEventTopics({
          abi: panopticPoolV2Abi,
          eventName: 'OptionMinted',
          args: { recipient: owner, tokenId: credit },
        }),
      }
      const transientBurn = {
        ...mint,
        logIndex: burnIndex,
        topics: encodeEventTopics({
          abi: panopticPoolV2Abi,
          eventName: 'OptionBurnt',
          args: { recipient: owner, tokenId: credit },
        }),
        data: encodeAbiParameters(
          [{ type: 'uint128' }, { type: 'int256[4]' }],
          [burnSize, [0n, 0n, 0n, 0n]],
        ),
      }
      receipt.mockResolvedValue({
        status: 'success',
        blockNumber: 6000n,
        logs: [
          transientMint,
          transientBurn,
          ...(remint ? [{ ...transientMint, logIndex: 15 }] : []),
          mint,
        ],
      })
      events.mockImplementation(async (params) =>
        params.eventName === 'OptionMinted'
          ? [transientMint, ...(remint ? [{ ...transientMint, logIndex: 15 }] : [])].map((log) => ({
              ...log,
              args: { assets: 0n, balanceData: 100n, tokenId: credit },
            }))
          : params.eventName === 'Deposit'
            ? deposits0
            : [],
      )
      if (valid) expect(await read()).toBeDefined()
      else expect(await read()).toBeUndefined()
    },
  )

  it.each([50n, 100n, 200n])(
    'requires attribution to the mint size when the current size is %s',
    async (positionSize) => {
      const basis = await read(positionSize)
      if (positionSize === 100n)
        expect(basis).toEqual({ deposit0: 1_000_000n, deposit1: 10n ** 18n })
      else expect(basis).toBeUndefined()
    },
  )
  it.each([tracker0, tracker1])(
    'rejects outgoing shares from %s before the target mint',
    async (tracker) => {
      events.mockImplementation(async (params) =>
        params.eventName === 'Transfer' && params.address === tracker && params.args?.from === owner
          ? [{ ...deposit(1n), args: { assets: 1n, from: owner, to: pool } }]
          : params.eventName === 'Deposit'
            ? params.address === tracker0
              ? deposits0
              : deposits1
            : [],
      )
      expect(await read()).toBeUndefined()
      for (const address of [tracker0, tracker1])
        for (const args of [{ from: owner }, { to: owner }])
          expect(events).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'Transfer',
              address,
              args,
              fromBlock: 5990n,
              toBlock: 6000n,
            }),
          )
    },
  )
  it('does not derive capital from position size when deposit logs are absent', async () => {
    deposits0 = []
    deposits1 = []
    expect(await read()).toBeUndefined()
  })
  it('rejects a reverted or unrelated opening receipt', async () => {
    receipt.mockResolvedValueOnce({ status: 'reverted', blockNumber: 6000n, logs: [mint] })
    expect(await read()).toBeUndefined()
    receipt.mockResolvedValueOnce({ status: 'success', blockNumber: 6000n, logs: [] })
    expect(await read()).toBeUndefined()
  })
})
