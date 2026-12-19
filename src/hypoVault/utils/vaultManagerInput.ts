import {
  type Address,
  type Client,
  type PublicClient,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
} from 'viem'
import { call, getBlockNumber, readContract } from 'viem/actions'

import { Multicall3Abi } from '../../abis/multicall3'
import { panopticPoolV2Abi as panopticPoolAbi } from '../../abis/panoptic_v2_abis'
import { MULTICALL3_ADDRESS } from '../../panoptic/v2/reads/multicallBlock'
import { getOpenPositionIds } from '../../panoptic/v2/sync/getTrackedPositionIds'
import {
  BASE_CHAIN_ID,
  MAINNET_CHAIN_ID,
  requireChainDeployment,
  ROBINHOOD_CHAIN_ID,
  SEPOLIA_CHAIN_ID,
} from '../chainDeployments'
import { BaseUSDCPLPVaultPoolInfos } from '../hypoVaultManagerArtifacts/BaseUSDCPLPVaultPoolInfos'
import { BaseWETHPLPVaultPoolInfos } from '../hypoVaultManagerArtifacts/BaseWETHPLPVaultPoolInfos'
import {
  MainnetUSDCPLPLegacyVaultPoolInfos,
  MainnetUSDCPLPVaultPoolInfos,
} from '../hypoVaultManagerArtifacts/MainnetUSDCPLPVaultPoolInfos'
import {
  MainnetWETHPLPLegacyVaultPoolInfos,
  MainnetWETHPLPVaultPoolInfos,
} from '../hypoVaultManagerArtifacts/MainnetWETHPLPVaultPoolInfos'
import {
  RobinhoodUSDGPLP5bpsVaultPoolInfos,
  RobinhoodUSDGPLP30bpsVaultPoolInfos,
} from '../hypoVaultManagerArtifacts/RobinhoodUSDGPLPVaultPoolInfos'
import { SepoliaUSDCPLPVaultPoolInfos } from '../hypoVaultManagerArtifacts/SepoliaUSDCPLPVaultPoolInfos'
import { SepoliaWETHPLPVaultPoolInfos } from '../hypoVaultManagerArtifacts/SepoliaWETHPLPVaultPoolInfos'
import {
  getMainnetV3AuthorizationGenerations,
  MAINNET_V3_AUTHORIZATION_BLOCK,
  resolveMainnetV3AuthorizationArtifacts,
} from '../mainnetV3Authorization'
import {
  getVaultPoolConfigurationAtBlock,
  getVaultPoolConfigurationHistory,
  ROBINHOOD_USDG_VAULT_DEPLOYMENT_BLOCK,
} from '../mainnetVaultPoolHistory'
import {
  getRobinhoodSpyUsdgAuthorizationGenerations,
  resolveRobinhoodSpyUsdgAuthorizationArtifacts,
} from '../robinhoodSpyUsdgAuthorization'
import type { PoolInfo } from './buildManagerInput'
import { buildManagerInputAtBlock } from './buildManagerInputAtBlock'

const DEFAULT_MANAGER_INPUT = '0x' as const
const PAGE_SIZE = 1000

type CandidateTokenIdsByPool = Map<string, Set<bigint>>

type VaultPoolInfoArtifact = {
  readonly vaultAddress: Address
  readonly poolInfos: readonly PoolInfo[]
}

const VAULT_POOL_INFOS_BY_CHAIN: Record<number, readonly VaultPoolInfoArtifact[]> = {
  [MAINNET_CHAIN_ID]: [
    MainnetUSDCPLPVaultPoolInfos,
    MainnetWETHPLPVaultPoolInfos,
    MainnetUSDCPLPLegacyVaultPoolInfos,
    MainnetWETHPLPLegacyVaultPoolInfos,
  ],
  [SEPOLIA_CHAIN_ID]: [SepoliaUSDCPLPVaultPoolInfos, SepoliaWETHPLPVaultPoolInfos],
  [BASE_CHAIN_ID]: [BaseUSDCPLPVaultPoolInfos, BaseWETHPLPVaultPoolInfos],
  [ROBINHOOD_CHAIN_ID]: [RobinhoodUSDGPLP5bpsVaultPoolInfos, RobinhoodUSDGPLP30bpsVaultPoolInfos],
}

