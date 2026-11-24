/**
 * Exact-input swap quotes computed offline against a liquidity profile, with the
 * rounding of Uniswap's `SwapMath.computeSwapStep`.
 *
 * @module uniswap/exactInputSwap
 */

import { tickToSqrtPriceX96 } from '../panoptic/v2/formatters/tick'

const Q96 = 1n << 96n
const FEE_DENOMINATOR = 1_000_000n

/**
 * Active liquidity per tick bucket: `liquidity[i]` applies over
 * `[ticks[i], ticks[i + 1])`. Ticks ascend; the last tick only closes the profile.
 */
export interface LiquidityProfile {
  ticks: readonly bigint[]
  liquidity: readonly bigint[]
}

export interface ExactInputSwapQuote {
  amountOut: bigint
  sqrtPriceX96After: bigint
  /** Input the profile could not absorb; non-zero when the swap runs past its last tick. */
  amountInRemaining: bigint
}

function divCeil(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator
}

function amount0Delta(sqrtLower: bigint, sqrtUpper: bigint, liquidity: bigint, roundUp: boolean) {
  const numerator = (liquidity << 96n) * (sqrtUpper - sqrtLower)
  return roundUp
    ? divCeil(divCeil(numerator, sqrtUpper), sqrtLower)
    : numerator / sqrtUpper / sqrtLower
}

function amount1Delta(sqrtLower: bigint, sqrtUpper: bigint, liquidity: bigint, roundUp: boolean) {
  const product = liquidity * (sqrtUpper - sqrtLower)
  return roundUp ? divCeil(product, Q96) : product / Q96
}

/**
 * Quote selling `amountIn` of token0 (`zeroForOne`) or token1 into the pool.
 *
 * @param feePips - The pool's swap fee in hundredths of a basis point.
 */
export function quoteExactInputSwap({
  sqrtPriceX96,
  profile,
  feePips,
  zeroForOne,
  amountIn,
}: {
  sqrtPriceX96: bigint
  profile: LiquidityProfile
  feePips: bigint
  zeroForOne: boolean
  amountIn: bigint
}): ExactInputSwapQuote {
  if (amountIn < 0n || feePips < 0n || feePips >= FEE_DENOMINATOR)
    throw new RangeError('Invalid exact-input swap')
  const bounds = profile.ticks.map(tickToSqrtPriceX96)
  // A price sitting on a bound trades the bucket below it when moving down.
  let bucket = bounds.length - 1
  while (
    bucket >= 0 &&
    (zeroForOne ? bounds[bucket] >= sqrtPriceX96 : bounds[bucket] > sqrtPriceX96)
  )
    bucket--
  let sqrtPrice = sqrtPriceX96
  let remaining = amountIn
  let amountOut = 0n

  while (remaining > 0n) {
    const target = zeroForOne ? bounds[bucket] : bounds[bucket + 1]
    const liquidity = profile.liquidity[bucket]
    if (bucket < 0 || target === undefined || liquidity === undefined) break
    if (liquidity > 0n) {
      const afterFee = (remaining * (FEE_DENOMINATOR - feePips)) / FEE_DENOMINATOR
      const toTarget = zeroForOne
        ? amount0Delta(target, sqrtPrice, liquidity, true)
        : amount1Delta(sqrtPrice, target, liquidity, true)
      const reachesTarget = afterFee >= toTarget
      const next = reachesTarget
        ? target
        : zeroForOne
          ? divCeil((liquidity << 96n) * sqrtPrice, (liquidity << 96n) + afterFee * sqrtPrice)
          : sqrtPrice + (afterFee << 96n) / liquidity
      const stepIn = reachesTarget
        ? toTarget
        : zeroForOne
          ? amount0Delta(next, sqrtPrice, liquidity, true)
          : amount1Delta(sqrtPrice, next, liquidity, true)
      amountOut += zeroForOne
        ? amount1Delta(next, sqrtPrice, liquidity, false)
        : amount0Delta(sqrtPrice, next, liquidity, false)
      const spent = stepIn + divCeil(stepIn * feePips, FEE_DENOMINATOR - feePips)
      remaining = reachesTarget && remaining > spent ? remaining - spent : 0n
      sqrtPrice = next
      if (!reachesTarget) break
    } else {
      sqrtPrice = target
    }
    bucket += zeroForOne ? -1 : 1
  }

  return { amountOut, sqrtPriceX96After: sqrtPrice, amountInRemaining: remaining }
}

/**
 * The smallest input whose exact-input quote passes `accepts`, which must hold for
 * every larger input once it holds for one. Returns `undefined` when `maxAmountIn`
 * itself is rejected.
 */
export function findMinimumSwapInput(
  maxAmountIn: bigint,
  accepts: (amountIn: bigint) => boolean,
): bigint | undefined {
  if (maxAmountIn <= 0n || !accepts(maxAmountIn)) return undefined
  let rejected = 0n
  let accepted = maxAmountIn
  while (accepted - rejected > 1n) {
    const middle = (accepted + rejected) / 2n
    if (accepts(middle)) accepted = middle
    else rejected = middle
  }
  return accepted
}
