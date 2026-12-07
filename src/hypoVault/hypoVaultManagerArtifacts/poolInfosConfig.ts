import {
  BASE_CHAIN_ID,
  getEthUsdcMarket,
  MAINNET_CHAIN_ID,
  MAINNET_ETH_USDC_30BPS_V4_PANOPTIC_POOL_ADDRESSES,
  requireChainDeployment,
  SEPOLIA_CHAIN_ID,
} from '../chainDeployments'

const SEPOLIA_DEPLOYMENT = requireChainDeployment(SEPOLIA_CHAIN_ID)
const BASE_DEPLOYMENT = requireChainDeployment(BASE_CHAIN_ID)
const MAINNET_DEPLOYMENT = requireChainDeployment(MAINNET_CHAIN_ID)

export const MAX_PRICE_DEVIATION = 100 as const
export const WSPCXX_USDC_MAX_PRICE_DEVIATION = 10000 as const
export const DEFAULT_TRIGGER_TICK = 150 as const

const MAINNET_LEGACY_MAX_PRICE_DEVIATION = 5000 as const

const MAINNET_USDC_WETH_5BPS_V3_POOL = MAINNET_DEPLOYMENT.panoptic.additionalPools?.ethUsdc5bpsV3

if (MAINNET_USDC_WETH_5BPS_V3_POOL === undefined) {
  throw new Error('Missing mainnet USDC/WETH 5bps v3 Panoptic pool deployment')
}

export const MAINNET_USDC_WETH_5BPS_V3_POOL_INFO = {
  maxPriceDeviation: MAX_PRICE_DEVIATION,
  pool: MAINNET_USDC_WETH_5BPS_V3_POOL.panopticPool,
  token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  positionScanFromBlock: 25_631_480n,
} as const

export const SEPOLIA_DEFAULT_POOL_INFOS = [
  {
    maxPriceDeviation: MAX_PRICE_DEVIATION,
    pool: SEPOLIA_DEPLOYMENT.panoptic.pool.panopticPool,
    token0: getEthUsdcMarket(SEPOLIA_DEPLOYMENT).currency0,
    token1: getEthUsdcMarket(SEPOLIA_DEPLOYMENT).currency1,
  },
] as const

export const SEPOLIA_VAULT_ADDRESSES = SEPOLIA_DEPLOYMENT.hypovault.vaults

export const BASE_DEFAULT_POOL_INFOS = [
  {
    maxPriceDeviation: MAX_PRICE_DEVIATION,
    pool: BASE_DEPLOYMENT.panoptic.pool.panopticPool,
    token0: getEthUsdcMarket(BASE_DEPLOYMENT).currency0,
    token1: getEthUsdcMarket(BASE_DEPLOYMENT).currency1,
    positionScanFromBlock: 43_000_000n,
  },
] as const

export const BASE_VAULT_ADDRESSES = BASE_DEPLOYMENT.hypovault.vaults

export const MAINNET_ETH_USDC_V4_POOL_INFO = {
  maxPriceDeviation: MAX_PRICE_DEVIATION,
  pool: MAINNET_ETH_USDC_30BPS_V4_PANOPTIC_POOL_ADDRESSES.panopticPool,
  token0: getEthUsdcMarket(MAINNET_DEPLOYMENT).currency0,
  token1: getEthUsdcMarket(MAINNET_DEPLOYMENT).currency1,
  positionScanFromBlock: 25_302_077n,
} as const

export const MAINNET_WSPCXX_USDC_POOL_INFO = {
  maxPriceDeviation: WSPCXX_USDC_MAX_PRICE_DEVIATION,
  pool: '0x0f34e6fCda264349Db10d445BD95f529cbe88090',
  token0: '0x8e2eeD8b8B5E13Ea7BF38e50d7821d2C57309072',
  token1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  positionScanFromBlock: 25_302_077n,
} as const

export const ROBINHOOD_SPY_USDG_30BPS_POOL_DEPLOYMENT_BLOCK = 62_901_925n

export const ROBINHOOD_SPY_USDG_30BPS_POOL_INFO = {
  maxPriceDeviation: MAX_PRICE_DEVIATION,
  pool: '0x00000000989bcb6f24af4a1Ab2A6d6a31c98A58E',
  token0: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
  token1: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  positionScanFromBlock: ROBINHOOD_SPY_USDG_30BPS_POOL_DEPLOYMENT_BLOCK,
} as const

export const ROBINHOOD_SPY_USDG_5BPS_POOL_DEPLOYMENT_BLOCK = 72_457_529n

export const ROBINHOOD_SPY_USDG_5BPS_POOL_INFO = {
  maxPriceDeviation: MAX_PRICE_DEVIATION,
  pool: '0x000000000c21b38c54AcA7c7145Df01ff09d69Bb',
  token0: ROBINHOOD_SPY_USDG_30BPS_POOL_INFO.token0,
  token1: ROBINHOOD_SPY_USDG_30BPS_POOL_INFO.token1,
  positionScanFromBlock: ROBINHOOD_SPY_USDG_5BPS_POOL_DEPLOYMENT_BLOCK,
} as const

export const ROBINHOOD_SPY_USDG_POOL_DEPLOYMENT_BLOCK =
  ROBINHOOD_SPY_USDG_5BPS_POOL_DEPLOYMENT_BLOCK
export const ROBINHOOD_SPY_USDG_POOL_INFO = ROBINHOOD_SPY_USDG_5BPS_POOL_INFO

/** Accountant order used by the v3-authorization release. */
export const MAINNET_DEFAULT_POOL_INFOS = [
  MAINNET_ETH_USDC_V4_POOL_INFO,
  MAINNET_USDC_WETH_5BPS_V3_POOL_INFO,
] as const

export const MAINNET_USDC_PLP_POOL_INFOS = [
  MAINNET_ETH_USDC_V4_POOL_INFO,
  MAINNET_WSPCXX_USDC_POOL_INFO,
  MAINNET_USDC_WETH_5BPS_V3_POOL_INFO,
] as const

export const MAINNET_LEGACY_DEFAULT_POOL_INFOS = [
  {
    maxPriceDeviation: MAINNET_LEGACY_MAX_PRICE_DEVIATION,
    pool: '0x000000007588B488d180899cDEa2080a886D2441',
    token0: getEthUsdcMarket(MAINNET_DEPLOYMENT).currency0,
    token1: getEthUsdcMarket(MAINNET_DEPLOYMENT).currency1,
    positionScanFromBlock: 24_822_309n,
  },
] as const

export const MAINNET_VAULT_ADDRESSES = MAINNET_DEPLOYMENT.hypovault.vaults
export const MAINNET_LEGACY_VAULT_ADDRESSES = {
  wethPlpVault: '0x779a2aa634A004b3a3f3b322083744869BBC6D66',
  usdcPlpVault: '0x963Fe9c93bc353602656ee4051A75114bA74d6c5',
} as const
export { MAINNET_CHAIN_ID }