const GET_POOL_ACCOUNT_BALANCE_CANDIDATES = `
  query PoolAccountBalanceCandidates(
    $block: Block_height
    $first: Int!
    $skip: Int!
    $poolIds: [String!]!
    $vault: String!
  ) {
    panopticPoolAccounts(
      block: $block
      first: $first
      skip: $skip
      where: { panopticPool_in: $poolIds, account: $vault }
    ) {
      panopticPool {
        id
      }
      accountBalances(where: { isOpen: 1 }) {
        tokenId {
          id
        }
      }
    }
  }
`

const GET_OPTION_EVENT_CANDIDATES = `
  query OptionEventCandidates(
    $first: Int!
    $skip: Int!
    $poolIds: [String!]!
    $recipients: [String!]!
  ) {
    optionMints(
      first: $first
      skip: $skip
      orderBy: timestamp
      orderDirection: desc
      where: { panopticPool_in: $poolIds, recipient_in: $recipients }
    ) {
      panopticPool {
        id
      }
      tokenId {
        id
        idHexString
      }
    }
    optionBurns(
      first: $first
      skip: $skip
      orderBy: timestamp
      orderDirection: desc
      where: { panopticPool_in: $poolIds, recipient_in: $recipients }
    ) {
      panopticPool {
        id
      }
      tokenId {
        id
        idHexString
      }
    }
  }
`

type GraphQLError = { message?: string }

type GraphQLResponse<T> = {
  data?: T
  errors?: GraphQLError[]
}

type PoolAccountBalanceCandidatesResponse = {
  panopticPoolAccounts: Array<{
    panopticPool: { id: string }
    accountBalances: Array<{ tokenId: { id: string } | null }>
  }>
}

type OptionEventCandidatesResponse = {
  optionMints: Array<{
    panopticPool: { id: string }
    tokenId: { id: string; idHexString: string }
  }>
  optionBurns: Array<{
    panopticPool: { id: string }
    tokenId: { id: string; idHexString: string }
  }>
}

type FetchInit = {
  method?: string
  headers?: Record<string, string>
  body?: string
}

type FetchResponseLike = {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

type FetchLike = (input: string, init?: FetchInit) => Promise<FetchResponseLike>

function toLowerAddress(address: string): string {
  return address.toLowerCase()
}

function parseTokenId(value: string | null | undefined): bigint | null {
  if (value === undefined || value === null || value.length === 0) {
    return null
  }

  try {
    return BigInt(value)
  } catch {
    return null
  }
}

function ensurePoolCandidateSet(
  candidatesByPool: CandidateTokenIdsByPool,
  poolAddress: string,
): Set<bigint> {
  const poolAddressLower = toLowerAddress(poolAddress)
  const existing = candidatesByPool.get(poolAddressLower)
  if (existing !== undefined) {
    return existing
  }
  const created = new Set<bigint>()
  candidatesByPool.set(poolAddressLower, created)
  return created
}

async function postGraphQL<T>({
  endpoint,
  query,
  variables,
  fetchFn,
}: {
  endpoint: string
  query: string
  variables: Record<string, unknown>
  fetchFn: FetchLike
}): Promise<T> {
  const response = await fetchFn(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query,
      variables,
    }),
  })

  if (!response.ok) {
    throw new Error(`GraphQL request failed (${response.status})`)
  }

  const json = (await response.json()) as GraphQLResponse<T>
  if ((json.errors?.length ?? 0) > 0) {
    throw new Error(json.errors?.[0]?.message ?? 'GraphQL request failed')
  }
  if (json.data === undefined) {
    throw new Error('GraphQL response did not include data')
  }

  return json.data
}

