import { tickToSqrtPriceX96 } from '../formatters/tick'
import { type MintBufferRatio, applyMintBuffer, DEFAULT_MINT_BUFFER } from '../reads/mintBuffer'
import { isEarnCoveredCallTokenId, isUpfrontCoveredCallTokenId } from './coveredCall'
import { decodeTokenId } from './decode'

/** Earn call shapes whose short call is backed by the account's deposited asset. */
const isEarnBackedCall = (tokenId: bigint) =>
  isEarnCoveredCallTokenId(tokenId) || isUpfrontCoveredCallTokenId(tokenId)

/**
 * Deposited backing and additional funding for Earn's covered call positions.
 *
 * An upfront call is opened from a deposit of the asset alone, so it must stay backed
 * by its size times the mint buffer; the costs paid from that deposit are not owed back.
 */
export function getEarnCollateralFunding({
  positions,
  collateral0,
  collateral1,
  assetIdx,
  walletBalance,
  requestedAmount,
  expectedLegCount,
  mintBuffer = DEFAULT_MINT_BUFFER,
  lockedAmounts,
}: {
  positions: readonly { tokenId: bigint; positionSize: bigint }[]
  collateral0: bigint
  collateral1: bigint
  assetIdx: 0n | 1n
  walletBalance: bigint
  requestedAmount: bigint
  expectedLegCount?: bigint
  /** The pool's live mint buffer; defaults to the deployed RiskEngine's. */
  mintBuffer?: MintBufferRatio
  /**
   * The asset each upfront call was opened to lock, by tokenId, where the caller knows it.
   * It backs the call in place of its size times the mint buffer, and is never taken to be
   * less than the call's size.
   */
  lockedAmounts?: ReadonlyMap<bigint, bigint>
}) {
  if (walletBalance < 0n || requestedAmount < 0n) throw new RangeError('Invalid funding amount')
  let legCount = 0n
  let coveredNotional = 0n
  for (const position of positions) {
    if (position.positionSize <= 0n) continue
    const { legs } = decodeTokenId(position.tokenId)
    legCount += BigInt(legs.length)
    if (!isEarnBackedCall(position.tokenId)) continue
    const call = legs.find((leg) => leg.width > 0n && leg.asset === assetIdx)
    if (!call) continue
    const notional = position.positionSize * call.optionRatio
    const locked = lockedAmounts?.get(position.tokenId)
    coveredNotional += !isUpfrontCoveredCallTokenId(position.tokenId)
      ? notional
      : locked !== undefined && locked >= notional
        ? locked
        : applyMintBuffer(notional, mintBuffer)
  }
  if (expectedLegCount !== undefined && legCount !== expectedLegCount)
    throw new Error('Incomplete position list. Refresh collateral before continuing.')
  const balance = assetIdx === 0n ? collateral0 : collateral1
  const deposited = balance > 0n ? balance : 0n
  const covered = deposited < coveredNotional ? deposited : coveredNotional
  const uncovered = deposited - covered
  const coverageDeficit = coveredNotional - covered
  const available = walletBalance + uncovered - coverageDeficit
  const required = requestedAmount + coverageDeficit - uncovered
  // Share conversion can leave one raw unit of dust; cap this allowance at one ppm of the call.
  const roundingDust = deposited > 0n && required === 1n && requestedAmount >= 1_000_000n
  return {
    deposited,
    covered,
    coveredNotional,
    uncovered,
    coverageDeficit,
    walletBalance,
    maximumAmount: available > 0n ? available : 0n,
    depositRequired: required > 0n && !roundingDust ? required : 0n,
  }
}

/** The RiskEngine constants its sell collateral ratio is drawn from, all at `scale`. */
export interface SellCollateralCurve {
  /** The ratio below `targetUtilization` (`SELLER_COLLATERAL_RATIO`). */
  minimumRatio: bigint
  targetUtilization: bigint
  /** The utilization from which a short leg is collateralized in full. */
  saturatedUtilization: bigint
  /** The engine's `DECIMALS`. */
  scale: bigint
}

/**
 * The asset each upfront covered call was opened to lock, by tokenId, from chain data alone.
 *
 * A call is written on the whole of its lock wherever the pool's utilization at the mint let
 * the lock pass the mint's solvency check, and on less of it otherwise. The utilization is
 * stored with the position, so the lock is the call's size where the buffered requirement at
 * that utilization fits inside it, and that buffered requirement where it does not.
 *
 * This is an estimate for a call written on less than its lock: the requirement also moves
 * with the price inside the call's range, so the lock can come out a few percent low. It is
 * never below the call's size nor above its size times the mint buffer.
 */
