import { describe, expect, it } from 'vitest'

import {
  MAINNET_CHAIN_ID,
  MAINNET_ETH_USDC_5BPS_V3_PANOPTIC_POOL_ADDRESSES,
  requireChainDeployment,
  ROBINHOOD_CHAIN_ID,
  ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES,
} from '../chainDeployments'
import { getVaultPoolInfos } from '../utils/vaultManagerInput'
import { getHypoVaultConfigForVault } from './vaultToConfig'

const MAINNET_PRODUCTION_WETH_VAULT = '0xd4e2c720a760049cc4151bcf61e3a9348db9cd92'
const MAINNET_PRODUCTION_USDC_VAULT = '0x236d0558f06cd60780b232d4Ec4c92d2cb7e4D18'
const MAINNET_LEGACY_WETH_VAULT = '0x779a2aa634A004b3a3f3b322083744869BBC6D66'
const MAINNET_LEGACY_USDC_VAULT = '0x963Fe9c93bc353602656ee4051A75114bA74d6c5'

describe('getHypoVaultConfigForVault', () => {
  it('resolves mainnet production and legacy HypoVault manager configs', () => {
    const productionWethConfig = getHypoVaultConfigForVault(
      MAINNET_PRODUCTION_WETH_VAULT,
      MAINNET_CHAIN_ID,
    )
    const legacyWethConfig = getHypoVaultConfigForVault(MAINNET_LEGACY_WETH_VAULT, MAINNET_CHAIN_ID)
    const productionUsdcConfig = getHypoVaultConfigForVault(
      MAINNET_PRODUCTION_USDC_VAULT,
      MAINNET_CHAIN_ID,
    )
    const legacyUsdcConfig = getHypoVaultConfigForVault(MAINNET_LEGACY_USDC_VAULT, MAINNET_CHAIN_ID)

    expect(productionWethConfig?.addresses?.hypoVault?.toLowerCase()).toBe(
      MAINNET_PRODUCTION_WETH_VAULT.toLowerCase(),
    )
    expect(legacyWethConfig?.addresses?.hypoVault?.toLowerCase()).toBe(
      MAINNET_LEGACY_WETH_VAULT.toLowerCase(),
    )
    expect(legacyWethConfig?.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0xcc80f113298DdF9D399323D5288aE5Eeaed20D44',
    )
    expect(productionUsdcConfig?.addresses?.hypoVault?.toLowerCase()).toBe(
      MAINNET_PRODUCTION_USDC_VAULT.toLowerCase(),
    )
    expect(legacyUsdcConfig?.addresses?.hypoVault?.toLowerCase()).toBe(
      MAINNET_LEGACY_USDC_VAULT.toLowerCase(),
    )
    expect(legacyUsdcConfig?.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0xf42EED8F0d3326ad59fc1f5d4c4009B5F6B4D87c',
    )
  })

  it('resolves mainnet production and legacy HypoVault pool infos', () => {
    const productionWethPoolInfos = getVaultPoolInfos(
      MAINNET_PRODUCTION_WETH_VAULT,
      MAINNET_CHAIN_ID,
    )
    const mainnetV3Pool = MAINNET_ETH_USDC_5BPS_V3_PANOPTIC_POOL_ADDRESSES
    if (mainnetV3Pool === undefined) {
      throw new Error('Missing canonical mainnet ETH/USDC 5bps v3 pool')
    }
    expect(productionWethPoolInfos).toHaveLength(1)
    expect(productionWethPoolInfos[0]?.pool.toLowerCase()).toBe(
      mainnetV3Pool.panopticPool.toLowerCase(),
    )
    expect(getVaultPoolInfos(MAINNET_LEGACY_WETH_VAULT, MAINNET_CHAIN_ID)).toHaveLength(1)
    const productionUsdcPoolInfos = getVaultPoolInfos(
      MAINNET_PRODUCTION_USDC_VAULT,
      MAINNET_CHAIN_ID,
    )
    expect(productionUsdcPoolInfos).toHaveLength(1)
    expect(productionUsdcPoolInfos[0]?.pool.toLowerCase()).toBe(
      mainnetV3Pool.panopticPool.toLowerCase(),
    )
    expect(getVaultPoolInfos(MAINNET_LEGACY_USDC_VAULT, MAINNET_CHAIN_ID)).toHaveLength(1)
  })

  it('resolves the prepared Robinhood USDG vault config and pool infos', () => {
    const deployment = requireChainDeployment(ROBINHOOD_CHAIN_ID)
    const vault = deployment.hypovault.vaults.usdgPlpVault
    if (vault === undefined) {
      throw new Error('Missing Robinhood USDG PLP vault')
    }

    const config = getHypoVaultConfigForVault(vault, ROBINHOOD_CHAIN_ID)
    expect(config?.artifactSet).toBe('robinhood-prod')
    expect(config?.hypoVaultAddress).toBe(vault)
    expect(config?.deltaHedge?.timedRehedge).toBeUndefined()
    expect(getVaultPoolInfos(vault, ROBINHOOD_CHAIN_ID)).toEqual([
      {
        pool: ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES.panopticPool,
        token0: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
        token1: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
        maxPriceDeviation: 100,
        positionScanFromBlock: 72_457_529n,
      },
    ])
  })
})