async function collectPoolAccountBalanceCandidates({
  endpoint,
  blockNumber,
  poolIds,
  vaultAddress,
  candidatesByPool,
  fetchFn,
}: {
  endpoint: string
  blockNumber?: bigint
  poolIds: string[]
  vaultAddress: string
  candidatesByPool: CandidateTokenIdsByPool
  fetchFn: FetchLike
}): Promise<void> {
  for (let skip = 0; ; skip += PAGE_SIZE) {
    const page = await postGraphQL<PoolAccountBalanceCandidatesResponse>({
      endpoint,
      query: GET_POOL_ACCOUNT_BALANCE_CANDIDATES,
      variables: {
        ...(blockNumber === undefined ? {} : { block: { number: Number(blockNumber) } }),
        first: PAGE_SIZE,
        skip,
        poolIds,
        vault: vaultAddress,
      },
      fetchFn,
    })

    for (const account of page.panopticPoolAccounts) {
      const poolSet = ensurePoolCandidateSet(candidatesByPool, account.panopticPool.id)
      for (const balance of account.accountBalances) {
        const tokenId = parseTokenId(balance.tokenId?.id)
        if (tokenId !== null) {
          poolSet.add(tokenId)
        }
      }
    }

    if (page.panopticPoolAccounts.length < PAGE_SIZE) {
      break
    }
  }
}

async function collectOptionEventCandidates({
  endpoint,
  poolIds,
  recipientAddresses,
  candidatesByPool,
  fetchFn,
}: {
  endpoint: string
  poolIds: string[]
  recipientAddresses: string[]
  candidatesByPool: CandidateTokenIdsByPool
  fetchFn: FetchLike
}): Promise<void> {
  for (let skip = 0; ; skip += PAGE_SIZE) {
    const page = await postGraphQL<OptionEventCandidatesResponse>({
      endpoint,
      query: GET_OPTION_EVENT_CANDIDATES,
      variables: {
        first: PAGE_SIZE,
        skip,
        poolIds,
        recipients: recipientAddresses,
      },
      fetchFn,
    })

    const events = [...page.optionMints, ...page.optionBurns]
    for (const event of events) {
      const poolSet = ensurePoolCandidateSet(candidatesByPool, event.panopticPool.id)
      const parsedFromHex = parseTokenId(event.tokenId.idHexString)
      if (parsedFromHex !== null) {
        poolSet.add(parsedFromHex)
      }
      const parsedFromId = parseTokenId(event.tokenId.id)
      if (parsedFromId !== null) {
        poolSet.add(parsedFromId)
      }
    }

    if (page.optionMints.length < PAGE_SIZE && page.optionBurns.length < PAGE_SIZE) {
      break
    }
  }
}

function sortBigintsAscending(values: Iterable<bigint>): bigint[] {
  return Array.from(values).sort((left, right) => {
    if (left < right) {
      return -1
    }
    if (left > right) {
      return 1
    }
    return 0
  })
}

function extractPositionSizeFromPackedBalance(value: unknown): bigint | null {
  if (typeof value !== 'bigint') {
    return null
  }
  return value & ((1n << 128n) - 1n)
}

const POSITION_VERIFICATION_BATCH_SIZE = 16