export function estimateCoveredCallLocks({
  positions,
  curve,
  mintBuffer = DEFAULT_MINT_BUFFER,
}: {
  positions: readonly {
    tokenId: bigint
    positionSize: bigint
    /** Pool utilizations stored at the mint, in basis points. */
    poolUtilization0AtMint: bigint
    poolUtilization1AtMint: bigint
  }[]
  curve: SellCollateralCurve
  mintBuffer?: MintBufferRatio
}): Map<bigint, bigint> {
  const { minimumRatio, targetUtilization, saturatedUtilization, scale } = curve
  const locks = new Map<bigint, bigint>()
  if (scale <= 0n || saturatedUtilization <= targetUtilization) return locks
  for (const position of positions) {
    if (position.positionSize <= 0n || !isUpfrontCoveredCallTokenId(position.tokenId)) continue
    const call = decodeTokenId(position.tokenId).legs.find((leg) => leg.width > 0n)
    if (!call) continue
    const notional = position.positionSize * call.optionRatio
    const stored =
      call.asset === 0n ? position.poolUtilization0AtMint : position.poolUtilization1AtMint
    // A strangle stores its utilization negated; an upfront call never does.
    const utilization = ((stored < 0n ? -stored : stored) * scale) / 10_000n
    const ratio =
      utilization < targetUtilization
        ? minimumRatio
        : utilization > saturatedUtilization
          ? scale
          : minimumRatio +
            ((scale - minimumRatio) * (utilization - targetUtilization)) /
              (saturatedUtilization - targetUtilization)
    const buffered = applyMintBuffer((notional * ratio + scale - 1n) / scale, mintBuffer)
    locks.set(position.tokenId, buffered > notional ? buffered : notional)
  }
  return locks
}

/** Matches pooled asset collateral to short calls without allocating a token twice. */
export function allocateCoveredCallCollateral({
  positions,
  collateral0,
  collateral1,
}: {
  positions: readonly { tokenId: bigint; positionSize: bigint }[]
  collateral0: bigint
  collateral1: bigint
}) {
  const calls = positions.flatMap(({ tokenId, positionSize }) => {
    if (positionSize <= 0n) return []
    const { legs } = decodeTokenId(tokenId)
    const leg = legs.find((leg) => leg.width > 0n)
    if (
      (legs.length !== 1 && !isEarnBackedCall(tokenId)) ||
      !leg ||
      leg.isLong ||
      leg.width === 0n ||
      leg.tokenType !== leg.asset
    )
      return []
    return [
      {
        tokenId,
        assetIdx: leg.asset === 0n ? (0n as const) : (1n as const),
        positionSize: positionSize * leg.optionRatio,
        strike: leg.strike,
        width: leg.width,
      },
    ]
  })
  const total0 = calls
    .filter((call) => call.assetIdx === 0n)
    .reduce((sum, call) => sum + call.positionSize, 0n)
  const total1 = calls
    .filter((call) => call.assetIdx === 1n)
    .reduce((sum, call) => sum + call.positionSize, 0n)
  return calls.map((call) => {
    const total = call.assetIdx === 0n ? total0 : total1
    const balance = call.assetIdx === 0n ? collateral0 : collateral1
    const available = balance < 0n ? 0n : balance > total ? total : balance
    const allocatedAsset = (available * call.positionSize) / total
    return {
      ...call,
      allocatedAsset,
      uncoveredAsset: call.positionSize - allocatedAsset,
      additionalAssetRequired: total - available,
    }
  })
}

/**
 * Whether a covered call's uncovered asset is made up by the premium it has accrued but not
 * settled. Both premium tokens and the gap are valued in the quote token at `tick`; premium owed
 * by the call (negative) never counts toward coverage.
 */
export function isCoveredByAccruedPremium({
  uncoveredAsset,
  accruedAsset,
  accruedQuote,
  tick,
  assetIdx,
}: {
  uncoveredAsset: bigint
  accruedAsset: bigint
  accruedQuote: bigint
  tick: bigint
  assetIdx: 0n | 1n
}): boolean {
  if (uncoveredAsset <= 0n) return true
  const earned = (amount: bigint) => (amount > 0n ? amount : 0n)
  // Compared in X192 fixed point: dividing first could round a dust gap's value down to zero.
  const sqrt = tickToSqrtPriceX96(assetIdx === 0n ? tick : -tick)
  const price = sqrt * sqrt
  const premiumX192 = earned(accruedAsset) * price + (earned(accruedQuote) << 192n)
  return premiumX192 >= uncoveredAsset * price
}
