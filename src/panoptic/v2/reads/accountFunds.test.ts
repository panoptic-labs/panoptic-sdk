import { zeroAddress } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getAccountFunds } from './accountFunds'
import { getAccountBuyingPower } from './buyingPower'

const POOL = '0x1000000000000000000000000000000000000001' as const
const CT0 = '0x2000000000000000000000000000000000000002' as const
const CT1 = '0x3000000000000000000000000000000000000003' as const
const ACCOUNT = '0x4000000000000000000000000000000000000004' as const
const TOKEN0 = '0x5000000000000000000000000000000000000005' as const
const WETH = '0x6000000000000000000000000000000000000006' as const

const chain = vi.hoisted(() => ({
  tick: 0,
  legs: 0n,
  openIds: [] as bigint[] | null,
  token0: '' as string,
  token1: '' as string,
  erc20: {} as Record<string, bigint>,
  native: 0n,
  collateral: {
    collateralBalance0: 0n,
    requiredCollateral0: 0n,
    collateralBalance1: 0n,
    requiredCollateral1: 0n,
  },
}))

vi.mock('./buyingPower', () => ({
  getAccountBuyingPower: vi.fn(async () => ({
    ...chain.collateral,
    _meta: { blockNumber: 7n, blockHash: '0x', blockTimestamp: 0n },
  })),
}))

vi.mock('../sync/getTrackedPositionIds', () => ({
  getOpenPositionIds: vi.fn(async () => chain.openIds),
}))

const client = {
  getBlockNumber: async () => 7n,
  getBalance: async () => chain.native,
  readContract: async (p: { address: string; functionName: string }) => {
    switch (p.functionName) {
      case 'collateralToken0':
        return CT0
      case 'collateralToken1':
        return CT1
      case 'getCurrentTick':
        return chain.tick
      case 'numberOfLegs':
        return chain.legs
      case 'asset':
        return p.address === CT0 ? chain.token0 : chain.token1
      case 'balanceOf':
        return chain.erc20[p.address] ?? 0n
    }
    throw new Error(`unexpected ${p.functionName}`)
  },
}

const read = () =>
  getAccountFunds({
    client: client as never,
    chainId: 1n,
    poolAddress: POOL,
    account: ACCOUNT,
    wrappedNative: WETH,
  })

describe('getAccountFunds', () => {
  beforeEach(() => {
    chain.tick = 0
    chain.legs = 0n
    chain.openIds = []
    chain.token0 = TOKEN0
    chain.token1 = WETH
    chain.erc20 = {}
    chain.native = 0n
    chain.collateral = {
      collateralBalance0: 0n,
      requiredCollateral0: 0n,
      collateralBalance1: 0n,
      requiredCollateral1: 0n,
    }
    vi.mocked(getAccountBuyingPower).mockClear()
  })

  it('adds wallet balances of both tokens to collateral, cross-converted, and reports the requirement apart', async () => {
    chain.collateral = {
      collateralBalance0: 100n,
      requiredCollateral0: 30n,
      collateralBalance1: 100n,
      requiredCollateral1: 30n,
    }
    chain.erc20 = { [TOKEN0]: 5n, [WETH]: 7n }
    const funds = await read()
    // Tick 0 is price 1, so each denomination sums every source.
    expect(funds).toMatchObject({ funds0: 112n, funds1: 112n, required0: 30n, required1: 30n })
    expect(funds._meta.blockNumber).toBe(7n)
  })

  it('prices the positions the account already holds', async () => {
    chain.legs = 2n
    chain.openIds = [11n, 12n]
    await read()
    expect(vi.mocked(getAccountBuyingPower).mock.calls[0]?.[0].tokenIds).toEqual([11n, 12n])
  })

  it('does not scan for positions when the account holds none', async () => {
    chain.openIds = null
    await read()
    expect(vi.mocked(getAccountBuyingPower).mock.calls[0]?.[0].tokenIds).toEqual([])
  })

  it('fails rather than under-count when held positions cannot be recovered', async () => {
    chain.legs = 1n
    chain.openIds = null
    await expect(read()).rejects.toThrow(/open positions/)
  })

  it('counts native balance toward the wrapped native token and a native (v4) currency', async () => {
    chain.native = 11n
    chain.erc20 = { [WETH]: 2n }
    expect((await read()).funds1).toBe(13n)

    chain.token1 = zeroAddress
    chain.erc20 = {}
    expect((await read()).funds1).toBe(11n)
  })

  it('ignores native balance for unrelated tokens', async () => {
    chain.token1 = '0x7000000000000000000000000000000000000007'
    chain.native = 11n
    expect((await read()).funds1).toBe(0n)
  })

  it('converts the other token at the current price', async () => {
    chain.tick = 6932 // ~2 token1 per token0
    chain.erc20 = { [TOKEN0]: 1000n, [WETH]: 1000n }
    const funds = await read()
    expect(funds.funds1).toBeGreaterThan(2990n)
    expect(funds.funds1).toBeLessThan(3010n)
    expect(funds.funds0).toBeGreaterThan(1495n)
    expect(funds.funds0).toBeLessThan(1505n)
  })
})
