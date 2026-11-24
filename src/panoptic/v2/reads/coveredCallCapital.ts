import {
  type Address,
  type Hash,
  type PublicClient,
  erc20Abi,
  parseEventLogs,
  zeroAddress,
} from 'viem'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { recoverSnapshotFromTx } from '../sync/snapshotRecovery'
import { isUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import { getCoveredCallNotional } from '../tokenId/coveredCallReturn'
import { decodeTokenId } from '../tokenId/decode'
import { decodePositionBalance } from '../writes/utils'
import { getAccountCollateral } from './account'
import { coveredCallCapitalChanged } from './coveredCallCapitalChanges'
import { getPoolMetadata } from './pool'
import { getCurrentPositionSizes } from './positionSizes'

const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

type OpeningCapital = {
  assetIdx: 0n | 1n
  amount: bigint
  excluded0: bigint
  excluded1: bigint
  blockNumber: bigint
  trackers: readonly [Address, Address]
  tokenId?: bigint
  idleShares?: { token0: bigint; token1: bigint }
  reservedShares?: { token0: bigint; token1: bigint }
  fundingTransactions?: readonly Hash[]
}

type OpeningParams = {
  client: PublicClient
  poolAddress: Address
  account: Address
  tokenId: bigint
  mintHash: Hash
  positionSize: bigint
}

/** Separate a call's notional from verified collateral belonging outside its lifecycle. */
export async function getCoveredCallOpeningCapital(
  params: OpeningParams,
): Promise<OpeningCapital | undefined> {
  return openingCapital(params, new Set())
}

async function openingCapital(
  params: OpeningParams,
  visited: Set<Hash>,
): Promise<OpeningCapital | undefined> {
  const { client, poolAddress, account, tokenId, mintHash, positionSize } = params
  if (visited.has(mintHash)) return undefined
  visited.add(mintHash)
  const notional = getCoveredCallNotional(tokenId, positionSize)
  const receipt = await client.getTransactionReceipt({ hash: mintHash })
  if (receipt.status !== 'success' || receipt.blockNumber === 0n) return undefined
  const events = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: ['OptionMinted', 'OptionBurnt'],
    logs: receipt.logs,
  }).filter((log) => same(log.address, poolAddress) && same(log.args.recipient, account))
  const mints = events.filter(
    (log) => log.eventName === 'OptionMinted' && log.args.tokenId === tokenId,
  )
  const mint = mints[0]
  if (
    mints.length !== 1 ||
    !mint ||
    mint.eventName !== 'OptionMinted' ||
    decodePositionBalance(mint.args.balanceData).positionSize !== positionSize
  )
    return undefined
  const finite = events.filter((log) =>
    decodeTokenId(log.args.tokenId).legs.some((leg) => leg.width > 0n),
  )
  const predecessors = finite.filter(
    (log) => log.eventName === 'OptionBurnt' && log.args.tokenId !== tokenId,
  )
  if (finite.length !== 1 + predecessors.length || predecessors.length > 1) return undefined
  if (
    parseEventLogs({
      abi: panopticPoolV2Abi,
      eventName: 'PremiumSettled',
      logs: receipt.logs,
    }).some(
      (log) =>
        same(log.address, poolAddress) &&
        same(log.args.user, account) &&
        log.args.settledAmounts !== 0n &&
        log.args.tokenId !== tokenId &&
        !predecessors.some((burn) => burn.args.tokenId === log.args.tokenId),
    )
  )
    return undefined
  const temporary = new Map<bigint, bigint>()
  for (const event of events) {
    if (decodeTokenId(event.args.tokenId).legs.some((leg) => leg.width > 0n)) continue
    const balance = temporary.get(event.args.tokenId) ?? 0n
    if (event.eventName === 'OptionMinted')
      temporary.set(
        event.args.tokenId,
        balance + decodePositionBalance(event.args.balanceData).positionSize,
      )
    else {
      if (event.args.positionSize > balance) return undefined
      temporary.set(event.args.tokenId, balance - event.args.positionSize)
    }
  }
  if ([...temporary.values()].some((size) => size !== 0n)) return undefined
  const metadata = await getPoolMetadata({ client, poolAddress })
  const trackers = [metadata.collateralToken0Address, metadata.collateralToken1Address] as const
  const collateralAddresses = { collateralToken0: trackers[0], collateralToken1: trackers[1] }
  const read = (blockNumber: bigint) =>
    getAccountCollateral({ client, poolAddress, account, collateralAddresses, blockNumber })
  const [before, after] = await Promise.all([
    read(receipt.blockNumber - 1n),
    read(receipt.blockNumber),
  ])
  const beforeTokens = [before.token0, before.token1] as const
  const afterTokens = [after.token0, after.token1] as const
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
  const deposits = parseEventLogs({
    abi: collateralTrackerV2Abi,
    eventName: 'Deposit',
    logs: receipt.logs,
  })
  const withdrawals = parseEventLogs({
    abi: collateralTrackerV2Abi,
    eventName: 'Withdraw',
    logs: receipt.logs,
  })
  const added = [0n, 0n]
  for (const [index, tracker] of trackers.entries()) {
    const prior = beforeTokens[index],
      current = afterTokens[index]
    if (!prior || !current) return undefined
    const logs = transfers.filter((log) => same(log.address, tracker))
    const delta = logs.reduce(
      (sum, log) =>
        sum +
        (same(log.args.to, account) ? log.args.value : 0n) -
        (same(log.args.from, account) ? log.args.value : 0n),
      0n,
    )
    if (
      prior.shares + delta !== current.shares ||
      logs.some(
        (log) =>
          log.args.value > 0n &&
          same(log.args.to, account) &&
          !same(log.args.from, zeroAddress) &&
          !same(log.args.from, account),
      ) ||
      withdrawals.some(
        (log) =>
          same(log.address, tracker) && same(log.args.owner, account) && log.args.assets > 0n,
      )
    )
      return undefined
    added[index] = deposits
      .filter(
        (log) =>
          same(log.address, tracker) &&
          same(log.args.owner, account) &&
          log.logIndex < mint.logIndex,
      )
      .reduce((sum, log) => sum + log.args.assets, 0n)
    if (
      deposits.some(
        (log) =>
          same(log.address, tracker) &&
          same(log.args.owner, account) &&
          log.args.assets > 0n &&
          log.logIndex > mint.logIndex,
      )
    )
      return undefined
  }
  const base = { ...notional, tokenId, blockNumber: receipt.blockNumber, trackers }
  const predecessor = predecessors[0]
  const predecessorLegCount = predecessor ? BigInt(newLegCount(predecessor.args.tokenId)) : 0n
  if (
    before.legCount > predecessorLegCount &&
    transfers.some(
      (log) =>
        trackers.some((tracker) => same(log.address, tracker)) &&
        same(log.args.from, account) &&
        same(log.args.to, zeroAddress) &&
        log.args.value > 0n &&
        log.logIndex < mint.logIndex,
    )
  )
    return undefined
  if (predecessor) {
    if (predecessor.eventName !== 'OptionBurnt') return undefined
    const oldId = predecessor.args.tokenId
    const oldLegs = decodeTokenId(oldId).legs,
      newLegs = decodeTokenId(tokenId).legs
    const oldCall = oldLegs.find((leg) => leg.width > 0n),
      newCall = newLegs.find((leg) => leg.width > 0n)
    if (
      !isUpfrontCoveredCallTokenId(oldId) ||
      !isUpfrontCoveredCallTokenId(tokenId) ||
      !isSameAssetCall(oldId, notional.assetIdx) ||
      !oldCall ||
      !newCall ||
      oldCall.asset !== newCall.asset ||
      oldCall.strike !== newCall.strike ||
      oldCall.width !== newCall.width ||
      oldCall.tokenType !== newCall.tokenType ||
      oldCall.optionRatio !== newCall.optionRatio ||
      predecessor.args.positionSize !== positionSize ||
      before.legCount !== after.legCount ||
      added.some((amount) => amount > 0n)
    )
      return undefined
    const [oldSize] = await getCurrentPositionSizes({
      client,
      poolAddress,
      account,
      positionIdList: [oldId],
      blockNumber: receipt.blockNumber - 1n,
    })
    if (oldSize !== positionSize) return undefined
    const history = await client.getContractEvents({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account, tokenId: oldId },
      fromBlock: 0n,
      toBlock: receipt.blockNumber - 1n,
      strict: true,
    })
    const previous = history.sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? b.logIndex - a.logIndex
        : a.blockNumber > b.blockNumber
          ? -1
          : 1,
    )[0]
    if (!previous?.transactionHash) return undefined
    const original = await openingCapital(
      { ...params, tokenId: oldId, mintHash: previous.transactionHash },
      visited,
    )
    if (
      !original ||
      (await coveredCallCapitalChanged({
        client,
        poolAddress,
        account,
        trackers,
        fromBlock: original.blockNumber + 1n,
        toBlock: receipt.blockNumber - 1n,
      }))
    )
      return undefined
    return { ...original, ...base }
  }
  const legCount = BigInt(newLegCount(tokenId))
  if (after.legCount !== before.legCount + legCount) return undefined
  if (before.legCount === 0n) {
    const capital0 = before.token0.assets + (added[0] ?? 0n),
      capital1 = before.token1.assets + (added[1] ?? 0n)
    const exclusions = {
      excluded0:
        capital0 > (notional.assetIdx === 0n ? notional.amount : 0n)
          ? capital0 - (notional.assetIdx === 0n ? notional.amount : 0n)
          : 0n,
      excluded1:
        capital1 > (notional.assetIdx === 1n ? notional.amount : 0n)
          ? capital1 - (notional.assetIdx === 1n ? notional.amount : 0n)
          : 0n,
    }
    const idleShares = await verifyIdleShares({
      client,
      trackers,
      ...exclusions,
      blockNumber: receipt.blockNumber - 1n,
      available: trackers.map(
        (tracker, index) =>
          (beforeTokens[index]?.shares ?? 0n) +
          deposits
            .filter((log) => same(log.address, tracker) && same(log.args.owner, account))
            .reduce((sum, log) => sum + log.args.shares, 0n),
      ),
    })
    return idleShares ? { ...base, ...exclusions, idleShares } : undefined
  }
  // Shared openings need a deposit isolated from every other position operation.
  let fundingBefore = before
  let fundingBlock = receipt.blockNumber - 1n
  let funding = added[Number(notional.assetIdx)] ?? 0n
  let fundingHash = mintHash
  let fundingShares = deposits
    .filter(
      (log) =>
        same(log.address, trackers[Number(notional.assetIdx)] ?? trackers[0]) &&
        same(log.args.owner, account),
    )
    .reduce((sum, log) => sum + log.args.shares, 0n)
  if (funding === 0n) {
    const fromBlock = receipt.blockNumber > 5000n ? receipt.blockNumber - 5000n : 0n
    const history = await client.getContractEvents({
      address: trackers[Number(notional.assetIdx)] ?? trackers[0],
      abi: collateralTrackerV2Abi,
      eventName: 'Deposit',
      args: { owner: account },
      fromBlock,
      toBlock: receipt.blockNumber - 1n,
      strict: true,
    })
    const latest = history.sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? b.logIndex - a.logIndex
        : a.blockNumber > b.blockNumber
          ? -1
          : 1,
    )[0]
    if (!latest?.transactionHash || latest.blockNumber === 0n) return undefined
    const depositReceipt = await client.getTransactionReceipt({ hash: latest.transactionHash })
    if (depositReceipt.status !== 'success') return undefined
    const fundingDeposits = parseEventLogs({
      abi: collateralTrackerV2Abi,
      eventName: 'Deposit',
      logs: depositReceipt.logs,
    }).filter(
      (log) =>
        same(log.args.owner, account) &&
        same(log.address, trackers[Number(notional.assetIdx)] ?? trackers[0]),
    )
    const unrelated = parseEventLogs({
      abi: panopticPoolV2Abi,
      eventName: ['OptionMinted', 'OptionBurnt'],
      logs: depositReceipt.logs,
    }).some(
      (log) =>
        same(log.address, poolAddress) &&
        same(log.args.recipient, account) &&
        decodeTokenId(log.args.tokenId).legs.some((leg) => leg.width > 0n),
    )
    const fundingTransfers = parseEventLogs({
      abi: erc20Abi,
      eventName: 'Transfer',
      logs: depositReceipt.logs,
    }).filter((log) => trackers.some((tracker) => same(tracker, log.address)))
    const fundingWithdrawals = parseEventLogs({
      abi: collateralTrackerV2Abi,
      eventName: 'Withdraw',
      logs: depositReceipt.logs,
    })
    if (
      unrelated ||
      fundingWithdrawals.some(
        (log) =>
          same(log.args.owner, account) &&
          trackers.some((tracker) => same(tracker, log.address)) &&
          log.args.assets > 0n,
      ) ||
      fundingTransfers.some(
        (log) =>
          log.args.value > 0n &&
          ((same(log.args.from, account) && !same(log.args.to, account)) ||
            (same(log.args.to, account) &&
              !same(log.args.from, zeroAddress) &&
              !same(log.args.from, account))),
      )
    )
      return undefined
    fundingBlock = latest.blockNumber - 1n
    fundingHash = latest.transactionHash
    fundingBefore = await read(fundingBlock)
    const shares = fundingDeposits.reduce((sum, log) => sum + log.args.shares, 0n)
    fundingShares = shares
    funding = fundingDeposits.reduce((sum, log) => sum + log.args.assets, 0n)
    const assetBefore = notional.assetIdx === 0n ? fundingBefore.token0 : fundingBefore.token1
    const assetNow = notional.assetIdx === 0n ? before.token0 : before.token1
    const otherBefore = notional.assetIdx === 0n ? fundingBefore.token1 : fundingBefore.token0
    const otherNow = notional.assetIdx === 0n ? before.token1 : before.token0
    if (
      assetBefore.shares + shares !== assetNow.shares ||
      otherBefore.shares !== otherNow.shares ||
      fundingBefore.legCount !== before.legCount ||
      (await coveredCallCapitalChanged({
        client,
        poolAddress,
        account,
        trackers,
        fromBlock: latest.blockNumber,
        toBlock: receipt.blockNumber - 1n,
        ignoredTransactions: [latest.transactionHash],
      }))
    )
      return undefined
  }
  if (funding < notional.amount || (added[Number(1n - notional.assetIdx)] ?? 0n) > 0n)
    return undefined
  const snapshot = await recoverSnapshotFromTx({
    client,
    transactionHash: mintHash,
    account,
    pool: poolAddress,
  })
  if (!snapshot || snapshot.blockNumber !== receipt.blockNumber) return undefined
  const peers = snapshot.positionIds.filter((id) => id !== tokenId)
  if (
    peers.length === 0 ||
    !snapshot.positionIds.includes(tokenId) ||
    new Set(snapshot.positionIds).size !== snapshot.positionIds.length ||
    peers.some((id) => !isSameAssetCall(id, notional.assetIdx)) ||
    peers.reduce((sum, id) => sum + BigInt(newLegCount(id)), 0n) !== before.legCount
  )
    return undefined
  const [priorSizes, currentSizes] = await Promise.all([
    getCurrentPositionSizes({
      client,
      poolAddress,
      account,
      positionIdList: peers,
      blockNumber: fundingBlock,
    }),
    getCurrentPositionSizes({
      client,
      poolAddress,
      account,
      positionIdList: peers,
      blockNumber: receipt.blockNumber,
    }),
  ])
  if (
    priorSizes.length !== peers.length ||
    currentSizes.length !== peers.length ||
    priorSizes.some((size, index) => size <= 0n || size !== currentSizes[index])
  )
    return undefined
  const exclusions = {
    excluded0: notional.assetIdx === 0n ? funding - notional.amount : 0n,
    excluded1: notional.assetIdx === 1n ? funding - notional.amount : 0n,
  }
  const idleShares = await verifyIdleShares({
    client,
    trackers,
    ...exclusions,
    blockNumber: fundingBlock,
    available: notional.assetIdx === 0n ? [fundingShares, 0n] : [0n, fundingShares],
  })
  if (!idleShares) return undefined
  return {
    ...base,
    ...exclusions,
    idleShares,
    fundingTransactions: [...new Set([mintHash, fundingHash])],
    reservedShares: { token0: fundingBefore.token0.shares, token1: fundingBefore.token1.shares },
  }
}

