import {
  type PublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  zeroAddress,
} from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { UniswapV3PoolAbi } from '../../../abis/UniswapV3Pool'
import { collateralTrackerV2Abi, panopticPoolV2Abi } from '../../../generated'
import { recoverSnapshotFromTx } from '../sync/snapshotRecovery'
import { createTokenIdBuilder } from '../tokenId/builder'
import { buildEarnCoveredCallTokenId, buildUpfrontCoveredCallTokenId } from '../tokenId/coveredCall'
import { getAccountCollateral } from './account'
import type * as CapitalModule from './coveredCallCapital'
import { getCoveredCallOpeningCapital } from './coveredCallCapital'
import { getCoveredCallClosingValue } from './coveredCallClosingValue'
import { getPoolMetadata } from './pool'
import { getCurrentPositionSizes } from './positionSizes'

vi.mock('../sync/snapshotRecovery', () => ({ recoverSnapshotFromTx: vi.fn() }))
vi.mock('./account', () => ({ getAccountCollateral: vi.fn() }))
vi.mock('./pool', () => ({ getPoolMetadata: vi.fn() }))
vi.mock('./coveredCallCapital', async (original) => ({
  ...(await original<typeof CapitalModule>()),
  getCoveredCallOpeningCapital: vi.fn(),
}))
vi.mock('./positionSizes', () => ({ getCurrentPositionSizes: vi.fn() }))
const account = '0x0000000000000000000000000000000000000001'
const pool = '0x0000000000000000000000000000000000000002'
const tracker0 = '0x0000000000000000000000000000000000000003'
const tracker1 = '0x0000000000000000000000000000000000000004'
const hash = `0x${'ab'.repeat(32)}` as const
const tokenId = (assetIdx: 0n | 1n) =>
  buildEarnCoveredCallTokenId({
    poolId: 10n << 48n,
    assetIdx,
    strike: 0n,
    width: 10n,
    loanStrike: 100n,
  })
const log = { blockNumber: 100n, logIndex: 1, transactionHash: hash }
const burn = (id: bigint, size = 1000n) => ({
  ...log,
  address: pool,
  topics: encodeEventTopics({
    abi: panopticPoolV2Abi,
    eventName: 'OptionBurnt',
    args: { recipient: account, tokenId: id },
  }),
  data: encodeAbiParameters([{ type: 'uint128' }, { type: 'int256[4]' }], [size, [0n, 0n, 0n, 0n]]),
})
const transfer = (
  address: typeof tracker0 | typeof tracker1,
  from: typeof account | typeof zeroAddress,
  to: typeof account | typeof zeroAddress,
  value: bigint,
) => ({
  ...log,
  address,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }),
  data: encodeAbiParameters([{ type: 'uint256' }], [value]),
})
const receipt = vi.fn()
const events = vi.fn()
const multicall = vi.fn()
let before = {
  token0: { shares: 100n, assets: 100n },
  token1: { shares: 200n, assets: 200n },
  legCount: 2n,
}
let after = {
  token0: { shares: 250n, assets: 250_000_000n },
  token1: { shares: 220n, assets: 10n ** 18n },
  legCount: 0n,
}
const read = (id = tokenId(0n)) =>
  getCoveredCallClosingValue({
    client: {
      getTransactionReceipt: receipt,
      getContractEvents: events,
      multicall,
    } as unknown as PublicClient,
    poolAddress: pool,
    account,
    tokenId: id,
    closingHash: hash,
    mintHash: hash,
  })
