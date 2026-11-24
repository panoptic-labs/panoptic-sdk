import { type PublicClient, zeroAddress } from 'viem'
import { beforeEach, expect, it, vi } from 'vitest'

import { buildEarnCoveredCallTokenId } from '../tokenId/coveredCall'
import { coveredCallCapitalChanged } from './coveredCallCapitalChanges'

const account = '0x0000000000000000000000000000000000000001'
const poolAddress = '0x0000000000000000000000000000000000000002'
const trackers = [
  '0x0000000000000000000000000000000000000003',
  '0x0000000000000000000000000000000000000004',
] as const
const hash = `0x${'ab'.repeat(32)}` as const
const events = vi.fn()
const params = {
  client: { getContractEvents: events } as unknown as PublicClient,
  account,
  poolAddress,
  trackers,
  fromBlock: 100n,
  toBlock: 110n,
} satisfies Parameters<typeof coveredCallCapitalChanged>[0]

beforeEach(() => {
  events.mockReset().mockResolvedValue([])
})

it.each(trackers)('withholds account-to-zero share burns in %s', async (tracker) => {
  events.mockImplementation(
    async ({
      address,
      eventName,
      args,
    }: {
      address: string
      eventName: string
      args?: { from?: string }
    }) =>
      address === tracker && eventName === 'Transfer' && args?.from === account
        ? [{ transactionHash: hash, args: { from: account, to: zeroAddress, value: 10n } }]
        : [],
  )
  expect(await coveredCallCapitalChanged(params)).toBe(true)
  expect(await coveredCallCapitalChanged({ ...params, ignoredTransactions: [hash] })).toBe(false)
})

it.each([
  'confirmed',
  'confirmed-funding',
  'rejected',
  'different-receipt',
  'unconfirmed-burn',
] as const)('checks share burns after peer-opening verification: %s', async (kind) => {
  const peer = buildEarnCoveredCallTokenId({
    poolId: 10n << 48n,
    assetIdx: 0n,
    strike: 0n,
    width: 10n,
    loanStrike: 100n,
  })
  const otherHash = `0x${'cd'.repeat(32)}` as const
  const burnHash = kind === 'confirmed-funding' || kind === 'unconfirmed-burn' ? otherHash : hash
  events.mockImplementation(
    async ({ eventName, args }: { eventName: string; args?: { from?: string } }) =>
      eventName === 'OptionMinted'
        ? [{ transactionHash: hash, args: { tokenId: peer, balanceData: 100n } }]
        : eventName === 'Transfer' && args?.from === account
          ? [{ transactionHash: burnHash, args: { from: account, to: zeroAddress, value: 10n } }]
          : [],
  )
  const verifyOpening = vi
    .fn()
    .mockResolvedValue(
      kind === 'rejected'
        ? undefined
        : kind === 'different-receipt'
          ? [otherHash]
          : kind === 'confirmed-funding'
            ? [hash, otherHash]
            : [hash],
    )
  expect(await coveredCallCapitalChanged({ ...params, verifyOpening })).toBe(
    kind !== 'confirmed' && kind !== 'confirmed-funding',
  )
  expect(verifyOpening).toHaveBeenCalledTimes(1)
  expect(verifyOpening).toHaveBeenCalledWith({
    tokenId: peer,
    positionSize: 100n,
    mintHash: hash,
  })
})

it('keeps zero-value burns and minted shares from changing attribution', async () => {
  events.mockImplementation(
    async ({ eventName, args }: { eventName: string; args?: { from?: string; to?: string } }) => {
      if (eventName !== 'Transfer') return []
      return [
        {
          transactionHash: hash,
          args: args?.from
            ? { from: account, to: zeroAddress, value: 0n }
            : { from: zeroAddress, to: account, value: 10n },
        },
      ]
    },
  )
  expect(await coveredCallCapitalChanged(params)).toBe(false)
})
