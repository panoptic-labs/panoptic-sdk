import { type Address, type PublicClient, isAddress, isHex } from 'viem'

import { getAmountsForLiquidity } from '../../../uniswap/lpGreeks'
import { NotEnoughTokensError, PanopticError, parsePanopticError } from '../errors'
import { tickLimits, tickToSqrtPriceX96 } from '../formatters/tick'
import { getLegLiquidityRange } from '../greeks/legLiquidity'
import { getPool } from '../reads/pool'
import { decodeTokenId } from '../tokenId/decode'
import type { BlockMeta, DispatchSimulation, SimulationResult, TokenFlow } from '../types'
import { convertToTokenIndex } from '../utils/priceConvert'
import { buildUniqueCredit } from '../writes/loanUtils'
import type { TickAndSpreadLimits } from '../writes/position'
import {
  type CreditWrapDirection,
  type DispatchIntent,
  buildCreditWrappedDispatch,
} from './creditWrap'
import {
  type RequiredWithdrawal,
  assertDispatchWithdrawal,
  WithdrawalShortfallError,
} from './dispatchWithdrawal'
import { getEarnMintCalls, getEarnRecoveryInputBudget } from './earnRecoveryBudget'
import { type SimulateDispatchParams, simulateDispatch } from './simulateDispatch'

const BPS_DENOMINATOR = 10_000n
const MAX_RECOVERY_QUOTE_ATTEMPTS = 12
/** How far a pool-funded swap may overshoot its post-swap requirement before it is resized. */
const POOL_FUNDING_OVERSHOOT_BPS = 25n
const MAX_REFUND_ATTEMPTS = 3

export type { DispatchIntent }

export interface TokenShortfallRecoveryQuoteParams {
  requiredWithdrawal?: RequiredWithdrawal
  /** Buyer settlements included in the quoted transaction. */
  settleSequence?: SimulateDispatchParams['settleSequence']
  client: PublicClient
  poolAddress: Address
  account: Address
  chainId: bigint
  existingPositionIds: bigint[]
  dispatch: DispatchIntent
  error: unknown
  /**
   * Slippage tolerance for the recovery swap, in **basis points** (1% = 100).
   * Applied to `estimatedAmountIn` to produce `maximumAmountIn`.
   * Values above `10_000` (100%) are rejected as `invalid-slippage`.
   */
  slippageBps: bigint
  /**
   * Price bound for the temporary credit legs. Defaults to a slippage-bounded
   * range around the pool's current tick.
   */
  tickLimitLow?: bigint
  /** See {@link TokenShortfallRecoveryQuoteParams.tickLimitLow}. */
  tickLimitHigh?: bigint
  blockNumber?: bigint
}

export interface TokenShortfallRecoveryQuote {
  requiredWithdrawal?: RequiredWithdrawal
  tokenIn: Address
  tokenOut: Address
  /** Swap construction used by the temporary credit wrapper. */
  direction: CreditWrapDirection
  /**
   * `tokenOut` sold back after a V3 mint the PanopticPool could not front: the pool
   * must hold the range's gross amount, while the account is charged only its share.
   */
  refundAmount?: bigint
  /**
   * `tokenOut` left in the account because the sell-back above could not be built. The
   * mint still succeeds; the remainder stays withdrawable collateral.
   */
  unrefundedAmount?: bigint
  /**
   * Exact amount of `tokenOut` the temporary credit sources. Covers the whole
   * dispatch, not just the first charge that reverted — a batch charges
   * commission/streamia per operation, so the total needed is usually larger
   * than the `assetsRequested - assetBalance` of the first failure.
   */
  amountOut: bigint
  /** Output measured for the temporary swap alone. May exceed `amountOut` for exact-in. */
  estimatedAmountOut: bigint
  estimatedAmountIn: bigint
  /** Reviewed input budget; a fixed-input dispatch can spend less than this cap. */
  maximumAmountIn: bigint
  slippageBps: bigint
  /**
   * Signed net change of `tokenIn` across the ENTIRE wrapped transaction —
   * the user's own operations plus the recovery swap. This is what a wallet
   * simulation shows, and it is not the same as `-estimatedAmountIn`, which
   * prices the swap leg alone.
   */
  netTokenInChange: bigint
  /** Signed net change of `tokenOut` across the entire wrapped transaction. */
  netTokenOutChange: bigint
  /** The temporary width=0 credit leg used to source the shortfall. */
  creditTokenId: bigint
  dispatch: DispatchIntent
  simulation: SimulationResult<DispatchSimulation> & { success: true }
  tokenFlow: TokenFlow
  _meta: BlockMeta
}

export type TokenShortfallRecoveryUnavailableReason =
  | 'not-token-shortfall'
  | 'invalid-shortfall'
  | 'invalid-slippage'
  | 'unsupported-token'
  | 'invalid-tick-limits'
  | 'swap-unavailable'
  | 'recovery-unavailable'