async function filterOpenTokenIdsAtBlock({
  viemClient,
  poolAddress,
  account,
  candidates,
  blockNumber,
}: {
  viemClient: Client
  poolAddress: Address
  account: Address
  candidates: readonly bigint[]
  blockNumber: bigint
}): Promise<bigint[]> {
  const open: bigint[] = []
  for (let offset = 0; offset < candidates.length; offset += POSITION_VERIFICATION_BATCH_SIZE) {
    const chunk = candidates.slice(offset, offset + POSITION_VERIFICATION_BATCH_SIZE)
    // Capture missing positions inside the EVM; RPC failures must never imply zero ownership.
    const response = await call(viemClient, {
      to: MULTICALL3_ADDRESS,
      data: encodeFunctionData({
        abi: Multicall3Abi,
        functionName: 'aggregate3',
        args: [
          chunk.map((tokenId) => ({
            target: poolAddress,
            allowFailure: true,
            callData: encodeFunctionData({
              abi: panopticPoolAbi,
              functionName: 'getFullPositionsData',
              args: [account, false, [tokenId]],
            }),
          })),
        ],
      }),
      blockNumber,
    })
    if (response.data === undefined) throw new Error('Missing vault position verification response')
    const results = decodeFunctionResult({
      abi: Multicall3Abi,
      functionName: 'aggregate3',
      data: response.data,
    })
    if (results.length !== chunk.length) {
      throw new Error('Incomplete vault position verification response')
    }
    for (const [index, tokenId] of chunk.entries()) {
      const result = results[index]
      if (!result.success) {
        const error = decodeErrorResult({ abi: panopticPoolAbi, data: result.returnData })
        if (error.errorName === 'PositionNotOwned') continue
        throw new Error(`Vault position verification reverted: ${error.errorName}`)
      }
      const data = decodeFunctionResult({
        abi: panopticPoolAbi,
        functionName: 'getFullPositionsData',
        data: result.returnData,
      })
      const size = extractPositionSizeFromPackedBalance(data[2][0])
      if (size === null || data[2].length !== 1) {
        throw new Error('Invalid vault position balance response')
      }
      if (size > 0n) open.push(tokenId)
    }
  }
  return sortBigintsAscending(open)
}

export function getVaultPoolInfos(vaultAddress: Address, chainId?: number): readonly PoolInfo[] {
  const vaultAddressLower = toLowerAddress(vaultAddress)
  const artifacts =
    chainId === undefined
      ? Object.values(VAULT_POOL_INFOS_BY_CHAIN).flat()
      : (VAULT_POOL_INFOS_BY_CHAIN[chainId] ?? [])
  const artifact = artifacts.find(
    (candidate) => toLowerAddress(candidate.vaultAddress) === vaultAddressLower,
  )
  return artifact?.poolInfos ?? []
}

/**
 * Returns every pool that can contribute historical position candidates for a vault.
 * The live accountant generation is selected separately when encoding manager input.
 */
export function getVaultCandidatePoolInfos(
  vaultAddress: Address,
  chainId: number,
): readonly PoolInfo[] {
  const generations = getMainnetV3AuthorizationGenerations({ chainId, vaultAddress })
  const robinhoodGenerations =
    chainId === ROBINHOOD_CHAIN_ID ? getRobinhoodSpyUsdgAuthorizationGenerations() : []
  const history = getVaultPoolConfigurationHistory({ chainId, vaultAddress }) ?? []
  const candidates = [
    ...history.flatMap(({ poolInfos }) => poolInfos),
    ...(generations === null
      ? getVaultPoolInfos(vaultAddress, chainId)
      : [
          ...generations.previous.poolInfos,
          ...generations.next.poolInfos,
          ...generations.current.poolInfos,
          ...generations.replacement.poolInfos,
          ...generations.v21.poolInfos,
        ]),
    ...robinhoodGenerations.flatMap((generation) => generation.poolInfos),
  ]
  const byPoolAddress = new Map<string, PoolInfo>()
  for (const candidate of candidates) {
    const key = candidate.pool.toLowerCase()
    if (!byPoolAddress.has(key)) {
      byPoolAddress.set(key, candidate)
    }
  }
  return [...byPoolAddress.values()]
}

