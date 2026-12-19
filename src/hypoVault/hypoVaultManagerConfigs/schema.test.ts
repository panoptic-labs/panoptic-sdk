import { describe, expect, it } from 'vitest'

import {
  BASE_CHAIN_ID,
  MAINNET_CHAIN_ID,
  requireChainDeployment,
  ROBINHOOD_CHAIN_ID,
  ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES,
  SEPOLIA_CHAIN_ID,
} from '../chainDeployments'
import { MainnetLegacyUSDCPLPStrategistLeaves } from '../hypoVaultManagerArtifacts/MainnetLegacyUSDCPLPStrategistLeaves'
import { MainnetLegacyWETHPLPStrategistLeaves } from '../hypoVaultManagerArtifacts/MainnetLegacyWETHPLPStrategistLeaves'
import { MainnetUSDCPLPStrategistLeaves } from '../hypoVaultManagerArtifacts/MainnetUSDCPLPStrategistLeaves'
import {
  MainnetUSDCPLPLegacyVaultPoolInfos,
  MainnetUSDCPLPVaultPoolInfos,
} from '../hypoVaultManagerArtifacts/MainnetUSDCPLPVaultPoolInfos'
import { MainnetWETHPLPStrategistLeaves } from '../hypoVaultManagerArtifacts/MainnetWETHPLPStrategistLeaves'
import {
  MainnetWETHPLPLegacyVaultPoolInfos,
  MainnetWETHPLPVaultPoolInfos,
} from '../hypoVaultManagerArtifacts/MainnetWETHPLPVaultPoolInfos'
import {
  ROBINHOOD_USDG_PLP_COMPILED_POOL_POLICY,
  RobinhoodUSDGPLP5bpsStrategistLeaves,
  RobinhoodUSDGPLPStrategistLeaves,
} from '../hypoVaultManagerArtifacts/RobinhoodUSDGPLPStrategistLeaves'
import {
  HypoVaultManagerConfigSchema,
  UsdcPlpVaultBaseProdConfig,
  UsdcPlpVaultMainnetLegacyConfig,
  UsdcPlpVaultMainnetProdConfig,
  UsdcPlpVaultSepoliaDevConfig,
  UsdcPlpVaultSepoliaProdConfig,
  UsdgPlpVaultRobinhoodProdConfig,
  WethPlpVaultBaseProdConfig,
  WethPlpVaultMainnetLegacyConfig,
  WethPlpVaultMainnetProdConfig,
  WethPlpVaultSepoliaDevConfig,
  WethPlpVaultSepoliaProdConfig,
} from './index'

const BASE_MANUAL_TX_CONFIGS = [UsdcPlpVaultBaseProdConfig, WethPlpVaultBaseProdConfig]
const MAINNET_MANUAL_TX_CONFIGS = [
  UsdcPlpVaultMainnetProdConfig,
  UsdcPlpVaultMainnetLegacyConfig,
  WethPlpVaultMainnetProdConfig,
  WethPlpVaultMainnetLegacyConfig,
]

const SEPOLIA_MANUAL_TX_CONFIGS = [
  UsdcPlpVaultSepoliaDevConfig,
  UsdcPlpVaultSepoliaProdConfig,
  WethPlpVaultSepoliaDevConfig,
  WethPlpVaultSepoliaProdConfig,
]

const ALL_HYPOVAULT_CONFIGS = [
  ...BASE_MANUAL_TX_CONFIGS,
  ...MAINNET_MANUAL_TX_CONFIGS,
  ...SEPOLIA_MANUAL_TX_CONFIGS,
  UsdgPlpVaultRobinhoodProdConfig,
]

