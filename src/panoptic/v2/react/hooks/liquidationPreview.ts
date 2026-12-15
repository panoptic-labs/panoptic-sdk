import { useQuery } from '@tanstack/react-query'

import { getPostDispatchLiquidationPrices } from '../../reads/liquidationPreview'
import { getClientCacheScopeKey, getParamsCacheKey } from '../cacheScopes'
import { usePanopticContext } from '../provider'
import { queryKeys } from '../queryKeys'

export function usePostDispatchLiquidationPrices(
  params: Omit<Parameters<typeof getPostDispatchLiquidationPrices>[0], 'client'>,
  enabled = true,
) {
  const { publicClient, clientScope, chainId } = usePanopticContext()
  return useQuery({
    queryKey: [
      ...queryKeys.all,
      'postDispatchLiquidationPrices',
      chainId.toString(),
      getClientCacheScopeKey(publicClient, clientScope),
      getParamsCacheKey(params),
    ],
    queryFn: () => getPostDispatchLiquidationPrices({ ...params, client: publicClient }),
    enabled: enabled && params.positionIdList.length > 0,
    staleTime: 10_000,
    retry: false,
  })
}
