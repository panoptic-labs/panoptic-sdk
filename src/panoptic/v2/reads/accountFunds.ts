/**
 * Funds an account could put toward a new position on one Panoptic pool.
 *
 * @module v2/reads/accountFunds
 */

import { type Address, type PublicClient, erc20Abi, isAddressEqual, zeroAddress } from 'viem'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { PanopticError } from '../errors'
import { tickToSqrtPriceX96 } from '../formatters/tick'
import { getOpenPositionIds } from '../sync/getTrackedPositionIds'
import type { BlockMeta } from '../types'
import { convert0to1, convert1to0 } from '../utils/priceConvert'
import { getAccountBuyingPower } from './buyingPower'

export interface GetAccountFundsParams {
  client: PublicClient
  chainId: bigint
  poolAddress: Address
  account: Address
  /**
   * The chain's wrapped native token. When a pool token is this address, the
   * account's native balance also counts, since it can be wrapped before depositing.
   */
  wrappedNative?: Address
  /** Lower bound for recovering the account's open positions from events. */
  fromBlock?: bigint
  blockNumber?: bigint
}

export interface AccountFunds {
  /** Collateral net of owed interest plus wallet balances, all in token0 units. */
  funds0: bigint
  /** The same total in token1 units. */
  funds1: bigint
  /** Maintenance requirement of the account's open positions plus unpayable interest, in token0 units. */
  required0: bigint
  /** The same requirement in token1 units. */
  required1: bigint
  currentTick: bigint
  _meta: BlockMeta
}

/**
 * Sum the account's collateral on this pool (net of owed interest) and the pool
 * tokens in its wallet, and the requirement of the positions it already holds,
 * all cross-converted to each token at the current tick of one block.
 */
export async function getAccountFunds(params: GetAccountFundsParams): Promise<AccountFunds> {
  const { client, chainId, poolAddress, account, wrappedNative } = params
  const blockNumber = params.blockNumber ?? (await client.getBlockNumber())
  const pool = { address: poolAddress, abi: panopticPoolV2Abi, blockNumber } as const
  const [collateralToken0, collateralToken1, currentTick, legCount] = await Promise.all([
    client.readContract({ ...pool, functionName: 'collateralToken0' }),
    client.readContract({ ...pool, functionName: 'collateralToken1' }),
    client.readContract({ ...pool, functionName: 'getCurrentTick' }),
    client.readContract({ ...pool, functionName: 'numberOfLegs', args: [account] }),
  ])

  const positionIds =
    legCount === 0n
      ? []
      : await getOpenPositionIds({
          client,
          chainId,
          poolAddress,
          account,
          fromBlock: params.fromBlock,
          toBlock: blockNumber,
        })
  if (positionIds === null) {
    throw new PanopticError(`Could not recover the open positions of ${account}`)
  }

  const assetOf = (address: Address) =>
    client.readContract({
      address,
      abi: collateralTrackerV2Abi,
      functionName: 'asset',
      blockNumber,
    })
  const [collateral, token0, token1] = await Promise.all([
    getAccountBuyingPower({
      client,
      poolAddress,
      account,
      tokenIds: positionIds,
      collateralAddresses: { collateralToken0, collateralToken1 },
      blockNumber,
    }),
    assetOf(collateralToken0),
    assetOf(collateralToken1),
  ])

  const walletBalance = async (token: Address): Promise<bigint> => {
    const isNative = isAddressEqual(token, zeroAddress)
    const erc20 = isNative
      ? 0n
      : await client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [account],
          blockNumber,
        })
    const countsNative = isNative || (wrappedNative && isAddressEqual(token, wrappedNative))
    return countsNative
      ? erc20 + (await client.getBalance({ address: account, blockNumber }))
      : erc20
  }
  const [wallet0, wallet1] = await Promise.all([walletBalance(token0), walletBalance(token1)])

  const sqrtPriceX96 = tickToSqrtPriceX96(BigInt(currentTick))
  return {
    funds0: collateral.collateralBalance0 + wallet0 + convert1to0(wallet1, sqrtPriceX96),
    funds1: collateral.collateralBalance1 + wallet1 + convert0to1(wallet0, sqrtPriceX96),
    required0: collateral.requiredCollateral0,
    required1: collateral.requiredCollateral1,
    currentTick: BigInt(currentTick),
    _meta: collateral._meta,
  }
}