describe('HypoVaultManagerConfigSchema manualTxDefaults', () => {
  it('enables 24h timed rehedging only for production USDC configs', () => {
    const baseUsdc = HypoVaultManagerConfigSchema.parse(UsdcPlpVaultBaseProdConfig)
    const baseWeth = HypoVaultManagerConfigSchema.parse(WethPlpVaultBaseProdConfig)
    const mainnetUsdc = HypoVaultManagerConfigSchema.parse(UsdcPlpVaultMainnetProdConfig)

    expect(baseUsdc.manageCycleIntervalMs).toBe(86_400_000)
    expect(baseWeth.manageCycleIntervalMs).toBe(86_400_000)
    expect(baseUsdc.deltaHedge?.deltaThresholdBps).toBe(200n)
    expect(baseUsdc.deltaHedge?.timedRehedge).toEqual({
      elapsedMinutes: 1440,
      jitterMinutes: 60,
      deltaThresholdBps: 0n,
    })
    expect(mainnetUsdc.deltaHedge?.deltaThresholdBps).toBe(1500n)
    expect(mainnetUsdc.deltaHedge?.timedRehedge).toEqual({
      elapsedMinutes: 1440,
      jitterMinutes: 60,
      deltaThresholdBps: 0n,
    })
    expect(baseWeth.deltaHedge?.timedRehedge).toBeUndefined()
    expect(UsdgPlpVaultRobinhoodProdConfig.deltaHedge?.timedRehedge).toBeUndefined()
    for (const config of [
      UsdcPlpVaultMainnetLegacyConfig,
      WethPlpVaultMainnetProdConfig,
      WethPlpVaultMainnetLegacyConfig,
      ...SEPOLIA_MANUAL_TX_CONFIGS,
    ]) {
      expect(config.deltaHedge?.timedRehedge).toBeUndefined()
    }
  })

  it('freezes the Robinhood USDG option-selling parameters and policy', () => {
    const parsed = HypoVaultManagerConfigSchema.parse(UsdgPlpVaultRobinhoodProdConfig)
    const signatures = ROBINHOOD_USDG_PLP_COMPILED_POOL_POLICY.strategistLeafDefinitions.map(
      ({ functionSignature }) => functionSignature,
    )
    const targets = ROBINHOOD_USDG_PLP_COMPILED_POOL_POLICY.strategistLeafDefinitions.map(
      ({ target }) => target.toLowerCase(),
    )

    expect(parsed).toMatchObject({
      artifactSet: 'robinhood-prod',
      chainId: ROBINHOOD_CHAIN_ID,
      manageCycleIntervalMs: 600_000,
      maxBuyingPowerUsageBps: 6600,
      poolDeploymentBlock: 72_457_529,
      vaultAssetIndex: 1n,
      vaultCapInUnderlying: 100_000_000n,
      vaultCapInShares: 100_000_000_000_000n,
      deltaHedge: {
        targetDeltaBps: 6700n,
        deltaThresholdBps: 200n,
        maxHedgeSlots: 3,
      },
      reporting: {
        assetSymbol: 'USDG',
        vaultLabel: '0DTE +67∆ Covered Call Vault',
      },
    })
    expect(parsed.manualTxDefaults?.collateralAllocations).toEqual([
      {
        trackerAddress: ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES.collateralTracker1,
        allocationBps: 10_000,
      },
    ])
    expect(signatures).toHaveLength(13)
    expect(signatures.some((signature) => signature.includes('wrap'))).toBe(false)
    expect(signatures).toContain('deposit(uint256,address)')
    expect(signatures).toContain('withdraw(uint256,address,address)')
    expect(targets).toContain(
      ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES.collateralTracker0.toLowerCase(),
    )
    expect(targets).toContain(
      ROBINHOOD_SPY_USDG_5BPS_PANOPTIC_POOL_ADDRESSES.collateralTracker1.toLowerCase(),
    )
    expect(RobinhoodUSDGPLPStrategistLeaves.metadata.ManageRoot).toBe(
      RobinhoodUSDGPLP5bpsStrategistLeaves.metadata.ManageRoot,
    )
  })

  it('keeps every non-Robinhood target omitted and bounds explicit targets to 100%', () => {
    for (const config of ALL_HYPOVAULT_CONFIGS.filter(
      (config) => config !== UsdgPlpVaultRobinhoodProdConfig,
    )) {
      expect(config.deltaHedge?.targetDeltaBps).toBeUndefined()
    }

    expect(() =>
      HypoVaultManagerConfigSchema.parse({
        ...UsdgPlpVaultRobinhoodProdConfig,
        deltaHedge: {
          ...UsdgPlpVaultRobinhoodProdConfig.deltaHedge,
          targetDeltaBps: 10_001n,
        },
      }),
    ).toThrow()
  })

  it('rejects timed jitter that can make the effective interval non-positive', () => {
    expect(() =>
      HypoVaultManagerConfigSchema.parse({
        ...UsdcPlpVaultBaseProdConfig,
        deltaHedge: {
          ...UsdcPlpVaultBaseProdConfig.deltaHedge,
          timedRehedge: {
            elapsedMinutes: 30,
            jitterMinutes: 30,
            deltaThresholdBps: 0n,
          },
        },
      }),
    ).toThrow('timed rehedge jitterMinutes must be less than elapsedMinutes')
  })

  it('accepts manual collateral allocation defaults', () => {
    const parsed = HypoVaultManagerConfigSchema.parse(UsdcPlpVaultSepoliaDevConfig)
    const allocations = parsed.manualTxDefaults?.collateralAllocations ?? []
    expect(allocations.length).toBeGreaterThan(0)
    expect(allocations.reduce((sum, allocation) => sum + allocation.allocationBps, 0)).toBe(10000)
  })

  it('keeps Base configs at 100% default allocation', () => {
    for (const config of BASE_MANUAL_TX_CONFIGS) {
      const parsed = HypoVaultManagerConfigSchema.parse(config)
      const allocations = parsed.manualTxDefaults?.collateralAllocations ?? []
      expect(allocations.length).toBe(1)
      expect(allocations[0]?.allocationBps).toBe(10000)
      expect(allocations[0]?.trackerAddress.startsWith('0x')).toBe(true)
    }
  })

  it('keeps Sepolia configs at 100% default allocation', () => {
    for (const config of SEPOLIA_MANUAL_TX_CONFIGS) {
      const parsed = HypoVaultManagerConfigSchema.parse(config)
      const allocations = parsed.manualTxDefaults?.collateralAllocations ?? []
      expect(allocations.length).toBe(1)
      expect(allocations[0]?.allocationBps).toBe(10000)
      expect(allocations[0]?.trackerAddress.startsWith('0x')).toBe(true)
    }
  })

  it('keeps Mainnet configs at 100% default allocation', () => {
    for (const config of MAINNET_MANUAL_TX_CONFIGS) {
      const parsed = HypoVaultManagerConfigSchema.parse(config)
      const allocations = parsed.manualTxDefaults?.collateralAllocations ?? []
      expect(allocations.length).toBe(1)
      expect(allocations[0]?.allocationBps).toBe(10000)
      expect(allocations[0]?.trackerAddress.startsWith('0x')).toBe(true)
    }
  })

  it('enables unlimited below-cap deposit requests for every vault config', () => {
    for (const config of ALL_HYPOVAULT_CONFIGS) {
      const parsed = HypoVaultManagerConfigSchema.parse(config)
      expect(parsed.allowUnlimitedDepositRequestIfCapNotReached).toBe(true)
    }
  })

  it('sources key manager config addresses from chain deployment registry', () => {
    const baseDeployment = requireChainDeployment(BASE_CHAIN_ID)
    const deployment = requireChainDeployment(SEPOLIA_CHAIN_ID)
    const parsed = HypoVaultManagerConfigSchema.parse(UsdcPlpVaultSepoliaProdConfig)
    const baseParsed = HypoVaultManagerConfigSchema.parse(UsdcPlpVaultBaseProdConfig)
    const addresses = parsed.addresses
    const baseAddresses = baseParsed.addresses

    expect(addresses).toBeDefined()
    if (addresses === undefined) {
      throw new Error('Expected parsed addresses to be defined')
    }
    if (baseAddresses === undefined) {
      throw new Error('Expected base parsed addresses to be defined')
    }

    expect(parsed.hypoVaultAddress).toBe(deployment.hypovault.vaults.usdcPlpVault)
    expect(addresses.hypoVaultManagerWithMerkleVerification).toBe(
      deployment.hypovault.managers.usdcPlpVaultManager,
    )
    expect(addresses.ethUsdc500bpsV4PanopticPool).toBe(deployment.panoptic.pool.panopticPool)
    expect(baseParsed.hypoVaultAddress).toBe(baseDeployment.hypovault.vaults.usdcPlpVault)
    expect(baseAddresses.hypoVaultManagerWithMerkleVerification).toBe(
      baseDeployment.hypovault.managers.usdcPlpVaultManager,
    )
    expect(baseAddresses.ethUsdc500bpsV4PanopticPool).toBe(
      baseDeployment.panoptic.pool.panopticPool,
    )
  })

  it('resolves Ethereum mainnet prod configs to the new vault and pool artifacts', () => {
    const deployment = requireChainDeployment(MAINNET_CHAIN_ID)

    expect(WethPlpVaultMainnetProdConfig.artifactSet).toBe('mainnet-prod')
    expect(UsdcPlpVaultMainnetProdConfig.artifactSet).toBe('mainnet-prod')
    expect(WethPlpVaultMainnetProdConfig.hypoVaultAddress).toBe(
      '0xd4e2c720a760049cc4151bcf61e3a9348db9cd92',
    )
    expect(UsdcPlpVaultMainnetProdConfig.hypoVaultAddress).toBe(
      '0x236d0558f06cd60780b232d4Ec4c92d2cb7e4D18',
    )
    expect(WethPlpVaultMainnetProdConfig.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0xB6Fc48e658C9B1a7dbdFA51A5E153ab60BB2e04d',
    )
    expect(UsdcPlpVaultMainnetProdConfig.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0x2ce65016366ef7320078e0758D58Cf1038bc7C4e',
    )
    expect(WethPlpVaultMainnetProdConfig.addresses?.ethUsdc500bpsV4PanopticPool).toBe(
      '0x00000000563b70d704f4c6675a5f6ac989fbae13',
    )
    expect(WethPlpVaultMainnetProdConfig.addresses?.ethUsdc500bpsV4Collateral0).toBe(
      '0x1e46b0289B7E0F710E2Db8Ab87800dd782D624f7',
    )
    expect(UsdcPlpVaultMainnetProdConfig.addresses?.ethUsdc500bpsV4Collateral1).toBe(
      '0x12bF31955522BAC337D93e1bC0a39F68D8BDa216',
    )
    expect(WethPlpVaultMainnetProdConfig.poolDeploymentBlock).toBe(25_302_077)
    expect(UsdcPlpVaultMainnetProdConfig.poolDeploymentBlock).toBe(25_302_077)
    expect(WethPlpVaultMainnetProdConfig.vaultCapInUnderlying).toBe(200_000_000_000_000_000_000n)
    expect(WethPlpVaultMainnetProdConfig.vaultCapInShares).toBe(
      200_000_000_000_000_000_000_000_000n,
    )
    expect(UsdcPlpVaultMainnetProdConfig.vaultCapInUnderlying).toBe(500_000_000_000n)
    expect(UsdcPlpVaultMainnetProdConfig.vaultCapInShares).toBe(500_000_000_000_000_000n)
    expect(UsdcPlpVaultMainnetLegacyConfig.vaultCapInUnderlying).toBe(1_500_000_000_000n)
    expect(UsdcPlpVaultMainnetLegacyConfig.vaultCapInShares).toBe(1_500_000_000_000_000_000n)
    expect(MainnetWETHPLPStrategistLeaves.metadata.ManageRoot).toBe(
      '0x99baae2a0ddf55db31bf2e340856e6e76c87d37add86e95483bd7d1bad93e95c',
    )
    expect(MainnetUSDCPLPStrategistLeaves.metadata.ManageRoot).toBe(
      '0x29587b0f67aefbf4a11ecffe3bfb56ebef54e441df95fa260d44273d182027b7',
    )
    expect(MainnetWETHPLPVaultPoolInfos.vaultAddress).toBe(deployment.hypovault.vaults.wethPlpVault)
    expect(MainnetUSDCPLPVaultPoolInfos.vaultAddress).toBe(deployment.hypovault.vaults.usdcPlpVault)
    expect(MainnetWETHPLPVaultPoolInfos.poolInfos).toHaveLength(1)
    expect(MainnetUSDCPLPVaultPoolInfos.poolInfos).toHaveLength(1)
    expect(MainnetWETHPLPVaultPoolInfos.poolInfos[0]).toMatchObject({
      pool: '0x00000000009C7B687e833559e34503f64d7ed7c4',
      token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      maxPriceDeviation: 100,
      positionScanFromBlock: 25_631_480n,
    })
    expect(MainnetUSDCPLPVaultPoolInfos.poolInfos[0]).toMatchObject({
      pool: '0x00000000009C7B687e833559e34503f64d7ed7c4',
      token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      maxPriceDeviation: 100,
      positionScanFromBlock: 25_631_480n,
    })
    expect(WethPlpVaultMainnetProdConfig.automation).toEqual({
      primaryPool: '0x00000000009C7B687e833559e34503f64d7ed7c4',
      windDownPools: [],
    })
    expect(UsdcPlpVaultMainnetProdConfig.automation).toEqual({
      primaryPool: '0x00000000009C7B687e833559e34503f64d7ed7c4',
      windDownPools: [],
    })
  })

  it('resolves Ethereum mainnet legacy configs to beta vault and pool artifacts', () => {
    expect(WethPlpVaultMainnetLegacyConfig.vaultCapInUnderlying).toBe(75_000_000_000_000_000_000n)
    expect(WethPlpVaultMainnetLegacyConfig.vaultCapInShares).toBe(
      75_000_000_000_000_000_000_000_000n,
    )
    expect(WethPlpVaultMainnetLegacyConfig.artifactSet).toBe('mainnet-legacy')
    expect(UsdcPlpVaultMainnetLegacyConfig.artifactSet).toBe('mainnet-legacy')
    expect(WethPlpVaultMainnetLegacyConfig.hypoVaultAddress).toBe(
      '0x779a2aa634A004b3a3f3b322083744869BBC6D66',
    )
    expect(UsdcPlpVaultMainnetLegacyConfig.hypoVaultAddress).toBe(
      '0x963Fe9c93bc353602656ee4051A75114bA74d6c5',
    )
    expect(WethPlpVaultMainnetLegacyConfig.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0xcc80f113298DdF9D399323D5288aE5Eeaed20D44',
    )
    expect(UsdcPlpVaultMainnetLegacyConfig.addresses?.hypoVaultManagerWithMerkleVerification).toBe(
      '0xf42EED8F0d3326ad59fc1f5d4c4009B5F6B4D87c',
    )
    expect(WethPlpVaultMainnetLegacyConfig.addresses?.ethUsdc500bpsV4PanopticPool).toBe(
      '0x000000007588B488d180899cDEa2080a886D2441',
    )
    expect(WethPlpVaultMainnetLegacyConfig.addresses?.ethUsdc500bpsV4Collateral0).toBe(
      '0x6cd0186Fb4c32B6fD23279bBE0022506958216f9',
    )
    expect(WethPlpVaultMainnetLegacyConfig.addresses?.ethUsdc500bpsV4Collateral1).toBe(
      '0x6778d652A0BCe658C9a0E27D506eA20D179140e5',
    )
    expect(UsdcPlpVaultMainnetLegacyConfig.addresses?.ethUsdc500bpsV4Collateral0).toBe(
      '0x6cd0186Fb4c32B6fD23279bBE0022506958216f9',
    )
    expect(UsdcPlpVaultMainnetLegacyConfig.addresses?.ethUsdc500bpsV4Collateral1).toBe(
      '0x6778d652A0BCe658C9a0E27D506eA20D179140e5',
    )
    expect(WethPlpVaultMainnetLegacyConfig.manualTxDefaults?.collateralAllocations).toEqual([
      {
        trackerAddress: '0x6778d652A0BCe658C9a0E27D506eA20D179140e5',
        allocationBps: 10000,
      },
    ])
    expect(UsdcPlpVaultMainnetLegacyConfig.manualTxDefaults?.collateralAllocations).toEqual([
      {
        trackerAddress: '0x6cd0186Fb4c32B6fD23279bBE0022506958216f9',
        allocationBps: 10000,
      },
    ])
    expect(WethPlpVaultMainnetLegacyConfig.poolDeploymentBlock).toBe(24_822_309)
    expect(UsdcPlpVaultMainnetLegacyConfig.poolDeploymentBlock).toBe(24_822_309)
    expect(MainnetLegacyWETHPLPStrategistLeaves.metadata.ManageRoot).toBe(
      '0xd097509d7b1fc6f899a47b8d06f8a5e2b3337ee8b98e77ef612a1c54a79370c8',
    )
    expect(MainnetLegacyUSDCPLPStrategistLeaves.metadata.ManageRoot).toBe(
      '0x4df5c1b82729c2e070ab0923230e57bb0d0ee3a0f29159178c1315b4cb47d735',
    )
    expect(MainnetWETHPLPLegacyVaultPoolInfos.vaultAddress).toBe(
      '0x779a2aa634A004b3a3f3b322083744869BBC6D66',
    )
    expect(MainnetUSDCPLPLegacyVaultPoolInfos.vaultAddress).toBe(
      '0x963Fe9c93bc353602656ee4051A75114bA74d6c5',
    )
    expect(MainnetWETHPLPLegacyVaultPoolInfos.poolInfos[0]?.pool).toBe(
      '0x000000007588B488d180899cDEa2080a886D2441',
    )
    expect(MainnetWETHPLPLegacyVaultPoolInfos.poolInfos[0]?.maxPriceDeviation).toBe(5000)
    expect(MainnetWETHPLPLegacyVaultPoolInfos.poolInfos[0]?.positionScanFromBlock).toBe(24_822_309n)
    expect(MainnetUSDCPLPLegacyVaultPoolInfos.poolInfos[0]?.pool).toBe(
      '0x000000007588B488d180899cDEa2080a886D2441',
    )
    expect(MainnetUSDCPLPLegacyVaultPoolInfos.poolInfos[0]?.maxPriceDeviation).toBe(5000)
  })
})
