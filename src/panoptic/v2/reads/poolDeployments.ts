import type { Address, Hex, PublicClient } from 'viem'

import { panopticFactoryV3Abi, panopticFactoryV4Abi } from '../../../generated'

export type PanopticFactories = {
  v3: Address
  v4: Address
}

export type PanopticPoolDeployment = {
  poolAddress: Address
  version: 'v3' | 'v4'
  /** The Uniswap v3 pool address, or the Uniswap v4 PoolId. */
  uniswapPoolId: Hex
  collateralTracker0: Address
  collateralTracker1: Address
  /** Fixed at deployment: a pool never changes RiskEngine. */
  riskEngine: Address
  blockNumber: bigint
  logIndex: number
}

export type PanopticPoolDeployments = {
  /** Oldest first. */
  deployments: PanopticPoolDeployment[]
  /** Last block scanned; pass `scannedToBlock + 1n` as `fromBlock` to resume. */
  scannedToBlock: bigint
}

/**
 * Every PanopticPool the factories deployed, read from their `PoolDeployed`
 * events. Deployment is permissionless, so this includes pools on any
 * RiskEngine; callers decide which engines they trust.
 *
 * Without `fromBlock`, each factory is scanned from its own deployment block.
 * A factory with no code at `toBlock` contributes nothing.
 */
export async function getPanopticPoolDeployments({
  client,
  factories,
  fromBlock,
  toBlock,
}: {
  client: PublicClient
  factories: PanopticFactories
  fromBlock?: bigint
  toBlock?: bigint
}): Promise<PanopticPoolDeployments> {
  const head = toBlock ?? (await client.getBlockNumber())
  const [v3, v4] = await Promise.all([
    readFactory(client, 'v3', factories.v3, fromBlock, head),
    readFactory(client, 'v4', factories.v4, fromBlock, head),
  ])
  const deployments = [...v3, ...v4].sort((a, b) =>
    a.blockNumber === b.blockNumber
      ? a.logIndex - b.logIndex
      : a.blockNumber < b.blockNumber
        ? -1
        : 1,
  )
  return { deployments, scannedToBlock: head }
}

async function readFactory(
  client: PublicClient,
  version: 'v3' | 'v4',
  factory: Address,
  fromBlock: bigint | undefined,
  toBlock: bigint,
): Promise<PanopticPoolDeployment[]> {
  const start = fromBlock ?? (await findDeploymentBlock(client, factory, toBlock))
  if (start === undefined || start > toBlock) return []

  const fetch = (from: bigint, to: bigint): Promise<PanopticPoolDeployment[]> =>
    version === 'v3'
      ? client
          .getContractEvents({
            address: factory,
            abi: panopticFactoryV3Abi,
            eventName: 'PoolDeployed',
            fromBlock: from,
            toBlock: to,
            strict: true,
          })
          .then((logs) =>
            logs.map(({ args, blockNumber, logIndex }) => ({
              poolAddress: args.poolAddress,
              version,
              uniswapPoolId: args.uniswapPool,
              collateralTracker0: args.collateralTracker0,
              collateralTracker1: args.collateralTracker1,
              riskEngine: args.riskEngine,
              blockNumber,
              logIndex,
            })),
          )
      : client
          .getContractEvents({
            address: factory,
            abi: panopticFactoryV4Abi,
            eventName: 'PoolDeployed',
            fromBlock: from,
            toBlock: to,
            strict: true,
          })
          .then((logs) =>
            logs.map(({ args, blockNumber, logIndex }) => ({
              poolAddress: args.poolAddress,
              version,
              uniswapPoolId: args.idV4,
              collateralTracker0: args.collateralTracker0,
              collateralTracker1: args.collateralTracker1,
              riskEngine: args.riskEngine,
              blockNumber,
              logIndex,
            })),
          )
  return splitOnRangeLimit(fetch, start, toBlock)
}

/** First block with code at `address`, or undefined when it has none at `toBlock`. */
async function findDeploymentBlock(
  client: PublicClient,
  address: Address,
  toBlock: bigint,
): Promise<bigint | undefined> {
  const hasCode = async (blockNumber: bigint) => {
    const code = await client.getCode({ address, blockNumber })
    return code !== undefined && code !== '0x'
  }
  if (!(await hasCode(toBlock))) return undefined
  let low = 0n
  let high = toBlock
  try {
    while (low < high) {
      const middle = (low + high) / 2n
      if (await hasCode(middle)) high = middle
      else low = middle + 1n
    }
  } catch {
    // Providers without historical state cannot bisect; scan the whole chain instead.
    return 0n
  }
  return low
}

async function splitOnRangeLimit<T>(
  fetch: (from: bigint, to: bigint) => Promise<T[]>,
  from: bigint,
  to: bigint,
): Promise<T[]> {
  try {
    return await fetch(from, to)
  } catch (error) {
    if (from === to || !isRangeLimitError(error)) throw error
    const middle = (from + to) / 2n
    const older = await splitOnRangeLimit(fetch, from, middle)
    const newer = await splitOnRangeLimit(fetch, middle + 1n, to)
    return [...older, ...newer]
  }
}

function isRangeLimitError(error: unknown): boolean {
  // viem echoes the request body, whose hex block numbers can spell "429": classify on provider text only.
  const cause = typeof error === 'object' && error !== null && 'cause' in error ? error.cause : ''
  const text = `${error instanceof Error ? error.message : String(error)} ${String(cause)}`
    .split('\n')
    .filter((line) => !/^\s*(URL|Request body):/i.test(line))
    .join('\n')
  if (/rate limit|too many requests|\b429\b|compute units/i.test(text)) return false
  return /response size|more than \d+ (results|logs)|max results|block range|limited to|too large|too big|limit exceeded/i.test(
    text,
  )
}