export type TokenShortfallRecoveryResult =
  | { available: true; quote: TokenShortfallRecoveryQuote }
  | {
      available: false
      reason: TokenShortfallRecoveryUnavailableReason
      /** Human-readable description of the sub-step that failed, for diagnostics. */
      detail?: string
      error?: PanopticError
    }

export interface BuildTokenShortfallRecoveryDispatchParams {
  dispatch: DispatchIntent
  /** The temporary width=0 credit leg that sources the missing token. */
  creditTokenId: bigint
  creditPositionSize: bigint
  tickLimitLow: bigint
  tickLimitHigh: bigint
}

/**
 * Wrap a dispatch with a temporary credit leg that sources the shortfall.
 *
 * Exact-output construction: mint the credit with `swapAtMint=true` (paying a
 * swapped amount of the token the account has), run the user's operations, then
 * burn it with `swapAtMint=false` to receive exactly the missing token.
 *
 * A credit rather than a loan so the recovery is never capped by the shortfall
 * token's utilization — the case that fails today on a >94% utilized tracker.
 */
export function buildTokenShortfallRecoveryDispatch(
  params: BuildTokenShortfallRecoveryDispatchParams,
): DispatchIntent {
  return buildCreditWrappedDispatch({ ...params, direction: 'exact-out', placement: 'straddle' })
}

function buildPrefixedExactInputRecoveryDispatch(
  params: BuildTokenShortfallRecoveryDispatchParams,
): DispatchIntent {
  return buildCreditWrappedDispatch({ ...params, direction: 'exact-in', placement: 'prepend' })
}

/**
 * The PanopticPool itself could not pay Uniswap: on a V3 market the mint callback
 * pulls the range's tokens from the pool before any swap-at-mint refills them.
 */
export class PoolLiquidityShortfallError extends NotEnoughTokensError {
  readonly fundingStage = 'pool-liquidity'
}

/**
 * Extract a fully-decoded `NotEnoughTokens` revert from an arbitrary error.
 *
 * With `poolAddress`, a `TransferFailed` paid from that PanopticPool is returned
 * as a {@link PoolLiquidityShortfallError}.
 *
 * Returns `null` when the error is something else, or when only the 4-byte
 * selector could be matched (the parser's fallback path constructs the error
 * with undefined args, which is not actionable).
 */
export function getNotEnoughTokensError(
  error: unknown,
  poolAddress?: Address,
): NotEnoughTokensError | null {
  const visited = new Set<unknown>()
  let current: unknown = error

  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current)
    const decoded = parsePanopticError(current)
    const transfer =
      current instanceof Error && current.name === 'TransferFailedError' ? current : decoded?.error
    if (
      poolAddress !== undefined &&
      transfer?.name === 'TransferFailedError' &&
      'from' in transfer &&
      typeof transfer.from === 'string' &&
      transfer.from.toLowerCase() === poolAddress.toLowerCase() &&
      'token' in transfer &&
      typeof transfer.token === 'string' &&
      isAddress(transfer.token) &&
      'amount' in transfer &&
      typeof transfer.amount === 'bigint' &&
      'balance' in transfer &&
      typeof transfer.balance === 'bigint' &&
      // A failure with enough balance is a token problem, not missing liquidity.
      transfer.amount > transfer.balance
    )
      return new PoolLiquidityShortfallError(
        transfer.token,
        transfer.amount,
        transfer.balance,
        transfer,
      )
    // Public entry points can carry separate class identities after bundling.
    const candidate =
      current instanceof Error && current.name === 'NotEnoughTokensError' ? current : decoded?.error
    if (
      candidate?.name === 'NotEnoughTokensError' &&
      'tokenAddress' in candidate &&
      typeof candidate.tokenAddress === 'string' &&
      isAddress(candidate.tokenAddress) &&
      'assetsRequested' in candidate &&
      typeof candidate.assetsRequested === 'bigint' &&
      'assetBalance' in candidate &&
      typeof candidate.assetBalance === 'bigint'
    ) {
      if (candidate instanceof NotEnoughTokensError) return candidate
      const stage = 'fundingStage' in candidate ? candidate.fundingStage : undefined
      const Constructor =
        stage === 'withdrawal'
          ? WithdrawalShortfallError
          : stage === 'pool-liquidity'
            ? PoolLiquidityShortfallError
            : NotEnoughTokensError
      return new Constructor(
        candidate.tokenAddress,
        candidate.assetsRequested,
        candidate.assetBalance,
        candidate,
      )
    }

    const innerData = decoded?.errorName === 'ExecuteError' ? decoded.args[1] : undefined
    current =
      typeof innerData === 'string' && isHex(innerData)
        ? { data: innerData }
        : current instanceof Error && 'cause' in current
          ? current.cause
          : undefined
  }
  return null
}

