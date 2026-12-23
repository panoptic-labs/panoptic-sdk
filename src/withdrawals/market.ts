import {
  type Address,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionResult,
  encodeFunctionData,
  erc4626Abi,
  ExecutionRevertedError,
  getAbiItem,
  isAddressEqual,
} from 'viem'

import { PanopticPoolV1_1Abi } from '../abis/PanopticPoolV1_1'
import { collateralTrackerV2Abi as abi, panopticPoolV2Abi } from '../generated'
import { getOpenPositionIds } from '../panoptic/v2/sync/getTrackedPositionIds'
import { countLegs } from '../panoptic/v2/tokenId/encoding'

export type WithdrawalToken = { tracker: Address; symbol: string; decimals: number }
export type WithdrawalMarket = {
  chainId: number
  pool: Address
  tokens: WithdrawalToken[]
  version: string
  legacy: boolean
  fromBlock: bigint
}

export type WithdrawalContext = { client: PublicClient; account: Address; blockNumber: bigint }
type MarketContext = WithdrawalContext & { market: WithdrawalMarket }

async function positions({ client, market, account, blockNumber }: MarketContext) {
  const { pool, legacy, chainId, fromBlock } = market
  const poolRead = { address: pool, abi: panopticPoolV2Abi, blockNumber }
  const [t0, t1, legs] = await Promise.all([
    client.readContract({ ...poolRead, functionName: 'collateralToken0' }),
    client.readContract({ ...poolRead, functionName: 'collateralToken1' }),
    client
      .readContract({ ...poolRead, functionName: 'numberOfLegs', args: [account] })
      .catch((error: unknown) => {
        if (
          legacy &&
          error instanceof BaseError &&
          error.walk((e) => e instanceof Error && e.name === 'ContractFunctionZeroDataError')
        )
          return 0n
        throw error
      }),
  ])
  if (
    !isAddressEqual(t0, market.tokens[0].tracker) ||
    !isAddressEqual(t1, market.tokens[1].tracker)
  )
    throw new Error('Unexpected collateral tracker')
  if (!legs) return []
  if (!legacy) {
    const ids = await getOpenPositionIds({
      client,
      chainId: BigInt(chainId),
      poolAddress: pool,
      account,
      fromBlock,
      toBlock: blockNumber,
    })
    if (!ids?.length) throw new Error('Positions unavailable')
    return ids
  }
  const logs = await client.getContractEvents({
    address: pool,
    abi: PanopticPoolV1_1Abi,
    eventName: 'OptionMinted',
    args: { recipient: account },
    fromBlock,
    toBlock: blockNumber,
    strict: true,
  })
  const candidates = [...new Set(logs.map((log) => log.args.tokenId))]
  const balances = await client.multicall({
    contracts: candidates.map(
      (id) =>
        ({
          address: pool,
          abi: PanopticPoolV1_1Abi,
          functionName: 'positionData',
          args: [account, id],
        }) as const,
    ),
    blockNumber,
    allowFailure: false,
  })
  const ids = candidates.filter((_, i) => balances[i][6] > 0n)
  if (ids.reduce((n, id) => n + countLegs(id), 0n) !== legs)
    throw new Error('Incomplete position history')
  return ids
}

const withdrawalAbi = [
  ...abi,
  getAbiItem({ abi: panopticPoolV2Abi, name: 'AccountInsolvent' }),
  getAbiItem({ abi: PanopticPoolV1_1Abi, name: 'AccountInsolvent' }),
] as const

export function marketWithdrawalContract(
  tracker: Address,
  account: Address,
  amount: bigint,
  ids: bigint[],
) {
  if (amount <= 0n) throw new Error('Nothing to withdraw')
  const base = { address: tracker, abi: withdrawalAbi, functionName: 'withdraw' } as const
  return ids.length
    ? ({ ...base, args: [amount, account, account, ids, false] } as const)
    : ({ ...base, args: [amount, account, account] } as const)
}