/** Selects the pool tuple authorized at an exact block before encoding manager input. */
export async function resolveVaultPoolInfosAtBlock({
  viemClient,
  chainId,
  vaultAddress,
  blockNumber,
}: {
  viemClient: Client
  chainId: number
  vaultAddress: Address
  blockNumber: bigint
}): Promise<readonly PoolInfo[]> {
  if (chainId === ROBINHOOD_CHAIN_ID && blockNumber >= ROBINHOOD_USDG_VAULT_DEPLOYMENT_BLOCK) {
    const authorization = await resolveRobinhoodSpyUsdgAuthorizationArtifacts({
      viemClient,
      chainId,
      vault: vaultAddress,
      blockNumber,
    })
    if (authorization !== null) return authorization.poolInfos
  }
  if (chainId === MAINNET_CHAIN_ID && blockNumber >= MAINNET_V3_AUTHORIZATION_BLOCK) {
    const authorization = await resolveMainnetV3AuthorizationArtifacts({
      viemClient,
      chainId,
      vaultAddress,
      blockNumber,
    })
    if (authorization !== null) {
      return authorization.poolInfos
    }
  }

  return (
    getVaultPoolConfigurationAtBlock({
      chainId,
      vaultAddress,
      blockNumber,
    })?.poolInfos ?? getVaultPoolInfos(vaultAddress, chainId)
  )
}

export type VaultPoolCandidateTokenIds = {
  poolAddress: Address
  /**
   * All-time candidate tokenIds (subgraph balances ∪ option events), sorted
   * ascending. Block-INDEPENDENT: a superset valid for any historical block.
   */
  candidates: bigint[]
}

/**
 * Enrich a cached subgraph candidate superset with the authoritative position
 * list recovered from Panoptic dispatch history at `blockNumber`.
 *
 * This is the repair path for subgraph lag: `getOpenPositionIds` decodes the
 * most recent position-changing dispatch in the requested range and returns
 * the complete on-chain-validated list. Recovered IDs are merged into the
 * all-time candidate cache; closed IDs remain harmless because the normal
 * per-block verifier filters them out.
 */
export async function recoverVaultCandidateTokenIdsByPool({
  viemClient,
  chainId,
  vaultAddress,
  candidatesByPool,
  poolInfos,
  blockNumber,
  fromBlock,
}: {
  viemClient: PublicClient
  chainId: number
  vaultAddress: Address
  candidatesByPool: readonly VaultPoolCandidateTokenIds[]
  poolInfos: readonly PoolInfo[]
  blockNumber: bigint
  fromBlock?: bigint
}): Promise<VaultPoolCandidateTokenIds[]> {
  return Promise.all(
    poolInfos.map(async (poolInfo) => {
      const cached = candidatesByPool.find(
        (candidate) => candidate.poolAddress.toLowerCase() === poolInfo.pool.toLowerCase(),
      )
      const cachedIds = cached?.candidates ?? []
      const scanFromBlock = fromBlock ?? poolInfo.positionScanFromBlock
      if (scanFromBlock === undefined) {
        throw new Error(
          `Cannot recover positions for pool ${poolInfo.pool}: no recovery lower bound configured`,
        )
      }
      if (scanFromBlock > blockNumber) {
        return { poolAddress: poolInfo.pool, candidates: [...cachedIds] }
      }

      const recoveredIds = await getOpenPositionIds({
        client: viemClient,
        chainId: BigInt(chainId),
        poolAddress: poolInfo.pool,
        account: vaultAddress,
        fromBlock: scanFromBlock,
        toBlock: blockNumber,
      })
      if (recoveredIds === null) {
        // Guard against inconsistent RPC responses before treating a missing list as empty.
        const legCount = await readContract(viemClient, {
          address: poolInfo.pool,
          abi: panopticPoolAbi,
          functionName: 'numberOfLegs',
          args: [vaultAddress],
          blockNumber,
        })
        if (legCount !== 0n) {
          throw new Error(
            `Could not recover an authoritative position list for vault ${vaultAddress} in pool ${poolInfo.pool} between blocks ${scanFromBlock} and ${blockNumber}`,
          )
        }
      }
      const candidates = sortBigintsAscending(new Set([...cachedIds, ...(recoveredIds ?? [])]))
      return { poolAddress: poolInfo.pool, candidates }
    }),
  )
}

