import { describe, expect, it, vi } from 'vitest'

import {
  recoverVaultCandidateTokenIdsByPool,
  resolveVaultPoolInfosAtBlock,
  resolveVaultTokenIdsByPool,
  verifyVaultOpenTokenIdsAtBlock,
} from '../utils/vaultManagerInput'
import { getVaultApyStrategy, setVaultApyStrategyOverride } from './strategies'

vi.mock('../chainDeployments', () => ({
  MAINNET_CHAIN_ID: 1,
  BASE_CHAIN_ID: 8453,
  ROBINHOOD_CHAIN_ID: 4663,
  SEPOLIA_CHAIN_ID: 11155111,
  requireChainDeployment: vi.fn(() => ({
    hypovault: {
      vaults: {
        wethPlpVault: '0x0000000000000000000000000000000000000b02',
        usdcPlpVault: '0x0000000000000000000000000000000000000b03',
      },
      managers: {
        wethPlpVaultManager: '0x0000000000000000000000000000000000000b04',
        usdcPlpVaultManager: '0x0000000000000000000000000000000000000b05',
      },
      turnkeySigners: {
        wethPlpVaultManager: '0x0000000000000000000000000000000000000b06',
        usdcPlpVaultManager: '0x0000000000000000000000000000000000000b07',
      },
      core: {
        accountant: '0x0000000000000000000000000000000000000b08',
      },
    },
  })),
}))

vi.mock('../hypoVaultManagerConfigs/vaultToConfig', () => ({
  getHypoVaultConfigForVault: vi.fn(() => null),
}))

vi.mock('../utils/buildManagerInputAtBlock', () => ({
  buildManagerInputAtBlock: vi.fn(async () => '0x1234'),
}))

vi.mock('../utils/vaultManagerInput', () => ({
  getVaultCandidatePoolInfos: vi.fn(() => [
    {
      maxPriceDeviation: 100,
      pool: '0x00000000000000000000000000000000000000aa',
      token0: '0x00000000000000000000000000000000000000bb',
      token1: '0x00000000000000000000000000000000000000cc',
    },
  ]),
  recoverVaultCandidateTokenIdsByPool: vi.fn(async () => []),
  resolveVaultTokenIdsByPool: vi.fn(async () => [[]]),
  resolveVaultPoolInfosAtBlock: vi.fn(async () => [
    {
      maxPriceDeviation: 100,
      pool: '0x00000000000000000000000000000000000000aa',
      token0: '0x00000000000000000000000000000000000000bb',
      token1: '0x00000000000000000000000000000000000000cc',
    },
  ]),
  resolveVaultHistoricalCandidatesByPool: vi.fn(async () => []),
  verifyVaultOpenTokenIdsAtBlock: vi.fn(async () => [[]]),
}))

