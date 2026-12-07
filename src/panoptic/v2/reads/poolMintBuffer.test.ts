import { padHex } from 'viem'
import { describe, expect, it, vi } from 'vitest'

import { getPoolMintBuffer } from './poolMintBuffer'

const POOL = '0x0000000001b08259a4dDf812b7e02Ef4472FF19F'
const PROXY_ENGINE = '0x000000000000FfADa7c641E2aD6B13b51b50Cc94'
const IMPLEMENTATION = '0x000000000000F7D509a1583A2947059683137BcA'

describe('getPoolMintBuffer', () => {
  it('resolves a proxied engine from its implementation without calling the missing getter', async () => {
    const readContract = vi.fn().mockResolvedValue(PROXY_ENGINE)
    const multicall = vi.fn()
    const client = {
      readContract,
      multicall,
      getStorageAt: vi.fn().mockResolvedValue(padHex(IMPLEMENTATION)),
    }
    expect(
      await getPoolMintBuffer({ client: client as never, poolAddress: POOL, blockNumber: 1n }),
    ).toEqual({
      numerator: 10_750_000n,
      denominator: 10_000_000n,
    })
    expect(readContract).toHaveBeenCalledTimes(1)
    expect(multicall).not.toHaveBeenCalled()
  })
})
