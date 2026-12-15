import { type Address, type PublicClient, decodeFunctionResult, encodeFunctionData } from 'viem'
import { simulateCalls } from 'viem/actions'

import { panopticPoolV2Abi } from '../../../generated'
import { panopticQueryAbi } from '../abis/panopticQuery'
import { getBlockMeta } from '../clients'
import type { LiquidationPrices } from '../types'
import { NO_LOWER_LIQUIDATION_TICK, NO_UPPER_LIQUIDATION_TICK } from '../utils/constants'

export interface GetPostDispatchLiquidationPricesParams {
  client: PublicClient
  poolAddress: Address
  queryAddress: Address
  account: Address
  /** Position IDs passed to dispatch (being minted, burned, or rolled). */
  positionIdList: bigint[]
  /** Final position ID list held by the account after dispatch. */
  finalPositionIdList: bigint[]
  /** Position sizes aligned with positionIdList (0n for burn). */
  positionSizes: bigint[]
  /** Tick limits [low, high, spread] (or [high, low, spread] for swapAtMint) aligned with positionIdList. */
  tickLimits: readonly (readonly [number, number, number])[]
  usePremiaAsCollateral?: boolean
  builderCode?: bigint
  blockNumber?: bigint
}

/**
 * Simulate a PanopticPool.dispatch followed by PanopticQuery.getLiquidationPrices
 * in the same block to preview the account's post-trade liquidation boundaries.
 */
export async function getPostDispatchLiquidationPrices({
  client,
  poolAddress,
  queryAddress,
  account,
  positionIdList,
  finalPositionIdList,
  positionSizes,
  tickLimits,
  usePremiaAsCollateral = false,
  builderCode = 0n,
  blockNumber,
}: GetPostDispatchLiquidationPricesParams): Promise<LiquidationPrices> {
  const _meta = await getBlockMeta({ client, blockNumber })

  if (finalPositionIdList.length === 0) {
    return {
      lowerTick: null,
      upperTick: null,
      hasLiquidationBoundary: false,
      isLiquidatable: false,
      _meta,
    }
  }

  const simulation = await simulateCalls(client, {
    account,
    blockNumber: _meta.blockNumber,
    validation: false,
    calls: [
      {
        to: poolAddress,
        data: encodeFunctionData({
          abi: panopticPoolV2Abi,
          functionName: 'dispatch',
          args: [
            positionIdList,
            finalPositionIdList,
            positionSizes,
            tickLimits,
            usePremiaAsCollateral,
            builderCode,
          ],
        }),
      },
      {
        to: queryAddress,
        data: encodeFunctionData({
          abi: panopticQueryAbi,
          functionName: 'getLiquidationPrices',
          args: [poolAddress, account, finalPositionIdList],
        }),
      },
    ],
  })

  if (simulation.results.length !== 2) {
    throw new Error('Incomplete liquidation price preview')
  }
  for (const result of simulation.results) {
    if (result.status === 'failure') throw result.error
  }

  const queryResult = simulation.results[1]
  if (!queryResult || queryResult.status !== 'success') {
    throw new Error('Liquidation price preview unavailable')
  }

  const [rawDown, rawUp] = decodeFunctionResult({
    abi: panopticQueryAbi,
    functionName: 'getLiquidationPrices',
    data: queryResult.data,
  })

  const liqPriceDown = BigInt(rawDown)
  const liqPriceUp = BigInt(rawUp)
  const lowerTick = liqPriceDown === NO_LOWER_LIQUIDATION_TICK ? null : liqPriceDown
  const upperTick = liqPriceUp === NO_UPPER_LIQUIDATION_TICK ? null : liqPriceUp
  const hasLiquidationBoundary = lowerTick !== null || upperTick !== null

  return {
    lowerTick,
    upperTick,
    hasLiquidationBoundary,
    isLiquidatable: hasLiquidationBoundary,
    _meta,
  }
}