/** Turn swap-at-mint off for the dispatch's new positions; burns keep their settlement. */
function withoutMintSwaps(
  dispatch: DispatchIntent,
  existingPositionIds: readonly bigint[],
): DispatchIntent {
  const held = new Set(existingPositionIds)
  const tickAndSpreadLimits = dispatch.tickAndSpreadLimits.map(
    ([low, high, spread], index): TickAndSpreadLimits => {
      const tokenId = dispatch.positionIdList[index]
      const mints = tokenId !== undefined && !held.has(tokenId)
      if (tokenId !== undefined) held.add(tokenId)
      return mints && low > high ? [high, low, spread] : [low, high, spread]
    },
  )
  return { ...dispatch, tickAndSpreadLimits }
}

/**
 * Net `tokenIndex` that the dispatch's new ranges deposit into Uniswap at `tick`:
 * short legs add liquidity, long legs remove it.
 */
function mintedRangeAmount(
  dispatch: DispatchIntent,
  existingPositionIds: readonly bigint[],
  tick: bigint,
  tickSpacing: bigint,
  tokenIndex: 0n | 1n,
): bigint {
  const held = new Set(existingPositionIds)
  const sqrtPrice = tickToSqrtPriceX96(tick)
  let total = 0n
  dispatch.positionIdList.forEach((tokenId, index) => {
    if (held.has(tokenId)) return
    held.add(tokenId)
    const size = dispatch.positionSizes[index] ?? 0n
    for (const leg of decodeTokenId(tokenId).legs) {
      if (leg.width === 0n) continue
      const { sqrtLower, sqrtUpper, liquidity } = getLegLiquidityRange(leg, size, tickSpacing)
      const amounts = getAmountsForLiquidity(sqrtPrice, sqrtLower, sqrtUpper, liquidity)
      const amount = tokenIndex === 0n ? amounts.amount0 : amounts.amount1
      total += leg.isLong ? -amount : amount
    }
  })
  return total
}

