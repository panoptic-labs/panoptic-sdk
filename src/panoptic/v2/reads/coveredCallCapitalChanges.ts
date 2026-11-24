import { type Address, type Hash, type PublicClient, erc20Abi, zeroAddress } from 'viem'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { decodeTokenId } from '../tokenId/decode'
import { decodePositionBalance } from '../writes/utils'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Reject capital movements that cannot be assigned to the position's verified opening. */
export async function coveredCallCapitalChanged({
  client,
  poolAddress,
  account,
  trackers,
  fromBlock,
  toBlock,
  ignoredTransactions = [],
  tokenId,
  verifyOpening,
}: {
  client: PublicClient
  poolAddress: Address
  account: Address
  trackers: readonly Address[]
  fromBlock: bigint
  toBlock: bigint
  ignoredTransactions?: readonly Hash[]
  tokenId?: bigint
  verifyOpening?: (mint: {
    tokenId: bigint
    positionSize: bigint
    mintHash: Hash
  }) => Promise<readonly Hash[] | undefined>
}) {
  if (fromBlock > toBlock) return false
  const verified = new Set(ignoredTransactions.map((hash) => hash.toLowerCase()))
  const relevant = (log: { transactionHash: Hash | null }) =>
    !log.transactionHash || !verified.has(log.transactionHash.toLowerCase())
  const changes = await Promise.all(
    trackers.map(async (address) => {
      const [deposits, withdrawals, incoming, outgoing] = await Promise.all([
        client.getContractEvents({
          address,
          abi: collateralTrackerV2Abi,
          eventName: 'Deposit',
          args: { owner: account },
          fromBlock,
          toBlock,
          strict: true,
        }),
        client.getContractEvents({
          address,
          abi: collateralTrackerV2Abi,
          eventName: 'Withdraw',
          args: { owner: account },
          fromBlock,
          toBlock,
          strict: true,
        }),
        client.getContractEvents({
          address,
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { to: account },
          fromBlock,
          toBlock,
          strict: true,
        }),
        client.getContractEvents({
          address,
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { from: account },
          fromBlock,
          toBlock,
          strict: true,
        }),
      ])
      return {
        shareBurns: outgoing.filter(
          (log) =>
            log.args.value > 0n && same(log.args.from, account) && same(log.args.to, zeroAddress),
        ),
        flows: [
          ...deposits.filter((log) => log.args.assets > 0n),
          ...withdrawals.filter((log) => log.args.assets > 0n),
          ...[...incoming, ...outgoing].filter(
            (log) =>
              log.args.value > 0n &&
              ((same(log.args.to, account) &&
                !same(log.args.from, zeroAddress) &&
                !same(log.args.from, account)) ||
                (same(log.args.from, account) &&
                  !same(log.args.to, zeroAddress) &&
                  !same(log.args.to, account))),
          ),
        ],
      }
    }),
  )
  const [mints, burns, premiums] = await Promise.all([
    client.getContractEvents({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account },
      fromBlock,
      toBlock,
      strict: true,
    }),
    client.getContractEvents({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      eventName: 'OptionBurnt',
      args: { recipient: account },
      fromBlock,
      toBlock,
      strict: true,
    }),
    client.getContractEvents({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      eventName: 'PremiumSettled',
      args: { user: account },
      fromBlock,
      toBlock,
      strict: true,
    }),
  ])
  if (
    premiums.some(
      (log) => relevant(log) && log.args.tokenId !== tokenId && log.args.settledAmounts !== 0n,
    )
  )
    return true
  for (const mint of mints) {
    if (!relevant(mint) || !decodeTokenId(mint.args.tokenId).legs.some((leg) => leg.width > 0n))
      continue
    if (!verifyOpening || !mint.transactionHash || mint.args.tokenId === tokenId) return true
    const hashes = await verifyOpening({
      tokenId: mint.args.tokenId,
      positionSize: decodePositionBalance(mint.args.balanceData).positionSize,
      mintHash: mint.transactionHash,
    })
    if (!hashes?.some((hash) => same(hash, mint.transactionHash))) return true
    for (const hash of hashes) verified.add(hash.toLowerCase())
  }
  if (changes.some((change) => change.shareBurns.some(relevant))) return true
  if (changes.flatMap((change) => change.flows).some(relevant)) return true
  return [...mints, ...burns].some(
    (log) => relevant(log) && decodeTokenId(log.args.tokenId).legs.some((leg) => leg.width > 0n),
  )
}
