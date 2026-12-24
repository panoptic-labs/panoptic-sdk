import { type Address, erc20Abi } from 'viem'

import { HypoVaultAbi as abi } from '../abis/HypoVault'
import { buildExecuteWithdrawalCalldatas } from '../hypoVault/executeWithdrawal/executeWithdrawal'
import { calculateClaimableAssetsFromQueuedWithdrawals } from '../hypoVault/executeWithdrawal/utils'
import {
  buildExecuteDepositCalldatas,
  buildRequestWithdrawalCalldatas,
  encodeRequestWithdrawalFunctionData,
} from '../hypoVault/requestWithdrawal/requestWithdrawal'
import { calculateAssetsFromShares } from '../hypoVault/requestWithdrawal/utils'
import { isTrustedVaultSharePriceStatus } from '../hypoVault/sharePrice/errors'
import { statusForVaultSharePriceSnapshot } from '../hypoVault/sharePrice/processor'
import { fetchVaultSharePriceSnapshot } from '../hypoVault/sharePrice/snapshot'
import { resolveVaultPoolInfosAtBlock } from '../hypoVault/utils/vaultManagerInput'
import { getOpenPositionIds } from '../panoptic/v2/sync/getTrackedPositionIds'
import type { WithdrawalContext } from './market'

type VaultContext = WithdrawalContext & { address: Address; chainId: number }
type VaultAction = { action: 'claim' | 'request'; epochs: bigint[]; shares: bigint }

export function vaultWithdrawalContract(address: Address, user: Address, plan: VaultAction) {
  const epochsToExecute = plan.epochs
  const calls =
    plan.action === 'claim'
      ? buildExecuteWithdrawalCalldatas({ user, epochsToExecute })
      : [
          ...buildExecuteDepositCalldatas({ user, epochsToExecute }),
          encodeRequestWithdrawalFunctionData({ shares: plan.shares }),
        ]
  if (!calls.length || (plan.action === 'request' && plan.shares <= 0n))
    throw new Error('No withdrawal available')
  return { address, abi, functionName: 'multicall', args: [calls] } as const
}

async function currentPrice(
  { client, address, blockNumber, chainId }: VaultContext,
  accountant: Address,
  underlyingToken: { id: Address; symbol: string; decimals: string },
) {
  const pools = await resolveVaultPoolInfosAtBlock({
    viemClient: client,
    chainId,
    vaultAddress: address,
    blockNumber,
  })
  const positionsByPool = await Promise.all(
    pools.map(async ({ pool, positionScanFromBlock }) => ({
      poolAddress: pool,
      tokenIds:
        (await getOpenPositionIds({
          client,
          poolAddress: pool,
          account: address,
          chainId: BigInt(chainId),
          fromBlock: positionScanFromBlock,
          toBlock: blockNumber,
        })) ?? [],
    })),
  )
  const snapshot = await fetchVaultSharePriceSnapshot({
    vault: { id: address, accountant, underlyingToken, createdAt: '0' },
    chainId,
    client,
    blockNumber,
    windowLabel: 'now',
    positionsByPool,
    readContractFn: (rpc, params) => rpc.readContract(params),
  })
  const status = statusForVaultSharePriceSnapshot(snapshot)
  if (!isTrustedVaultSharePriceStatus(status)) return null
  return {
    status,
    numerator: snapshot.nav + 1n - snapshot.assetsDeposited - snapshot.reservedWithdrawalAssets,
    denominator: snapshot.shares,
  }
}