vi.mock('../hypoVaultManagerArtifacts/BaseUSDCPLPVaultPoolInfos', () => ({
  BaseUSDCPLPVaultPoolInfos: {
    vaultAddress: '0x0000000000000000000000000000000000000b01',
  },
}))
vi.mock('../hypoVaultManagerArtifacts/BaseWETHPLPVaultPoolInfos', () => ({
  BaseWETHPLPVaultPoolInfos: {
    vaultAddress: '0x0000000000000000000000000000000000000b02',
  },
}))
vi.mock('../hypoVaultManagerArtifacts/MainnetUSDCPLPVaultPoolInfos', () => ({
  MainnetUSDCPLPVaultPoolInfos: {
    vaultAddress: '0x0000000000000000000000000000000000000101',
    poolInfos: [],
  },
  MainnetUSDCPLPPreviousVaultPoolInfos: { poolInfos: [] },
  MainnetUSDCPLPV3AuthorizedVaultPoolInfos: { poolInfos: [] },
}))
vi.mock('../hypoVaultManagerArtifacts/MainnetWETHPLPVaultPoolInfos', () => ({
  MainnetWETHPLPVaultPoolInfos: {
    vaultAddress: '0x0000000000000000000000000000000000000102',
    poolInfos: [],
  },
  MainnetWETHPLPPreviousVaultPoolInfos: { poolInfos: [] },
  MainnetWETHPLPV3AuthorizedVaultPoolInfos: { poolInfos: [] },
}))
vi.mock('../hypoVaultManagerArtifacts/RobinhoodUSDGPLPVaultPoolInfos', () => ({
  RobinhoodUSDGPLPVaultPoolInfos: {
    vaultAddress: '0x08B24123252Bd9c4DD473b6573D4cF67196FFC4B',
  },
}))
vi.mock('../hypoVaultManagerArtifacts/MainnetUSDCPLPStrategistLeaves', () => ({
  MainnetUSDCPLPStrategistLeaves: {
    metadata: { ManageRoot: `0x${'11'.repeat(32)}` },
  },
  MainnetUSDCPLPPreviousStrategistLeaves: {
    metadata: { ManageRoot: `0x${'12'.repeat(32)}` },
  },
  MainnetUSDCPLPV3AuthorizedStrategistLeaves: {
    metadata: { ManageRoot: `0x${'13'.repeat(32)}` },
  },
}))
vi.mock('../hypoVaultManagerArtifacts/MainnetWETHPLPStrategistLeaves', () => ({
  MainnetWETHPLPStrategistLeaves: {
    metadata: { ManageRoot: `0x${'21'.repeat(32)}` },
  },
  MainnetWETHPLPPreviousStrategistLeaves: {
    metadata: { ManageRoot: `0x${'22'.repeat(32)}` },
  },
  MainnetWETHPLPV3AuthorizedStrategistLeaves: {
    metadata: { ManageRoot: `0x${'23'.repeat(32)}` },
  },
}))
vi.mock('../hypoVaultManagerArtifacts/SepoliaUSDCPLPVaultPoolInfos', () => ({
  SepoliaUSDCPLPVaultPoolInfos: {
    vaultAddress: '0x91760623ce2BBE50001e18F0973Ffe37c0C6b948',
  },
}))
vi.mock('../hypoVaultManagerArtifacts/SepoliaWETHPLPVaultPoolInfos', () => ({
  SepoliaWETHPLPVaultPoolInfos: {
    vaultAddress: '0x69a3Dd63BCB02E89a70630294EDCe0e78377B876',
  },
}))

