import type { Address } from 'viem'

import {
  getEthUsdcMarket,
  MAINNET_CHAIN_ID,
  MAINNET_DEPLOYMENT,
} from '../../../hypoVault/chainDeployments'

const MAINNET_USDC = getEthUsdcMarket(MAINNET_DEPLOYMENT).currency1.toLowerCase()
const USDC_DUST_CAP = 4n

export type PremiumDustMarket = {
  chainId: number
  token0Address: Address
  token1Address: Address
}

/** Aggregate base-unit limits across all positions. Unknown low-precision assets stay exact. */
export function getPremiumDustTolerance(
  token0Decimals: bigint,
  token1Decimals: bigint,
  market?: PremiumDustMarket,
) {
  function limit(decimals: bigint, address?: Address) {
    if (decimals >= 18n) return 100n
    if (
      decimals === 6n &&
      market?.chainId === MAINNET_CHAIN_ID &&
      address?.toLowerCase() === MAINNET_USDC
    ) {
      return USDC_DUST_CAP
    }
    return 0n
  }
  return [
    limit(token0Decimals, market?.token0Address),
    limit(token1Decimals, market?.token1Address),
  ] as const
}
