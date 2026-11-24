import {
  type PublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  zeroAddress,
} from 'viem'
import { beforeEach, expect, it, vi } from 'vitest'

import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { recoverSnapshotFromTx } from '../sync/snapshotRecovery'
import { buildEarnCoveredCallTokenId, buildUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import { coveredCallSiblingTokenId } from '../tokenId/coveredCallResize'
import { getCoveredCallPositionProceeds } from '../tokenId/coveredCallReturn'
import { getAccountCollateral } from './account'
import { getCoveredCallCapitalExclusion, getCoveredCallOpeningCapital } from './coveredCallCapital'
import { getPoolMetadata } from './pool'
import { getCurrentPositionSizes } from './positionSizes'

vi.mock('../sync/snapshotRecovery', () => ({ recoverSnapshotFromTx: vi.fn() }))
vi.mock('./positionSizes', () => ({ getCurrentPositionSizes: vi.fn() }))
vi.mock('./account', () => ({ getAccountCollateral: vi.fn() }))
vi.mock('./pool', () => ({ getPoolMetadata: vi.fn() }))
const account = '0x0000000000000000000000000000000000000001'
const poolAddress = '0x0000000000000000000000000000000000000002'
const tracker0 = '0x0000000000000000000000000000000000000003'
const tracker1 = '0x0000000000000000000000000000000000000004'
const mintHash = `0x${'ab'.repeat(32)}` as const
const size = 10n ** 18n
const receipt = vi.fn()
const events = vi.fn()
const multicall = vi.fn()
let before = {
  token0: { shares: 100n, assets: 3n * size },
  token1: { shares: 200n, assets: 7_000_000n },
  legCount: 0n,
}
let after = {
  token0: { shares: 90n, assets: 3n * size - 1000n },
  token1: { shares: 200n, assets: 7_000_000n },
  legCount: 2n,
}
const tokenId = (asset: 0n | 1n) =>
  buildEarnCoveredCallTokenId({
    poolId: 10n << 48n,
    assetIdx: asset,
    strike: 0n,
    width: 10n,
    loanStrike: 100n,
  })
function opening(asset: 0n | 1n, deposits = false) {
  const id = tokenId(asset)
  return {
    status: 'success',
    blockNumber: 100n,
    logs: [
      {
        address: poolAddress,
        logIndex: 20,
        topics: encodeEventTopics({
          abi: panopticPoolV2Abi,
          eventName: 'OptionMinted',
          args: { recipient: account, tokenId: id },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [size]),
      },
      {
        address: asset === 0n ? tracker0 : tracker1,
        logIndex: 21,
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { from: account, to: zeroAddress },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [10n]),
      },
      ...(deposits
        ? [
            {
              address: asset === 0n ? tracker0 : tracker1,
              logIndex: 5,
              topics: encodeEventTopics({
                abi: collateralTrackerV2Abi,
                eventName: 'Deposit',
                args: { sender: account, owner: account },
              }),
              data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [size, 0n]),
            },
          ]
        : []),
    ],
  }
}
const read = (asset: 0n | 1n = 0n, positionSize = size) =>
  getCoveredCallOpeningCapital({
    client: {
      getTransactionReceipt: receipt,
      getContractEvents: events,
      multicall,
    } as unknown as PublicClient,
    poolAddress,
    account,
    tokenId: tokenId(asset),
    mintHash,
    positionSize,
  })
