/**
 * Mint any position while the account holds only one of the pool's two
 * collateral tokens.
 *
 * @module v2/simulations/swapFundedMint
 */

import type { Address, PublicClient } from 'viem'

import { PanopticError } from '../errors'
import { tickLimits } from '../formatters/tick'
import { getPool } from '../reads/pool'
import type { BlockMeta, TokenFlow } from '../types'
import type { DispatchIntent } from './creditWrap'
import { simulateDispatch } from './simulateDispatch'
import {
  type TokenShortfallRecoveryQuote,
  type TokenShortfallRecoveryUnavailableReason,
  getNotEnoughTokensError,
  quoteTokenShortfallRecovery,
} from './tokenShortfallRecovery'

export interface SwapFundedMintQuoteParams {
  client: PublicClient
  poolAddress: Address
  account: Address
  chainId: bigint
  existingPositionIds: bigint[]
  tokenId: bigint
  positionSize: bigint
  /** Swap slippage in basis points; also bounds the execution price when no tick limits are given. */
  slippageBps: bigint
  tickLimitLow?: bigint
  tickLimitHigh?: bigint
  spreadLimit?: bigint
  usePremiaAsCollateral?: boolean
  builderCode?: bigint
  blockNumber?: bigint
}

export interface SwapFundedMintQuote {
  dispatch: DispatchIntent
  tokenFlow: TokenFlow
  /** The collateral swap prepended to the mint; absent when swap-at-mint alone funds it. */
  funding?: TokenShortfallRecoveryQuote
  _meta: BlockMeta
}

export type SwapFundedMintResult =
  | { available: true; quote: SwapFundedMintQuote }
  | {
      available: false
      reason: 'mint-unavailable' | TokenShortfallRecoveryUnavailableReason
      detail?: string
      error?: PanopticError
    }

/**
 * Quote the cheapest single dispatch that mints `tokenId` from whichever
 * collateral the account holds.
 *
 * Swap-at-mint is tried first. When the account lacks the other token, or a V3
 * PanopticPool cannot front the range's tokens before its swap, a temporary
 * credit swap sized by simulation against live liquidity funds the mint instead.
 */
export async function quoteSwapFundedMint(
  params: SwapFundedMintQuoteParams,
): Promise<SwapFundedMintResult> {
  const blockNumber = params.blockNumber ?? (await params.client.getBlockNumber())
  const pool = await getPool({
    client: params.client,
    poolAddress: params.poolAddress,
    chainId: params.chainId,
    blockNumber,
  })
  const bounds =
    params.tickLimitLow !== undefined && params.tickLimitHigh !== undefined
      ? { low: params.tickLimitLow, high: params.tickLimitHigh }
      : tickLimits(pool.currentTick, params.slippageBps)
  const low = bounds.low <= bounds.high ? bounds.low : bounds.high
  const high = bounds.low <= bounds.high ? bounds.high : bounds.low
  const dispatch: DispatchIntent = {
    positionIdList: [params.tokenId],
    finalPositionIdList: [...params.existingPositionIds, params.tokenId],
    positionSizes: [params.positionSize],
    tickAndSpreadLimits: [[high, low, params.spreadLimit ?? 0n]],
    usePremiaAsCollateral: params.usePremiaAsCollateral ?? false,
    builderCode: params.builderCode ?? 0n,
  }

  const simulation = await simulateDispatch({
    client: params.client,
    poolAddress: params.poolAddress,
    account: params.account,
    existingPositionIdList: params.existingPositionIds,
    ...dispatch,
    blockNumber,
  })
  if (simulation.success && simulation.tokenFlow !== undefined)
    return {
      available: true,
      quote: { dispatch, tokenFlow: simulation.tokenFlow, _meta: simulation._meta },
    }
  if (simulation.success)
    return {
      available: false,
      reason: 'mint-unavailable',
      error: new PanopticError('Mint simulation returned no token flow'),
    }
  if (getNotEnoughTokensError(simulation.error, params.poolAddress) === null)
    return { available: false, reason: 'mint-unavailable', error: simulation.error }

  const funding = await quoteTokenShortfallRecovery({
    client: params.client,
    poolAddress: params.poolAddress,
    account: params.account,
    chainId: params.chainId,
    existingPositionIds: params.existingPositionIds,
    dispatch,
    error: simulation.error,
    slippageBps: params.slippageBps,
    tickLimitLow: low,
    tickLimitHigh: high,
    blockNumber,
  })
  if (!funding.available) return funding
  return {
    available: true,
    quote: {
      dispatch: funding.quote.dispatch,
      tokenFlow: funding.quote.tokenFlow,
      funding: funding.quote,
      _meta: funding.quote._meta,
    },
  }
}
