import { type Address, type Hex, encodeAbiParameters, getAddress, keccak256 } from 'viem'

import { MAINNET_CHAIN_ID, requireChainDeployment, ROBINHOOD_CHAIN_ID } from './chainDeployments'
import {
  MainnetUSDCPLPPreviousVaultPoolInfos,
  MainnetUSDCPLPV3AuthorizedVaultPoolInfos,
  MainnetUSDCPLPVaultPoolInfos,
} from './hypoVaultManagerArtifacts/MainnetUSDCPLPVaultPoolInfos'
import {
  MAINNET_USDC_V21_ARTIFACTS,
  MAINNET_WETH_V21_ARTIFACTS,
} from './hypoVaultManagerArtifacts/mainnetV21Artifacts'
import {
  MainnetWETHPLPPreviousVaultPoolInfos,
  MainnetWETHPLPV3AuthorizedVaultPoolInfos,
  MainnetWETHPLPVaultPoolInfos,
} from './hypoVaultManagerArtifacts/MainnetWETHPLPVaultPoolInfos'
import {
  MAINNET_USDC_REPLACEMENT_ARTIFACTS,
  MAINNET_WETH_REPLACEMENT_ARTIFACTS,
  ROBINHOOD_USDG_REPLACEMENT_ARTIFACTS,
} from './hypoVaultManagerArtifacts/replacementPoolArtifacts'
import { RobinhoodUSDGPLP5bpsStrategistLeaves } from './hypoVaultManagerArtifacts/RobinhoodUSDGPLPStrategistLeaves'
import {
  RobinhoodUSDGPLP5bpsVaultPoolInfos,
  RobinhoodUSDGPLP30bpsVaultPoolInfos,
} from './hypoVaultManagerArtifacts/RobinhoodUSDGPLPVaultPoolInfos'
import type { PoolInfo } from './utils/buildManagerInput'

const MAINNET_DEPLOYMENT = requireChainDeployment(MAINNET_CHAIN_ID)
const MAINNET_POOL_RETIREMENT_BLOCK = 25_898_997n
const MAINNET_POOL_RETIREMENT_TRANSACTION =
  '0xfca6a6dd0f081649dd6f50496175a58e6a119d574b594390beab23618b05ba2c' as const
export const MAINNET_REPLACEMENT_POOL_ACTIVATION_BLOCK = 26_191_216n
export const MAINNET_REPLACEMENT_POOL_ACTIVATION_TRANSACTION =
  '0xc498e22a62c6281fabf05af114abc4914b00c89db07c9c207b20d293dce30de7' as const
export const MAINNET_V21_POOL_ACTIVATION_BLOCK = 26_652_864n
export const MAINNET_V21_POOL_ACTIVATION_TRANSACTION =
  '0x85c04ca79d76301f04765ea2ac25d657ba3e6ea841fc04b312f82a7ec8394a60' as const
export const ROBINHOOD_USDG_VAULT_DEPLOYMENT_BLOCK = 63_972_776n
const ROBINHOOD_USDG_VAULT_DEPLOYMENT_TRANSACTION =
  '0x738c8a6d30a45f9b71d2d6260aa1c04aff558489631b3a9c6ccd5f49e0f57df4' as const
export const ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_BLOCK = 78_163_813n
export const ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_TRANSACTION =
  '0x1286b4dc49f88741b1c05619e5dd4f3d6a7f187bbbaae309f84c9e926dfcf743' as const

export const ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_BLOCK = 87_303_483n
export const ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_TRANSACTION =
  '0x1bb0334dd9c763da17d57995ec60b4aada2b49e5f899b18c2cb00f6b5c3e86b2' as const

const POOL_INFO_ARRAY_ABI = {
  type: 'tuple[]',
  components: [
    { name: 'pool', type: 'address' },
    { name: 'token0', type: 'address' },
    { name: 'token1', type: 'address' },
    { name: 'maxPriceDeviation', type: 'int24' },
  ],
} as const

export type VaultPoolConfiguration = {
  readonly activationBlockNumber: bigint
  readonly transactionHash: Hex
  readonly poolInfos: readonly PoolInfo[]
  readonly poolHash: Hex
}

export type VaultManagerRootTransition = {
  readonly activationBlockNumber: bigint
  readonly transactionHash: Hex
  readonly manageRoot: Hex
}

export type MainnetVaultPoolConfiguration = VaultPoolConfiguration
export type MainnetVaultManagerRootTransition = VaultManagerRootTransition

type VaultHistory = {
  readonly vaultAddress: Address
  readonly poolConfigurations: readonly VaultPoolConfiguration[]
  readonly managerRootTransitions: readonly VaultManagerRootTransition[]
}