beforeEach(() => {
  vi.clearAllMocks()
  events.mockReset().mockResolvedValue([])
  multicall
    .mockReset()
    .mockImplementation(
      async ({ contracts }: { contracts: { address: string; args: readonly [bigint] }[] }) =>
        contracts.map(({ address, args: [assets] }) => {
          const prior = address === tracker0 ? before.token0 : before.token1
          return assets === 0n || prior.assets === 0n
            ? 0n
            : (assets * prior.shares + prior.assets - 1n) / prior.assets
        }),
    )
  vi.mocked(recoverSnapshotFromTx).mockReset().mockResolvedValue(null)
  vi.mocked(getCurrentPositionSizes).mockReset().mockResolvedValue([size])
  before = {
    token0: { shares: 100n, assets: 3n * size },
    token1: { shares: 200n, assets: 7_000_000n },
    legCount: 0n,
  }
  after = {
    token0: { shares: 90n, assets: 3n * size - 1000n },
    token1: { shares: 200n, assets: 7_000_000n },
    legCount: 2n,
  }
  receipt.mockResolvedValue(opening(0n))
  vi.mocked(getPoolMetadata).mockResolvedValue({
    collateralToken0Address: tracker0,
    collateralToken1Address: tracker1,
  } as unknown as Awaited<ReturnType<typeof getPoolMetadata>>)
  vi.mocked(getAccountCollateral).mockImplementation(
    async ({ blockNumber }) =>
      (blockNumber === 99n ? before : after) as Awaited<ReturnType<typeof getAccountCollateral>>,
  )
})
it.each([0n, 1n] as const)(
  'compares one call notional with its proceeds, excluding two units of prior capital for asset %s',
  async (asset) => {
    if (asset === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
    }
    receipt.mockResolvedValue(opening(asset))
    const capital = await read(asset)
    if (!capital) throw new Error('Capital was not verified')
    expect(capital).toMatchObject({
      assetIdx: asset,
      amount: size,
      excluded0: asset === 0n ? 2n * size : 7_000_000n,
      excluded1: asset === 1n ? 2n * size : 7_000_000n,
    })
    const proceeds = getCoveredCallPositionProceeds(
      {
        token0: asset === 0n ? (31n * size) / 10n : 8_000_000n,
        token1: asset === 1n ? (31n * size) / 10n : 8_000_000n,
      },
      capital,
    )
    expect(proceeds).toEqual({
      token0: asset === 0n ? (11n * size) / 10n : 1_000_000n,
      token1: asset === 1n ? (11n * size) / 10n : 1_000_000n,
    })
  },
)
it('includes deposits made inside the opening receipt before excluding unrelated capital', async () => {
  before.token0.assets = 2n * size
  receipt.mockResolvedValue(opening(0n, true))
  expect(await read()).toMatchObject({ amount: size, excluded0: 2n * size })
})
it('excludes collateral in excess of the notional even for a fresh account', async () => {
  before.token0.assets = (size * 108n) / 100n
  before.token1.assets = 0n
  expect(await read()).toMatchObject({ amount: size, excluded0: (size * 8n) / 100n, excluded1: 0n })
})
it('withholds attribution beside another position or at a different current size', async () => {
  before.legCount = 2n
  expect(await read()).toBeUndefined()
  before.legCount = 0n
  expect(await read(0n, size / 2n)).toBeUndefined()
})
it('withholds attribution when another transaction changes opening-block shares', async () => {
  after.token1.shares += 1n
  expect(await read()).toBeUndefined()
})
it('withholds a closing amount if excluded native collateral cannot be isolated', () => {
  expect(
    getCoveredCallPositionProceeds({ token0: 0n, token1: 100n }, { excluded0: 50n, excluded1: 0n }),
  ).toBeUndefined()
})

it.each([0n, 1n] as const)(
  'keeps notional as the benchmark when opening collateral is short for asset %s',
  async (asset) => {
    before.token0.assets = size - 1n
    before.token1.assets = 0n
    if (asset === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
    }
    receipt.mockResolvedValue(opening(asset))
    expect(await read(asset)).toMatchObject({
      assetIdx: asset,
      amount: size,
      excluded0: 0n,
      excluded1: 0n,
    })
  },
)