async function readLimits(
  { client, account, blockNumber, market }: MarketContext,
  address: Address,
) {
  if (market.legacy) {
    const read = { address, abi: erc4626Abi, blockNumber }
    const [shares, available] = await Promise.all([
      client.readContract({ ...read, functionName: 'balanceOf', args: [account] }),
      client.readContract({ ...read, functionName: 'maxWithdraw', args: [account] }),
    ])
    const assets = await client.readContract({
      ...read,
      functionName: 'convertToAssets',
      args: [shares],
    })
    return { shares, available, assets, free: assets }
  }
  // Accrue interest and read the resulting limits in one eth_call from the owner.
  const { result } = await client.simulateContract({
    address,
    abi,
    functionName: 'multicall',
    account,
    blockNumber,
    args: [
      [
        encodeFunctionData({ abi, functionName: 'balanceOf', args: [account] }),
        encodeFunctionData({ abi, functionName: 'accrueInterest' }),
        encodeFunctionData({ abi, functionName: 'balanceOf', args: [account] }),
        encodeFunctionData({ abi, functionName: 'maxWithdraw', args: [account] }),
        encodeFunctionData({ abi, functionName: 'getPoolData' }),
        encodeFunctionData({ abi, functionName: 'totalAssets' }),
        encodeFunctionData({ abi, functionName: 'totalSupply' }),
      ],
    ],
  })
  const shares = decodeFunctionResult({ abi, functionName: 'balanceOf', data: result[0] })
  const accruedShares = decodeFunctionResult({ abi, functionName: 'balanceOf', data: result[2] })
  const available = decodeFunctionResult({ abi, functionName: 'maxWithdraw', data: result[3] })
  const [deposited, , credits] = decodeFunctionResult({
    abi,
    functionName: 'getPoolData',
    data: result[4],
  })
  const total = decodeFunctionResult({ abi, functionName: 'totalAssets', data: result[5] })
  const supply = decodeFunctionResult({ abi, functionName: 'totalSupply', data: result[6] })
  return {
    shares,
    available,
    assets: (accruedShares * total) / supply,
    free: deposited - 1n - (credits * total) / supply,
  }
}

export function withdrawalLimit(
  token: WithdrawalToken,
  hasPositions: boolean,
  { shares, available, assets, free }: Awaited<ReturnType<typeof readLimits>>,
) {
  if (!shares) return 'empty'
  if (!assets) return 'rounding'
  if (free <= 0n) {
    const stable = token.decimals === 6 && ['USDG', 'USDC', 'USDT'].includes(token.symbol)
    const eth = token.decimals === 18 && ['ETH', 'WETH'].includes(token.symbol)
    const dust = stable ? 20_000n : eth ? 5_000_000_000_000n : 0n
    return !hasPositions && !available && assets <= dust ? 'dust' : 'liquidity'
  }
  const limit = hasPositions ? (assets < free ? assets : free) : available
  return limit > 0n ? limit : 'unknown'
}

type Probe = (amount: bigint) => Promise<string>
export async function findWithdrawalMaximum(limit: bigint, probe: Probe) {
  if (limit <= 0n) return 'empty'
  const first = await probe(limit)
  if (first === 'ok') return limit
  const floor = limit === 1n ? first : await probe(1n)
  if (floor === 'AccountInsolvent') return 'collateral'
  if (floor !== 'ok') return 'unknown'
  let low = 1n,
    high = limit
  while (high - low > 1n) {
    const mid = (low + high) / 2n
    const status = await probe(mid)
    if (status === 'ok') low = mid
    else if (status === 'AccountInsolvent' || status === 'ExceedsMaximumRedemption') high = mid
    else return 'unknown'
  }
  return low
}

type WithdrawalLimit =
  | bigint
  | 'empty'
  | 'dust'
  | 'rounding'
  | 'liquidity'
  | 'collateral'
  | 'unknown'

export async function quoteMarketWithdrawal(
  context: MarketContext,
): Promise<{ ids: bigint[]; amounts: WithdrawalLimit[] }> {
  const { account, client, blockNumber, market } = context
  const ids = await positions(context)
  const amounts = await Promise.all(
    market.tokens.map(async (token): Promise<WithdrawalLimit> => {
      try {
        const balance = await readLimits(context, token.tracker)
        const limit = withdrawalLimit(token, ids.length > 0, balance)
        if (typeof limit !== 'bigint') return limit
        return await findWithdrawalMaximum(limit, async (amount) => {
          try {
            const { args, ...contract } = marketWithdrawalContract(
              token.tracker,
              account,
              amount,
              ids,
            )
            const { result } =
              args.length === 5
                ? await client.simulateContract({ ...contract, args, account, blockNumber })
                : await client.simulateContract({ ...contract, args, account, blockNumber })
            return result > 0n ? 'ok' : 'zero'
          } catch (error) {
            if (error instanceof BaseError) {
              const revert = error.walk(
                (e) =>
                  e instanceof ContractFunctionRevertedError || e instanceof ExecutionRevertedError,
              )
              if (revert instanceof ContractFunctionRevertedError)
                return revert.data?.errorName ?? 'reverted'
              if (revert instanceof ExecutionRevertedError) return 'reverted'
            }
            throw error
          }
        })
      } catch {
        return 'unknown' as const
      }
    }),
  )
  return { ids, amounts }
}