export async function quoteVaultWithdrawal(context: VaultContext): Promise<{
  symbol: string
  decimals: number
  shareDecimals: number
  available: bigint
  estimated: bigint | null
  estimateUsesOracleFallback: boolean
  pending: bigint
  pendingEstimate: bigint | null
  pendingDeposit: bigint
  ready: bigint
  fee: bigint
  redeposit: boolean
  plan: VaultAction | null
}> {
  const { client, account: user, address, blockNumber } = context
  const base = { address, abi } as const
  const [
    walletShares,
    currentDepositEpoch,
    currentWithdrawalEpoch,
    token,
    accountant,
    shareDecimals,
    feeBps,
  ] = await client.multicall({
    blockNumber,
    allowFailure: false,
    contracts: [
      { ...base, functionName: 'balanceOf', args: [user] },
      { ...base, functionName: 'depositEpoch' },
      { ...base, functionName: 'withdrawalEpoch' },
      { ...base, functionName: 'underlyingToken' },
      { ...base, functionName: 'accountant' },
      { ...base, functionName: 'decimals' },
      { ...base, functionName: 'performanceFeeBps' },
    ],
  })
  const epochs = (n: bigint) => Array.from({ length: Number(n) + 1 }, (_, i) => BigInt(i))
  const depositEpochs = epochs(currentDepositEpoch)
  const withdrawalEpochs = epochs(currentWithdrawalEpoch)
  const [[symbol, decimals], deposits, withdrawals] = await Promise.all([
    client.multicall({
      blockNumber,
      allowFailure: false,
      contracts: [
        { address: token, abi: erc20Abi, functionName: 'symbol' },
        { address: token, abi: erc20Abi, functionName: 'decimals' },
      ],
    }),
    client.multicall({
      blockNumber,
      allowFailure: false,
      contracts: depositEpochs.map(
        (epoch) => ({ ...base, functionName: 'queuedDeposit', args: [user, epoch] }) as const,
      ),
    }),
    client.multicall({
      blockNumber,
      allowFailure: false,
      contracts: withdrawalEpochs.map(
        (epoch) => ({ ...base, functionName: 'queuedWithdrawal', args: [user, epoch] }) as const,
      ),
    }),
  ])
  const queuedDeposits = deposits.flatMap((amount, i) =>
    amount > 0n ? [{ epoch: depositEpochs[i], amount }] : [],
  )
  const queuedWithdrawals = withdrawals.flatMap(([amount, basis, redeposit], i) =>
    amount > 0n ? [{ epoch: withdrawalEpochs[i], amount, basis, redeposit }] : [],
  )
  const [depositStates, withdrawalStates] = await Promise.all([
    queuedDeposits.length
      ? client.multicall({
          blockNumber,
          allowFailure: false,
          contracts: depositEpochs.map(
            (epoch) => ({ ...base, functionName: 'depositEpochState', args: [epoch] }) as const,
          ),
        })
      : [],
    queuedWithdrawals.length
      ? client.multicall({
          blockNumber,
          allowFailure: false,
          contracts: queuedWithdrawals.map(
            ({ epoch }) =>
              ({ ...base, functionName: 'withdrawalEpochState', args: [epoch] }) as const,
          ),
        })
      : [],
  ])
  const depositEpochStates = depositStates.map(
    ([assetsDeposited, sharesReceived, assetsFulfilled], i) => ({
      epoch: depositEpochs[i],
      assetsDeposited,
      sharesReceived,
      assetsFulfilled,
    }),
  )
  const withdrawalEpochStates = withdrawalStates.map(
    ([sharesWithdrawn, assetsReceived, sharesFulfilled], i) => ({
      epoch: queuedWithdrawals[i].epoch,
      sharesWithdrawn,
      assetsReceived,
      sharesFulfilled,
    }),
  )
  const request = buildRequestWithdrawalCalldatas({
    user,
    walletShares,
    queuedDeposits,
    depositEpochStates,
    currentDepositEpoch,
    requestAllAvailableShares: true,
    desiredAssets: 0n,
    sharePrice: { numerator: 0n, denominator: 1n },
  })
  const available = request.sharesToRequest
  const pendingDeposit =
    queuedDeposits.reduce((sum, q) => sum + q.amount, 0n) -
    request.claimableDepositShares.byEpoch.reduce((sum, e) => sum + e.userAssetsDeposited, 0n)
  const claims = calculateClaimableAssetsFromQueuedWithdrawals({
    queuedWithdrawals,
    withdrawalEpochStates,
    currentWithdrawalEpoch,
  })
  let pending = queuedWithdrawals.reduce((sum, q) => sum + q.amount, 0n)
  let ready = 0n,
    fee = 0n
  const redeem: bigint[] = []
  for (const claim of claims.byEpoch) {
    const item = queuedWithdrawals.find((q) => q.epoch === claim.epoch)
    const state = withdrawalEpochStates.find((s) => s.epoch === claim.epoch)
    if (!item || item.redeposit || !state) continue
    const basis = (item.basis * state.sharesFulfilled) / state.sharesWithdrawn
    if (claim.assetsToReceive > basis)
      fee += ((claim.assetsToReceive - basis) * BigInt(feeBps)) / 10000n
    ready += claim.assetsToReceive
    pending -= claim.userSharesFulfilled
    redeem.push(claim.epoch)
  }
  ready -= fee
  const price =
    available || pending
      ? await currentPrice(context, accountant, {
          id: token,
          symbol,
          decimals: String(decimals),
        }).catch(() => null)
      : null
  const estimate = (shares: bigint) =>
    price && shares > 0n ? calculateAssetsFromShares({ shares, sharePrice: price }) : null
  const estimated = estimate(available)
  const plan: VaultAction | null =
    ready > 0n
      ? { action: 'claim', epochs: redeem, shares: 0n }
      : available > 0n && (estimated === null || estimated > 0n)
        ? { action: 'request', epochs: request.selectedExecuteDepositEpochs, shares: available }
        : null
  return {
    symbol,
    decimals,
    shareDecimals,
    available,
    estimated,
    estimateUsesOracleFallback: price?.status === 'stale_oracle_override',
    pending,
    pendingEstimate: estimate(pending),
    pendingDeposit,
    ready,
    fee,
    redeposit: queuedWithdrawals.some((q) => q.redeposit),
    plan,
  }
}