it('accounts for opening commissions paid by transferring collateral shares', async () => {
  const result = opening(0n)
  const burn = result.logs[1]
  if (!burn) throw new Error('Missing share transfer')
  result.logs[1] = {
    ...burn,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: account, to: poolAddress },
    }),
  }
  receipt.mockResolvedValue(result)
  expect(await read()).toMatchObject({ amount: size, excluded0: 2n * size })
})
it('withholds attribution for external collateral shares received during opening', async () => {
  const result = opening(0n)
  const burn = result.logs[1]
  if (!burn) throw new Error('Missing share transfer')
  result.logs[1] = {
    ...burn,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: poolAddress, to: account },
    }),
  }
  after.token0.shares = 110n
  receipt.mockResolvedValue(result)
  expect(await read()).toBeUndefined()
})

const burnLog = (id: bigint, amount = size, index = 30) => ({
  address: poolAddress,
  logIndex: index,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionBurnt',
    args: { recipient: account, tokenId: id },
  }),
  data: encodeAbiParameters(
    [{ type: 'uint128' }, { type: 'int256[4]' }],
    [amount, [0n, 0n, 0n, 0n]],
  ),
})
const mintLog = (id: bigint, amount = size, index = 20) => ({
  address: poolAddress,
  logIndex: index,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionMinted',
    args: { recipient: account, tokenId: id },
  }),
  data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
})
const rpcClient = () =>
  ({
    getTransactionReceipt: receipt,
    getContractEvents: events,
    multicall,
  }) as unknown as PublicClient

it.each([0n, 1n] as const)(
  'retains the original capital through a collected sibling for asset %s',
  async (assetIdx) => {
    const oldId = buildUpfrontCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx,
      strike: 0n,
      width: 10n,
      tickSpacing: 10n,
      positionSize: size,
      currentTick: 0n,
    }).tokenId
    const newId = coveredCallSiblingTokenId(oldId)
    const replacementHash = `0x${'cd'.repeat(32)}` as const
    if (assetIdx === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
    }
    const originalBefore = before,
      originalAfter = after
    const replacementAfter = { ...after, token0: { ...after.token0 }, token1: { ...after.token1 } }
    if (assetIdx === 0n) {
      replacementAfter.token0.shares -= 10n
      replacementAfter.token0.assets += 100n
    } else {
      replacementAfter.token1.shares -= 10n
      replacementAfter.token1.assets += 100n
    }
    const original = {
      ...opening(assetIdx),
      logs: [mintLog(oldId), ...opening(assetIdx).logs.slice(1)],
    }
    const current = {
      ...opening(assetIdx),
      blockNumber: 200n,
      logs: [mintLog(newId), burnLog(oldId), ...opening(assetIdx).logs.slice(1)],
    }
    receipt.mockImplementation(async ({ hash }: { hash: string }) =>
      hash === mintHash ? original : current,
    )
    vi.mocked(getAccountCollateral).mockImplementation(
      async ({ blockNumber }) =>
        (blockNumber === 99n
          ? originalBefore
          : blockNumber === 100n || blockNumber === 199n
            ? originalAfter
            : replacementAfter) as Awaited<ReturnType<typeof getAccountCollateral>>,
    )
    events.mockImplementation(
      async ({ eventName, args }: { eventName: string; args?: { tokenId?: bigint } }) =>
        eventName === 'OptionMinted' && args?.tokenId === oldId
          ? [
              {
                transactionHash: mintHash,
                blockNumber: 100n,
                logIndex: 20,
                args: { tokenId: oldId, balanceData: size },
              },
            ]
          : [],
    )
    const capital = await getCoveredCallOpeningCapital({
      client: rpcClient(),
      poolAddress,
      account,
      tokenId: newId,
      mintHash: replacementHash,
      positionSize: size,
    })
    expect(capital).toMatchObject({
      amount: size,
      blockNumber: 200n,
      excluded0: assetIdx === 0n ? 2n * size : 7_000_000n,
      excluded1: assetIdx === 1n ? 2n * size : 7_000_000n,
    })
  },
)

