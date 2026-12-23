import {
  type Address,
  type Hash,
  decodeEventLog,
  erc20Abi,
  getAbiItem,
  isAddressEqual,
  pad,
  toEventSelector,
  toHex,
} from 'viem'

import { HypoVaultAbi } from '../abis/HypoVault'
import { collateralTrackerV2Abi } from '../generated'
import type { WithdrawalContext } from './market'

export async function withdrawalBalances(
  { client, account, blockNumber }: WithdrawalContext,
  addresses: Address[],
): Promise<(bigint | null)[]> {
  const results = await client.multicall({
    blockNumber,
    contracts: addresses.map(
      (address) =>
        ({ address, abi: erc20Abi, functionName: 'balanceOf', args: [account] }) as const,
    ),
    batchSize: 8000,
  })
  return results.map((item) => (item.status === 'success' ? item.result : null))
}

async function scan<T>(
  from: bigint,
  to: bigint,
  read: (lo: bigint, hi: bigint) => Promise<T[]>,
): Promise<T[]> {
  try {
    const logs = await read(from, to)
    if (logs.length < 10000 || from === to) return logs
  } catch (error) {
    if (
      from >= to ||
      !(error instanceof Error) ||
      !/range|too many results|response size|block limit/i.test(error.message)
    )
      throw error
  }
  const mid = (from + to) / 2n
  return [...(await scan(from, mid, read)), ...(await scan(mid + 1n, to, read))]
}

type Entry = {
  address: Address
  block: bigint
  index: number
  hash: Hash
  event: string
  amount: bigint
  shares: boolean
}

export async function marketActivity(
  { client, account, blockNumber }: WithdrawalContext,
  trackers: Address[],
  start: bigint,
): Promise<Entry[]> {
  const events = [
    getAbiItem({ abi: collateralTrackerV2Abi, name: 'Deposit' }),
    getAbiItem({ abi: collateralTrackerV2Abi, name: 'Withdraw' }),
  ]
  return (
    await Promise.all(
      events.map((event) =>
        scan(start, blockNumber, async (fromBlock, toBlock) => {
          const logs = await client.getLogs({
            address: trackers,
            event,
            args: { owner: account },
            fromBlock,
            toBlock,
            strict: true,
          })
          return logs.map((log) => {
            if (log.removed || !isAddressEqual(log.args.owner, account))
              throw new Error('Invalid collateral log')
            return {
              event: log.eventName,
              address: log.address,
              block: log.blockNumber,
              index: log.logIndex,
              hash: log.transactionHash,
              amount: log.args.assets,
              shares: false,
            }
          })
        }),
      ),
    )
  ).flat()
}

const personalEvents = [
  getAbiItem({ abi: HypoVaultAbi, name: 'DepositRequested' }),
  getAbiItem({ abi: HypoVaultAbi, name: 'DepositExecuted' }),
  getAbiItem({ abi: HypoVaultAbi, name: 'DepositCancelled' }),
  getAbiItem({ abi: HypoVaultAbi, name: 'WithdrawalRequested' }),
  getAbiItem({ abi: HypoVaultAbi, name: 'WithdrawalExecuted' }),
  getAbiItem({ abi: HypoVaultAbi, name: 'WithdrawalCancelled' }),
] as const

export async function vaultActivity(
  { client, account, blockNumber }: WithdrawalContext,
  addresses: Address[],
  start: bigint,
): Promise<Entry[]> {
  return scan(start, blockNumber, async (fromBlock, toBlock) => {
    const logs = await client.request({
      method: 'eth_getLogs',
      params: [
        {
          address: addresses,
          fromBlock: toHex(fromBlock),
          toBlock: toHex(toBlock),
          topics: [personalEvents.map(toEventSelector), pad(account, { size: 32 })],
        },
      ],
    })
    return logs.map((log) => {
      const { eventName, args } = decodeEventLog({
        abi: personalEvents,
        topics: log.topics,
        data: log.data,
        strict: true,
      })
      if (
        log.removed ||
        !log.transactionHash ||
        !log.blockNumber ||
        !log.logIndex ||
        !isAddressEqual(account, args.user)
      )
        throw new Error('Invalid vault log')
      return {
        event: eventName,
        address: log.address,
        block: BigInt(log.blockNumber),
        index: Number(log.logIndex),
        hash: log.transactionHash,
        amount: 'assets' in args ? args.assets : args.shares,
        shares: !('assets' in args),
      }
    })
  })
}

const ascending = (a: Entry, b: Entry) => Number(a.block - b.block) || a.index - b.index
export function personalFulfillments(events: Entry[], batches: (Entry & { total: bigint })[]) {
  // A fulfillment applies pro rata to outstanding requests. Unfilled shares roll into the next epoch.
  let queued = 0n
  const results: Entry[] = []
  for (const item of [...events, ...batches].sort(ascending)) {
    if (item.event === 'WithdrawalRequested') queued += item.amount
    if (item.event === 'WithdrawalCancelled') queued -= item.amount
    if (queued < 0n) throw new Error('Incomplete vault history')
    if (!('total' in item) || typeof item.total !== 'bigint' || !queued) continue
    if (queued > item.total || item.amount > item.total) throw new Error('Invalid withdrawal epoch')
    const amount = (queued * item.amount) / item.total
    if (amount > 0n) {
      queued -= amount
      results.push({
        ...item,
        amount,
        event: queued ? 'WithdrawalPartiallyFulfilled' : 'WithdrawalsFulfilled',
      })
    }
  }
  return results
}

export async function vaultFulfillments(
  { client, blockNumber }: WithdrawalContext,
  address: Address,
  events: Entry[],
) {
  const requests = events.filter((e) => e.event === 'WithdrawalRequested').sort(ascending)
  if (!requests.length) return []
  const logs = await scan(requests[0].block, blockNumber, (fromBlock, toBlock) =>
    client.getContractEvents({
      address,
      abi: HypoVaultAbi,
      eventName: 'WithdrawalsFulfilled',
      strict: true,
      fromBlock,
      toBlock,
    }),
  )
  if (!logs.length) return []
  const states = await client.multicall({
    blockNumber,
    allowFailure: false,
    contracts: logs.map(
      (log) =>
        ({
          address,
          abi: HypoVaultAbi,
          functionName: 'withdrawalEpochState',
          args: [log.args.epoch],
        }) as const,
    ),
  })
  return personalFulfillments(
    events,
    logs.map((log, i) => {
      const [total, assets, amount] = states[i]
      if (log.removed || amount !== log.args.sharesFulfilled || assets !== log.args.assetsReceived)
        throw new Error('Inconsistent withdrawal epoch')
      return {
        event: log.eventName,
        address,
        block: log.blockNumber,
        index: log.logIndex,
        hash: log.transactionHash,
        amount,
        shares: true,
        total,
      }
    }),
  )
}

export async function datedWithdrawalHistory({ client }: WithdrawalContext, events: Entry[]) {
  const blocks = [...new Set(events.map((e) => e.block))]
  const times = new Map<bigint, number>()
  for (let i = 0; i < blocks.length; i += 25) {
    await Promise.all(
      blocks.slice(i, i + 25).map(async (blockNumber) => {
        const block = await client.getBlock({ blockNumber })
        times.set(blockNumber, Number(block.timestamp) * 1000)
      }),
    )
  }
  return [...events]
    .sort((a, b) => ascending(b, a))
    .map((e) => ({ ...e, time: times.get(e.block) }))
}
