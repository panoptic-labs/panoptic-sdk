import { type Address, type PublicClient, decodeFunctionData, zeroAddress } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import { HypoVaultAbi } from '../abis/HypoVault'
import { personalFulfillments, vaultActivity } from './history'
import { findWithdrawalMaximum, marketWithdrawalContract, withdrawalLimit } from './market'
import { quoteVaultWithdrawal, vaultWithdrawalContract } from './vault'

const snapshot = vi.hoisted(() => vi.fn())
vi.mock('../hypoVault/sharePrice/snapshot', () => ({ fetchVaultSharePriceSnapshot: snapshot }))
vi.mock('../hypoVault/utils/vaultManagerInput', () => ({
  resolveVaultPoolInfosAtBlock: async () => [],
}))

const owner: Address = '0x1111111111111111111111111111111111111111'
describe('maximum market withdrawals', () => {
  const token = { symbol: 'USDG', decimals: 6, tracker: zeroAddress }
  const blocked = { shares: 1n, assets: 4n, free: 0n, available: 0n }
  it('distinguishes dust, rounding, no balance and reserved liquidity', () => {
    expect(withdrawalLimit(token, false, blocked)).toBe('dust')
    expect(withdrawalLimit(token, false, { ...blocked, assets: 0n })).toBe('rounding')
    expect(withdrawalLimit(token, false, { ...blocked, shares: 0n })).toBe('empty')
    expect(withdrawalLimit(token, false, { ...blocked, assets: 20_001n })).toBe('liquidity')
    expect(withdrawalLimit(token, true, blocked)).toBe('liquidity')
    expect(
      withdrawalLimit({ ...token, symbol: 'ETH', decimals: 18 }, false, {
        ...blocked,
        assets: 5000000000000n,
      }),
    ).toBe('dust')
    expect(withdrawalLimit(token, false, { ...blocked, free: 10n, available: 4n })).toBe(4n)
    expect(withdrawalLimit(token, true, { ...blocked, free: 3n })).toBe(3n)
  })
  it('uses exact integer units and only returns an amount that simulated successfully', async () => {
    const cap = 2n ** 69n + 17n
    expect(
      await findWithdrawalMaximum(2n ** 72n, async (n) => (n <= cap ? 'ok' : 'AccountInsolvent')),
    ).toBe(cap)
    expect(await findWithdrawalMaximum(1n, async () => 'AccountInsolvent')).toBe('collateral')
    expect(await findWithdrawalMaximum(4n, async (n) => (n === 1n ? 'ok' : 'unexpected'))).toBe(
      'unknown',
    )
    await expect(
      findWithdrawalMaximum(4n, async () => {
        throw new Error('rpc')
      }),
    ).rejects.toThrow('rpc')
  })
  it('binds receiver and owner to the wallet in both overloads', () => {
    expect(marketWithdrawalContract(zeroAddress, owner, 5n, []).args).toEqual([5n, owner, owner])
    expect(marketWithdrawalContract(zeroAddress, owner, 5n, [7n, 9n]).args).toEqual([
      5n,
      owner,
      owner,
      [7n, 9n],
      false,
    ])
    expect(() => marketWithdrawalContract(zeroAddress, owner, 0n, [])).toThrow()
  })
})
describe('vault withdrawals', () => {
  it('splits range errors down to single blocks and propagates failed reads', async () => {
    const range = new Error('block range greater than provider limit')
    const request = vi.fn().mockRejectedValueOnce(range).mockResolvedValue([])
    const client = { request } as unknown as PublicClient
    const read = (start: bigint) =>
      vaultActivity({ client, account: owner, blockNumber: 2n }, [zeroAddress], start)
    await expect(read(1n)).resolves.toEqual([])
    expect(request.mock.calls.map(([{ params }]) => params[0])).toMatchObject([
      { fromBlock: '0x1', toBlock: '0x2' },
      { fromBlock: '0x1', toBlock: '0x1' },
      { fromBlock: '0x2', toBlock: '0x2' },
    ])
    request.mockRejectedValueOnce(range)
    await expect(read(2n)).rejects.toBe(range)
    request.mockRejectedValueOnce(new Error('RPC unavailable'))
    await expect(read(1n)).rejects.toThrow('RPC unavailable')
    expect(request).toHaveBeenCalledTimes(5)
  })

  function quote(shares = 0n, pending = 0n) {
    const multicall = vi
      .fn()
      .mockResolvedValueOnce([1n, 0n, 1n, zeroAddress, zeroAddress, 6, 1000])
      .mockResolvedValueOnce(['USDC', 6])
      .mockResolvedValueOnce([0n])
      .mockResolvedValueOnce([
        [shares, 300n, false],
        [pending, 0n, false],
      ])
      .mockResolvedValueOnce([[10n, 1000n, 5n]])
    return quoteVaultWithdrawal({
      client: { multicall } as unknown as PublicClient,
      chainId: 1,
      account: owner,
      address: zeroAddress,
      blockNumber: 3n,
    })
  }

  it.each([
    ['computeNAV', false],
    ['computeNAVStateOverride', true],
  ] as const)('values available and pending shares from %s', async (navSource, fallback) => {
    snapshot.mockResolvedValueOnce({
      navSource,
      sharePrice: '1.5',
      nav: 179n,
      assetsDeposited: 20n,
      reservedWithdrawalAssets: 10n,
      shares: 100n,
    })
    await expect(quote(0n, 9n)).resolves.toMatchObject({
      estimated: 1n,
      pendingEstimate: 13n,
      estimateUsesOracleFallback: fallback,
      ready: 0n,
      plan: { action: 'request', shares: 1n, epochs: [] },
    })
    expect(snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ blockNumber: 3n }))
  })

  it('leaves estimates unavailable when the fallback produces no share price', async () => {
    snapshot.mockResolvedValueOnce({
      navSource: 'computeNAVStateOverride',
      sharePrice: null,
      shares: 0n,
    })
    await expect(quote(0n, 9n)).resolves.toMatchObject({
      estimated: null,
      pendingEstimate: null,
      estimateUsesOracleFallback: false,
    })
  })

  it('prorates basis before rounding individual shares and prioritizes the claim', async () => {
    snapshot.mockRejectedValueOnce(new Error('No price'))
    await expect(quote(3n)).resolves.toMatchObject({
      pending: 2n,
      fee: 5n,
      ready: 195n,
      plan: { action: 'claim', epochs: [0n], shares: 0n },
    })
  })

  it('allows a share-only request when the price is unknown but blocks a known zero estimate', async () => {
    snapshot.mockRejectedValueOnce(new Error('No price'))
    await expect(quote()).resolves.toMatchObject({
      estimated: null,
      plan: { action: 'request', epochs: [], shares: 1n },
    })
    snapshot.mockResolvedValueOnce({
      navSource: 'computeNAV',
      sharePrice: '0.1',
      nav: 9n,
      assetsDeposited: 0n,
      reservedWithdrawalAssets: 0n,
      shares: 100n,
    })
    await expect(quote()).resolves.toMatchObject({ estimated: 0n, plan: null })
  })

  const entry = {
    address: zeroAddress,
    hash: '0x01',
    shares: true,
    index: 0,
    amount: 30n,
    event: 'WithdrawalRequested',
    block: 1n,
  } as const
  const first = {
    ...entry,
    hash: '0x02',
    event: 'WithdrawalsFulfilled',
    block: 3n,
    total: 100n,
    amount: 50n,
  } as const
  const second = { ...first, hash: '0x03', block: 4n, total: 50n } as const
  it('attributes only the user portion, carrying partial fulfillments forward in log order', () => {
    const cancelled = { ...entry, event: 'WithdrawalCancelled', block: 2n, amount: 10n }
    const executed = { ...entry, event: 'WithdrawalExecuted', block: 5n, amount: 10n }
    expect(
      personalFulfillments([executed, cancelled, entry], [second, first]).map((e) => [
        e.hash,
        e.event,
        e.amount,
      ]),
    ).toEqual([
      ['0x02', 'WithdrawalPartiallyFulfilled', 10n],
      ['0x03', 'WithdrawalsFulfilled', 10n],
    ])
    expect(personalFulfillments([entry, { ...cancelled, amount: 30n }], [first, second])).toEqual(
      [],
    )
    expect(personalFulfillments([{ ...entry, block: 4n, index: 1 }], [first, second])).toEqual([])
  })
  it('executes queued deposits before requesting all shares and pays fulfilled epochs to the same owner', () => {
    const calls = (plan: Parameters<typeof vaultWithdrawalContract>[2]) =>
      vaultWithdrawalContract(zeroAddress, owner, plan).args[0].map((data) =>
        decodeFunctionData({ abi: HypoVaultAbi, data }),
      )
    expect(calls({ action: 'request', epochs: [4n], shares: 37n })).toEqual([
      { functionName: 'executeDeposit', args: [owner, 4n] },
      { functionName: 'requestWithdrawal', args: [37n] },
    ])
    expect(calls({ action: 'claim', epochs: [2n, 3n], shares: 0n })).toEqual([
      { functionName: 'executeWithdrawal', args: [owner, 2n] },
      { functionName: 'executeWithdrawal', args: [owner, 3n] },
    ])
    expect(() => calls({ action: 'request', epochs: [], shares: 0n })).toThrow()
  })
})