it.each([0n, 1n] as const)(
  'verifies a separately funded shared opening for asset %s',
  async (assetIdx) => {
    const peer = buildEarnCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx,
      strike: 100n,
      width: 10n,
      loanStrike: 200n,
    })
    const fundingHash = `0x${'ef'.repeat(32)}` as const
    before.legCount = 2n
    after.legCount = 4n
    before.token0.assets = 2n * size
    after.token0.assets = 2n * size - 1000n
    const fundingBefore = { ...before, token0: { ...before.token0, shares: 50n, assets: size } }
    if (assetIdx === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
      ;[fundingBefore.token0, fundingBefore.token1] = [fundingBefore.token1, fundingBefore.token0]
    }
    const deposit = opening(assetIdx, true).logs[2]
    if (!deposit) throw Error('Missing deposit')
    const fundingDeposit = {
      ...deposit,
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [size, 50n]),
    }
    const fundingReceipt = { status: 'success', blockNumber: 95n, logs: [fundingDeposit] }
    receipt.mockImplementation(async ({ hash }: { hash: string }) =>
      hash === fundingHash ? fundingReceipt : opening(assetIdx),
    )
    events.mockImplementation(
      async ({
        eventName,
        address,
        args,
      }: {
        eventName: string
        address: string
        args?: { owner?: string }
      }) =>
        eventName === 'Deposit' &&
        address === (assetIdx === 0n ? tracker0 : tracker1) &&
        args?.owner === account
          ? [
              {
                transactionHash: fundingHash,
                blockNumber: 95n,
                logIndex: 5,
                args: { owner: account, assets: size, shares: 50n },
              },
            ]
          : [],
    )
    vi.mocked(getAccountCollateral).mockImplementation(
      async ({ blockNumber }) =>
        (blockNumber === 94n ? fundingBefore : blockNumber === 99n ? before : after) as Awaited<
          ReturnType<typeof getAccountCollateral>
        >,
    )
    vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
      success: true,
      positionIds: [peer, tokenId(assetIdx)],
      blockNumber: 100n,
      blockHash: mintHash,
      transactionHash: mintHash,
    })
    const capital = await read(assetIdx)
    expect(capital).toMatchObject({
      amount: size,
      excluded0: 0n,
      excluded1: 0n,
      reservedShares: { token0: fundingBefore.token0.shares, token1: fundingBefore.token1.shares },
    })
    if (!capital) throw Error('Missing shared capital')
    events.mockResolvedValue([])
    multicall.mockResolvedValue([100n, 200n])
    expect(
      await getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital,
        blockNumber: 110n,
      }),
    ).toEqual({ excluded0: 100n, excluded1: 200n })
  },
)

it.each(['Deposit', 'Withdraw', 'incoming', 'outgoing'] as const)(
  'withholds capital after an unattributed %s',
  async (kind) => {
    const capital = await read()
    if (!capital) throw Error('Missing original capital')
    const transactionHash = `0x${'ee'.repeat(32)}` as const
    events.mockImplementation(
      async ({ eventName, args }: { eventName: string; args?: { from?: string; to?: string } }) => {
        if (eventName === kind) return [{ transactionHash, args: { assets: 10n } }]
        if (
          eventName === 'Transfer' &&
          ((kind === 'incoming' && args?.to) || (kind === 'outgoing' && args?.from))
        )
          return [
            {
              transactionHash,
              args: {
                value: 10n,
                from: kind === 'incoming' ? poolAddress : account,
                to: kind === 'outgoing' ? poolAddress : account,
              },
            },
          ]
        return []
      },
    )
    expect(
      await getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital,
        blockNumber: 110n,
      }),
    ).toBeUndefined()
  },
)