export function getVaultPanopticSubgraphUrl(chainId: number, url?: string) {
  return url ?? requireChainDeployment(chainId).subgraphs.panoptic
}

/** Open balances are a hint. Ownership and completeness must be verified on-chain. */
export async function resolveVaultOpenCandidatesByPool({
  chainId,
  vaultAddress,
  blockNumber,
  fetchFn = fetch,
}: {
  chainId: number
  vaultAddress: Address
  blockNumber?: bigint
  fetchFn?: FetchLike
}): Promise<VaultPoolCandidateTokenIds[]> {
  const pools = getVaultCandidatePoolInfos(vaultAddress, chainId)
  const endpoint = getVaultPanopticSubgraphUrl(chainId)
  if (!endpoint || pools.length === 0) return []
  const candidatesByPool: CandidateTokenIdsByPool = new Map()
  await collectPoolAccountBalanceCandidates({
    endpoint,
    blockNumber,
    poolIds: pools.map(({ pool }) => toLowerAddress(pool)),
    vaultAddress: toLowerAddress(vaultAddress),
    candidatesByPool,
    fetchFn,
  })
  return pools.map(({ pool }) => ({
    poolAddress: pool,
    candidates: sortBigintsAscending(candidatesByPool.get(toLowerAddress(pool)) ?? []),
  }))
}

/**
 * Resolve the block-INDEPENDENT candidate tokenIds per pool for a vault — i.e. the
 * two subgraph paging queries only, with no on-chain verification. Pair with
 * {@link verifyVaultOpenTokenIdsAtBlock} to narrow to positions open at a given
 * block. Splitting these out lets a timeseries fetch the candidate set ONCE per
 * vault instead of re-running the subgraph paging for every anchor block. The
 * combined {@link resolveVaultTokenIdsByPool} remains for one-shot callers.
 */
export async function resolveVaultHistoricalCandidatesByPool({
  chainId,
  vaultAddress,
  managerAddress,
  poolInfos,
  panopticSubgraphUrl,
  fetchFn = fetch,
}: {
  chainId: number
  vaultAddress: Address
  managerAddress?: Address | null
  poolInfos?: readonly PoolInfo[]
  panopticSubgraphUrl?: string
  fetchFn?: FetchLike
}): Promise<VaultPoolCandidateTokenIds[]> {
  const resolvedPoolInfos = poolInfos ?? getVaultPoolInfos(vaultAddress, chainId)
  if (resolvedPoolInfos.length === 0) {
    return []
  }

  const configuredEndpoint = panopticSubgraphUrl ?? getVaultPanopticSubgraphUrl(chainId)
  if (configuredEndpoint === undefined) {
    return resolvedPoolInfos.map((poolInfo) => ({ poolAddress: poolInfo.pool, candidates: [] }))
  }

  const vaultAddressLower = toLowerAddress(vaultAddress)
  const recipientAddresses = Array.from(
    new Set(
      [vaultAddressLower, managerAddress?.toLowerCase()]
        .filter((value): value is string => value !== undefined && value.length > 0)
        .map((value) => value.toLowerCase()),
    ),
  )
  const poolIds = Array.from(
    new Set(resolvedPoolInfos.map((poolInfo) => toLowerAddress(poolInfo.pool))),
  )

  const balanceCandidatesByPool: CandidateTokenIdsByPool = new Map()
  const eventCandidatesByPool: CandidateTokenIdsByPool = new Map()

  await collectPoolAccountBalanceCandidates({
    endpoint: configuredEndpoint,
    poolIds,
    vaultAddress: vaultAddressLower,
    candidatesByPool: balanceCandidatesByPool,
    fetchFn,
  })

  await collectOptionEventCandidates({
    endpoint: configuredEndpoint,
    poolIds,
    recipientAddresses,
    candidatesByPool: eventCandidatesByPool,
    fetchFn,
  })

  return resolvedPoolInfos.map((poolInfo) => {
    const poolAddressLower = toLowerAddress(poolInfo.pool)
    const openBalances = balanceCandidatesByPool.get(poolAddressLower) ?? new Set<bigint>()
    const eventCandidates = eventCandidatesByPool.get(poolAddressLower) ?? new Set<bigint>()
    const candidates = sortBigintsAscending(new Set<bigint>([...openBalances, ...eventCandidates]))
    return { poolAddress: poolInfo.pool, candidates }
  })
}

