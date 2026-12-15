// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { PublicClient } from 'viem'
import { expect, it, vi } from 'vitest'

import { getPostDispatchLiquidationPrices } from '../../reads/liquidationPreview'
import { getWithdrawalPreview } from '../../reads/withdrawalPreview'
import { PanopticProvider } from '../provider'
import { usePostDispatchLiquidationPrices } from './liquidationPreview'
import { useWithdrawalPreview } from './withdrawalPreview'

vi.mock('../../reads/liquidationPreview', () => ({
  getPostDispatchLiquidationPrices: vi.fn(),
}))
vi.mock('../../reads/withdrawalPreview', () => ({
  getWithdrawalPreview: vi.fn(),
}))

const ADDR = '0x1111111111111111111111111111111111111111' as const
const META = { blockNumber: 100n, blockHash: '0x01' as const, blockTimestamp: 1n }

it('serializes bigint inputs safely with TanStack Query default queryKeyHashFn', async () => {
  vi.mocked(getPostDispatchLiquidationPrices).mockResolvedValue({
    lowerTick: -200n,
    upperTick: 200n,
    hasLiquidationBoundary: true,
    isLiquidatable: true,
    _meta: META,
  })
  vi.mocked(getWithdrawalPreview).mockResolvedValue({
    usageBps: 5000n,
    _meta: META,
  })

  // Default QueryClient without a custom bigint-aware queryKeyHashFn
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const client = {} as PublicClient
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <PanopticProvider publicClient={client} chainId={1n}>
          {children}
        </PanopticProvider>
      </QueryClientProvider>
    )
  }

  const liqHook = renderHook(
    () =>
      usePostDispatchLiquidationPrices({
        poolAddress: ADDR,
        queryAddress: ADDR,
        account: ADDR,
        positionIdList: [101n],
        finalPositionIdList: [101n],
        positionSizes: [1_000n],
        tickLimits: [[-887272, 887272, 0]],
        builderCode: 0n,
      }),
    { wrapper },
  )

  const withdrawHook = renderHook(
    () =>
      useWithdrawalPreview({
        poolAddress: ADDR,
        collateralTrackerAddress: ADDR,
        queryAddress: ADDR,
        account: ADDR,
        assets: 500n,
        positionIdList: [101n],
      }),
    { wrapper },
  )

  await waitFor(() => expect(liqHook.result.current.isSuccess).toBe(true))
  await waitFor(() => expect(withdrawHook.result.current.isSuccess).toBe(true))

  expect(liqHook.result.current.data?.lowerTick).toBe(-200n)
  expect(withdrawHook.result.current.data?.usageBps).toBe(5000n)

  liqHook.unmount()
  withdrawHook.unmount()
  queryClient.clear()
})
