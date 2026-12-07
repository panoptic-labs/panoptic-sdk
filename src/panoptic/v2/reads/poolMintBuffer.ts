import type { Address, PublicClient } from 'viem'

import { panopticPoolV2Abi, riskEngineAbi } from '../../../generated'
import type { MintBufferRatio } from '../types/mintBuffer'
import { riskEngineMulticall } from './riskEngineDeployment'

/**
 * The mint-time buffer a pool's RiskEngine applies. Deployed engines are proxies
 * whose constants have no getter, so this resolves them like getRiskParameters does.
 */
export async function getPoolMintBuffer(params: {
  client: PublicClient
  poolAddress: Address
  blockNumber: bigint
}): Promise<MintBufferRatio> {
  const { client, poolAddress, blockNumber } = params
  const riskEngine = await client.readContract({
    address: poolAddress,
    abi: panopticPoolV2Abi,
    functionName: 'riskEngine',
    blockNumber,
  })
  const [numerator, denominator] = await riskEngineMulticall(client, {
    contracts: [
      { address: riskEngine, abi: riskEngineAbi, functionName: 'BP_DECREASE_BUFFER' },
      { address: riskEngine, abi: riskEngineAbi, functionName: 'DECIMALS' },
    ],
    blockNumber,
    allowFailure: false,
  })
  return { numerator: BigInt(numerator), denominator: BigInt(denominator) }
}