it.each([0n, 1n] as const)(
  'verifies a shared opening funded in the mint transaction for asset %s',
  async (assetIdx) => {
    before.legCount = 2n
    after.legCount = 4n
    before.token0.assets = 2n * size
    after.token0.shares = 140n
    after.token0.assets = 3n * size - 1000n
    if (assetIdx === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
    }
    const base = opening(assetIdx, true)
    const deposit = base.logs[2]
    if (!deposit) throw Error('Missing deposit')
    const shareMint = {
      address: assetIdx === 0n ? tracker0 : tracker1,
      logIndex: 6,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: zeroAddress, to: account },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }], [50n]),
    }
    const fundedOpening = {
      ...base,
      logs: [
        base.logs[0],
        base.logs[1],
        {
          ...deposit,
          data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [size, 50n]),
        },
        shareMint,
      ],
    }
    receipt.mockResolvedValue(fundedOpening)
    const peer = buildEarnCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx,
      strike: 100n,
      width: 10n,
      loanStrike: 200n,
    })
    vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
      success: true,
      positionIds: [peer, tokenId(assetIdx)],
      blockNumber: 100n,
      blockHash: mintHash,
      transactionHash: mintHash,
    })
    expect(await read(assetIdx)).toMatchObject({
      amount: size,
      excluded0: 0n,
      excluded1: 0n,
      reservedShares: { token0: before.token0.shares, token1: before.token1.shares },
    })
    receipt.mockResolvedValue({
      ...fundedOpening,
      logs: fundedOpening.logs.map((log) =>
        log === base.logs[1] ? { ...log, logIndex: 19 } : log,
      ),
    })
    expect(await read(assetIdx)).toBeUndefined()
  },
)
it('rejects an unrelated finite-width burn in an opening receipt', async () => {
  const unrelated = buildEarnCoveredCallTokenId({
    poolId: 10n << 48n,
    assetIdx: 0n,
    strike: 200n,
    width: 10n,
    loanStrike: 300n,
  })
  receipt.mockResolvedValue({ ...opening(0n), logs: [...opening(0n).logs, burnLog(unrelated)] })
  expect(await read()).toBeUndefined()
})
it('rejects a temporary position that remains open after the target mint', async () => {
  const credit = (await import('../tokenId/builder'))
    .createTokenIdBuilder(10n << 48n)
    .addCredit({ asset: 0n, tokenType: 0n, strike: 0n })
    .build()
  receipt.mockResolvedValue({
    ...opening(0n),
    logs: [mintLog(credit, size, 5), ...opening(0n).logs],
  })
  expect(await read()).toBeUndefined()
})

it.each([0n, 1n] as const)(
  'revalues verified idle shares at the target block for asset %s',
  async (asset) => {
    if (asset === 1n) {
      before = { ...before, token0: before.token1, token1: before.token0 }
      after = { ...after, token0: after.token1, token1: after.token0 }
    }
    receipt.mockResolvedValue(opening(asset))
    const capital = await read(asset)
    if (!capital?.idleShares) throw Error('Missing verified idle shares')
    expect(multicall).toHaveBeenLastCalledWith(expect.objectContaining({ blockNumber: 99n }))
    const values =
      asset === 0n ? [(22n * size) / 10n, 8_000_000n] : [8_000_000n, (22n * size) / 10n]
    multicall.mockResolvedValue(values)
    expect(
      await getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital,
        blockNumber: 110n,
      }),
    ).toEqual({ excluded0: values[0], excluded1: values[1] })
    expect(multicall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        blockNumber: 110n,
        contracts: [
          expect.objectContaining({
            address: tracker0,
            functionName: 'convertToAssets',
            args: [capital.idleShares.token0],
          }),
          expect.objectContaining({
            address: tracker1,
            functionName: 'convertToAssets',
            args: [capital.idleShares.token1],
          }),
        ],
      }),
    )
    expect(
      await getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital: { ...capital, idleShares: undefined },
        blockNumber: 110n,
      }),
    ).toBeUndefined()
  },
)

it.each([{ values: [0n, 200n] }, { values: [101n, 200n] }])(
  'withholds idle collateral without a verified share basis ($values)',
  async ({ values }) => {
    multicall.mockResolvedValue(values)
    expect(await read()).toBeUndefined()
  },
)

