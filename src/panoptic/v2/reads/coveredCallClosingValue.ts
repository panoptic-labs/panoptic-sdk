import {
  type Address,
  type Hash,
  type PublicClient,
  erc20Abi,
  parseEventLogs,
  zeroAddress,
} from 'viem'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { getCoveredCallSweepAmount } from '../simulations/coveredCallClosePlan'
import { recoverSnapshotFromTx } from '../sync/snapshotRecovery'
import { isEarnCoveredCallTokenId, isUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import { getCoveredCallPositionProceeds } from '../tokenId/coveredCallReturn'
import { decodeTokenId } from '../tokenId/decode'
import { getAccountCollateral } from './account'
import { getCoveredCallCapitalExclusion, getCoveredCallOpeningCapital } from './coveredCallCapital'
import { getCoveredCallSettlement } from './coveredCallSettlement'
import { getPoolMetadata } from './pool'
import { getCurrentPositionSizes } from './positionSizes'

const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

/** Historical close proceeds, allocating shared asset collateral among same-asset covered calls. */
export async function getCoveredCallClosingValue({
  client,
  poolAddress,
  account,
  tokenId,
  closingHash,
  mintHash,
}: {
  client: PublicClient
  poolAddress: Address
  account: Address
  tokenId: bigint
  closingHash: Hash
  mintHash: Hash
}) {
  if (!isEarnCoveredCallTokenId(tokenId) && !isUpfrontCoveredCallTokenId(tokenId)) return undefined
  const receipt = await client.getTransactionReceipt({ hash: closingHash })
  if (receipt.status !== 'success' || receipt.blockNumber === 0n) return undefined
  const burns = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: 'OptionBurnt',
    logs: receipt.logs,
  })
  const burn = burns.find(
    (log) =>
      same(log.address, poolAddress) &&
      same(log.args.recipient, account) &&
      log.args.tokenId === tokenId,
  )
  if (!burn) return undefined
  const events = parseEventLogs({
    abi: panopticPoolV2Abi,
    eventName: ['OptionMinted', 'OptionBurnt'],
    logs: receipt.logs,
  }).filter((log) => same(log.address, poolAddress) && same(log.args.recipient, account))
  if (
    parseEventLogs({
      abi: panopticPoolV2Abi,
      eventName: 'PremiumSettled',
      logs: receipt.logs,
    }).some(
      (log) =>
        same(log.address, poolAddress) &&
        same(log.args.user, account) &&
        log.args.tokenId !== tokenId &&
        log.args.settledAmounts !== 0n,
    ) ||
    events.some(
      (log) =>
        decodeTokenId(log.args.tokenId).legs.some((leg) => leg.width > 0n) &&
        (log.eventName !== 'OptionBurnt' || log.args.tokenId !== tokenId),
    )
  )
    return undefined
  const metadata = await getPoolMetadata({ client, poolAddress })
  const collateralAddresses = {
    collateralToken0: metadata.collateralToken0Address,
    collateralToken1: metadata.collateralToken1Address,
  }
  const [before, after, sizes, capital] = await Promise.all([
    getAccountCollateral({
      client,
      poolAddress,
      account,
      collateralAddresses,
      blockNumber: receipt.blockNumber - 1n,
    }),
    getAccountCollateral({
      client,
      poolAddress,
      account,
      collateralAddresses,
      blockNumber: receipt.blockNumber,
    }),
    getCurrentPositionSizes({
      client,
      poolAddress,
      account,
      positionIdList: [tokenId],
      blockNumber: receipt.blockNumber - 1n,
    }),
    getCoveredCallOpeningCapital({
      client,
      poolAddress,
      account,
      tokenId,
      mintHash,
      positionSize: burn.args.positionSize,
    }),
  ])
  if (!capital || sizes[0] !== burn.args.positionSize) return undefined
  const callLegCount = BigInt(decodeTokenId(tokenId).legs.length)
  const shared = before.legCount !== callLegCount || capital.reservedShares !== undefined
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
  const trackers = [metadata.collateralToken0Address, metadata.collateralToken1Address] as const
  const balances = [after.token0, after.token1] as const
  const previous = [before.token0, before.token1] as const
  const assets: bigint[] = []
  for (const [index, tracker] of trackers.entries()) {
    const logs = transfers.filter((log) => same(log.address, tracker))
    const delta = logs.reduce(
      (total, log) =>
        total +
        (same(log.args.to, account) ? log.args.value : 0n) -
        (same(log.args.from, account) ? log.args.value : 0n),
      0n,
    )
    const current = balances[index]
    const prior = previous[index]
    if (
      !current ||
      !prior ||
      prior.shares + delta !== current.shares ||
      deposits.some(
        (log) =>
          same(log.address, tracker) && same(log.args.owner, account) && log.args.assets > 0n,
      ) ||
      logs.some(
        (log) =>
          log.args.value > 0n &&
          same(log.args.to, account) &&
          !same(log.args.from, zeroAddress) &&
          !same(log.args.from, account),
      )
    )
      return undefined
    const ownWithdrawals = withdrawals.filter(
      (log) => same(log.address, tracker) && same(log.args.owner, account),
    )
    const withdrawalShares = ownWithdrawals.reduce((sum, log) => sum + log.args.shares, 0n)
    const burnedShares = logs
      .filter((log) => same(log.args.from, account) && same(log.args.to, zeroAddress))
      .reduce((sum, log) => sum + log.args.value, 0n)
    // Account-level burns cannot be assigned to one call in shared collateral.
    if (burnedShares < withdrawalShares || (shared && burnedShares > withdrawalShares))
      return undefined
    const withdrawn = ownWithdrawals.reduce((sum, log) => sum + log.args.assets, 0n)
    assets.push(current.assets + withdrawn)
  }
  const [token0, token1] = assets
  if (token0 === undefined || token1 === undefined) return undefined
  const exclusion = await getCoveredCallCapitalExclusion({
    client,
    poolAddress,
    account,
    capital,
    blockNumber: receipt.blockNumber,
    closingHash,
  })
  if (!exclusion) return undefined
  const settlement = getCoveredCallSettlement({
    receipt,
    metadata,
    poolAddress,
    account,
    burnLogIndex: burn.logIndex,
  })
  if (settlement === null && (exclusion.excluded0 > 0n || exclusion.excluded1 > 0n))
    return undefined
  const proceeds = getCoveredCallPositionProceeds(
    { token0, token1 },
    exclusion,
    settlement ?? undefined,
  )
  if (!proceeds) return undefined
  if (before.legCount === callLegCount && after.legCount === 0n)
    return { ...proceeds, blockNumber: receipt.blockNumber, allocation: 'isolated' as const }
  const snapshot = await recoverSnapshotFromTx({
    client,
    transactionHash: closingHash,
    account,
    pool: poolAddress,
  })
  if (
    !snapshot ||
    snapshot.blockNumber !== receipt.blockNumber ||
    snapshot.positionIds.length === 0
  )
    return undefined
  const remaining = snapshot.positionIds
  if (remaining.includes(tokenId) || new Set(remaining).size !== remaining.length) return undefined
  if (
    remaining.some(
      (id) =>
        !(isEarnCoveredCallTokenId(id) || isUpfrontCoveredCallTokenId(id)) ||
        decodeTokenId(id).legs.some((leg) => leg.asset !== capital.assetIdx),
    )
  )
    return undefined
  const remainingLegCount = remaining.reduce(
    (total, id) => total + BigInt(decodeTokenId(id).legs.length),
    0n,
  )
  if (before.legCount !== remainingLegCount + callLegCount || after.legCount !== remainingLegCount)
    return undefined
  const allSizes = await getCurrentPositionSizes({
    client,
    poolAddress,
    account,
    positionIdList: [tokenId, ...remaining],
    blockNumber: receipt.blockNumber - 1n,
  })
  if (
    allSizes.length !== remaining.length + 1 ||
    allSizes[0] !== burn.args.positionSize ||
    allSizes.some((size) => size <= 0n)
  )
    return undefined
  if (capital.reservedShares)
    return { ...proceeds, blockNumber: receipt.blockNumber, allocation: 'funded' as const }
  if (settlement !== undefined) return undefined
  const prior = getCoveredCallPositionProceeds(
    { token0: before.token0.assets, token1: before.token1.assets },
    exclusion,
  )
  if (!prior) return undefined
  const burnFlow = {
    balanceBefore0: prior.token0,
    balanceBefore1: prior.token1,
    balanceAfter0: proceeds.token0,
    balanceAfter1: proceeds.token1,
    delta0: proceeds.token0 - prior.token0,
    delta1: proceeds.token1 - prior.token1,
    tickBefore: null,
    tickAfter: null,
  }
  const others = remaining.map((id, index) => ({
    tokenId: id,
    positionSize: allSizes[index + 1] ?? 0n,
  }))
  const sweep = (sweepIdx: 0n | 1n) =>
    getCoveredCallSweepAmount({
      burnFlow,
      sweepIdx,
      assetIdx: capital.assetIdx,
      positionSize: burn.args.positionSize,
      others,
    })
  return {
    token0: sweep(0n),
    token1: sweep(1n),
    blockNumber: receipt.blockNumber,
    allocation: 'size' as const,
  }
}
