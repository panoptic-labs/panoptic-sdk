import { type PublicClient, encodeAbiParameters } from 'viem'
import { simulateCalls } from 'viem/actions'
import { describe, expect, it, vi } from 'vitest'

import { simulateWithTokenFlow } from './tokenFlow'

vi.mock(import('viem/actions'), async (importOriginal) => ({
  ...(await importOriginal()),
  simulateCalls: vi.fn(),
}))

const pool = '0x0000000000000000000000000000000000000001'
const user = '0x0000000000000000000000000000000000000002'
const assets = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 2n])
const tick = encodeAbiParameters([{ type: 'int24' }], [0])

const clientWith = (multicall: ReturnType<typeof vi.fn>) =>
  ({
    multicall,
    simulateContract: vi.fn().mockResolvedValue({ result: [assets, tick, '0x', tick, assets] }),
  }) as unknown as PublicClient

const simulate = (client: PublicClient) =>
  simulateWithTokenFlow({ client, poolAddress: pool, user, callData: '0x', estimateGas: false })

const trackersThenInterest = (tracker: string, interest: bigint) =>
  vi
    .fn()
    .mockResolvedValueOnce([tracker, tracker])
    .mockResolvedValue([interest, interest + 1n])

describe('simulateWithTokenFlow owed interest', () => {
  it('reports owed interest and reuses trackers for the same client', async () => {
    const multicall = trackersThenInterest(pool, 5n)
    const client = clientWith(multicall)
    expect((await simulate(client)).tokenFlow).toMatchObject({
      interestOwed0: 5n,
      interestOwed1: 6n,
    })
    await simulate(client)
    expect(multicall).toHaveBeenCalledTimes(3)
  })

  it('does not share cached trackers between clients', async () => {
    const other = trackersThenInterest(user, 7n)
    await simulate(clientWith(trackersThenInterest(pool, 5n)))
    await simulate(clientWith(other))
    expect(other).toHaveBeenCalledTimes(2)
    expect(other.mock.calls[1]?.[0].contracts[0].address).toBe(user)
  })

  it('leaves interest unset when the read fails but keeps the flow', async () => {
    const result = await simulate(clientWith(vi.fn().mockRejectedValue(new Error('rpc'))))
    expect(result.success).toBe(true)
    expect(result.tokenFlow?.interestOwed0).toBeUndefined()
    expect(result.tokenFlow?.interestOwed1).toBeUndefined()
  })
})

describe('simulateWithTokenFlow after preceding calls', () => {
  const deposit = { to: user, data: '0x01' } as const
  const results = encodeAbiParameters([{ type: 'bytes[]' }], [[assets, tick, '0x', tick, assets]])
  const simulated = (calls: object[]) =>
    vi.mocked(simulateCalls).mockResolvedValueOnce({ results: calls } as never)
  const run = () =>
    simulateWithTokenFlow({
      client: clientWith(vi.fn().mockRejectedValue(new Error('rpc'))),
      poolAddress: pool,
      user,
      callData: '0x',
      precedingCalls: [deposit],
    })

  it('simulates the call on the state the preceding calls leave and reports their gas', async () => {
    simulated([
      { status: 'success', gasUsed: 90n, data: '0x' },
      { status: 'success', gasUsed: 700n, data: results },
    ])
    const result = await run()
    expect(result).toMatchObject({ success: true, gasEstimate: 700n, precedingGasUsed: [90n] })
    expect(result.tokenFlow).toMatchObject({ balanceBefore0: 1n, balanceAfter1: 2n })
    const sent = vi.mocked(simulateCalls).mock.calls.at(-1)?.[1]
    expect(sent?.account).toBe(user)
    expect(sent?.calls).toHaveLength(2)
    expect(sent?.calls[0]).toEqual(deposit)
  })

  it('fails when a preceding call would fail', async () => {
    simulated([
      { status: 'failure', gasUsed: 0n, data: '0x', error: new Error('insufficient balance') },
      { status: 'success', gasUsed: 700n, data: results },
    ])
    const result = await run()
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/sent before this one \(1 of 1\) would fail/)
  })

  it('surfaces the revert of the simulated call itself', async () => {
    const revert = new Error('AccountInsolvent')
    simulated([
      { status: 'success', gasUsed: 90n, data: '0x' },
      { status: 'failure', gasUsed: 0n, data: '0x', error: revert },
    ])
    const result = await run()
    expect(result.success).toBe(false)
    expect(result.rawError).toBe(revert)
  })
})

describe('simulateWithTokenFlow with following calls', () => {
  const read = { to: user, data: '0x02' } as const
  const results = encodeAbiParameters([{ type: 'bytes[]' }], [[assets, tick, '0x', tick, assets]])

  it('simulates them after the call and returns what each returned, failures undefined', async () => {
    vi.mocked(simulateCalls).mockResolvedValueOnce({
      results: [
        { status: 'success', gasUsed: 700n, data: results },
        { status: 'success', gasUsed: 50n, data: '0xabcd' },
        { status: 'failure', gasUsed: 0n, data: '0x', error: new Error('revert') },
      ],
    } as never)
    const result = await simulateWithTokenFlow({
      client: clientWith(vi.fn().mockRejectedValue(new Error('rpc'))),
      poolAddress: pool,
      user,
      callData: '0x',
      followingCalls: [read, read],
    })
    expect(result).toMatchObject({ success: true, gasEstimate: 700n })
    expect(result.followingCallResults).toEqual(['0xabcd', undefined])
    expect(result.precedingGasUsed).toBeUndefined()
    const sent = vi.mocked(simulateCalls).mock.calls.at(-1)?.[1]
    expect(sent?.calls).toHaveLength(3)
    expect(sent?.calls[1]).toEqual(read)
  })
})