beforeEach(() => {
  vi.clearAllMocks()
  events.mockReset().mockResolvedValue([])
  multicall.mockReset().mockResolvedValue([0n, 0n])
  vi.mocked(recoverSnapshotFromTx).mockResolvedValue(null)
  before = {
    token0: { shares: 100n, assets: 100n },
    token1: { shares: 200n, assets: 200n },
    legCount: 2n,
  }
  after = {
    token0: { shares: 250n, assets: 250_000_000n },
    token1: { shares: 220n, assets: 10n ** 18n },
    legCount: 0n,
  }
  receipt.mockResolvedValue({
    status: 'success',
    blockNumber: 100n,
    logs: [
      burn(tokenId(0n)),
      transfer(tracker0, zeroAddress, account, 150n),
      transfer(tracker1, zeroAddress, account, 20n),
    ],
  })
  vi.mocked(getPoolMetadata).mockResolvedValue({
    collateralToken0Address: tracker0,
    collateralToken1Address: tracker1,
  } as unknown as Awaited<ReturnType<typeof getPoolMetadata>>)
  vi.mocked(getAccountCollateral).mockImplementation(
    async ({ blockNumber }) =>
      (blockNumber === 99n ? before : after) as Awaited<ReturnType<typeof getAccountCollateral>>,
  )
  vi.mocked(getCurrentPositionSizes).mockResolvedValue([1000n])
  vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
    assetIdx: 0n,
    amount: 1000n,
    blockNumber: 90n,
    trackers: [tracker0, tracker1],
    excluded0: 0n,
    excluded1: 0n,
  })
})
describe('historical covered-call closing value', () => {
  it.each([0n, 1n] as const)(
    'keeps historical balances in native units with asset %s',
    async (assetIdx) => {
      const id = tokenId(assetIdx)
      receipt.mockResolvedValue({
        status: 'success',
        blockNumber: 100n,
        logs: [
          burn(id),
          transfer(tracker0, zeroAddress, account, 150n),
          transfer(tracker1, zeroAddress, account, 20n),
        ],
      })
      expect(await read(id)).toEqual({
        token0: 250_000_000n,
        token1: 10n ** 18n,
        blockNumber: 100n,
        allocation: 'isolated',
      })
      expect(getAccountCollateral).toHaveBeenCalledWith(
        expect.objectContaining({ blockNumber: 99n }),
      )
      expect(getAccountCollateral).toHaveBeenCalledWith(
        expect.objectContaining({ blockNumber: 100n }),
      )
    },
  )
  it.each([0n, 1n] as const)(
    'accepts upfront-credit calls and temporary width-zero positions with asset %s',
    async (assetIdx) => {
      const id = buildUpfrontCoveredCallTokenId({
        poolId: 10n << 48n,
        assetIdx,
        strike: 0n,
        width: 10n,
        tickSpacing: 10n,
        positionSize: 1000n,
        currentTick: 0n,
      }).tokenId
      const credit = createTokenIdBuilder(10n << 48n)
        .addCredit({ asset: assetIdx, tokenType: assetIdx, strike: 0n })
        .build()
      receipt.mockResolvedValue({
        status: 'success',
        blockNumber: 100n,
        logs: [
          burn(credit),
          burn(id),
          transfer(tracker0, zeroAddress, account, 150n),
          transfer(tracker1, zeroAddress, account, 20n),
        ],
      })
      expect(await read(id)).toMatchObject({ token0: 250_000_000n, token1: 10n ** 18n })
    },
  )
  it('counts withdrawals within the close as proceeds rather than a loss of value', async () => {
    const withdrawal = {
      ...log,
      address: tracker0,
      topics: encodeEventTopics({
        abi: collateralTrackerV2Abi,
        eventName: 'Withdraw',
        args: { sender: account, receiver: account, owner: account },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [50_000_000n, 50n]),
    }
    after.token0.shares = 200n
    after.token0.assets = 200_000_000n
    receipt.mockResolvedValue({
      status: 'success',
      blockNumber: 100n,
      logs: [
        burn(tokenId(0n)),
        transfer(tracker0, zeroAddress, account, 150n),
        transfer(tracker0, account, zeroAddress, 50n),
        transfer(tracker1, zeroAddress, account, 20n),
        withdrawal,
      ],
    })
    expect(await read()).toMatchObject({ token0: 250_000_000n })
  })
  it.each(['before', 'after'] as const)(
    'does not assign a shared account balance to one position (%s)',
    async (when) => {
      if (when === 'before') before.legCount = 4n
      else after.legCount = 2n
      expect(await read()).toBeUndefined()
    },
  )
  it('rejects same-block account activity missing from the closing receipt', async () => {
    after.token1.shares += 1n
    expect(await read()).toBeUndefined()
  })
  it('rejects partial burns and unrelated closing receipts', async () => {
    vi.mocked(getCurrentPositionSizes).mockResolvedValueOnce([2000n])
    expect(await read()).toBeUndefined()
    receipt.mockResolvedValueOnce({ status: 'success', blockNumber: 100n, logs: [] })
    expect(await read()).toBeUndefined()
  })
  it('rejects added collateral in the closing transaction', async () => {
    const deposit = {
      ...log,
      address: tracker0,
      topics: encodeEventTopics({
        abi: collateralTrackerV2Abi,
        eventName: 'Deposit',
        args: { sender: account, owner: account },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [100n, 10n]),
    }
    receipt.mockResolvedValue({
      status: 'success',
      blockNumber: 100n,
      logs: [
        burn(tokenId(0n)),
        transfer(tracker0, zeroAddress, account, 150n),
        transfer(tracker1, zeroAddress, account, 20n),
        deposit,
      ],
    })
    expect(await read()).toBeUndefined()
  })
  it('rejects closing receipts that burn a second finite-width position', async () => {
    const other = buildEarnCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx: 0n,
      strike: 100n,
      width: 10n,
      loanStrike: 200n,
    })
    receipt.mockResolvedValue({
      status: 'success',
      blockNumber: 100n,
      logs: [
        burn(tokenId(0n)),
        burn(other),
        transfer(tracker0, zeroAddress, account, 150n),
        transfer(tracker1, zeroAddress, account, 20n),
      ],
    })
    expect(await read()).toBeUndefined()
  })
  it('removes verified excess opening capital from the historical closing balance', async () => {
    vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
      assetIdx: 1n,
      amount: 10n ** 18n,
      blockNumber: 90n,
      trackers: [tracker0, tracker1],
      excluded0: 50_000_000n,
      excluded1: 2n * 10n ** 17n,
      idleShares: { token0: 50n, token1: 2n },
    })
    multicall.mockResolvedValue([50_000_000n, 2n * 10n ** 17n])
    expect(await read()).toMatchObject({ token0: 200_000_000n, token1: 8n * 10n ** 17n })
  })
  it('withholds closing value when opening capital cannot be attributed', async () => {
    vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue(undefined)
    expect(await read()).toBeUndefined()
  })
  it('rejects a reverted receipt', async () => {
    receipt.mockResolvedValue({ status: 'reverted', blockNumber: 100n, logs: [] })
    expect(await read()).toBeUndefined()
  })
})