async function verifyIdleShares({
  client,
  trackers,
  excluded0,
  excluded1,
  blockNumber,
  available,
}: {
  client: PublicClient
  trackers: readonly [Address, Address]
  excluded0: bigint
  excluded1: bigint
  blockNumber: bigint
  available: readonly bigint[]
}) {
  if (excluded0 === 0n && excluded1 === 0n) return { token0: 0n, token1: 0n }
  const assets = [excluded0, excluded1]
  const shares = await client.multicall({
    contracts: trackers.map((address, index) => ({
      address,
      abi: collateralTrackerV2Abi,
      functionName: 'previewWithdraw' as const,
      args: [assets[index] ?? 0n] as const,
    })),
    blockNumber,
    allowFailure: false,
  })
  if (
    shares.length !== 2 ||
    shares.some(
      (value, index) =>
        value < 0n ||
        value > (available[index] ?? 0n) ||
        ((assets[index] ?? 0n) > 0n ? value === 0n : value !== 0n),
    )
  )
    return undefined
  const [token0, token1] = shares
  return token0 === undefined || token1 === undefined ? undefined : { token0, token1 }
}

const newLegCount = (tokenId: bigint) => decodeTokenId(tokenId).legs.length
const isSameAssetCall = (id: bigint, asset: bigint) => {
  try {
    return (
      getCoveredCallNotional(id, 1n).assetIdx === asset &&
      decodeTokenId(id).legs.every((leg) => leg.asset === asset)
    )
  } catch {
    return false
  }
}

