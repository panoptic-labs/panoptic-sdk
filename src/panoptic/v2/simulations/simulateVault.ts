/**
 * Vault simulation functions for the Panoptic v2 SDK.
 * @module v2/simulations/simulateVault
 */

import type { Address, PublicClient } from 'viem'

import { collateralTrackerV2Abi } from '../../../generated'
import { getBlockMeta } from '../clients'
import { PanopticError } from '../errors'
import type { DepositSimulation, SimulationResult, WithdrawSimulation } from '../types'

/**
 * Parameters for simulating deposit.
 */
export interface SimulateDepositParams {
  /** Public client */
  client: PublicClient
  /** CollateralTracker address */
  collateralTrackerAddress: Address
  /** Account address */
  account: Address
  /** Assets to deposit */
  assets: bigint
  /** Whether the collateral tracker wraps native ETH (requires sending msg.value) */
  isNativeETH?: boolean
  /** Skip gas estimation to project collateral without requiring ERC20 allowance. */
  estimateGas?: boolean
  /** Optional block number for simulation */
  blockNumber?: bigint
}

/**
 * Simulate a deposit operation.
 *
 * @param params - Simulation parameters
 * @returns Simulation result with deposit data or error
 */
export async function simulateDeposit(
  params: SimulateDepositParams,
): Promise<SimulationResult<DepositSimulation>> {
  const {
    client,
    collateralTrackerAddress,
    account,
    assets,
    isNativeETH,
    blockNumber,
    estimateGas = true,
  } = params

  const targetBlockNumber = blockNumber ?? (await client.getBlockNumber())
  const metaPromise = getBlockMeta({ client, blockNumber: targetBlockNumber })

  try {
    const [[currentShares, currentAssets, previewedShares], gasEstimate, _meta] = await Promise.all(
      [
        client.multicall({
          contracts: [
            {
              address: collateralTrackerAddress,
              abi: collateralTrackerV2Abi,
              functionName: 'balanceOf',
              args: [account],
            },
            {
              address: collateralTrackerAddress,
              abi: collateralTrackerV2Abi,
              functionName: 'assetsOf',
              args: [account],
            },
            {
              address: collateralTrackerAddress,
              abi: collateralTrackerV2Abi,
              functionName: 'previewDeposit',
              args: [assets],
            },
          ],
          blockNumber: targetBlockNumber,
          allowFailure: false,
        }),
        estimateGas
          ? client.estimateContractGas({
              address: collateralTrackerAddress,
              abi: collateralTrackerV2Abi,
              functionName: 'deposit',
              args: [assets, account],
              account,
              ...(isNativeETH && { value: assets }),
              blockNumber: targetBlockNumber,
            })
          : Promise.resolve(0n),
        metaPromise,
      ],
    )

    const data: DepositSimulation = {
      sharesMinted: previewedShares,
      postAssets: currentAssets + assets,
      postShares: currentShares + previewedShares,
    }

    return {
      success: true,
      data,
      gasEstimate,
      _meta,
    }
  } catch (error) {
    const _meta = await metaPromise
    return {
      success: false,
      error:
        error instanceof PanopticError
          ? error
          : new PanopticError(
              error instanceof Error ? error.message : 'Simulation failed',
              error instanceof Error ? error : undefined,
            ),
      _meta,
    }
  }
}

/**
 * Parameters for simulating withdrawal.
 */
export interface SimulateWithdrawParams {
  /** Public client */
  client: PublicClient
  /** CollateralTracker address */
  collateralTrackerAddress: Address
  /** Account address */
  account: Address
  /** Assets to withdraw */
  assets: bigint
  /** Open positions to validate with the solvency-checked withdrawal overload. */
  positionIdList?: bigint[]
  /** Whether to use streamia as collateral when validating open positions. */
  usePremiaAsCollateral?: boolean
  /** Optional block number for simulation */
  blockNumber?: bigint
}

/**
 * Simulate a withdrawal operation.
 *
 * @param params - Simulation parameters
 * @returns Simulation result with withdrawal data or error
 */
export async function simulateWithdraw(
  params: SimulateWithdrawParams,
): Promise<SimulationResult<WithdrawSimulation>> {
  const {
    client,
    collateralTrackerAddress,
    account,
    assets,
    positionIdList = [],
    usePremiaAsCollateral = false,
    blockNumber,
  } = params

  const targetBlockNumber = blockNumber ?? (await client.getBlockNumber())
  const metaPromise = getBlockMeta({ client, blockNumber: targetBlockNumber })

  try {
    // Get current state
    const [currentShares, currentAssets, maxWithdrawable, previewedShares] = await client.multicall(
      {
        contracts: [
          {
            address: collateralTrackerAddress,
            abi: collateralTrackerV2Abi,
            functionName: 'balanceOf',
            args: [account],
          },
          {
            address: collateralTrackerAddress,
            abi: collateralTrackerV2Abi,
            functionName: 'assetsOf',
            args: [account],
          },
          {
            address: collateralTrackerAddress,
            abi: collateralTrackerV2Abi,
            functionName: 'maxWithdraw',
            args: [account],
          },
          {
            address: collateralTrackerAddress,
            abi: collateralTrackerV2Abi,
            functionName: 'previewWithdraw',
            args: [assets],
          },
        ],
        blockNumber: targetBlockNumber,
        allowFailure: false,
      },
    )

    // ERC-4626 reports zero with open positions; the solvency-checked overload enforces their limit.
    const availableAssets = positionIdList.length > 0 ? currentAssets : maxWithdrawable
    const canWithdraw = assets <= availableAssets

    const _meta = await metaPromise

    if (!canWithdraw) {
      const data: WithdrawSimulation = {
        sharesBurned: 0n,
        assetsReceived: 0n,
        postAssets: currentAssets,
        postShares: currentShares,
        canWithdraw: false,
        reason: `Requested ${assets}, but max withdrawable is ${availableAssets}`,
      }

      return {
        success: true,
        data,
        gasEstimate: 0n,
        _meta,
      }
    }

    const gasEstimate = await client.estimateContractGas({
      address: collateralTrackerAddress,
      abi: collateralTrackerV2Abi,
      functionName: 'withdraw',
      args:
        positionIdList.length > 0
          ? [assets, account, account, positionIdList, usePremiaAsCollateral]
          : [assets, account, account],
      account,
      blockNumber: targetBlockNumber,
    })

    const data: WithdrawSimulation = {
      sharesBurned: previewedShares,
      assetsReceived: assets,
      postAssets: currentAssets - assets,
      postShares: currentShares - previewedShares,
      canWithdraw: true,
    }

    return {
      success: true,
      data,
      gasEstimate,
      _meta,
    }
  } catch (error) {
    const _meta = await metaPromise
    return {
      success: false,
      error:
        error instanceof PanopticError
          ? error
          : new PanopticError(
              error instanceof Error ? error.message : 'Simulation failed',
              error instanceof Error ? error : undefined,
            ),
      _meta,
    }
  }
}