it.each([0n, 1n] as const)(
  'recovers shared historical capital for asset %s without including the other call',
  async (assetIdx) => {
    const id = tokenId(assetIdx)
    const other = buildEarnCoveredCallTokenId({
      poolId: 10n << 48n,
      assetIdx,
      strike: 100n,
      width: 10n,
      loanStrike: 200n,
    })
    before.legCount = 4n
    after.legCount = 2n
    before.token0.assets = assetIdx === 0n ? 3040n : 700n
    before.token1.assets = assetIdx === 1n ? 3040n : 700n
    after.token0.assets = assetIdx === 0n ? 1540n : 2700n
    after.token1.assets = assetIdx === 1n ? 1540n : 2700n
    receipt.mockResolvedValue({
      status: 'success',
      blockNumber: 100n,
      logs: [
        burn(id),
        transfer(tracker0, zeroAddress, account, 150n),
        transfer(tracker1, zeroAddress, account, 20n),
      ],
    })
    vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
      assetIdx,
      amount: 1000n,
      blockNumber: 90n,
      trackers: [tracker0, tracker1],
      excluded0: 0n,
      excluded1: 0n,
    })
    vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
      success: true,
      positionIds: [other],
      blockNumber: 100n,
      blockHash: hash,
      transactionHash: hash,
    })
    vi.mocked(getCurrentPositionSizes).mockImplementation(async ({ positionIdList }) =>
      positionIdList.map(() => 1000n),
    )
    expect(await read(id)).toEqual({
      token0: assetIdx === 0n ? 20n : 2000n,
      token1: assetIdx === 1n ? 20n : 2000n,
      blockNumber: 100n,
      allocation: 'size',
    })
    expect(recoverSnapshotFromTx).toHaveBeenCalledWith(
      expect.objectContaining({ transactionHash: hash, account, pool }),
    )
    expect(getCurrentPositionSizes).toHaveBeenLastCalledWith(
      expect.objectContaining({ positionIdList: [id, other], blockNumber: 99n }),
    )
  },
)
it.each(['mixed-asset', 'unrelated', 'incomplete'] as const)(
  'withholds shared closing attribution for %s snapshots',
  async (kind) => {
    before.legCount = 4n
    after.legCount = 2n
    const other =
      kind === 'mixed-asset'
        ? tokenId(1n)
        : kind === 'unrelated'
          ? createTokenIdBuilder(10n << 48n)
              .addCall({ asset: 0n, optionRatio: 1n, isLong: false, strike: 100n, width: 10n })
              .build()
          : tokenId(0n)
    vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
      success: true,
      positionIds: [other],
      blockNumber: 100n,
      blockHash: hash,
      transactionHash: hash,
    })
    expect(await read()).toBeUndefined()
  },
)