/**
 * Narrow pre-resolved {@link VaultPoolCandidateTokenIds} to the tokenIds actually
 * open at `blockNumber`, per pool, via bounded on-chain multicalls of `getFullPositionsData`. This is the per-block half of the candidate/verify split.
 */
export async function verifyVaultOpenTokenIdsAtBlock({
  viemClient,
  vaultAddress,
  candidatesByPool,
  blockNumber,
}: {
  viemClient: Client
  vaultAddress: Address
  candidatesByPool: readonly VaultPoolCandidateTokenIds[]
  blockNumber: bigint
}): Promise<bigint[][]> {
  const tokenIdsByPool: bigint[][] = []
  for (const { poolAddress, candidates } of candidatesByPool) {
    const openTokenIds = await filterOpenTokenIdsAtBlock({
      viemClient,
      poolAddress,
      account: vaultAddress,
      candidates,
      blockNumber,
    })
    tokenIdsByPool.push(openTokenIds)
  }
  return tokenIdsByPool
}

export async function resolveVaultTokenIdsByPool({
  viemClient,
  chainId,
  vaultAddress,
  managerAddress,
  poolInfos,
  panopticSubgraphUrl,
  verificationBlockNumber,
  fetchFn = fetch,
}: {
  viemClient: Client
  chainId: number
  vaultAddress: Address
  managerAddress?: Address | null
  poolInfos?: readonly PoolInfo[]
  panopticSubgraphUrl?: string
  verificationBlockNumber?: bigint
  fetchFn?: FetchLike
}): Promise<bigint[][]> {
  const resolvedPoolInfos = poolInfos ?? getVaultPoolInfos(vaultAddress, chainId)
  if (resolvedPoolInfos.length === 0) {
    return []
  }

  const configuredEndpoint = panopticSubgraphUrl ?? getVaultPanopticSubgraphUrl(chainId)
  if (configuredEndpoint === undefined) {
    return resolvedPoolInfos.map(() => [])
  }

  const vaultAddressLower = toLowerAddress(vaultAddress)
  const recipientAddresses = Array.from(
    new Set(
      [vaultAddressLower, managerAddress?.toLowerCase()]
        .filter((value): value is string => value !== undefined && value.length > 0)
        .map((value) => value.toLowerCase()),
    ),
  )
  const poolIds = Array.from(
    new Set(resolvedPoolInfos.map((poolInfo) => toLowerAddress(poolInfo.pool))),
  )

  const balanceCandidatesByPool: CandidateTokenIdsByPool = new Map()
  const eventCandidatesByPool: CandidateTokenIdsByPool = new Map()

  await collectPoolAccountBalanceCandidates({
    endpoint: configuredEndpoint,
    poolIds,
    vaultAddress: vaultAddressLower,
    candidatesByPool: balanceCandidatesByPool,
    fetchFn,
  })

  await collectOptionEventCandidates({
    endpoint: configuredEndpoint,
    poolIds,
    recipientAddresses,
    candidatesByPool: eventCandidatesByPool,
    fetchFn,
  })

  const tokenIdsByPool: bigint[][] = []
  for (const poolInfo of resolvedPoolInfos) {
    const poolAddressLower = toLowerAddress(poolInfo.pool)
    const openBalances = sortBigintsAscending(balanceCandidatesByPool.get(poolAddressLower) ?? [])

    if (verificationBlockNumber !== undefined) {
      const eventCandidates = sortBigintsAscending(
        eventCandidatesByPool.get(poolAddressLower) ?? [],
      )
      const historicalCandidates = sortBigintsAscending(
        Array.from(new Set([...openBalances, ...eventCandidates])),
      )
      const historicalOpenTokenIds = await filterOpenTokenIdsAtBlock({
        viemClient,
        poolAddress: poolInfo.pool,
        account: vaultAddress,
        candidates: historicalCandidates,
        blockNumber: verificationBlockNumber,
      })
      tokenIdsByPool.push(historicalOpenTokenIds)
      continue
    }

    if (openBalances.length > 0) {
      tokenIdsByPool.push(openBalances)
      continue
    }

    const eventCandidates = sortBigintsAscending(eventCandidatesByPool.get(poolAddressLower) ?? [])
    if (eventCandidates.length === 0) {
      tokenIdsByPool.push([])
      continue
    }

    try {
      const result = await readContract(viemClient, {
        address: poolInfo.pool,
        abi: panopticPoolAbi,
        functionName: 'getFullPositionsData',
        args: [vaultAddress, false, eventCandidates],
        ...(verificationBlockNumber === undefined ? {} : { blockNumber: verificationBlockNumber }),
      })

      const maybePositionBalances = Array.isArray(result) ? result[2] : undefined
      if (!Array.isArray(maybePositionBalances)) {
        tokenIdsByPool.push([])
        continue
      }

      const openTokenIds: bigint[] = []
      for (let index = 0; index < eventCandidates.length; index += 1) {
        const tokenId = eventCandidates[index]
        const packedBalance = maybePositionBalances[index]
        if (tokenId === undefined || typeof packedBalance !== 'bigint') {
          continue
        }
        const positionSize = packedBalance & ((1n << 128n) - 1n)
        if (positionSize > 0n) {
          openTokenIds.push(tokenId)
        }
      }
      tokenIdsByPool.push(sortBigintsAscending(openTokenIds))
    } catch {
      // If fallback verification fails, return no positions for safety.
      tokenIdsByPool.push([])
    }
  }

  return tokenIdsByPool
}