function hashPoolInfos(poolInfos: readonly PoolInfo[]): Hex {
  return keccak256(
    encodeAbiParameters(
      [POOL_INFO_ARRAY_ABI],
      [
        poolInfos.map((poolInfo) => ({
          pool: getAddress(poolInfo.pool),
          token0: getAddress(poolInfo.token0),
          token1: getAddress(poolInfo.token1),
          maxPriceDeviation: poolInfo.maxPriceDeviation,
        })),
      ],
    ),
  )
}

function poolConfiguration(
  activationBlockNumber: bigint,
  transactionHash: Hex,
  poolInfos: readonly PoolInfo[],
): MainnetVaultPoolConfiguration {
  return {
    activationBlockNumber,
    transactionHash,
    poolInfos,
    poolHash: hashPoolInfos(poolInfos),
  }
}

const wethInitialPoolInfos = MainnetWETHPLPPreviousVaultPoolInfos.poolInfos
const usdcInitialPoolInfos = MainnetUSDCPLPPreviousVaultPoolInfos.poolInfos.slice(0, 1)
const usdcTwoPoolInitialDeviation = MainnetUSDCPLPPreviousVaultPoolInfos.poolInfos.map(
  (poolInfo, index) => (index === 1 ? { ...poolInfo, maxPriceDeviation: 100 } : poolInfo),
)

/**
 * Mainnet production vault authorization history reconstructed from:
 * - every `updateHashes` call into the accountant (transaction traces), and
 * - every `ManageRootUpdated` event for each production strategist.
 *
 * Manager roots are retained as audit metadata. `computeNAV` only consumes the
 * accountant pool configuration, so share-price reconstruction deliberately
 * does not require historical Merkle leaves.
 */