it('rejects a finite-width mint in the closing receipt', async () => {
  const other = tokenId(1n)
  const mint = {
    ...log,
    address: pool,
    logIndex: 2,
    topics: encodeEventTopics({
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account, tokenId: other },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [1000n]),
  }
  const successful = await receipt()
  expect(await read()).toBeDefined()
  receipt.mockResolvedValue({ ...successful, logs: [...successful.logs, mint] })
  expect(await read()).toBeUndefined()
})
it('withholds a closing value after an intervening deposit instead of counting it as profit', async () => {
  events.mockImplementation(async ({ eventName }: { eventName: string }) =>
    eventName === 'Deposit'
      ? [{ transactionHash: `0x${'cd'.repeat(32)}`, args: { assets: 1_000_000n } }]
      : [],
  )
  expect(await read()).toBeUndefined()
})

it('subtracts verified opening excess at the confirmed sweep rate when the input balance is zero', async () => {
  const sfpm = '0x0000000000000000000000000000000000000005'
  const underlying = '0x0000000000000000000000000000000000000006'
  vi.mocked(getPoolMetadata).mockResolvedValue({
    collateralToken0Address: tracker0,
    collateralToken1Address: tracker1,
    isV4: false,
    underlyingPoolId: underlying,
    sfpmAddress: sfpm,
  } as unknown as Awaited<ReturnType<typeof getPoolMetadata>>)
  vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
    assetIdx: 0n,
    amount: 1000n,
    excluded0: 20n,
    excluded1: 0n,
    idleShares: { token0: 20n, token1: 0n },
    blockNumber: 90n,
    trackers: [tracker0, tracker1],
  })
  multicall.mockResolvedValue([20n, 0n])
  after.token0 = { shares: 0n, assets: 0n }
  after.token1.assets = 1000n
  const credit = createTokenIdBuilder(10n << 48n)
    .addCredit({ asset: 0n, tokenType: 0n, strike: 0n })
    .build()
  const mint = {
    ...log,
    address: pool,
    logIndex: 2,
    topics: encodeEventTopics({
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account, tokenId: credit },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [100n]),
  }
  const swap = {
    ...log,
    address: underlying,
    logIndex: 3,
    topics: encodeEventTopics({
      abi: UniswapV3PoolAbi,
      eventName: 'Swap',
      args: { sender: sfpm, recipient: pool },
    }),
    data: encodeAbiParameters(
      [
        { type: 'int256' },
        { type: 'int256' },
        { type: 'uint160' },
        { type: 'uint128' },
        { type: 'int24' },
      ],
      [100n, -1000n, 2n ** 96n, 1n, 0],
    ),
  }
  receipt.mockResolvedValue({
    status: 'success',
    blockNumber: 100n,
    logs: [
      burn(tokenId(0n)),
      mint,
      swap,
      { ...burn(credit, 100n), logIndex: 4 },
      transfer(tracker0, account, zeroAddress, 100n),
      transfer(tracker1, zeroAddress, account, 20n),
    ],
  })
  expect(await read()).toMatchObject({ token0: 0n, token1: 800n })
})