it('keeps exclusions zero when no collateral is outside the call', async () => {
  before.token0.assets = size
  before.token1.assets = 0n
  const capital = await read()
  if (!capital) throw Error('Missing capital')
  expect(
    await getCoveredCallCapitalExclusion({
      client: rpcClient(),
      poolAddress,
      account,
      capital,
      blockNumber: 110n,
    }),
  ).toEqual({ excluded0: 0n, excluded1: 0n })
  expect(multicall).not.toHaveBeenCalled()
})

it.each([0n, 1n] as const)(
  'revalues funded reserves and idle excess together for asset %s',
  async (asset) => {
    const capital = {
      assetIdx: asset,
      amount: size,
      tokenId: tokenId(asset),
      blockNumber: 100n,
      trackers: [tracker0, tracker1],
      excluded0: asset === 0n ? 20n : 0n,
      excluded1: asset === 1n ? 20n : 0n,
      idleShares: { token0: asset === 0n ? 20n : 0n, token1: asset === 1n ? 20n : 0n },
      reservedShares: { token0: asset === 0n ? 50n : 0n, token1: asset === 1n ? 50n : 0n },
    } satisfies Parameters<typeof getCoveredCallCapitalExclusion>[0]['capital']
    multicall.mockResolvedValue(asset === 0n ? [175n, 0n] : [0n, 175n])
    expect(
      await getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital,
        blockNumber: 110n,
      }),
    ).toEqual({
      excluded0: asset === 0n ? 175n : 0n,
      excluded1: asset === 1n ? 175n : 0n,
    })
    expect(multicall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        blockNumber: 110n,
        contracts: [
          expect.objectContaining({ address: tracker0, args: [asset === 0n ? 70n : 0n] }),
          expect.objectContaining({ address: tracker1, args: [asset === 1n ? 70n : 0n] }),
        ],
      }),
    )
  },
)

it.each(['none', 'peer', 'selected', 'zero'] as const)(
  'checks funded capital after %s premium settlement',
  async (kind) => {
    const capital = {
      assetIdx: 0n,
      amount: size,
      tokenId: tokenId(0n),
      blockNumber: 100n,
      trackers: [tracker0, tracker1],
      excluded0: 0n,
      excluded1: 0n,
      reservedShares: { token0: 100n, token1: 0n },
    } satisfies Parameters<typeof getCoveredCallCapitalExclusion>[0]['capital']
    events.mockImplementation(async ({ eventName }: { eventName: string }) =>
      eventName === 'PremiumSettled' && kind !== 'none'
        ? [
            {
              transactionHash: `0x${'cd'.repeat(32)}`,
              args: {
                tokenId: kind === 'selected' ? tokenId(0n) : tokenId(1n),
                settledAmounts: kind === 'zero' ? 0n : 100n,
              },
            },
          ]
        : [],
    )
    multicall.mockResolvedValue([120n, 0n])
    const result = await getCoveredCallCapitalExclusion({
      client: rpcClient(),
      poolAddress,
      account,
      capital,
      blockNumber: 110n,
    })
    expect(result).toEqual(kind === 'peer' ? undefined : { excluded0: 120n, excluded1: 0n })
  },
)