export async function buildVaultManagerInput({
  viemClient,
  chainId,
  vaultAddress,
  underlyingToken,
  managerAddress,
  panopticSubgraphUrl,
  fetchFn,
}: {
  viemClient: Client
  chainId: number
  vaultAddress: Address
  underlyingToken: Address
  managerAddress?: Address | null
  panopticSubgraphUrl?: string
  fetchFn?: FetchLike
}): Promise<`0x${string}`> {
  const blockNumber = await getBlockNumber(viemClient)
  return buildVaultManagerInputAtBlock({
    viemClient,
    chainId,
    vaultAddress,
    underlyingToken,
    blockNumber,
    managerAddress,
    panopticSubgraphUrl,
    fetchFn,
  })
}

export async function buildVaultManagerInputAtBlock({
  viemClient,
  chainId,
  vaultAddress,
  underlyingToken,
  blockNumber,
  managerAddress,
  panopticSubgraphUrl,
  fetchFn,
}: {
  viemClient: Client
  chainId: number
  vaultAddress: Address
  underlyingToken: Address
  blockNumber: bigint
  managerAddress?: Address | null
  panopticSubgraphUrl?: string
  fetchFn?: FetchLike
}): Promise<`0x${string}`> {
  const poolInfos = await resolveVaultPoolInfosAtBlock({
    viemClient,
    chainId,
    vaultAddress,
    blockNumber,
  })
  if (poolInfos.length === 0) {
    return DEFAULT_MANAGER_INPUT
  }

  const tokenIds = await resolveVaultTokenIdsByPool({
    viemClient,
    chainId,
    vaultAddress,
    managerAddress,
    poolInfos,
    panopticSubgraphUrl,
    verificationBlockNumber: blockNumber,
    fetchFn,
  })

  return buildManagerInputAtBlock({
    viemClient,
    poolInfos,
    tokenIds,
    underlyingToken,
    blockNumber,
  })
}