it('withholds excluded capital for ambiguous swaps and preserves native subtraction without conversion', async () => {
  const sfpm = '0x0000000000000000000000000000000000000005'
  const underlying = '0x0000000000000000000000000000000000000006'
  vi.mocked(getPoolMetadata).mockResolvedValue({
    collateralToken0Address: tracker0,
    collateralToken1Address: tracker1,
    isV4: false,
    underlyingPoolId: underlying,
    sfpmAddress: sfpm,
  } as unknown as Awaited<ReturnType<typeof getPoolMetadata>>)
  const capital = {
    assetIdx: 0n,
    amount: 1000n,
    excluded0: 20n,
    excluded1: 0n,
    idleShares: { token0: 20n, token1: 0n },
    blockNumber: 90n,
    trackers: [tracker0, tracker1],
  } satisfies NonNullable<Awaited<ReturnType<typeof getCoveredCallOpeningCapital>>>
  vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue(capital)
  multicall.mockResolvedValue([20n, 0n])
  const successful = await receipt()
  expect(await read()).toMatchObject({ token0: 250_000_000n - 20n, token1: 10n ** 18n })
  const credit = createTokenIdBuilder(10n << 48n)
    .addCredit({ asset: 0n, tokenType: 0n, strike: 0n })
    .build()
  const mint = {
    ...log,
    address: pool,
    logIndex: 2,
    topics: encodeEventTopics({
      abi: panopticPoolV2Abi,
      eventName: 'OptionMinted',
      args: { recipient: account, tokenId: credit },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [100n]),
  }
  const swap = {
    ...log,
    address: underlying,
    logIndex: 3,
    topics: encodeEventTopics({
      abi: UniswapV3PoolAbi,
      eventName: 'Swap',
      args: { sender: sfpm, recipient: pool },
    }),
    data: encodeAbiParameters(
      [
        { type: 'int256' },
        { type: 'int256' },
        { type: 'uint160' },
        { type: 'uint128' },
        { type: 'int24' },
      ],
      [100n, -1000n, 2n ** 96n, 1n, 0],
    ),
  }
  receipt.mockResolvedValue({
    ...successful,
    logs: [
      ...successful.logs,
      mint,
      swap,
      { ...swap, logIndex: 4 },
      { ...burn(credit), logIndex: 5 },
    ],
  })
  expect(await read()).toBeUndefined()
  vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
    ...capital,
    excluded0: 0n,
    idleShares: { token0: 0n, token1: 0n },
  })
  expect(await read()).toMatchObject({ token0: 250_000_000n, token1: 10n ** 18n })
})

it('withholds another call’s premium settled in the closing receipt', async () => {
  const successful = await receipt()
  expect(await read()).toBeDefined()
  receipt.mockResolvedValue({
    ...successful,
    logs: [
      ...successful.logs,
      {
        ...log,
        address: pool,
        logIndex: 4,
        topics: encodeEventTopics({
          abi: panopticPoolV2Abi,
          eventName: 'PremiumSettled',
          args: { user: account, tokenId: tokenId(1n) },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }, { type: 'int256' }], [0n, 100n]),
      },
    ],
  })
  expect(await read()).toBeUndefined()
})