it.each(
  ([0n, 1n] as const).flatMap((asset) =>
    [false, true].map((sameTransaction) => ({ asset, sameTransaction })),
  ),
)(
  'reconciles peer funding and the mint for asset $asset (same transaction: $sameTransaction)',
  async ({ asset, sameTransaction }) => {
    const selected = tokenId(asset)
    const peer = buildEarnCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx: asset,
      strike: 100n,
      width: 10n,
      loanStrike: 200n,
    })
    const peerHash = `0x${'cd'.repeat(32)}` as const
    const fundingHash = sameTransaction ? peerHash : (`0x${'ef'.repeat(32)}` as const)
    const fundingBlock = sameTransaction ? 200n : 180n
    const tracker = asset === 0n ? tracker0 : tracker1
    const deposit = {
      address: tracker,
      logIndex: 5,
      topics: encodeEventTopics({
        abi: collateralTrackerV2Abi,
        eventName: 'Deposit',
        args: { sender: account, owner: account },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [size, 100n]),
    }
    const shareMint = {
      address: tracker,
      logIndex: 6,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: zeroAddress, to: account },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }], [100n]),
    }
    const fee = opening(asset).logs[1]
    if (!fee) throw Error('Missing fee transfer')
    const peerReceipt = {
      status: 'success',
      blockNumber: 200n,
      logs: [mintLog(peer), fee, ...(sameTransaction ? [deposit, shareMint] : [])],
    }
    receipt.mockImplementation(async ({ hash }: { hash: string }) =>
      hash === peerHash
        ? peerReceipt
        : { status: 'success', blockNumber: 180n, logs: [deposit, shareMint] },
    )
    const collateral = (shares: bigint, legCount: bigint) => ({
      token0: {
        shares: asset === 0n ? shares : 0n,
        assets: asset === 0n ? (shares * size) / 100n : 0n,
      },
      token1: {
        shares: asset === 1n ? shares : 0n,
        assets: asset === 1n ? (shares * size) / 100n : 0n,
      },
      legCount,
    })
    vi.mocked(getAccountCollateral).mockImplementation(
      async ({ blockNumber }) =>
        (blockNumber === 200n
          ? collateral(190n, 4n)
          : blockNumber === 199n && !sameTransaction
            ? collateral(200n, 2n)
            : collateral(100n, 2n)) as Awaited<ReturnType<typeof getAccountCollateral>>,
    )
    vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
      success: true,
      positionIds: [selected, peer],
      blockNumber: 200n,
      blockHash: peerHash,
      transactionHash: peerHash,
    })
    let extraDeposit = false
    events.mockImplementation(
      async ({
        eventName,
        address,
        fromBlock,
        toBlock,
        args,
      }: {
        eventName: string
        address: string
        fromBlock: bigint
        toBlock: bigint
        args?: { from?: string; to?: string; tokenId?: bigint }
      }) => {
        if (
          address === poolAddress &&
          eventName === 'OptionMinted' &&
          fromBlock <= 200n &&
          toBlock >= 200n &&
          (!args?.tokenId || args.tokenId === peer)
        )
          return [
            {
              transactionHash: peerHash,
              blockNumber: 200n,
              logIndex: 20,
              args: { tokenId: peer, balanceData: size },
            },
          ]
        if (address === tracker && eventName === 'Deposit')
          return [
            ...(fromBlock <= fundingBlock && toBlock >= fundingBlock
              ? [
                  {
                    transactionHash: fundingHash,
                    blockNumber: fundingBlock,
                    logIndex: 5,
                    args: { owner: account, assets: size, shares: 100n },
                  },
                ]
              : []),
            ...(extraDeposit && fromBlock <= 220n && toBlock >= 220n
              ? [
                  {
                    transactionHash: mintHash,
                    blockNumber: 220n,
                    logIndex: 5,
                    args: { owner: account, assets: size, shares: 100n },
                  },
                ]
              : []),
          ]
        return []
      },
    )
    const capital = {
      assetIdx: asset,
      amount: size,
      tokenId: selected,
      blockNumber: 100n,
      trackers: [tracker0, tracker1],
      excluded0: 0n,
      excluded1: 0n,
      idleShares: { token0: 0n, token1: 0n },
    } satisfies Parameters<typeof getCoveredCallCapitalExclusion>[0]['capital']
    const exclusion = () =>
      getCoveredCallCapitalExclusion({
        client: rpcClient(),
        poolAddress,
        account,
        capital,
        blockNumber: 250n,
      })
    expect(await exclusion()).toEqual({ excluded0: 0n, excluded1: 0n })
    extraDeposit = true
    expect(await exclusion()).toBeUndefined()
    extraDeposit = false
    vi.mocked(getCurrentPositionSizes).mockResolvedValueOnce([size / 2n])
    expect(await exclusion()).toBeUndefined()
    capital.excluded0 = 1n
    capital.idleShares.token0 = 1n
    expect(await exclusion()).toBeUndefined()
  },
)
