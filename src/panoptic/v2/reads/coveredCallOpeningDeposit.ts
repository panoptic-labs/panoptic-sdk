import {
  type Address,
  type Hash,
  type PublicClient,
  erc20Abi,
  parseEventLogs,
  zeroAddress,
} from 'viem'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { decodeTokenId } from '../tokenId/decode'
import { decodePositionBalance } from '../writes/utils'
import { getAccountCollateral } from './account'
import { getPoolMetadata } from './pool'

const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

/** Recover contributed capital only when the opening is provably the account's first use of fresh deposits. */
export async function getCoveredCallOpeningDeposit({
  client,
  poolAddress,
  account,
  tokenId,
  mintHash,
  positionSize,
}: {
  client: PublicClient
  poolAddress: Address
  account: Address
  tokenId: bigint
  mintHash: Hash
  /** Only attribute deposits when the opening mint has this exact size. */
  positionSize?: bigint
}) {
  const receipt = await client.getTransactionReceipt({ hash: mintHash })
  if (receipt.status !== 'success') return undefined
  const mint = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: 'OptionMinted',
    logs: receipt.logs,
  }).find(
    (log) =>
      same(log.address, poolAddress) &&
      same(log.args.recipient, account) &&
      log.args.tokenId === tokenId,
  )
  if (
    !mint ||
    (positionSize !== undefined &&
      decodePositionBalance(mint.args.balanceData).positionSize !== positionSize)
  )
    return undefined
  const burns = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: 'OptionBurnt',
    logs: receipt.logs,
  }).filter(
    (log) =>
      same(log.address, poolAddress) &&
      same(log.args.recipient, account) &&
      log.logIndex < mint.logIndex &&
      decodeTokenId(log.args.tokenId).legs.every((leg) => leg.width === 0n),
  )
  const metadata = await getPoolMetadata({ client, poolAddress })
  const trackers = [metadata.collateralToken0Address, metadata.collateralToken1Address] as const
  const fromBlock = receipt.blockNumber > 5000n ? receipt.blockNumber - 5000n : 0n
  const beforeMint = (log: { blockNumber: bigint; logIndex: number }) =>
    log.blockNumber < receipt.blockNumber || log.logIndex < mint.logIndex
  const deposits = await Promise.all(
    trackers.map((address) =>
      client.getContractEvents({
        address,
        abi: collateralTrackerV2Abi,
        eventName: 'Deposit',
        args: { owner: account },
        fromBlock,
        toBlock: receipt.blockNumber,
        strict: true,
      }),
    ),
  )
  const first = deposits
    .flat()
    .filter(beforeMint)
    .sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    )[0]
  if (!first || first.blockNumber === 0n) return undefined
  const [prior, mints, withdrawals, transfers] = await Promise.all([
    getAccountCollateral({ client, poolAddress, account, blockNumber: first.blockNumber - 1n }),
    client.getContractEvents({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account },
      fromBlock: first.blockNumber,
      toBlock: receipt.blockNumber,
      strict: true,
    }),
    Promise.all(
      trackers.map((address) =>
        client.getContractEvents({
          address,
          abi: collateralTrackerV2Abi,
          eventName: 'Withdraw',
          args: { owner: account },
          fromBlock: first.blockNumber,
          toBlock: receipt.blockNumber,
          strict: true,
        }),
      ),
    ),
    Promise.all(
      trackers.flatMap((address) =>
        [{ to: account }, { from: account }].map((args) =>
          client.getContractEvents({
            address,
            abi: erc20Abi,
            eventName: 'Transfer',
            args,
            fromBlock: first.blockNumber,
            toBlock: receipt.blockNumber,
            strict: true,
          }),
        ),
      ),
    ),
  ])
  if (
    prior.token0.assets !== 0n ||
    prior.token1.assets !== 0n ||
    prior.legCount !== 0n ||
    mints.some(
      (log) =>
        beforeMint(log) &&
        !burns.some(
          (burn) =>
            log.transactionHash === mintHash &&
            burn.transactionHash === mintHash &&
            burn.args.tokenId === log.args.tokenId &&
            burn.logIndex > log.logIndex &&
            burn.args.positionSize >= decodePositionBalance(log.args.balanceData).positionSize,
        ),
    ) ||
    withdrawals.flat().some(beforeMint) ||
    transfers.flat().some((log) => beforeMint(log) && !same(log.args.from, zeroAddress))
  )
    return undefined
  const amounts = deposits.map((logs) =>
    logs.filter(beforeMint).reduce((total, log) => total + log.args.assets, 0n),
  )
  return { deposit0: amounts[0] ?? 0n, deposit1: amounts[1] ?? 0n }
}