function maximumAmountIn(estimatedAmountIn: bigint, slippageBps: bigint): bigint {
  if (slippageBps < 0n) {
    throw new PanopticError('slippageBps must be non-negative')
  }
  return (
    (estimatedAmountIn * (BPS_DENOMINATOR + slippageBps) + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR
  )
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

function getInputAmount(tokenFlow: TokenFlow, tokenInIndex: 0n | 1n): bigint {
  const delta = tokenInIndex === 0n ? tokenFlow.delta0 : tokenFlow.delta1
  return delta < 0n ? -delta : delta
}

function getOutputAmount(tokenFlow: TokenFlow, tokenOutIndex: 0n | 1n): bigint {
  const delta = tokenOutIndex === 0n ? tokenFlow.delta0 : tokenFlow.delta1
  return delta > 0n ? delta : 0n
}

export function getTokenShortfallAmount(
  error: unknown,
  poolAddress?: Address,
):
  | { tokenAddress: Address; amount: bigint; fundingStage?: 'withdrawal' | 'pool-liquidity' }
  | undefined {
  const shortfall = getNotEnoughTokensError(error, poolAddress)
  if (!shortfall || shortfall.assetsRequested <= shortfall.assetBalance) return undefined
  const fundingStage =
    shortfall instanceof WithdrawalShortfallError
      ? ('withdrawal' as const)
      : shortfall instanceof PoolLiquidityShortfallError
        ? ('pool-liquidity' as const)
        : undefined
  return {
    tokenAddress: shortfall.tokenAddress,
    amount: shortfall.assetsRequested - shortfall.assetBalance,
    ...(fundingStage ? { fundingStage } : {}),
  }
}

export async function quoteTokenShortfallRecovery(
  params: TokenShortfallRecoveryQuoteParams,
): Promise<TokenShortfallRecoveryResult> {
  const initialShortfallError = getNotEnoughTokensError(params.error, params.poolAddress)
  if (initialShortfallError === null) {
    return { available: false, reason: 'not-token-shortfall' }
  }
  let shortfallError = initialShortfallError
  let amountOut = shortfallError.assetsRequested - shortfallError.assetBalance
  if (amountOut <= 0n) {
    return {
      available: false,
      reason: 'invalid-shortfall',
      detail: `requested=${shortfallError.assetsRequested} <= balance=${shortfallError.assetBalance}`,
    }
  }
  if (params.slippageBps < 0n || params.slippageBps > BPS_DENOMINATOR) {
    return {
      available: false,
      reason: 'invalid-slippage',
      detail: `slippageBps=${params.slippageBps} is outside [0, ${BPS_DENOMINATOR}]`,
    }
  }
  const targetBlockNumber = params.blockNumber ?? (await params.client.getBlockNumber())
  const pool = await getPool({
    client: params.client,
    poolAddress: params.poolAddress,
    chainId: params.chainId,
    blockNumber: targetBlockNumber,
  })
  const defaultTickLimits = tickLimits(pool.currentTick, params.slippageBps)
  const tickLimitLow = params.tickLimitLow ?? defaultTickLimits.low
  const tickLimitHigh = params.tickLimitHigh ?? defaultTickLimits.high
  if (tickLimitLow >= tickLimitHigh) {
    return {
      available: false,
      reason: 'invalid-tick-limits',
      detail: `tickLimitLow=${tickLimitLow} >= tickLimitHigh=${tickLimitHigh}`,
    }
  }

  const token0 = pool.collateralTracker0.token
  const token1 = pool.collateralTracker1.token
  const shortfallTokenIndex = (error: NotEnoughTokensError): 0n | 1n | null => {
    const address = error.tokenAddress.toLowerCase()
    if (
      address === token0.toLowerCase() ||
      address === pool.collateralTracker0.address.toLowerCase()
    ) {
      return 0n
    }
    if (
      address === token1.toLowerCase() ||
      address === pool.collateralTracker1.address.toLowerCase()
    ) {
      return 1n
    }
    return null
  }
  const tokenOutIndex = shortfallTokenIndex(shortfallError)
  if (tokenOutIndex === null) {
    return {
      available: false,
      reason: 'unsupported-token',
      detail: `${shortfallError.tokenAddress} is neither collateral token of ${params.poolAddress}`,
    }
  }

  const tokenInIndex = tokenOutIndex === 0n ? 1n : 0n
  // The pool cannot front the range's tokens, so the funding swap must complete
  // before the mints, which then no longer need to swap themselves.
  const fundsPoolLiquidity = initialShortfallError instanceof PoolLiquidityShortfallError
  const dispatch = fundsPoolLiquidity
    ? withoutMintSwaps(params.dispatch, params.existingPositionIds)
    : params.dispatch
  const withdrawal = params.requiredWithdrawal
  if (withdrawal && (withdrawal.assets < 0n || withdrawal.tokenIndex !== tokenOutIndex))
    return {
      available: false,
      reason: 'unsupported-token',
      detail: 'The funding token must match the requested withdrawal.',
    }
  const reserve =
    withdrawal && withdrawal.assets > 0n
      ? withdrawal.assets + (ceilDiv(withdrawal.assets * params.slippageBps, BPS_DENOMINATOR) || 1n)
      : 0n
  const reserveShortfall = (flow: TokenFlow) => {
    if (!withdrawal || withdrawal.assets === 0n) return 0n
    const balance = tokenOutIndex === 0n ? flow.balanceAfter0 : flow.balanceAfter1
    return reserve > balance ? reserve - balance : 0n
  }
  const refreshEarnFunding =
    withdrawal !== undefined &&
    withdrawal.assets > 0n &&
    getEarnMintCalls(dispatch, params.existingPositionIds, tokenOutIndex) !== undefined
  if (refreshEarnFunding) {
    const current = await simulateDispatch({
      client: params.client,
      poolAddress: params.poolAddress,
      account: params.account,
      existingPositionIdList: params.existingPositionIds,
      ...dispatch,
      settleSequence: params.settleSequence,
      measurePremia: true,
      blockNumber: targetBlockNumber,
    })
    if (current.success && current.tokenFlow) {
      amountOut = reserveShortfall(current.tokenFlow)
      if (amountOut === 0n)
        return {
          available: false,
          reason: 'not-token-shortfall',
          detail: 'A funding swap is no longer required. Refresh the opening quote.',
        }
      const balance =
        tokenOutIndex === 0n ? current.tokenFlow.balanceAfter0 : current.tokenFlow.balanceAfter1
      shortfallError = new WithdrawalShortfallError(shortfallError.tokenAddress, reserve, balance)
    } else {
      const currentError = current.success
        ? null
        : getNotEnoughTokensError(current.error, params.poolAddress)
      if (!currentError || shortfallTokenIndex(currentError) !== tokenOutIndex)
        return {
          available: false,
          reason: 'recovery-unavailable',
          detail: 'Could not refresh the covered call funding requirement.',
          error: current.success ? undefined : current.error,
        }
      shortfallError = currentError
      amountOut = currentError.assetsRequested - currentError.assetBalance
      if (amountOut <= 0n)
        return { available: false, reason: 'invalid-shortfall', error: currentError }
    }
  }
  const verifyWithdrawal = async (dispatch: DispatchIntent, tokenFlow: TokenFlow) => {
    if (!withdrawal) return undefined
    try {
      await assertDispatchWithdrawal({
        client: params.client,
        poolAddress: params.poolAddress,
        account: params.account,
        dispatch,
        requiredWithdrawal: withdrawal,
        tokenFlow,
        blockNumber: targetBlockNumber,
        settleSequence: params.settleSequence,
      })
      return undefined
    } catch (error) {
      return {
        available: false as const,
        reason: 'recovery-unavailable' as const,
        detail: 'The full upfront payment could not be verified.',
        error:
          error instanceof PanopticError
            ? error
            : new PanopticError(
                'Could not verify the full upfront payment.',
                error instanceof Error ? error : undefined,
              ),
      }
    }
  }
  const tokenOut = tokenOutIndex === 0n ? token0 : token1
  const tokenIn = tokenInIndex === 0n ? token0 : token1
  const collisionIds = Array.from(
    new Set([
      ...params.existingPositionIds,
      ...dispatch.positionIdList,
      ...dispatch.finalPositionIdList,
    ]),
  )

  // A V3 pool must hold the range's gross quote amount before the mint charges the
  // account its net share; selling the remainder back leaves the account in one token.
  const refundPoolFronting = async (
    funded: DispatchIntent,
    simulation: SimulationResult<DispatchSimulation> & { success: true; tokenFlow: TokenFlow },
  ) => {
    const ids = Array.from(new Set([...collisionIds, ...funded.positionIdList]))
    const delta = tokenOutIndex === 0n ? simulation.tokenFlow.delta0 : simulation.tokenFlow.delta1
    // Never sell back what the upfront withdrawal still needs.
    const spare =
      withdrawal && withdrawal.assets > 0n
        ? (tokenOutIndex === 0n
            ? simulation.tokenFlow.balanceAfter0
            : simulation.tokenFlow.balanceAfter1) - reserve
        : delta
    let refundAmount = spare < delta ? spare : delta
    for (let attempt = 0; attempt < MAX_REFUND_ATTEMPTS && refundAmount > 0n; attempt++) {
      const credit = buildUniqueCredit(
        pool.poolId,
        tokenOutIndex,
        tokenOutIndex,
        pool.currentTick,
        pool.tickSpacing,
        ids,
        refundAmount,
      )
      const refunded = buildCreditWrappedDispatch({
        dispatch: funded,
        creditTokenId: credit.tokenId,
        creditPositionSize: credit.adjustedSize,
        tickLimitLow,
        tickLimitHigh,
        direction: 'exact-in',
        placement: 'append',
      })
      const result = await simulateDispatch({
        client: params.client,
        poolAddress: params.poolAddress,
        account: params.account,
        existingPositionIdList: params.existingPositionIds,
        ...refunded,
        settleSequence: params.settleSequence,
        measurePremia: true,
        blockNumber: targetBlockNumber,
      })
      if (result.success && result.tokenFlow !== undefined)
        return {
          dispatch: refunded,
          simulation: { ...result, tokenFlow: result.tokenFlow },
          refundAmount,
        }
      // Selling all of it leaves nothing for the refund credit's own commission.
      const shortfall = result.success
        ? null
        : getNotEnoughTokensError(result.error, params.poolAddress)
      if (
        shortfall === null ||
        shortfallTokenIndex(shortfall) !== tokenOutIndex ||
        shortfall.deficit === 0n ||
        shortfall.deficit >= refundAmount
      )
        break
      refundAmount -= shortfall.deficit + 1n
    }
    return undefined
  }

  const quotePrefixedExactInput = async (
    initialRequiredOutput: bigint,
  ): Promise<TokenShortfallRecoveryResult> => {
    // The requirement measured at the current price, plus any shortfalls found since.
    let baseOutput = initialRequiredOutput
    let requiredOutput = initialRequiredOutput
    // A pool-funded mint opens its ranges at the price the funding swap leaves, so the
    // swap is sized to that price's split rather than bought at spot and sold back.
    const rangeAtSpot = fundsPoolLiquidity
      ? mintedRangeAmount(
          dispatch,
          params.existingPositionIds,
          pool.currentTick,
          pool.tickSpacing,
          tokenOutIndex,
        )
      : 0n
    let previousSizing: { input: bigint; miss: bigint } | undefined
    // The swap reports only its integer ending tick; the price sits somewhere in
    // [tick, tick + 1), so size to the larger requirement and accept one tick of spread.
    const outputAt = (tick: bigint | null) => {
      if (!fundsPoolLiquidity || tick === null) return { target: baseOutput, spread: 0n }
      const [low, high] = [tick, tick + 1n].map((t) =>
        mintedRangeAmount(dispatch, params.existingPositionIds, t, pool.tickSpacing, tokenOutIndex),
      ) as [bigint, bigint]
      const range = low > high ? low : high
      const target = baseOutput + range - rangeAtSpot
      return { target: target > 0n ? target : 1n, spread: low > high ? low - high : high - low }
    }
    const spotInput = convertToTokenIndex(
      requiredOutput,
      tokenOutIndex,
      tokenInIndex,
      pool.sqrtPriceX96,
    )
    // Pool-funded mints are sized from below so the excess sold stays at rounding.
    let creditInput = fundsPoolLiquidity
      ? spotInput > 0n
        ? spotInput
        : 1n
      : maximumAmountIn(spotInput > 0n ? spotInput : 1n, params.slippageBps)

    for (let attempt = 0; attempt < MAX_RECOVERY_QUOTE_ATTEMPTS; attempt++) {
      const credit = buildUniqueCredit(
        pool.poolId,
        tokenInIndex,
        tokenInIndex,
        pool.currentTick,
        pool.tickSpacing,
        collisionIds,
        creditInput,
      )
      const wrapArgs = {
        creditTokenId: credit.tokenId,
        creditPositionSize: credit.adjustedSize,
        tickLimitLow,
        tickLimitHigh,
      }
      const swapDispatch = buildPrefixedExactInputRecoveryDispatch({
        ...wrapArgs,
        dispatch: {
          positionIdList: [],
          finalPositionIdList: [...params.existingPositionIds],
          positionSizes: [],
          tickAndSpreadLimits: [],
          usePremiaAsCollateral: false,
          builderCode: 0n,
        },
      })
      const swapSimulation = await simulateDispatch({
        client: params.client,
        poolAddress: params.poolAddress,
        account: params.account,
        existingPositionIdList: params.existingPositionIds,
        ...swapDispatch,
        blockNumber: targetBlockNumber,
      })
      if (!swapSimulation.success || swapSimulation.tokenFlow === undefined) {
        return {
          available: false,
          reason: 'swap-unavailable',
          detail: swapSimulation.success
            ? 'prefixed swap simulation returned no token flow'
            : `prefixed swap simulation reverted: ${swapSimulation.error.message}`,
          error: swapSimulation.success ? undefined : swapSimulation.error,
        }
      }

      const estimatedAmountIn = getInputAmount(swapSimulation.tokenFlow, tokenInIndex)
      const estimatedAmountOut = getOutputAmount(swapSimulation.tokenFlow, tokenOutIndex)
      // Affordability is deliberately NOT pre-checked here. `balanceBefore` is
      // sampled before the whole transaction, so it cannot see the settlement
      // proceeds that land ahead of this prefixed swap. The settlement-aware
      // recovery simulation below is the only honest test.
      const sized = outputAt(swapSimulation.tokenFlow.tickAfter)
      requiredOutput = sized.target
      const surplus = estimatedAmountOut - requiredOutput
      const tolerance = fundsPoolLiquidity
        ? ceilDiv(requiredOutput * POOL_FUNDING_OVERSHOOT_BPS, BPS_DENOMINATOR) + sized.spread
        : undefined
      if (surplus < 0n || (tolerance !== undefined && surplus > tolerance)) {
        // The requirement moves with the swap's own price impact, so step along the
        // secant of the surplus toward the middle of the accepted band.
        const miss = surplus - (tolerance ?? 0n) / 2n
        const secant =
          tolerance !== undefined &&
          previousSizing !== undefined &&
          previousSizing.miss !== miss &&
          previousSizing.input !== creditInput
            ? creditInput -
              (miss * (creditInput - previousSizing.input)) / (miss - previousSizing.miss)
            : undefined
        previousSizing = { input: creditInput, miss }
        creditInput =
          secant !== undefined && secant > 0n
            ? secant
            : estimatedAmountOut > 0n
              ? ceilDiv(creditInput * requiredOutput, estimatedAmountOut) + 1n
              : creditInput * 2n
        continue
      }

      const recoveredDispatch = buildPrefixedExactInputRecoveryDispatch({ ...wrapArgs, dispatch })
      const recoverySimulation = await simulateDispatch({
        client: params.client,
        poolAddress: params.poolAddress,
        account: params.account,
        existingPositionIdList: params.existingPositionIds,
        ...recoveredDispatch,
        settleSequence: params.settleSequence,
        measurePremia: true,
        blockNumber: targetBlockNumber,
      })
      if (recoverySimulation.success && recoverySimulation.tokenFlow !== undefined) {
        const missingReserve = reserveShortfall(recoverySimulation.tokenFlow)
        if (missingReserve > 0n) {
          baseOutput += missingReserve
          previousSizing = undefined
          requiredOutput += missingReserve
          creditInput = ceilDiv(creditInput * requiredOutput, estimatedAmountOut) + 1n
          continue
        }
        const unavailableWithdrawal = await verifyWithdrawal(
          recoveredDispatch,
          recoverySimulation.tokenFlow,
        )
        if (unavailableWithdrawal) return unavailableWithdrawal
        const refunded = fundsPoolLiquidity
          ? await refundPoolFronting(recoveredDispatch, {
              ...recoverySimulation,
              tokenFlow: recoverySimulation.tokenFlow,
            })
          : undefined
        // Keep the refund only if the upfront withdrawal still verifies after it.
        const settled =
          refunded &&
          reserveShortfall(refunded.simulation.tokenFlow) === 0n &&
          (await verifyWithdrawal(refunded.dispatch, refunded.simulation.tokenFlow)) === undefined
            ? refunded
            : undefined
        const finalDispatch = settled?.dispatch ?? recoveredDispatch
        const finalFlow = settled?.simulation.tokenFlow ?? recoverySimulation.tokenFlow
        const leftover = tokenOutIndex === 0n ? finalFlow.delta0 : finalFlow.delta1
        return {
          available: true,
          quote: {
            tokenIn,
            requiredWithdrawal: withdrawal,
            tokenOut,
            direction: 'exact-in',
            refundAmount: settled?.refundAmount,
            unrefundedAmount:
              fundsPoolLiquidity && settled === undefined && leftover > 0n ? leftover : undefined,
            amountOut: requiredOutput,
            estimatedAmountOut,
            estimatedAmountIn,
            maximumAmountIn: getEarnRecoveryInputBudget({
              dispatch,
              existingPositionIds: params.existingPositionIds,
              tokenOutIndex,
              currentTick: pool.currentTick,
              sqrtPriceX96: pool.sqrtPriceX96,
              tickSpacing: pool.tickSpacing,
              tickLimitLow,
              tickLimitHigh,
              estimatedAmountIn,
              estimatedAmountOut,
              slippageBps: params.slippageBps,
            }),
            slippageBps: params.slippageBps,
            netTokenInChange: tokenInIndex === 0n ? finalFlow.delta0 : finalFlow.delta1,
            netTokenOutChange: tokenOutIndex === 0n ? finalFlow.delta0 : finalFlow.delta1,
            creditTokenId: credit.tokenId,
            dispatch: finalDispatch,
            simulation: settled?.simulation ?? {
              ...recoverySimulation,
              tokenFlow: recoverySimulation.tokenFlow,
            },
            tokenFlow: finalFlow,
            _meta: settled?.simulation._meta ?? recoverySimulation._meta,
          },
        }
      }
      if (recoverySimulation.success) {
        return {
          available: false,
          reason: 'recovery-unavailable',
          detail: 'prefixed recovery simulation returned no token flow',
          error: new PanopticError('Recovery simulation did not return token flow'),
        }
      }

      const remainingShortfall = getNotEnoughTokensError(
        recoverySimulation.error,
        params.poolAddress,
      )
      if (
        remainingShortfall === null ||
        shortfallTokenIndex(remainingShortfall) !== tokenOutIndex
      ) {
        return {
          available: false,
          reason: 'recovery-unavailable',
          detail: `prefixed recovery reverted with a non-output shortfall: ${recoverySimulation.error.message}`,
          error: recoverySimulation.error,
        }
      }
      const residual = remainingShortfall.assetsRequested - remainingShortfall.assetBalance
      const added = residual > 0n ? residual : requiredOutput
      baseOutput += added
      previousSizing = undefined
      requiredOutput += added
      creditInput = ceilDiv(creditInput * requiredOutput, estimatedAmountOut) + 1n
    }

    return {
      available: false,
      reason: 'recovery-unavailable',
      detail: `prefixed recovery remained short after ${MAX_RECOVERY_QUOTE_ATTEMPTS} attempts`,
      error: new PanopticError('Could not size the prefixed recovery swap'),
    }
  }

  if (fundsPoolLiquidity) return quotePrefixedExactInput(amountOut)

  // The credit is sized to notionally emit `amountOut`, but real Uniswap
  // execution costs fees + price impact so the actual `swapOutput` can fall a
  // few bps short of that notional. When it does, we grow the credit sizing
  // by the observed ratio and retry (mirrors `quotePrefixedExactInput`).
  let creditOutSize = amountOut
  for (let attempt = 0; attempt < MAX_RECOVERY_QUOTE_ATTEMPTS; attempt++) {
    // asset === tokenType === tokenOutIndex: the credit is denominated in the
    // token being sourced. Passing tokenInIndex as tokenType is the loan
    // convention and reverses the flow (pays the shortfall token instead of
    // receiving it).
    const credit = buildUniqueCredit(
      pool.poolId,
      tokenOutIndex,
      tokenOutIndex,
      pool.currentTick,
      pool.tickSpacing,
      collisionIds,
      creditOutSize,
    )
    const recoveredDispatch = buildTokenShortfallRecoveryDispatch({
      dispatch,
      creditTokenId: credit.tokenId,
      creditPositionSize: credit.adjustedSize,
      tickLimitLow,
      tickLimitHigh,
    })
    const swapDispatch = buildTokenShortfallRecoveryDispatch({
      dispatch: {
        positionIdList: [],
        finalPositionIdList: [...params.existingPositionIds],
        positionSizes: [],
        tickAndSpreadLimits: [],
        usePremiaAsCollateral: false,
        builderCode: 0n,
      },
      creditTokenId: credit.tokenId,
      creditPositionSize: credit.adjustedSize,
      tickLimitLow,
      tickLimitHigh,
    })

    const swapSimulation = await simulateDispatch({
      client: params.client,
      poolAddress: params.poolAddress,
      account: params.account,
      existingPositionIdList: params.existingPositionIds,
      ...swapDispatch,
      blockNumber: targetBlockNumber,
    })
    if (!swapSimulation.success || swapSimulation.tokenFlow === undefined) {
      const bootstrapShortfall = swapSimulation.success
        ? null
        : getNotEnoughTokensError(swapSimulation.error, params.poolAddress)
      if (
        bootstrapShortfall !== null &&
        shortfallTokenIndex(bootstrapShortfall) === tokenOutIndex
      ) {
        return quotePrefixedExactInput(amountOut)
      }
      return {
        available: false,
        reason: 'swap-unavailable',
        detail: swapSimulation.success
          ? 'swap-only simulation returned no token flow'
          : `swap-only simulation reverted: ${swapSimulation.error.message}`,
        error: swapSimulation.success ? undefined : swapSimulation.error,
      }
    }
    const estimatedAmountIn = getInputAmount(swapSimulation.tokenFlow, tokenInIndex)
    const maxAmountIn = maximumAmountIn(estimatedAmountIn, params.slippageBps)
    const swapOutput = getOutputAmount(swapSimulation.tokenFlow, tokenOutIndex)
    if (swapOutput < amountOut) {
      // Grow the credit's output sizing by the ratio needed vs got, plus a
      // 1-wei safety, and try again. Falls through to the exact-in path only
      // if we exhaust the attempts.
      creditOutSize =
        swapOutput > 0n ? ceilDiv(creditOutSize * amountOut, swapOutput) + 1n : creditOutSize * 2n
      continue
    }
    // Affordability is deliberately NOT pre-checked here: `balanceBefore` is
    // read before the whole transaction, so it excludes the settlement proceeds
    // that fund the swap. The settlement-aware recovery simulation below is the
    // only honest test.
    const recoverySimulation = await simulateDispatch({
      client: params.client,
      poolAddress: params.poolAddress,
      account: params.account,
      existingPositionIdList: params.existingPositionIds,
      ...recoveredDispatch,
      settleSequence: params.settleSequence,
      measurePremia: true,
      blockNumber: targetBlockNumber,
    })
    if (recoverySimulation.success) {
      if (recoverySimulation.tokenFlow !== undefined) {
        const missingReserve = reserveShortfall(recoverySimulation.tokenFlow)
        if (missingReserve > 0n) {
          amountOut += missingReserve
          creditOutSize = ceilDiv(creditOutSize * amountOut, swapOutput) + 1n
          continue
        }
        const unavailableWithdrawal = await verifyWithdrawal(
          recoveredDispatch,
          recoverySimulation.tokenFlow,
        )
        if (unavailableWithdrawal) return unavailableWithdrawal
        return {
          available: true,
          quote: {
            tokenIn,
            requiredWithdrawal: withdrawal,
            tokenOut,
            direction: 'exact-out',
            amountOut,
            estimatedAmountOut: swapOutput,
            estimatedAmountIn,
            maximumAmountIn: maxAmountIn,
            slippageBps: params.slippageBps,
            netTokenInChange:
              tokenInIndex === 0n
                ? recoverySimulation.tokenFlow.delta0
                : recoverySimulation.tokenFlow.delta1,
            netTokenOutChange:
              tokenOutIndex === 0n
                ? recoverySimulation.tokenFlow.delta0
                : recoverySimulation.tokenFlow.delta1,
            creditTokenId: credit.tokenId,
            dispatch: recoveredDispatch,
            simulation: {
              ...recoverySimulation,
              tokenFlow: recoverySimulation.tokenFlow,
            },
            tokenFlow: recoverySimulation.tokenFlow,
            _meta: recoverySimulation._meta,
          },
        }
      }
      return {
        available: false,
        reason: 'recovery-unavailable',
        detail: 'wrapped dispatch simulation returned no token flow',
        error: new PanopticError('Recovery simulation did not return token flow'),
      }
    }

    const remainingShortfall = getNotEnoughTokensError(recoverySimulation.error, params.poolAddress)
    if (remainingShortfall === null || shortfallTokenIndex(remainingShortfall) !== tokenOutIndex) {
      return {
        available: false,
        reason: 'recovery-unavailable',
        detail: `wrapped dispatch reverted with a non-shortfall error: ${recoverySimulation.error.message}`,
        error: recoverySimulation.error,
      }
    }
    // Grow by the residual the contract just reported. If that residual is
    // non-positive (assetsRequested <= assetBalance, e.g. the shortfall moved to
    // a rounding/fee boundary the revert no longer quantifies), fall back to
    // reusing amountOut — i.e. DOUBLE the target each retry. Bounded strictly by
    // MAX_RECOVERY_QUOTE_ATTEMPTS: the loop exits after that many iterations and
    // returns `recovery-unavailable` rather than looping unboundedly.
    const decodedShortfall = remainingShortfall.assetsRequested - remainingShortfall.assetBalance
    // A straddled credit can produce the right final flow without making the
    // output spendable during the user's mint. Increasing it cannot repair
    // that ordering constraint: complete an exact-input swap first instead.
    if (decodedShortfall >= shortfallError.assetsRequested - shortfallError.assetBalance) {
      return quotePrefixedExactInput(amountOut)
    }
    const additionalAmountOut = decodedShortfall > 0n ? decodedShortfall : amountOut
    amountOut += additionalAmountOut
    // Immediately rescale the credit sizing to the new (larger) target so the
    // next iteration doesn't just re-observe the same shortfall (mirrors the
    // rescale in `quotePrefixedExactInput`).
    creditOutSize =
      swapOutput > 0n ? ceilDiv(creditOutSize * amountOut, swapOutput) + 1n : creditOutSize * 2n
  }

  return quotePrefixedExactInput(shortfallError.assetsRequested - shortfallError.assetBalance)
}
