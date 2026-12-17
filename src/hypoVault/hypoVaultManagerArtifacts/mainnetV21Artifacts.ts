import { getAddress } from 'viem'

import { MAINNET_CHAIN_ID, requireChainDeployment } from '../chainDeployments'
import { createStrategistLeavesArtifact } from './createStrategistLeavesArtifact'
import {
  MAINNET_USDC_REPLACEMENT_ARTIFACTS,
  MAINNET_WETH_REPLACEMENT_ARTIFACTS,
} from './replacementPoolArtifacts'

const deployment =
  requireChainDeployment(MAINNET_CHAIN_ID).panoptic.additionalPools?.ethUsdc5bpsV3V21
if (deployment?.deploymentBlock === undefined) {
  throw new Error('Missing mainnet v2.1 USDC/WETH pool deployment')
}
const v21Deployment = deployment
const positionScanFromBlock = BigInt(deployment.deploymentBlock)

function additionalPoolArtifacts(current: typeof MAINNET_WETH_REPLACEMENT_ARTIFACTS) {
  const currentPoolInfo = current.vaultPoolInfos.poolInfos[0]
  if (currentPoolInfo === undefined || current.vaultPoolInfos.poolInfos.length !== 1) {
    throw new Error('Mainnet v2.1 authorization requires a single current pool')
  }
  const addresses = new Map([
    [current.deployment.panopticPool.toLowerCase(), v21Deployment.panopticPool],
    [current.deployment.collateralTracker0.toLowerCase(), v21Deployment.collateralTracker0],
    [current.deployment.collateralTracker1.toLowerCase(), v21Deployment.collateralTracker1],
  ])
  const definitions = current.strategistLeaves.leafs
    .filter((leaf) => leaf.Description !== '')
    .map((leaf) => ({
      description: leaf.Description,
      target: getAddress(leaf.TargetAddress),
      functionSignature: leaf.FunctionSignature,
      addressArguments: leaf.AddressArguments.map((address) => getAddress(address)),
      canSendValue: leaf.CanSendValue,
    }))
  const additionalDefinitions = definitions
    .filter(
      ({ target, addressArguments }) =>
        addresses.has(target.toLowerCase()) ||
        addressArguments.some((address) => addresses.has(address.toLowerCase())),
    )
    .map((definition) => ({
      ...definition,
      target: addresses.get(definition.target.toLowerCase()) ?? definition.target,
      addressArguments: definition.addressArguments.map(
        (address) => addresses.get(address.toLowerCase()) ?? address,
      ),
    }))
  const metadata = current.strategistLeaves.metadata
  const strategistLeaves = createStrategistLeavesArtifact(
    {
      accountantAddress: getAddress(metadata.AccountantAddress),
      boringVaultAddress: getAddress(metadata.BoringVaultAddress),
      decoderAndSanitizerAddress: getAddress(metadata.DecoderAndSanitizerAddress),
      managerAddress: getAddress(metadata.ManagerAddress),
    },
    [...definitions, ...additionalDefinitions],
  )

  return {
    deployment: v21Deployment,
    strategistLeaves,
    vaultPoolInfos: {
      vaultAddress: current.vaultPoolInfos.vaultAddress,
      poolInfos: [
        { ...currentPoolInfo, maxPriceDeviation: 250 },
        {
          ...currentPoolInfo,
          pool: v21Deployment.panopticPool,
          positionScanFromBlock,
          maxPriceDeviation: 250,
        },
      ],
    },
    automation: {
      primaryPool: v21Deployment.panopticPool,
      windDownPools: [currentPoolInfo.pool],
    },
  }
}

export const MAINNET_WETH_V21_ARTIFACTS = additionalPoolArtifacts(
  MAINNET_WETH_REPLACEMENT_ARTIFACTS,
)
export const MAINNET_USDC_V21_ARTIFACTS = additionalPoolArtifacts(
  MAINNET_USDC_REPLACEMENT_ARTIFACTS,
)
