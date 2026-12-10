/**
 * Close an upfront covered call into a single token.
 *
 * @module v2/simulations/coveredCallClosePlan
 */

import { type Address, type PublicClient, encodeFunctionData, getAddress } from 'viem'

import { panopticPoolV2Abi } from '../../../generated'
import type { PanopticError } from '../errors'
import { tickLimits } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPool } from '../reads/pool'
import { getCurrentPositionSizes } from '../reads/positionSizes'
import { getOpenPositionIds } from '../sync/getTrackedPositionIds'
import { isEarnCoveredCallTokenId, isUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import { decodeTokenId } from '../tokenId/decode'
import type { BlockMeta, TokenFlow } from '../types'
import { buildUniqueCredit, isInputListFailError } from '../writes/loanUtils'
import {
  type SettleSequenceCallsParams,
  type SettleSequenceTarget,
  buildSettleSequenceCalls,
} from '../writes/settleSequence'
import { type DispatchIntent, buildCreditWrappedDispatch } from './creditWrap'
import { revertedWith } from './revertReason'
import { simulateDispatch } from './simulateDispatch'
import { simulateSettlePremiumBatch } from './simulateSettlePremiumBatch'
import { simulateWithTokenFlow } from './tokenFlow'
import { getNotEnoughTokensError } from './tokenShortfallRecovery'

/**
 * The token a closed call settles into. `auto` follows the call's outcome: quote when
 * it closes above its range, asset below it, and `native` (no sweep) inside it.
 */
export type CoveredCallSettlement = 'quote' | 'asset' | 'auto' | 'native'

export type CoveredCallCloseUnavailableReason =
  | 'not-covered-call'
  | 'insolvent'
  | 'simulation-failed'
  /** The burn alone closes, but selling its leftover does not: close it as `native` instead. */
  | 'sweep-failed'

export interface PlanCoveredCallCloseParams {
  client: PublicClient
  poolAddress: Address
  chainId: bigint
  account: Address
  existingPositionIds: bigint[]
  tokenId: bigint
  settleTo: CoveredCallSettlement
  slippageBps: bigint
  builderCode?: bigint
  blockNumber?: bigint
  /** Rewrites the burn before it is simulated and swept, to add the caller's own legs. */
  amendDispatch?: (dispatch: DispatchIntent, context: CoveredCallCloseAmendment) => DispatchIntent
  /**
   * Buyers' longs on the call's chunk, typically from an indexer. Each one that owes
   * streamia is settled before the burn so the seller does not forfeit it. When the burn
   * reverts with `NotEnoughLiquidityInChunk`, they are force exercised instead (which
   * also settles them), preceded by a swap when the account lacks the token the exercise
   * fees are paid in. A buyer's list that the contract rejects is re-read from chain.
   */
  getChunkBuyers?: () => Promise<readonly Omit<SettleSequenceTarget, 'exercise'>[]>
}

/** The calls sent before the close in one multicall: a funding swap, then the exercises. */
export type CoveredCallCloseSequence = Pick<
  SettleSequenceCallsParams,
  'positionIdListFrom' | 'targets' | 'leadingDispatch'
>

/** The call a burn closes, for a caller adding its own legs. */
export interface CoveredCallCloseAmendment {
  poolId: bigint
  tickSpacing: bigint
  currentTick: bigint
  tokenId: bigint
  positionSize: bigint
  settledTo: Exclude<CoveredCallSettlement, 'auto'>
}

export type CoveredCallClosePlan =
  | {
      available: true
      dispatch: DispatchIntent
      /**
       * Force exercises (and the swap funding them) that must run before `dispatch` in the
       * same multicall; absent when the call closes on its own.
       */
      settleSequence?: CoveredCallCloseSequence
      /** The token the funding swap sources before the exercises, and how much. */
      fundingSwap?: { tokenIndex: 0n | 1n; amountOut: bigint }
      /**
       * What force exercising the buyers costs the account, per token, excluding the funding
       * swap; absent when no buyer is exercised or the cost could not be measured.
       */
      exerciseFees?: { fee0: bigint; fee1: bigint }
      /** Streamia the settles collect from buyers before the burn, and from how many. */
      settledPremium?: { count: number; premium0: bigint; premium1: bigint }
      /** Buyers whose owed streamia could not be settled, and is forfeited by the close. */
      forfeitedBuyers?: number
      settledTo: Exclude<CoveredCallSettlement, 'auto'>
      /** The leftover token sold in the same dispatch; absent when nothing is sold. */
      swept?: { tokenIndex: 0n | 1n; amountIn: bigint; amountOut: bigint }
      expected: {
        tokenFlow: TokenFlow
        /** Size-apportioned collateral among same-asset calls; unknown beside other position types. */
        positionProceeds?: { token0: bigint; token1: bigint }
      }
      gasEstimate: bigint
      _meta: BlockMeta
    }
  | {
      available: false
      reason: CoveredCallCloseUnavailableReason
      detail: string
      error?: PanopticError
    }

/** Resolve `auto` against where the price sits relative to the call's range. */
export function resolveCoveredCallSettlement(
  settleTo: CoveredCallSettlement,
  {
    tokenId,
    currentTick,
    tickSpacing,
  }: { tokenId: bigint; currentTick: bigint; tickSpacing: bigint },
): Exclude<CoveredCallSettlement, 'auto'> {
  if (settleTo !== 'auto') return settleTo
  const call = decodeTokenId(tokenId).legs.find((leg) => leg.width > 0n)
  if (call === undefined) return 'native'
  const { lowerTick, upperTick } = getLegLiquidityRange(call, 1n, tickSpacing)
  // The asset is worth more than the strike once the quote-per-asset price passes the range.
  const assetIsToken0 = call.asset === 0n
  if (currentTick >= upperTick) return assetIsToken0 ? 'quote' : 'asset'
  if (currentTick < lowerTick) return assetIsToken0 ? 'asset' : 'quote'
  return 'native'
}

const isCoveredCallPeer = (tokenId: bigint, assetIdx: 0n | 1n) =>
  (isUpfrontCoveredCallTokenId(tokenId) || isEarnCoveredCallTokenId(tokenId)) &&
  decodeTokenId(tokenId).legs.every((leg) => leg.asset === assetIdx)

function validCloseAmendment(
  dispatch: DispatchIntent,
  tokenId: bigint,
  held: readonly bigint[],
  remaining: readonly bigint[],
) {
  if (
    dispatch.positionIdList.length !== dispatch.positionSizes.length ||
    dispatch.positionIdList.length !== dispatch.tickAndSpreadLimits.length
  )
    return false
  if (
    dispatch.finalPositionIdList.length !== remaining.length ||
    new Set(dispatch.finalPositionIdList).size !== remaining.length ||
    dispatch.finalPositionIdList.some((id) => !remaining.includes(id))
  )
    return false
  const settlement = new Map<bigint, bigint>()
  let closes = 0
  for (const [index, id] of dispatch.positionIdList.entries()) {
    const size = dispatch.positionSizes[index]
    if (size === undefined || size < 0n) return false
    if (id === tokenId) {
      if (size !== 0n || ++closes !== 1) return false
      continue
    }
    const decoded = decodeTokenId(id)
    if (
      held.includes(id) ||
      decoded.poolId !== decodeTokenId(tokenId).poolId ||
      decoded.legs.length === 0 ||
      decoded.legs.some((leg) => leg.width !== 0n)
    )
      return false
    if (!settlement.has(id)) {
      if (size === 0n) return false
      settlement.set(id, size)
    } else {
      if (size !== 0n || settlement.get(id) === 0n) return false
      settlement.set(id, 0n)
    }
  }
  return closes === 1 && [...settlement.values()].every((size) => size === 0n)
}

/**
 * How much of `sweepIdx` belongs to the call being closed.
 *
 * Alone in the account, the call owns everything left. Beside other covered calls on
 * the same asset it owns its size's share of the asset held before the close; beside
 * anything else it owns only what its own burn frees.
 */
export function getCoveredCallSweepAmount({
  burnFlow,
  sweepIdx,
  assetIdx,
  positionSize,
  others,
}: {
  /** Token flow of the plain burn, before any sweep. */
  burnFlow: TokenFlow
  sweepIdx: 0n | 1n
  assetIdx: 0n | 1n
  positionSize: bigint
  others: readonly { tokenId: bigint; positionSize: bigint }[]
}): bigint {
  const [before, delta, after] =
    sweepIdx === 0n
      ? [burnFlow.balanceBefore0, burnFlow.delta0, burnFlow.balanceAfter0]
      : [burnFlow.balanceBefore1, burnFlow.delta1, burnFlow.balanceAfter1]
  if (others.length === 0) return after
  const freed = delta > 0n ? delta : 0n
  const sharesAsset =
    sweepIdx === assetIdx && others.every((other) => isCoveredCallPeer(other.tokenId, assetIdx))
  if (!sharesAsset) return freed < after ? freed : after
  const totalSize = others.reduce((sum, other) => sum + other.positionSize, positionSize)
  const owned = (before * positionSize) / totalSize + delta
  return owned <= 0n ? 0n : owned < after ? owned : after
}

/**
 * Plan the single dispatch that closes `tokenId` and sells the token it leaves over,
 * so the account ends in one token.
 */
export async function planCoveredCallClose(
  params: PlanCoveredCallCloseParams,
): Promise<CoveredCallClosePlan> {
  const { client, poolAddress, chainId, account, tokenId, existingPositionIds } = params
  if (!isUpfrontCoveredCallTokenId(tokenId) || !existingPositionIds.includes(tokenId))
    return {
      available: false,
      reason: 'not-covered-call',
      detail: 'The position is not an upfront covered call held by this account.',
    }
  const blockNumber = params.blockNumber ?? (await client.getBlockNumber())
  const pool = await getPool({ client, poolAddress, chainId, blockNumber })
  const { low, high } = tickLimits(pool.currentTick, params.slippageBps)
  const remaining = existingPositionIds.filter((id) => id !== tokenId)
  const plainBurn: DispatchIntent = {
    positionIdList: [tokenId],
    finalPositionIdList: remaining,
    positionSizes: [0n],
    tickAndSpreadLimits: [[low, high, 0n]],
    usePremiaAsCollateral: false,
    builderCode: params.builderCode ?? 0n,
  }
  const settledTo = resolveCoveredCallSettlement(params.settleTo, {
    tokenId,
    currentTick: pool.currentTick,
    tickSpacing: pool.tickSpacing,
  })
  const sizesRead = getCurrentPositionSizes({
    client,
    poolAddress,
    account,
    positionIdList: existingPositionIds,
    blockNumber,
  })
  let burn = plainBurn
  if (params.amendDispatch !== undefined) {
    const positionSize = (await sizesRead)[existingPositionIds.indexOf(tokenId)]
    // An amendment sized from an unknown call would be silently wrong.
    if (positionSize === undefined || positionSize <= 0n)
      return {
        available: false,
        reason: 'simulation-failed',
        detail: "The call's size could not be read.",
      }
    burn = params.amendDispatch(plainBurn, {
      poolId: pool.poolId,
      tickSpacing: pool.tickSpacing,
      currentTick: pool.currentTick,
      tokenId,
      positionSize,
      settledTo,
    })
  }
  if (
    !validCloseAmendment(
      burn,
      tokenId,
      existingPositionIds,
      existingPositionIds.filter((id) => id !== tokenId),
    )
  )
    return {
      available: false,
      reason: 'simulation-failed',
      detail:
        'The closing amendment must close only the selected call and temporary settlement legs.',
    }
  let settleSequence: CoveredCallCloseSequence | undefined
  let fundingSwap: { tokenIndex: 0n | 1n; amountOut: bigint } | undefined
  const simulate = (dispatch: DispatchIntent) =>
    simulateDispatch({
      client,
      poolAddress,
      account,
      existingPositionIdList: existingPositionIds,
      ...dispatch,
      settleSequence,
      blockNumber,
    })
  const failed = (error?: PanopticError): CoveredCallClosePlan =>
    error !== undefined && revertedWith(error, 'AccountInsolvent')
      ? {
          available: false,
          reason: 'insolvent',
          detail: 'Closing would leave the account under its collateral requirement.',
          error,
        }
      : {
          available: false,
          reason: 'simulation-failed',
          detail: error?.message ?? 'The simulation returned no token flow.',
          error,
        }

  const buyersRead = (params.getChunkBuyers?.() ?? Promise.resolve([])).then((buyers) =>
    buyers.filter(
      (target) => target.user.toLowerCase() !== account.toLowerCase() && target.tokenId !== tokenId,
    ),
  )
  // Indexed lists can miss a buyer's latest dispatch, and the contract rejects any list
  // that is not the one it hashed: re-read those buyers' lists from chain.
  const recovered = new Map<string, bigint[] | null>()
  const withChainLists = async <T extends Omit<SettleSequenceTarget, 'exercise'>>(
    targets: readonly T[],
  ): Promise<T[]> => {
    await Promise.all(
      [...new Set(targets.map((target) => getAddress(target.user)))]
        .filter((user) => !recovered.has(user))
        .map(async (user) => {
          recovered.set(
            user,
            await getOpenPositionIds({
              client,
              chainId,
              poolAddress,
              account: user,
              toBlock: blockNumber,
            }).catch(() => null),
          )
        }),
    )
    return targets.flatMap((target) => {
      const positionIdList = recovered.get(getAddress(target.user)) ?? target.positionIdList
      return positionIdList.includes(target.tokenId) ? [{ ...target, positionIdList }] : []
    })
  }
  let settledPremium: { count: number; premium0: bigint; premium1: bigint } | undefined
  let forfeitedBuyers: number | undefined

  let [plain, sizes, buyers] = await Promise.all([simulate(burn), sizesRead, buyersRead])
  if (!plain.success && revertedWith(plain.error, 'NotEnoughLiquidityInChunk')) {
    let blocking = buyers
    if (blocking.length === 0)
      return {
        available: false,
        reason: 'simulation-failed',
        detail:
          'Buyers are using part of this call, and none of their positions could be found to exercise. Try again shortly.',
        error: plain.error,
      }
    settleSequence = {
      positionIdListFrom: existingPositionIds,
      targets: blocking.map((target) => ({ ...target, exercise: true })),
    }
    plain = await simulate(burn)
    if (!plain.success && isInputListFailError(plain.error)) {
      blocking = await withChainLists(blocking)
      if (blocking.length === 0)
        return {
          available: false,
          reason: 'simulation-failed',
          detail:
            'Buyers are using part of this call, and none of their positions could be found to exercise. Try again shortly.',
          error: plain.error,
        }
      settleSequence = {
        positionIdListFrom: existingPositionIds,
        targets: blocking.map((target) => ({ ...target, exercise: true })),
      }
      plain = await simulate(burn)
    }
    // Exercise fees are charged before the burn returns any collateral, so an account
    // holding only one token first swaps for the other. The first failure reports only
    // the first fee it could not pay, so the second attempt sources the rest.
    let amountOut = 0n
    for (let attempt = 0; attempt < 2 && !plain.success; attempt++) {
      const shortfall = getNotEnoughTokensError(plain.error, poolAddress)
      if (shortfall === null || shortfall.assetsRequested <= shortfall.assetBalance) break
      const address = shortfall.tokenAddress.toLowerCase()
      const tokenIndex =
        address === pool.collateralTracker0.token.toLowerCase() ||
        address === pool.collateralTracker0.address.toLowerCase()
          ? 0n
          : address === pool.collateralTracker1.token.toLowerCase() ||
              address === pool.collateralTracker1.address.toLowerCase()
            ? 1n
            : undefined
      if (tokenIndex === undefined || (fundingSwap && fundingSwap.tokenIndex !== tokenIndex)) break
      const deficit = shortfall.assetsRequested - shortfall.assetBalance
      // Fees move with the price between quote and inclusion: source the slippage on top.
      amountOut += deficit + (deficit * params.slippageBps) / 10_000n + 1n
      const credit = buildUniqueCredit(
        pool.poolId,
        tokenIndex,
        tokenIndex,
        pool.currentTick,
        pool.tickSpacing,
        existingPositionIds,
        amountOut,
      )
      fundingSwap = { tokenIndex, amountOut }
      settleSequence = {
        ...settleSequence,
        leadingDispatch: buildCreditWrappedDispatch({
          dispatch: {
            positionIdList: [],
            finalPositionIdList: existingPositionIds,
            positionSizes: [],
            tickAndSpreadLimits: [],
            usePremiaAsCollateral: false,
            builderCode: burn.builderCode,
          },
          creditTokenId: credit.tokenId,
          creditPositionSize: credit.adjustedSize,
          tickLimitLow: low,
          tickLimitHigh: high,
          direction: 'exact-out',
          placement: 'prepend',
        }),
      }
      plain = await simulate(burn)
    }
  }
  if (plain.success && settleSequence === undefined && buyers.length > 0) {
    // Settle each buyer that owes streamia, so closing does not forfeit it. A buyer whose
    // settle fails on its own is retried once with the list read from chain.
    const settleBatch = (targets: SettleSequenceTarget[]) =>
      simulateSettlePremiumBatch({
        client,
        poolAddress,
        account,
        positionIdListFrom: existingPositionIds,
        targets,
        blockNumber,
      })
    const first = await settleBatch([...buyers])
    const failedTargets = first.results
      .filter((result) => !result.simulation.canSettle)
      .map((result) => result.target)
    const retry =
      failedTargets.length > 0 ? await settleBatch(await withChainLists(failedTargets)) : undefined
    const results = [...first.results, ...(retry?.results ?? [])].filter(
      (result) =>
        result.simulation.canSettle &&
        (result.simulation.premium0 > 0n || result.simulation.premium1 > 0n),
    )
    const owes = (result: (typeof first.results)[number]) =>
      !result.simulation.canSettle ||
      result.simulation.premium0 > 0n ||
      result.simulation.premium1 > 0n
    // Failed buyers are judged by the chain-list retry; one whose refreshed list no longer
    // holds the long has nothing left to forfeit.
    const owing =
      first.results.filter((result) => result.simulation.canSettle && owes(result)).length +
      (retry?.results.filter(owes).length ?? 0)
    if (results.length > 0) {
      settleSequence = {
        positionIdListFrom: existingPositionIds,
        targets: results.map((result) => result.target),
      }
      const settled = await simulate(burn)
      if (settled.success) {
        plain = settled
        settledPremium = {
          count: results.length,
          premium0: results.reduce((sum, result) => sum + result.simulation.premium0, 0n),
          premium1: results.reduce((sum, result) => sum + result.simulation.premium1, 0n),
        }
      } else settleSequence = undefined
    }
    const forfeited = owing - (settledPremium?.count ?? 0)
    if (forfeited > 0) forfeitedBuyers = forfeited
  }
  if (!plain.success) return failed(plain.error)
  if (plain.tokenFlow === undefined) return failed()
  const exerciseFees = await measureExerciseFees({
    client,
    poolAddress,
    account,
    sequence: settleSequence,
    blockNumber,
  })

  const assetIdx = decodeTokenId(tokenId).legs.some((leg) => leg.asset === 1n) ? 1n : 0n
  const positions = existingPositionIds.map((id, index) => ({
    tokenId: id,
    positionSize: sizes[index] ?? 0n,
  }))
  const positionSize =
    positions.find((position) => position.tokenId === tokenId)?.positionSize ?? 0n
  const others = positions.filter((position) => position.tokenId !== tokenId)
  const attributable = others.every((other) => isCoveredCallPeer(other.tokenId, assetIdx))
  const expected = (tokenFlow: TokenFlow) => ({
    tokenFlow,
    positionProceeds: attributable
      ? {
          token0: getCoveredCallSweepAmount({
            burnFlow: tokenFlow,
            sweepIdx: 0n,
            assetIdx,
            positionSize,
            others,
          }),
          token1: getCoveredCallSweepAmount({
            burnFlow: tokenFlow,
            sweepIdx: 1n,
            assetIdx,
            positionSize,
            others,
          }),
        }
      : undefined,
  })
  const native: CoveredCallClosePlan = {
    available: true,
    dispatch: burn,
    settleSequence,
    fundingSwap,
    exerciseFees,
    settledPremium,
    forfeitedBuyers,
    settledTo: 'native',
    expected: expected(plain.tokenFlow),
    gasEstimate: plain.gasEstimate,
    _meta: plain._meta,
  }
  if (settledTo === 'native') return native
  const sweepIdx = (settledTo === 'quote') === (assetIdx === 0n) ? 0n : 1n
  let amountIn = getCoveredCallSweepAmount({
    burnFlow: plain.tokenFlow,
    sweepIdx,
    assetIdx,
    positionSize: positions.find((position) => position.tokenId === tokenId)?.positionSize ?? 0n,
    others: positions.filter((position) => position.tokenId !== tokenId),
  })
  /** Out of range with nothing left to sell, the burn alone already ends in one token. */
  const nothingToSell: CoveredCallClosePlan = { ...native, settledTo }
  if (amountIn === 0n) return nothingToSell

  // The sweep's commission is charged in the token being sold, which a full sweep
  // leaves nothing to pay: the first attempt reports it and the second sells less.
  let lastError: PanopticError | undefined
  /** The burn closed on its own: a sweep that cannot follow it leaves the native close. */
  const sweepFailed = (error?: PanopticError): CoveredCallClosePlan => {
    const refused = failed(error)
    return refused.available || refused.reason === 'insolvent'
      ? refused
      : { ...refused, reason: 'sweep-failed' }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const credit = buildUniqueCredit(
      pool.poolId,
      sweepIdx,
      sweepIdx,
      pool.currentTick,
      pool.tickSpacing,
      existingPositionIds,
      amountIn,
    )
    const dispatch = buildCreditWrappedDispatch({
      dispatch: burn,
      creditTokenId: credit.tokenId,
      creditPositionSize: credit.adjustedSize,
      tickLimitLow: low,
      tickLimitHigh: high,
      direction: 'exact-in',
      placement: 'append',
    })
    const swept = await simulate(dispatch)
    if (swept.success && swept.tokenFlow !== undefined) {
      const received =
        sweepIdx === 0n
          ? swept.tokenFlow.delta1 - plain.tokenFlow.delta1
          : swept.tokenFlow.delta0 - plain.tokenFlow.delta0
      return {
        available: true,
        dispatch,
        settleSequence,
        fundingSwap,
        exerciseFees,
        settledPremium,
        forfeitedBuyers,
        settledTo,
        swept: { tokenIndex: sweepIdx, amountIn, amountOut: received },
        expected: expected(swept.tokenFlow),
        gasEstimate: swept.gasEstimate,
        _meta: swept._meta,
      }
    }
    if (swept.success) return sweepFailed()
    const shortfall = getNotEnoughTokensError(swept.error, poolAddress)
    if (shortfall === null || shortfall.deficit === 0n || shortfall.deficit >= amountIn)
      return sweepFailed(swept.error)
    lastError = swept.error
    amountIn -= shortfall.deficit + 1n
    if (amountIn === 0n) return nothingToSell
  }
  return sweepFailed(lastError)
}

/**
 * The exercise fees a close sequence pays, measured on the account's collateral: the whole
 * sequence, less its funding swap alone. Undefined when nothing is exercised or a measurement
 * fails, which leaves the close itself unaffected.
 */
async function measureExerciseFees({
  client,
  poolAddress,
  account,
  sequence,
  blockNumber,
}: {
  client: PublicClient
  poolAddress: Address
  account: Address
  sequence: CoveredCallCloseSequence | undefined
  blockNumber: bigint
}): Promise<{ fee0: bigint; fee1: bigint } | undefined> {
  if (!sequence?.targets.some((target) => target.exercise)) return undefined
  const flowOf = async (calls: CoveredCallCloseSequence) => {
    const result = await simulateWithTokenFlow({
      client,
      poolAddress,
      user: account,
      callData: encodeFunctionData({
        abi: panopticPoolV2Abi,
        functionName: 'multicall',
        args: [buildSettleSequenceCalls(calls)],
      }),
      blockNumber,
      estimateGas: false,
    })
    return result.success ? result.tokenFlow : undefined
  }
  try {
    const [all, funding] = await Promise.all([
      flowOf(sequence),
      sequence.leadingDispatch === undefined
        ? { delta0: 0n, delta1: 0n }
        : flowOf({ ...sequence, targets: [] }),
    ])
    if (all === undefined || funding === undefined) return undefined
    const fee0 = funding.delta0 - all.delta0
    const fee1 = funding.delta1 - all.delta1
    return { fee0: fee0 > 0n ? fee0 : 0n, fee1: fee1 > 0n ? fee1 : 0n }
  } catch {
    return undefined
  }
}