/** Resolve verified outside collateral at one block, withholding unattributed later flows. */
export async function getCoveredCallCapitalExclusion({
  client,
  poolAddress,
  account,
  capital,
  blockNumber,
  closingHash,
}: {
  client: PublicClient
  poolAddress: Address
  account: Address
  capital: OpeningCapital
  blockNumber: bigint
  closingHash?: Hash
}): Promise<Pick<OpeningCapital, 'excluded0' | 'excluded1'> | undefined> {
  if (
    capital.excluded0 < 0n ||
    capital.excluded1 < 0n ||
    blockNumber < capital.blockNumber ||
    (await coveredCallCapitalChanged({
      client,
      poolAddress,
      account,
      trackers: capital.trackers,
      fromBlock: capital.blockNumber + 1n,
      toBlock: blockNumber,
      ignoredTransactions: closingHash ? [closingHash] : [],
      tokenId: capital.tokenId,
      verifyOpening:
        capital.reservedShares ||
        capital.tokenId === undefined ||
        capital.excluded0 !== 0n ||
        capital.excluded1 !== 0n
          ? undefined
          : async (mint) => {
              if (!isSameAssetCall(mint.tokenId, capital.assetIdx)) return undefined
              const peer = await getCoveredCallOpeningCapital({
                client,
                poolAddress,
                account,
                ...mint,
              })
              if (!peer?.reservedShares || !peer.fundingTransactions || !peer.idleShares)
                return undefined
              if (peer.idleShares.token0 !== 0n || peer.idleShares.token1 !== 0n) return undefined
              return peer.fundingTransactions
            },
    }))
  )
    return undefined
  if (
    (capital.excluded0 > 0n && (capital.idleShares?.token0 ?? 0n) <= 0n) ||
    (capital.excluded1 > 0n && (capital.idleShares?.token1 ?? 0n) <= 0n)
  )
    return undefined
  const shares0 = (capital.reservedShares?.token0 ?? 0n) + (capital.idleShares?.token0 ?? 0n)
  const shares1 = (capital.reservedShares?.token1 ?? 0n) + (capital.idleShares?.token1 ?? 0n)
  if (shares0 < 0n || shares1 < 0n) return undefined
  if (shares0 === 0n && shares1 === 0n) return { excluded0: 0n, excluded1: 0n }
  const values = await client.multicall({
    contracts: capital.trackers.map((address, index) => ({
      address,
      abi: collateralTrackerV2Abi,
      functionName: 'convertToAssets' as const,
      args: [index === 0 ? shares0 : shares1] as const,
    })),
    blockNumber,
    allowFailure: false,
  })
  const [excluded0, excluded1] = values
  return excluded0 === undefined || excluded1 === undefined || excluded0 < 0n || excluded1 < 0n
    ? undefined
    : { excluded0, excluded1 }
}
