/**
 * Fork test: a covered call that leaves the locked asset whole and pays its costs in the
 * quote token, on mainnet's LINK/USDC 0.3% Uniswap V3 PanopticPool.
 *
 * Prerequisites (mainnet fork, pinned to a block the three funding cases pass at):
 *   anvil --fork-url <mainnet rpc> --fork-block-number 26500504 --port 8546
 *   LOCKED_COVERED_CALL_RPC_URL=http://127.0.0.1:8546 pnpm --filter @panoptic-eng/sdk test:fork locked-covered-call
 *
 * @module examples/__tests__/locked-covered-call.fork.test
 */

import {
  type Address,
  type Hex,
  type PublicClient,
  type TestClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  formatUnits,
  http,
  keccak256,
  pad,
  parseUnits,
  toHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { mainnet } from 'viem/chains'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { panopticFactoryV3Abi } from '../../../../generated'
import { getAccountCollateral } from '../../reads/account'
import { getPool } from '../../reads/pool'
import { planLockedCoveredCallOpen } from '../../simulations/lockedCoveredCallOpenPlan'
import type { Pool } from '../../types'
import { dispatch } from '../../writes/dispatch'
import { depositAndWait } from '../../writes/vault'

const RPC_URL = process.env.LOCKED_COVERED_CALL_RPC_URL
const FACTORY_V3: Address = '0x0000000000000aDC9A108591e718F2aee963a2a7'
const RISK_ENGINE: Address = '0x000000000000ffE5eFdB5AE76b9200263C58b4c0'
const LINK: Address = '0x514910771AF9Ca656af840dff83E8264EcF986CA'
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const LINK_USDC_V3: Address = '0xFAD57d2039C21811C8F2B5D5B65308aa99D31559'
// anvil accounts #1 and #2
const WRITER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const SEEDER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'
const WIDTH = 10n
const LOCK = parseUnits('100', 18)
const QUOTE = parseUnits('50', 6)

describe.skipIf(RPC_URL === undefined)('Covered call that leaves the lock whole', () => {
  let client: PublicClient
  let testClient: TestClient
  let snapshot: Hex
  let poolAddress: Address
  let pool: Pool
  const writer = privateKeyToAccount(WRITER_KEY).address

  const wallet = (key: Hex) =>
    createWalletClient({
      account: privateKeyToAccount(key),
      chain: mainnet,
      transport: http(RPC_URL),
    })

  /** Mints `amount` of a token to `key`'s account by storage and deposits it. */
  async function fund(key: Hex, token: Address, slot: bigint, tracker: Address, amount: bigint) {
    const account = privateKeyToAccount(key)
    await testClient.setStorageAt({
      address: token,
      index: keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account.address, slot]),
      ),
      value: pad(toHex(amount)),
    })
    await client.waitForTransactionReceipt({
      hash: await wallet(key).writeContract({
        account,
        chain: mainnet,
        address: token,
        abi: erc20Abi,
        functionName: 'approve',
        args: [tracker, amount],
      }),
    })
    await depositAndWait({
      client,
      walletClient: wallet(key),
      account: account.address,
      collateralTrackerAddress: tracker,
      assets: amount,
    })
  }

  const plan = (quoteAvailable: bigint) =>
    planLockedCoveredCallOpen({
      client,
      poolAddress,
      chainId: 1n,
      account: writer,
      existingPositionIds: [],
      assetIdx: 0n,
      strike: (pool.currentTick / pool.tickSpacing) * pool.tickSpacing,
      width: WIDTH,
      lockAmount: LOCK,
      slippageBps: 100n,
      quoteAvailable,
    })

  beforeAll(async () => {
    client = createPublicClient({ chain: mainnet, transport: http(RPC_URL), cacheTime: 0 })
    testClient = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(RPC_URL) })
    poolAddress = await client.readContract({
      address: FACTORY_V3,
      abi: panopticFactoryV3Abi,
      functionName: 'getPanopticPool',
      args: [LINK_USDC_V3, RISK_ENGINE],
    })
    pool = await getPool({ client, poolAddress, chainId: 1n })
  })

  beforeEach(async () => {
    snapshot = await testClient.snapshot()
  })

  afterEach(async () => {
    await testClient.revert({ id: snapshot })
  })

  it('tells what quote to deposit before the account holds any', async () => {
    await fund(WRITER_KEY, LINK, 1n, pool.collateralTracker0.address, LOCK)
    const result = await plan(0n)
    expect(result.available).toBe(false)
    if (result.available || result.reason !== 'quote-short') throw new Error('expected quote-short')
    expect(result.positionSize).toBe(LOCK)
    expect(result.quote.required).toBeGreaterThan(0n)
    expect(result.quote.required).toBe(
      result.quote.swap + result.quote.commission + result.quote.cushion + result.quote.reserved,
    )
    console.info('quote to deposit', {
      swap: formatUnits(result.quote.swap, 6),
      commission: formatUnits(result.quote.commission, 6),
      cushion: formatUnits(result.quote.cushion, 6),
      required: formatUnits(result.quote.required, 6),
    })
  }, 120_000)

  it.each([
    ['the only depositor', 0n, 0n, 'reduced', 'prefixed-swap'],
    ['a pool with idle asset', parseUnits('5000', 18), 0n, 'whole', 'prefixed-swap'],
    [
      'a pool with idle asset and quote',
      parseUnits('5000', 18),
      parseUnits('50000', 6),
      'whole',
      'swap-at-mint',
    ],
  ] as const)(
    'as %s, opens the call and keeps the lock whole',
    async (_label, seed, seedQuote, sizing, funding) => {
      if (seed > 0n) await fund(SEEDER_KEY, LINK, 1n, pool.collateralTracker0.address, seed)
      if (seedQuote > 0n)
        await fund(SEEDER_KEY, USDC, 9n, pool.collateralTracker1.address, seedQuote)
      await fund(WRITER_KEY, LINK, 1n, pool.collateralTracker0.address, LOCK)
      await fund(WRITER_KEY, USDC, 9n, pool.collateralTracker1.address, QUOTE)
      const before = await getAccountCollateral({ client, poolAddress, account: writer })

      const opening = await plan(QUOTE)
      if (!opening.available) throw new Error(`${opening.reason}: ${opening.detail}`)
      expect(opening.sizing).toBe(sizing)
      expect(opening.funding).toBe(funding)
      if (sizing === 'whole') expect(opening.positionSize).toBe(LOCK)
      else expect(opening.positionSize).toBeLessThan(LOCK)

      const receipt = await (
        await dispatch({
          client,
          walletClient: wallet(WRITER_KEY),
          account: writer,
          poolAddress,
          ...opening.dispatch,
        })
      ).wait()
      expect(receipt.status).toBe('success')
      const after = await getAccountCollateral({ client, poolAddress, account: writer })
      const quoteSpent = before.token1.assets - after.token1.assets
      console.info(`opened as ${_label}`, {
        sizing: opening.sizing,
        funding: opening.funding,
        absorbed: formatUnits(opening.absorbed, 6),
        assetLeft: formatUnits(opening.expected.assetLeft, 18),
        simulations: opening.simulations,
        size: formatUnits(opening.positionSize, 18),
        sold: formatUnits(opening.swap.amountIn, 18),
        linkBefore: formatUnits(before.token0.assets, 18),
        linkAfter: formatUnits(after.token0.assets, 18),
        upfrontQuote: formatUnits(opening.upfrontQuote, 6),
        quoteRequired: formatUnits(opening.quote.required, 6),
        quoteSwap: formatUnits(opening.quote.swap, 6),
        quoteCommission: formatUnits(opening.quote.commission, 6),
        quoteCushion: formatUnits(opening.quote.cushion, 6),
        quoteSpent: formatUnits(quoteSpent, 6),
      })
      // The asset the account locked is still there, to within a millionth.
      expect(after.token0.assets).toBeGreaterThanOrEqual(LOCK - LOCK / 1_000_000n)
      expect(after.token0.assets).toBeLessThanOrEqual(LOCK + LOCK / 1_000n)
      // The swap's proceeds fund the range and the credit; the account pays the swap's own
      // cost and the commission, and keeps the cushion.
      expect(quoteSpent).toBe(opening.expected.quoteSpent)
      expect(quoteSpent).toBeLessThanOrEqual(opening.quote.swap + opening.quote.commission)
      expect(quoteSpent).toBeGreaterThan(0n)
      expect(after.token0.assets).toBe(opening.expected.assetLeft)
    },
    300_000,
  )
})