const MAINNET_VAULT_HISTORIES: readonly VaultHistory[] = [
  {
    vaultAddress: MAINNET_DEPLOYMENT.hypovault.vaults.wethPlpVault,
    poolConfigurations: [
      poolConfiguration(
        25_296_753n,
        '0xdb7ed1d63d3f3b158fca070bdbf8d0268ed8e5c398cae772a1facb40987a838e',
        wethInitialPoolInfos,
      ),
      poolConfiguration(
        25_704_951n,
        '0xb6d62abb10728655c4c9b612abcd82af9e93c5906357eb6be41cabb224b32118',
        MainnetWETHPLPV3AuthorizedVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_POOL_RETIREMENT_BLOCK,
        MAINNET_POOL_RETIREMENT_TRANSACTION,
        MainnetWETHPLPVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        MAINNET_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        MAINNET_WETH_REPLACEMENT_ARTIFACTS.vaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_V21_POOL_ACTIVATION_BLOCK,
        MAINNET_V21_POOL_ACTIVATION_TRANSACTION,
        MAINNET_WETH_V21_ARTIFACTS.vaultPoolInfos.poolInfos,
      ),
    ],
    managerRootTransitions: [
      {
        activationBlockNumber: 25_296_743n,
        transactionHash: '0xe809d2b0d67da62888967ba15b75168154b1dfe3036f9d7801ce4c2589091226',
        manageRoot: '0xcd0defea21f2f5625ba2d231bce9500ad31a12181821c3e44a9eab8091726ef9',
      },
      {
        activationBlockNumber: 25_303_785n,
        transactionHash: '0xa4deca842f0ce6ed3f95eecc07820869466349df2af78f5d4d9a3b5fac2867b1',
        manageRoot: '0x14c4c96cc3730452ce71a447bdde6132f81acec862098a9ddd5e086805046a07',
      },
      {
        activationBlockNumber: 25_704_951n,
        transactionHash: '0xb6d62abb10728655c4c9b612abcd82af9e93c5906357eb6be41cabb224b32118',
        manageRoot: '0x4d2fb008ac93d2a363881e31e65f31bacbefef39efb44cf2f95b65cf49c65c7d',
      },
      {
        activationBlockNumber: MAINNET_POOL_RETIREMENT_BLOCK,
        transactionHash: MAINNET_POOL_RETIREMENT_TRANSACTION,
        manageRoot: '0x99baae2a0ddf55db31bf2e340856e6e76c87d37add86e95483bd7d1bad93e95c',
      },
      {
        activationBlockNumber: MAINNET_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        transactionHash: MAINNET_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        manageRoot: MAINNET_WETH_REPLACEMENT_ARTIFACTS.strategistLeaves.metadata.ManageRoot,
      },
      {
        activationBlockNumber: MAINNET_V21_POOL_ACTIVATION_BLOCK,
        transactionHash: MAINNET_V21_POOL_ACTIVATION_TRANSACTION,
        manageRoot: MAINNET_WETH_V21_ARTIFACTS.strategistLeaves.metadata.ManageRoot,
      },
    ],
  },
  {
    vaultAddress: MAINNET_DEPLOYMENT.hypovault.vaults.usdcPlpVault,
    poolConfigurations: [
      poolConfiguration(
        25_296_798n,
        '0x37f7ea4ec78c071b6301576745b22f411ac729363fab4202213c7191d89f48c6',
        usdcInitialPoolInfos,
      ),
      poolConfiguration(
        25_332_015n,
        '0xbe29b782e3aab5cb28476248ff4f5ea67cb6adc16bb5488ec7a1a27f07e59752',
        usdcTwoPoolInitialDeviation,
      ),
      poolConfiguration(
        25_332_931n,
        '0xb0cc8525abcf3c507eb46e8654250cc67e500886f031adec8cfb5b0baf7c2028',
        MainnetUSDCPLPPreviousVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        25_704_951n,
        '0xb6d62abb10728655c4c9b612abcd82af9e93c5906357eb6be41cabb224b32118',
        MainnetUSDCPLPV3AuthorizedVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_POOL_RETIREMENT_BLOCK,
        MAINNET_POOL_RETIREMENT_TRANSACTION,
        MainnetUSDCPLPVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        MAINNET_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        MAINNET_USDC_REPLACEMENT_ARTIFACTS.vaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        MAINNET_V21_POOL_ACTIVATION_BLOCK,
        MAINNET_V21_POOL_ACTIVATION_TRANSACTION,
        MAINNET_USDC_V21_ARTIFACTS.vaultPoolInfos.poolInfos,
      ),
    ],
    managerRootTransitions: [
      {
        activationBlockNumber: 25_296_786n,
        transactionHash: '0x76ffd4204aa7ce84195d22254d0450f1438656d1da034d54ac267c2636b0a06d',
        manageRoot: '0xe00ec1dbc941e12239b487765793e966350d795b11092d1cfbcb894be46c40d4',
      },
      {
        activationBlockNumber: 25_303_784n,
        transactionHash: '0xea67b8b3ab2cdee17ec79f7d59268468dd7b91774d318f219e5b405246617293',
        manageRoot: '0x215542d18c9cf442c62bc3a06dbe8d8d9bc893e5d97e70b675e5c8b1721c6e29',
      },
      {
        activationBlockNumber: 25_332_022n,
        transactionHash: '0xec02bfbfaa10325189ca751d2cf2412b6004910e65f43d40418bd0e12e7c40d1',
        manageRoot: '0xed7d4ae055fd62c6edc93bd676456748f52fe4f4b78f60ab3ef6394bacc31b5d',
      },
      {
        activationBlockNumber: 25_704_951n,
        transactionHash: '0xb6d62abb10728655c4c9b612abcd82af9e93c5906357eb6be41cabb224b32118',
        manageRoot: '0x3223880461fe3e61dc96d9d81579ae943507ec95f17cba100b462cec53967e14',
      },
      {
        activationBlockNumber: MAINNET_POOL_RETIREMENT_BLOCK,
        transactionHash: MAINNET_POOL_RETIREMENT_TRANSACTION,
        manageRoot: '0x29587b0f67aefbf4a11ecffe3bfb56ebef54e441df95fa260d44273d182027b7',
      },
      {
        activationBlockNumber: MAINNET_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        transactionHash: MAINNET_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        manageRoot: MAINNET_USDC_REPLACEMENT_ARTIFACTS.strategistLeaves.metadata.ManageRoot,
      },
      {
        activationBlockNumber: MAINNET_V21_POOL_ACTIVATION_BLOCK,
        transactionHash: MAINNET_V21_POOL_ACTIVATION_TRANSACTION,
        manageRoot: MAINNET_USDC_V21_ARTIFACTS.strategistLeaves.metadata.ManageRoot,
      },
    ],
  },
] as const

