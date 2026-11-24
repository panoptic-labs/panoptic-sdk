import { type UseQueryResult, useQuery } from '@tanstack/react-query'
import { type Address, zeroAddress } from 'viem'

import { getShortOptionFeeMultipliers } from '../../reads/shortOptionFeeMultipliers'
import { getClientCacheScopeKey } from '../cacheScopes'
import { usePanopticContext } from '../provider'
import type { QueryOptions } from './reads'

export function useShortOptionFeeMultipliers(
  poolAddress: Address,
  queryAddress: Address,
  positions: Parameters<typeof getShortOptionFeeMultipliers>[0]['positions'],
  options?: QueryOptions,
): UseQueryResult<Awaited<ReturnType<typeof getShortOptionFeeMultipliers>>, Error> {
  const { publicClient, chainId, clientScope } = usePanopticContext()
  const positionInputs = positions.map((position) => ({
    tokenId: position.tokenId.toString(),
    positionSize: position.positionSize.toString(),
  }))
  return useQuery({
    queryKey: [
      'shortOptionFeeMultipliers',
      chainId.toString(),
      poolAddress,
      queryAddress,
      getClientCacheScopeKey(publicClient, clientScope),
      positionInputs,
    ],
    queryFn: () =>
      getShortOptionFeeMultipliers({
        client: publicClient,
        poolAddress,
        queryAddress,
        positions: positionInputs.map((position) => ({
          tokenId: BigInt(position.tokenId),
          positionSize: BigInt(position.positionSize),
        })),
      }),
    enabled:
      options?.enabled !== false &&
      poolAddress !== zeroAddress &&
      queryAddress !== zeroAddress &&
      positions.length > 0,
    staleTime: options?.staleTime,
    refetchInterval: options?.refetchInterval,
  })
}