describe('getVaultApyStrategy', () => {
  it('returns default strategy when no override exists', async () => {
    const strategy = getVaultApyStrategy({
      chainId: 11155111,
      vaultAddress: '0x0000000000000000000000000000000000000001',
    })

    expect(strategy.enabledMetrics).toEqual(['nav'])
    await expect(
      strategy.managerInputProvider({
        chainId: 11155111,
        vault: {
          id: '0x0000000000000000000000000000000000000001',
        } as never,
        client: {} as never,
        blockNumber: 1n,
      }),
    ).resolves.toBe('0x')
  })

  it('returns vault-specific override strategy when present', () => {
    const overrideAddress = '0x0000000000000000000000000000000000000002'

    setVaultApyStrategyOverride({
      chainId: 11155111,
      vaultAddress: overrideAddress,
      strategy: {
        enabledMetrics: ['nav', 'premium'],
        managerInputProvider: async () => '0x1234',
      },
    })

    const strategy = getVaultApyStrategy({
      chainId: 11155111,
      vaultAddress: overrideAddress,
    })

    expect(strategy.enabledMetrics).toEqual(['nav', 'premium'])
  })

  it('returns encoded managerInput for configured PLP vault strategies', async () => {
    const strategy = getVaultApyStrategy({
      chainId: 11155111,
      vaultAddress: '0x91760623ce2BBE50001e18F0973Ffe37c0C6b948',
    })

    await expect(
      strategy.managerInputProvider({
        chainId: 11155111,
        vault: {
          id: '0x91760623ce2BBE50001e18F0973Ffe37c0C6b948',
          underlyingToken: {
            id: '0x00000000000000000000000000000000000000cc',
          },
        } as never,
        client: {} as never,
        blockNumber: 10_268_542n,
      }),
    ).resolves.toMatchObject({
      managerInput: '0x1234',
    })
  })

  it('starts Sepolia position recovery at the first supported block by default', async () => {
    const chainId = 11155111
    const vaultAddress = '0x91760623ce2BBE50001e18F0973Ffe37c0C6b948'
    const strategy = getVaultApyStrategy({ chainId, vaultAddress })
    const context = {
      chainId,
      client: {} as never,
      vault: {
        id: vaultAddress,
        accountant: '0x00000000000000000000000000000000000000aa',
        createdAt: '1690000000',
        underlyingToken: { id: '0x00000000000000000000000000000000000000cc' },
      },
      blockNumber: 10_269_100n,
      candidates: [],
    }

    await strategy.recoverCandidates?.(context)
    expect(recoverVaultCandidateTokenIdsByPool).toHaveBeenLastCalledWith(
      expect.objectContaining({ fromBlock: 10_268_542n }),
    )
    await strategy.recoverCandidates?.({ ...context, fromBlock: 10_269_000n })
    expect(recoverVaultCandidateTokenIdsByPool).toHaveBeenLastCalledWith(
      expect.objectContaining({ fromBlock: 10_269_000n }),
    )
  })

  it('preserves the dynamically authorized pool order and empty candidate lists', async () => {
    const poolInfos = [
      {
        maxPriceDeviation: 100,
        pool: '0x00000000000000000000000000000000000000aa',
        token0: '0x00000000000000000000000000000000000000bb',
        token1: '0x00000000000000000000000000000000000000cc',
      },
      {
        maxPriceDeviation: 100,
        pool: '0x00000000000000000000000000000000000000dd',
        token0: '0x00000000000000000000000000000000000000bb',
        token1: '0x00000000000000000000000000000000000000cc',
      },
    ] as const
    vi.mocked(resolveVaultPoolInfosAtBlock).mockResolvedValueOnce(poolInfos)
    const candidates = [
      { poolAddress: poolInfos[0].pool, candidates: [11n] },
      { poolAddress: poolInfos[1].pool, candidates: [] },
    ]
    const strategy = getVaultApyStrategy({
      chainId: 1,
      vaultAddress: '0x0000000000000000000000000000000000000102',
    })

    await strategy.managerInputProvider({
      chainId: 1,
      vault: {
        id: '0x0000000000000000000000000000000000000102',
        underlyingToken: { id: poolInfos[0].token1 },
      } as never,
      client: {} as never,
      blockNumber: 25_704_951n,
      candidates,
    })

    expect(verifyVaultOpenTokenIdsAtBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        candidatesByPool: [
          { poolAddress: poolInfos[0].pool, candidates: [11n] },
          { poolAddress: poolInfos[1].pool, candidates: [] },
        ],
      }),
    )
  })

  it('returns encoded managerInput for configured Base PLP vault strategies', async () => {
    const strategy = getVaultApyStrategy({
      chainId: 8453,
      vaultAddress: '0x0000000000000000000000000000000000000b01',
    })

    await expect(
      strategy.managerInputProvider({
        chainId: 8453,
        vault: {
          id: '0x0000000000000000000000000000000000000b01',
          underlyingToken: {
            id: '0x00000000000000000000000000000000000000bc',
          },
        } as never,
        client: {} as never,
        blockNumber: 10_268_542n,
      }),
    ).resolves.toMatchObject({
      managerInput: '0x1234',
    })
  })

  it('returns default strategy for non-PLP vault addresses', async () => {
    const strategy = getVaultApyStrategy({
      chainId: 11155111,
      vaultAddress: '0x696fD6Eda3D0e95c2AF71c2ACa41151d50a887c0',
    })

    await expect(
      strategy.managerInputProvider({
        chainId: 11155111,
        vault: {
          id: '0x696fD6Eda3D0e95c2AF71c2ACa41151d50a887c0',
          underlyingToken: {
            id: '0x00000000000000000000000000000000000000cc',
          },
        } as never,
        client: {} as never,
        blockNumber: 10_268_542n,
      }),
    ).resolves.toBe('0x')
  })
})

it('uses persisted position snapshots without discovery or ownership probes', async () => {
  vi.clearAllMocks()
  const strategy = getVaultApyStrategy({
    chainId: 1,
    vaultAddress: '0x0000000000000000000000000000000000000102',
  })
  const context = {
    chainId: 1,
    vault: {
      id: '0x0000000000000000000000000000000000000102',
      underlyingToken: { id: '0x00000000000000000000000000000000000000cc' },
    } as never,
    client: {} as never,
    blockNumber: 25_704_951n,
  }
  await expect(
    strategy.managerInputProvider({
      ...context,
      positionsByPool: [
        { poolAddress: '0x00000000000000000000000000000000000000aa', tokenIds: [7n, 8n] },
      ],
    }),
  ).resolves.toMatchObject({ diagnostics: { tokenIdsByPool: [[7n, 8n]] } })
  expect(resolveVaultTokenIdsByPool).not.toHaveBeenCalled()
  expect(verifyVaultOpenTokenIdsAtBlock).not.toHaveBeenCalled()
  await expect(strategy.managerInputProvider({ ...context, positionsByPool: [] })).rejects.toThrow(
    'Missing position snapshot',
  )
})