const ROBINHOOD_VAULT_HISTORIES: readonly VaultHistory[] = [
  {
    vaultAddress: RobinhoodUSDGPLP30bpsVaultPoolInfos.vaultAddress,
    poolConfigurations: [
      poolConfiguration(
        ROBINHOOD_USDG_VAULT_DEPLOYMENT_BLOCK,
        ROBINHOOD_USDG_VAULT_DEPLOYMENT_TRANSACTION,
        RobinhoodUSDGPLP30bpsVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_BLOCK,
        ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_TRANSACTION,
        RobinhoodUSDGPLP5bpsVaultPoolInfos.poolInfos,
      ),
      poolConfiguration(
        ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        ROBINHOOD_USDG_REPLACEMENT_ARTIFACTS.vaultPoolInfos.poolInfos,
      ),
    ],
    managerRootTransitions: [
      {
        activationBlockNumber: ROBINHOOD_USDG_VAULT_DEPLOYMENT_BLOCK,
        transactionHash: ROBINHOOD_USDG_VAULT_DEPLOYMENT_TRANSACTION,
        manageRoot: '0x5ef821042a85fea05901e4612e8a8d60efd2468ca08f0810d5691e23ea98967f',
      },
      {
        activationBlockNumber: ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_BLOCK,
        transactionHash: ROBINHOOD_SPY_USDG_5BPS_ACTIVATION_TRANSACTION,
        manageRoot: RobinhoodUSDGPLP5bpsStrategistLeaves.metadata.ManageRoot,
      },
      {
        activationBlockNumber: ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_BLOCK,
        transactionHash: ROBINHOOD_REPLACEMENT_POOL_ACTIVATION_TRANSACTION,
        manageRoot: ROBINHOOD_USDG_REPLACEMENT_ARTIFACTS.strategistLeaves.metadata.ManageRoot,
      },
    ],
  },
] as const

function copyPoolConfiguration(configuration: VaultPoolConfiguration): VaultPoolConfiguration {
  return {
    ...configuration,
    poolInfos: configuration.poolInfos.map((poolInfo) => ({ ...poolInfo })),
  }
}

function copyManagerRootTransition(
  transition: VaultManagerRootTransition,
): VaultManagerRootTransition {
  return { ...transition }
}

function copyHistory(history: VaultHistory): VaultHistory {
  return {
    ...history,
    poolConfigurations: history.poolConfigurations.map(copyPoolConfiguration),
    managerRootTransitions: history.managerRootTransitions.map(copyManagerRootTransition),
  }
}

function findHistory(chainId: number, vaultAddress: Address): VaultHistory | null {
  const histories =
    chainId === MAINNET_CHAIN_ID
      ? MAINNET_VAULT_HISTORIES
      : chainId === ROBINHOOD_CHAIN_ID
        ? ROBINHOOD_VAULT_HISTORIES
        : null
  if (histories === null) return null
  const normalizedVault = vaultAddress.toLowerCase()
  const history = histories.find(
    (candidate) => candidate.vaultAddress.toLowerCase() === normalizedVault,
  )
  return history === undefined ? null : copyHistory(history)
}

function latestAtBlock<T extends { readonly activationBlockNumber: bigint }>(
  values: readonly T[],
  blockNumber: bigint,
): T | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]
    if (value !== undefined && blockNumber >= value.activationBlockNumber) return { ...value }
  }
  return null
}

export function getVaultPoolConfigurationAtBlock({
  chainId,
  vaultAddress,
  blockNumber,
}: {
  chainId: number
  vaultAddress: Address
  blockNumber: bigint
}): VaultPoolConfiguration | null {
  const history = findHistory(chainId, vaultAddress)
  return history === null ? null : latestAtBlock(history.poolConfigurations, blockNumber)
}

export function getVaultManagerRootAtBlock({
  chainId,
  vaultAddress,
  blockNumber,
}: {
  chainId: number
  vaultAddress: Address
  blockNumber: bigint
}): VaultManagerRootTransition | null {
  const history = findHistory(chainId, vaultAddress)
  return history === null ? null : latestAtBlock(history.managerRootTransitions, blockNumber)
}

export function getVaultPoolConfigurationHistory({
  chainId,
  vaultAddress,
}: {
  chainId: number
  vaultAddress: Address
}): readonly VaultPoolConfiguration[] | null {
  return findHistory(chainId, vaultAddress)?.poolConfigurations ?? null
}

export function getVaultManagerRootHistory({
  chainId,
  vaultAddress,
}: {
  chainId: number
  vaultAddress: Address
}): readonly VaultManagerRootTransition[] | null {
  return findHistory(chainId, vaultAddress)?.managerRootTransitions ?? null
}

export const getMainnetVaultPoolConfigurationAtBlock = getVaultPoolConfigurationAtBlock
export const getMainnetVaultManagerRootAtBlock = getVaultManagerRootAtBlock
export const getMainnetVaultPoolConfigurationHistory = getVaultPoolConfigurationHistory
export const getMainnetVaultManagerRootHistory = getVaultManagerRootHistory
