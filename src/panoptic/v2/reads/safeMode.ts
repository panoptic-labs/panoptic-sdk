/**
 * Safe mode check functions for the Panoptic v2 SDK.
 *
 * Safe mode is a protective mechanism that activates when pool conditions
 * become dangerous (e.g., extreme price movements or liquidity issues).
 *
 * @module v2/reads/safeMode
 */

import type { Address, PublicClient } from 'viem'

import { panopticPoolV2Abi } from '../../../generated'
import { getBlockMeta } from '../clients/blockMeta'
import type { BlockMeta, SafeModeState as OracleSafeModeState } from '../types'
import { type OracleSafeModeDiagnosis, diagnoseOracleSafeMode } from '../utils/oracleSafeMode'
import { getOracleRiskParameters, getOracleState } from './pool'

/**
 * Safe mode status values.
 */
export const SafeModeStatus = {
  /** Pool is operating normally */
  NORMAL: 0n,
  /** No new leveraged positions allowed */
  NO_LEVERAGE: 1n,
  /** No swaps allowed */
  NO_SWAP: 2n,
  /** Close-only mode */
  CLOSE_ONLY: 3n,
} as const

export type SafeModeStatusValue = (typeof SafeModeStatus)[keyof typeof SafeModeStatus]

/**
 * Safe mode state for bot preflight and operation guards.
 */
export type SafeModeState = OracleSafeModeState

/**
 * Parameters for getSafeMode.
 */
export interface GetSafeModeParams {
  /** viem PublicClient */
  client: PublicClient
  /** PanopticPool address */
  poolAddress: Address
  /** Optional block number for historical queries */
  blockNumber?: bigint
  /** Optional pre-fetched block metadata (skips getBlockMeta RPC call) */
  _meta?: BlockMeta
}

/**
 * Get the current safe mode status of a pool.
 *
 * Safe mode is activated when:
 * - Pool liquidity drops below safe thresholds
 * - Price volatility exceeds safe limits
 * - Administrative pause is triggered
 *
 * @param params - The parameters
 * @returns Safe mode state with block metadata
 */
export async function getSafeMode(params: GetSafeModeParams): Promise<SafeModeState> {
  const { client, poolAddress, blockNumber } = params

  const targetBlockNumber =
    blockNumber ?? params._meta?.blockNumber ?? (await client.getBlockNumber())

  const [safeModeRaw, _meta] = await Promise.all([
    client.readContract({
      address: poolAddress,
      abi: panopticPoolV2Abi,
      functionName: 'isSafeMode',
      blockNumber: targetBlockNumber,
    }),
    params._meta ?? getBlockMeta({ client, blockNumber: targetBlockNumber }),
  ])

  // isSafeMode is additive: 0 = normal, 1 = cash-account collateral,
  // 2 = no swapAtMint, and every value >=3 is close-only.
  const level = BigInt(safeModeRaw)

  if (level >= SafeModeStatus.CLOSE_ONLY) {
    return {
      level,
      mode: 'emergency',
      canMint: false,
      canBurn: true,
      canForceExercise: true,
      canLiquidate: true,
      canSwapAtMint: false,
      reason: 'Pool is in close-only mode',
      _meta,
    }
  }
  if (level >= SafeModeStatus.NO_SWAP) {
    return {
      level,
      mode: 'restricted',
      canMint: true,
      canBurn: true,
      canForceExercise: true,
      canLiquidate: true,
      canSwapAtMint: false,
      reason: 'All positions require 100% collateral; swaps are disabled',
      _meta,
    }
  }
  if (level >= SafeModeStatus.NO_LEVERAGE) {
    return {
      level,
      mode: 'restricted',
      canMint: true,
      canBurn: true,
      canForceExercise: true,
      canLiquidate: true,
      canSwapAtMint: true,
      reason: 'All positions require 100% collateral',
      _meta,
    }
  }
  return {
    level,
    mode: 'normal',
    canMint: true,
    canBurn: true,
    canForceExercise: true,
    canLiquidate: true,
    canSwapAtMint: true,
    _meta,
  }
}

export interface GetSafeModeDiagnosisParams {
  client: PublicClient
  poolAddress: Address
  blockNumber?: bigint
}

export interface SafeModeDiagnosisState extends OracleSafeModeDiagnosis {
  _meta: BlockMeta
}

/**
 * Which RiskEngine conditions put a pool in safe mode, read at one block: the
 * oracle ticks, `isSafeMode()`, and the pool's RiskEngine thresholds.
 */
export async function getSafeModeDiagnosis(
  params: GetSafeModeDiagnosisParams,
): Promise<SafeModeDiagnosisState> {
  const { client, poolAddress } = params
  const blockNumber = params.blockNumber ?? (await client.getBlockNumber())

  const [oracleState, [onchainLevel, riskEngineAddress]] = await Promise.all([
    getOracleState({ client, poolAddress, blockNumber }),
    client.multicall({
      contracts: [
        { address: poolAddress, abi: panopticPoolV2Abi, functionName: 'isSafeMode' },
        { address: poolAddress, abi: panopticPoolV2Abi, functionName: 'riskEngine' },
      ],
      allowFailure: false,
      blockNumber,
    }),
  ])
  const parameters = await getOracleRiskParameters({ client, riskEngineAddress, blockNumber })

  return {
    ...diagnoseOracleSafeMode(oracleState, parameters, BigInt(onchainLevel)),
    _meta: oracleState._meta,
  }
}