it.each(
  ([0n, 1n] as const).flatMap((assetIdx) =>
    (['none', 'interest', 'withdrawal', 'both', 'invalid-withdrawal', 'isolated'] as const).map(
      (kind) => ({ assetIdx, kind }),
    ),
  ),
)('attributes $kind share burns with asset $assetIdx', async ({ assetIdx, kind }) => {
  const id = tokenId(assetIdx)
  const tracker = assetIdx === 0n ? tracker0 : tracker1
  const isolated = kind === 'isolated'
  const interestShares = kind === 'interest' || kind === 'both' || isolated ? 10n : 0n
  const withdrawalShares =
    kind === 'withdrawal' || kind === 'both' || kind === 'invalid-withdrawal' ? 20n : 0n
  const burnedShares = interestShares + (kind === 'invalid-withdrawal' ? 10n : withdrawalShares)
  const startingShares = isolated ? 100n : 200n
  const remainingShares = startingShares - burnedShares
  before = {
    token0: {
      shares: assetIdx === 0n ? startingShares : 0n,
      assets: assetIdx === 0n ? startingShares * 10n : 0n,
    },
    token1: {
      shares: assetIdx === 1n ? startingShares : 0n,
      assets: assetIdx === 1n ? startingShares * 10n : 0n,
    },
    legCount: isolated ? 2n : 4n,
  }
  after = {
    token0: {
      shares: assetIdx === 0n ? remainingShares : 0n,
      assets: assetIdx === 0n ? remainingShares * 10n : 0n,
    },
    token1: {
      shares: assetIdx === 1n ? remainingShares : 0n,
      assets: assetIdx === 1n ? remainingShares * 10n : 0n,
    },
    legCount: isolated ? 0n : 2n,
  }
  vi.mocked(getCoveredCallOpeningCapital).mockResolvedValue({
    assetIdx,
    amount: 1000n,
    blockNumber: 90n,
    trackers: [tracker0, tracker1],
    tokenId: id,
    excluded0: 0n,
    excluded1: 0n,
    reservedShares: isolated
      ? undefined
      : { token0: assetIdx === 0n ? 100n : 0n, token1: assetIdx === 1n ? 100n : 0n },
  })
  multicall.mockResolvedValue(assetIdx === 0n ? [1000n, 0n] : [0n, 1000n])
  const other = buildEarnCoveredCallTokenId({
    poolId: 10n << 48n,
    assetIdx,
    strike: 100n,
    width: 10n,
    loanStrike: 200n,
  })
  vi.mocked(recoverSnapshotFromTx).mockResolvedValue({
    success: true,
    positionIds: [other],
    blockNumber: 100n,
    blockHash: hash,
    transactionHash: hash,
  })
  vi.mocked(getCurrentPositionSizes).mockImplementation(async ({ positionIdList }) =>
    positionIdList.map(() => 1000n),
  )
  const withdrawal = {
    ...log,
    address: tracker,
    logIndex: 3,
    topics: encodeEventTopics({
      abi: collateralTrackerV2Abi,
      eventName: 'Withdraw',
      args: { sender: account, receiver: account, owner: account },
    }),
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }],
      [withdrawalShares * 10n, withdrawalShares],
    ),
  }
  receipt.mockResolvedValue({
    status: 'success',
    blockNumber: 100n,
    logs: [
      burn(id),
      ...(burnedShares > 0n
        ? [{ ...transfer(tracker, account, zeroAddress, burnedShares), logIndex: 2 }]
        : []),
      ...(withdrawalShares > 0n ? [withdrawal] : []),
    ],
  })
  const result = await read(id)
  if (kind === 'interest' || kind === 'both' || kind === 'invalid-withdrawal')
    expect(result).toBeUndefined()
  else
    expect(result).toMatchObject({
      token0: assetIdx === 0n ? (isolated ? 900n : 1000n) : 0n,
      token1: assetIdx === 1n ? (isolated ? 900n : 1000n) : 0n,
      allocation: isolated ? 'isolated' : 'funded',
    })
})
