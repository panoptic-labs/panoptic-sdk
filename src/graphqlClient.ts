import { GraphQLClient } from 'graphql-request'

import { getSdk as getHypoVaultSdk } from './graphql/hypoVault-sdk.generated'
import { CHAIN_DEPLOYMENTS } from './hypoVault/chainDeployments'

export const chainToHypoVaultGraphQlAPI: Record<number, string> = {}

for (const deployment of Object.values(CHAIN_DEPLOYMENTS)) {
  if (deployment.subgraphs.hypovault !== undefined) {
    chainToHypoVaultGraphQlAPI[deployment.chainId] = deployment.subgraphs.hypovault
  }
}

// TODO: move Panoptic subgraph queries and sdk construction into SDK here

export function getHypoVaultGraphQLClient(chainId: number): ReturnType<typeof getHypoVaultSdk> {
  const apiUrl = chainToHypoVaultGraphQlAPI[chainId]
  if (apiUrl === undefined) {
    throw new Error(`Unsupported HypoVault subgraph chainId: ${chainId}`)
  }
  const client = new GraphQLClient(apiUrl)
  return getHypoVaultSdk(client)
}

export type HypoVaultGraphQLClient = ReturnType<typeof getHypoVaultGraphQLClient>
