/**
 * Fork test: an asset-only covered call on a freshly deployed Uniswap V3
 * PanopticPool whose quote tracker holds no deposits.
 *
 * A V3 mint pays the range's quote tokens out of the PanopticPool before its
 * swap-at-mint refills them, so the plain zap reverts with `TransferFailed`.
 * `quoteSwapFundedMint` must fund it from the writer's asset alone, and
 * `planAssetOnlyCoveredCallOpen` / `planCoveredCallClose` must take a deposit of the
 * asset through a full round trip into a single token.
 *
 * A V4 mint settles the LP and its swap-at-mint together in one unlock, so the
 * plain zap must succeed on an equally empty V4 pool with no funding swap.
 *
 * Prerequisites (mainnet fork):
 *   anvil --fork-url <mainnet rpc> --port 8546
 *   SWAP_FUNDED_MINT_RPC_URL=http://127.0.0.1:8546 pnpm --filter @panoptic-eng/sdk test:fork swap-funded-mint
 *
 * @module examples/__tests__/swap-funded-mint.fork.test
 */

import {
  type Address,
  type Hex,
  type PublicClient,
  type TestClient,
  type WalletClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  http,
  keccak256,
  pad,
  parseAbi,
  parseEther,
  parseUnits,
  toHex,
  zeroAddress,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { mainnet } from 'viem/chains'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { panopticFactoryV3Abi, panopticFactoryV4Abi } from '../../../../generated'
import { requireChainDeployment } from '../../../../hypoVault/chainDeployments'
import { findMinimumSwapInput, quoteExactInputSwap } from '../../../../uniswap/exactInputSwap'
import { tickLimits, tickToSqrtPriceX96 } from '../../formatters/tick'
import { getAccountCollateral } from '../../reads/account'
import { getPoolLiquidities } from '../../reads/liquidity'
import { getPool } from '../../reads/pool'
import { checkCollateralAcrossTicks } from '../../reads/queryUtils'
import { planCoveredCallClose } from '../../simulations/coveredCallClosePlan'
import { planAssetOnlyCoveredCallOpen } from '../../simulations/coveredCallOpenPlan'
import { buildCreditWrappedDispatch } from '../../simulations/creditWrap'
import { simulateDispatch } from '../../simulations/simulateDispatch'
import { quoteSwapFundedMint } from '../../simulations/swapFundedMint'
import {
  getNotEnoughTokensError,
  PoolLiquidityShortfallError,
} from '../../simulations/tokenShortfallRecovery'
import { buildUpfrontCoveredCallTokenId } from '../../tokenId/coveredCall'
import type { Pool } from '../../types'
import { convert1to0 } from '../../utils/priceConvert'
import { dispatch } from '../../writes/dispatch'
import { buildUniqueCredit } from '../../writes/loanUtils'
import { pokeOracleAndWait } from '../../writes/pokeOracle'
import { depositAndWait } from '../../writes/vault'

const RPC_URL = process.env.SWAP_FUNDED_MINT_RPC_URL
const FACTORY_V3: Address = '0x0000000000000aDC9A108591e718F2aee963a2a7'
const FACTORY_V4: Address = '0x0000000000000c51d0f8cf4bd9adE7191372a625'
// RiskEngine v2.1 proxy.
const RISK_ENGINE: Address = '0x000000000000ffE5eFdB5AE76b9200263C58b4c0'
const LINK: Address = '0x514910771AF9Ca656af840dff83E8264EcF986CA'
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
// anvil account #1
const WRITER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const WIDTH = 10n
// anvil account #2
const SEEDER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'

describe.skipIf(RPC_URL === undefined)('Swap-funded covered call on an unfunded V3 pool', () => {
  let client: PublicClient
  let walletClient: WalletClient
  let writer: Address
  let pool: Pool
  let poolAddress: Address
  const held: bigint[] = []
  let testClient: TestClient
  let snapshot: Hex

  beforeAll(async () => {
    const account = privateKeyToAccount(WRITER_KEY)
    writer = account.address
    client = createPublicClient({ chain: mainnet, transport: http(RPC_URL), cacheTime: 0 })
    walletClient = createWalletClient({ account, chain: mainnet, transport: http(RPC_URL) })
    testClient = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(RPC_URL) })
    snapshot = await testClient.snapshot()

    const deployment = await client.simulateContract({
      account,
      address: FACTORY_V3,
      abi: panopticFactoryV3Abi,
      functionName: 'deployNewPool',
      args: [LINK, USDC, 3000, RISK_ENGINE, BigInt(Date.now())],
    })
    await client.waitForTransactionReceipt({
      hash: await walletClient.writeContract(deployment.request),
    })
    poolAddress = deployment.result
    pool = await getPool({ client, poolAddress, chainId: 1n })
    expect(pool.collateralTracker0.token.toLowerCase()).toBe(LINK.toLowerCase())

    // LINK keeps balances in mapping slot 1.
    await testClient.setStorageAt({
      address: LINK,
      index: keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [writer, 1n]),
      ),
      value: pad(toHex(parseUnits('20000', 18))),
    })
    await client.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
        account,
        chain: mainnet,
        address: LINK,
        abi: erc20Abi,
        functionName: 'approve',
        args: [pool.collateralTracker0.address, parseUnits('20000', 18)],
      }),
    })
    await depositAndWait({
      client,
      walletClient,
      account: writer,
      collateralTrackerAddress: pool.collateralTracker0.address,
      assets: parseUnits('20000', 18),
    })
  }, 120_000)

  afterAll(async () => {
    if (snapshot !== undefined) await testClient.revert({ id: snapshot })
  })

  it.each([
    ['500', 100n],
    ['1000', 300n],
  ] as const)(
    'mints a %s LINK covered call from LINK alone (%s bps)',
    async (size, slippageBps) => {
      const fresh = await getPool({ client, poolAddress, chainId: 1n })
      const positionSize = parseUnits(size, 18)
      const strike = (fresh.currentTick / fresh.tickSpacing) * fresh.tickSpacing
      const { tokenId, upfrontQuote } = buildUpfrontCoveredCallTokenId({
        poolId: fresh.poolId,
        assetIdx: 0n,
        strike,
        width: WIDTH,
        tickSpacing: fresh.tickSpacing,
        positionSize,
        currentTick: fresh.currentTick,
      })
      const before = await getAccountCollateral({ client, poolAddress, account: writer })
      const existingPositionIds = [...held]
      const { low, high } = tickLimits(fresh.currentTick, slippageBps)

      const zap = await simulateDispatch({
        client,
        poolAddress,
        account: writer,
        existingPositionIdList: existingPositionIds,
        positionIdList: [tokenId],
        finalPositionIdList: [...existingPositionIds, tokenId],
        positionSizes: [positionSize],
        tickAndSpreadLimits: [[high, low, 0n]],
      })
      expect(zap.success).toBe(false)
      if (!zap.success)
        expect(getNotEnoughTokensError(zap.error, poolAddress)).toBeInstanceOf(
          PoolLiquidityShortfallError,
        )

      const result = await quoteSwapFundedMint({
        client,
        poolAddress,
        account: writer,
        chainId: 1n,
        existingPositionIds,
        tokenId,
        positionSize,
        slippageBps,
      })
      if (!result.available) throw result.error ?? new Error(`${result.reason}: ${result.detail}`)
      const { funding } = result.quote
      expect(funding).toBeDefined()

      const tx = await dispatch({
        client,
        walletClient,
        account: writer,
        poolAddress,
        ...result.quote.dispatch,
      })
      const receipt = await tx.wait()
      expect(receipt.status).toBe('success')
      held.push(tokenId)

      const after = await getAccountCollateral({ client, poolAddress, account: writer })
      console.info({
        size,
        swappedLink: funding?.estimatedAmountIn.toString(),
        receivedUsdc: funding?.estimatedAmountOut.toString(),
        requiredUsdc: funding?.amountOut.toString(),
        upfrontQuote: upfrontQuote.toString(),
        refundedUsdc: funding?.refundAmount?.toString(),
        netUsdc: funding?.netTokenOutChange.toString(),
        netLink: funding?.netTokenInChange.toString(),
        usdcLeftover: (after.token1.assets - before.token1.assets).toString(),
        linkSpent: (before.token0.assets - after.token0.assets).toString(),
        quoteTrackerAssets: (
          await getPool({ client, poolAddress, chainId: 1n })
        ).collateralTracker1.totalAssets.toString(),
      })
      expect(after.token1.assets - before.token1.assets).toBeLessThan(
        (funding?.estimatedAmountOut ?? 0n) / 1000n,
      )
      const usdcBalance = await client.readContract({
        address: USDC,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [writer],
      })
      expect(usdcBalance).toBe(0n)
    },
    120_000,
  )

  it('needs only a dust top-up once the protocol seeds the quote tracker', async () => {
    const seeder = privateKeyToAccount(SEEDER_KEY)
    const seed = parseUnits('5000', 6)
    // USDC keeps balances in mapping slot 9.
    await testClient.setStorageAt({
      address: USDC,
      index: keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [seeder.address, 9n]),
      ),
      value: pad(toHex(seed)),
    })
    const seederWallet = createWalletClient({
      account: seeder,
      chain: mainnet,
      transport: http(RPC_URL),
    })
    await client.waitForTransactionReceipt({
      hash: await seederWallet.writeContract({
        account: seeder,
        chain: mainnet,
        address: USDC,
        abi: erc20Abi,
        functionName: 'approve',
        args: [pool.collateralTracker1.address, seed],
      }),
    })
    await depositAndWait({
      client,
      walletClient: seederWallet,
      account: seeder.address,
      collateralTrackerAddress: pool.collateralTracker1.address,
      assets: seed,
    })

    const fresh = await getPool({ client, poolAddress, chainId: 1n })
    const positionSize = parseUnits('500', 18)
    const { tokenId } = buildUpfrontCoveredCallTokenId({
      poolId: fresh.poolId,
      assetIdx: 0n,
      strike: (fresh.currentTick / fresh.tickSpacing) * fresh.tickSpacing + fresh.tickSpacing,
      width: WIDTH,
      tickSpacing: fresh.tickSpacing,
      positionSize,
      currentTick: fresh.currentTick,
    })
    const before = await getAccountCollateral({ client, poolAddress, account: writer })
    const result = await quoteSwapFundedMint({
      client,
      poolAddress,
      account: writer,
      chainId: 1n,
      existingPositionIds: [...held],
      tokenId,
      positionSize,
      slippageBps: 100n,
    })
    if (!result.available) throw result.error ?? new Error(`${result.reason}: ${result.detail}`)
    // Idle quote liquidity fronts the range, so only swap rounding is topped up.
    expect(result.quote.funding?.refundAmount).toBeUndefined()
    expect(result.quote.funding?.amountOut ?? 0n).toBeLessThan(parseUnits('1', 6))
    const receipt = await (
      await dispatch({
        client,
        walletClient,
        account: writer,
        poolAddress,
        ...result.quote.dispatch,
      })
    ).wait()
    expect(receipt.status).toBe('success')
    held.push(tokenId)
    const after = await getAccountCollateral({ client, poolAddress, account: writer })
    console.info({
      size: 'seeded 500',
      linkSpent: (before.token0.assets - after.token0.assets).toString(),
      usdcChange: (after.token1.assets - before.token1.assets).toString(),
    })
  }, 120_000)
})

describe.skipIf(RPC_URL === undefined)('Swap-at-mint covered call on an unfunded V4 pool', () => {
  let client: PublicClient
  let walletClient: WalletClient
  let writer: Address
  let poolAddress: Address
  const held: bigint[] = []
  let testClient: TestClient
  let snapshot: Hex

  beforeAll(async () => {
    const account = privateKeyToAccount(WRITER_KEY)
    writer = account.address
    client = createPublicClient({ chain: mainnet, transport: http(RPC_URL), cacheTime: 0 })
    walletClient = createWalletClient({ account, chain: mainnet, transport: http(RPC_URL) })
    testClient = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(RPC_URL) })
    snapshot = await testClient.snapshot()

    // Native ETH / USDC 0.05% on the V4 PoolManager (the 0.30% pool already has a PanopticPool).
    const deployment = await client.simulateContract({
      account,
      address: FACTORY_V4,
      abi: panopticFactoryV4Abi,
      functionName: 'deployNewPool',
      args: [
        { currency0: zeroAddress, currency1: USDC, fee: 500, tickSpacing: 10, hooks: zeroAddress },
        RISK_ENGINE,
        BigInt(Date.now()),
      ],
    })
    await client.waitForTransactionReceipt({
      hash: await walletClient.writeContract(deployment.request),
    })
    poolAddress = deployment.result
    const pool = await getPool({ client, poolAddress, chainId: 1n })
    expect(pool.collateralTracker0.token).toBe(zeroAddress)
    // The tracker holds only its 1-wei virtual share.
    expect(pool.collateralTracker1.totalAssets).toBeLessThanOrEqual(1n)

    await testClient.setBalance({ address: writer, value: parseEther('1000') })
    await depositAndWait({
      client,
      walletClient,
      account: writer,
      collateralTrackerAddress: pool.collateralTracker0.address,
      assets: parseEther('500'),
      isNativeETH: true,
    })
  }, 120_000)

  afterAll(async () => {
    if (snapshot !== undefined) await testClient.revert({ id: snapshot })
  })

  it.each([
    ['1', 100n],
    ['20', 100n],
  ] as const)(
    'mints a %s ETH covered call through swap-at-mint (%s bps)',
    async (size, slippageBps) => {
      const fresh = await getPool({ client, poolAddress, chainId: 1n })
      const positionSize = parseEther(size)
      const { tokenId } = buildUpfrontCoveredCallTokenId({
        poolId: fresh.poolId,
        assetIdx: 0n,
        strike: (fresh.currentTick / fresh.tickSpacing) * fresh.tickSpacing,
        width: WIDTH,
        tickSpacing: fresh.tickSpacing,
        positionSize,
        currentTick: fresh.currentTick,
      })
      const before = await getAccountCollateral({ client, poolAddress, account: writer })
      const result = await quoteSwapFundedMint({
        client,
        poolAddress,
        account: writer,
        chainId: 1n,
        existingPositionIds: [...held],
        tokenId,
        positionSize,
        slippageBps,
      })
      if (!result.available) throw result.error ?? new Error(`${result.reason}: ${result.detail}`)
      // The empty quote tracker never fronts the range. Swap-at-mint leaves the writer a few
      // wei of USDC short from rounding, which a dust top-up covers with no refund leg.
      const { funding } = result.quote
      expect(funding?.refundAmount).toBeUndefined()
      expect(funding?.amountOut ?? 0n).toBeLessThan(parseUnits('0.1', 6))

      const receipt = await (
        await dispatch({
          client,
          walletClient,
          account: writer,
          poolAddress,
          ...result.quote.dispatch,
        })
      ).wait()
      expect(receipt.status).toBe('success')
      held.push(tokenId)

      const after = await getAccountCollateral({ client, poolAddress, account: writer })
      const ethSpent = before.token0.assets - after.token0.assets
      console.info({
        size,
        ethSpent: ethSpent.toString(),
        costBps: ((ethSpent * 10_000n) / positionSize).toString(),
        topUpUsdc: funding?.amountOut.toString(),
        usdcLeftover: (after.token1.assets - before.token1.assets).toString(),
        quoteTrackerAssets: (
          await getPool({ client, poolAddress, chainId: 1n })
        ).collateralTracker1.totalAssets.toString(),
      })
      expect(after.token1.assets - before.token1.assets).toBeLessThan(parseUnits('0.1', 6))
    },
    120_000,
  )
})

const LINK_USDC_V3: Address = '0xFAD57d2039C21811C8F2B5D5B65308aa99D31559'
const SWAP_ROUTER_02: Address = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'
// anvil account #3
const SWAPPER_KEY = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6'
const swapRouterAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256)',
])
const slot0Abi = parseAbi([
  'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)',
])

describe.skipIf(RPC_URL === undefined)('Asset-only covered call round trip on V3', () => {
  let client: PublicClient
  let testClient: TestClient
  let snapshot: Hex
  const writerAccount = privateKeyToAccount(WRITER_KEY)
  const writer = writerAccount.address
  const swapper = privateKeyToAccount(SWAPPER_KEY)

  const deal = (token: Address, slot: bigint, owner: Address, amount: bigint) =>
    testClient.setStorageAt({
      address: token,
      index: keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, slot]),
      ),
      value: pad(toHex(amount)),
    })

  const wallet = (key: Hex) =>
    createWalletClient({
      account: privateKeyToAccount(key),
      chain: mainnet,
      transport: http(RPC_URL),
    })

  async function approveAndDeposit(key: Hex, token: Address, tracker: Address, amount: bigint) {
    const walletClient = wallet(key)
    const account = privateKeyToAccount(key)
    await client.waitForTransactionReceipt({
      hash: await walletClient.writeContract({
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
      walletClient,
      account: account.address,
      collateralTrackerAddress: tracker,
      assets: amount,
    })
  }

  /** Swap on the underlying Uniswap pool until its tick reaches `target`. */
  async function moveTickTo(target: bigint) {
    const [, tick] = await client.readContract({
      address: LINK_USDC_V3,
      abi: slot0Abi,
      functionName: 'slot0',
    })
    const up = target > BigInt(tick)
    const tokenIn = up ? USDC : LINK
    const amountIn = up ? parseUnits('50000000', 6) : parseUnits('5000000', 18)
    await deal(tokenIn, up ? 9n : 1n, swapper.address, amountIn)
    const swapWallet = wallet(SWAPPER_KEY)
    await client.waitForTransactionReceipt({
      hash: await swapWallet.writeContract({
        account: swapper,
        chain: mainnet,
        address: tokenIn,
        abi: erc20Abi,
        functionName: 'approve',
        args: [SWAP_ROUTER_02, amountIn],
      }),
    })
    await client.waitForTransactionReceipt({
      hash: await swapWallet.writeContract({
        account: swapper,
        chain: mainnet,
        address: SWAP_ROUTER_02,
        abi: swapRouterAbi,
        functionName: 'exactInputSingle',
        args: [
          {
            tokenIn,
            tokenOut: up ? LINK : USDC,
            fee: 3000,
            recipient: swapper.address,
            amountIn,
            amountOutMinimum: 0n,
            sqrtPriceLimitX96: tickToSqrtPriceX96(target),
          },
        ],
      }),
    })
    // Let the PanopticPool oracle observe the new price.
    for (let i = 0; i < 12; i++) {
      await testClient.increaseTime({ seconds: 70 })
      await testClient.mine({ blocks: 1 })
      await pokeOracleAndWait({
        client,
        walletClient: swapWallet,
        account: swapper.address,
        poolAddress,
      }).catch(() => undefined)
    }
  }

  let poolAddress: Address

  beforeAll(() => {
    client = createPublicClient({ chain: mainnet, transport: http(RPC_URL), cacheTime: 0 })
    testClient = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(RPC_URL) })
  })

  beforeEach(async () => {
    snapshot = await testClient.snapshot()
  })

  afterEach(async () => {
    await testClient.revert({ id: snapshot })
  })

  const DEPOSIT = parseUnits('500', 18)
  const QUERY = requireChainDeployment(1).panoptic.v2.panopticQuery

  it.each([
    ['unfunded', 'above', 'at the planned price', 0n, parseUnits('4281', 6)],
    ['unfunded', 'below', 'at the planned price', 0n, parseUnits('502.49', 18)],
    ['unfunded', 'above', 'after the price rises', 0n, parseUnits('4281', 6)],
    ['seeded', 'above', 'at the planned price', parseUnits('5000', 6), parseUnits('4282.21', 6)],
    ['seeded', 'below', 'at the planned price', parseUnits('5000', 6), parseUnits('502.50', 18)],
  ] as const)(
    '%s quote tracker: open from 500 LINK, close %s into one token, minting %s',
    async (label, side, timing, seed, measured) => {
      const priceRises = timing === 'after the price rises'
      const walletClient = wallet(WRITER_KEY)
      const deployment = await client.simulateContract({
        account: writerAccount,
        address: FACTORY_V3,
        abi: panopticFactoryV3Abi,
        functionName: 'deployNewPool',
        args: [LINK, USDC, 3000, RISK_ENGINE, BigInt(Date.now())],
      })
      await client.waitForTransactionReceipt({
        hash: await walletClient.writeContract(deployment.request),
      })
      poolAddress = deployment.result
      const pool = await getPool({ client, poolAddress, chainId: 1n })

      if (seed > 0n) {
        await deal(USDC, 9n, privateKeyToAccount(SEEDER_KEY).address, seed)
        await approveAndDeposit(SEEDER_KEY, USDC, pool.collateralTracker1.address, seed)
      }
      await deal(LINK, 1n, writer, DEPOSIT)
      const strike = (pool.currentTick / pool.tickSpacing) * pool.tickSpacing
      const request = {
        client,
        poolAddress,
        chainId: 1n,
        account: writer,
        existingPositionIds: [],
        assetIdx: 0n,
        strike,
        width: WIDTH,
        deposit: DEPOSIT,
        slippageBps: 100n,
      } as const
      // Planned from the wallet alone, as if the approval and the deposit had landed.
      const preview = await planAssetOnlyCoveredCallOpen({
        ...request,
        existingPositionIds: [],
        pendingDeposit: { assets: DEPOSIT, approves: true },
      })
      await approveAndDeposit(WRITER_KEY, LINK, pool.collateralTracker0.address, DEPOSIT)

      const open = await planAssetOnlyCoveredCallOpen({ ...request, existingPositionIds: [] })
      if (!open.available) throw open.error ?? new Error(`${open.reason}: ${open.detail}`)
      expect(open.simulations).toBe(1)
      if (!preview.available)
        throw preview.error ?? new Error(`${preview.reason}: ${preview.detail}`)
      expect(preview.dispatch).toEqual(open.dispatch)
      expect(preview.expected.assetSpent).toBe(open.expected.assetSpent)
      expect(preview.pendingDepositGas).toHaveLength(2)
      expect(preview.gasEstimate).toBeGreaterThan(0n)
      expect(open.positionSize).toBeGreaterThanOrEqual(parseUnits('462.9', 18))
      // A prefixed swap is sized for the price it expects; its cushion absorbs an uptick.
      let mintPool = pool
      if (priceRises) {
        await moveTickTo(pool.currentTick + 2n)
        mintPool = await getPool({ client, poolAddress, chainId: 1n })
        expect(mintPool.sqrtPriceX96).toBeGreaterThan(pool.sqrtPriceX96)
      }
      const mint = await (
        await dispatch({ client, walletClient, account: writer, poolAddress, ...open.dispatch })
      ).wait()
      expect(mint.status).toBe('success')
      const opened = await getAccountCollateral({ client, poolAddress, account: writer })
      const mintCost = DEPOSIT - opened.token0.assets
      if (!priceRises) expect(mintCost).toBe(open.expected.assetSpent)
      // Quote left unspent is collateral, not a cost: only a prefixed swap's cushion.
      const unspent = convert1to0(opened.token1.assets, mintPool.sqrtPriceX96)
      expect((mintCost - unspent) * 10_000n).toBeLessThanOrEqual(open.positionSize * 30n)
      expect(opened.token1.assets).toBeLessThan(
        open.funding === 'prefixed-swap' ? parseUnits('20', 6) : 100n,
      )
      const risk = await checkCollateralAcrossTicks({
        client,
        poolAddress,
        account: writer,
        tokenIds: [open.tokenId],
        queryAddress: QUERY,
      })
      expect(risk.liquidationPriceDown).toBeNull()
      expect(risk.liquidationPriceUp).toBeNull()

      const halfRange = (WIDTH * pool.tickSpacing) / 2n
      await moveTickTo(side === 'above' ? strike + 2n * halfRange : strike - 2n * halfRange)
      const close = await planCoveredCallClose({
        client,
        poolAddress,
        chainId: 1n,
        account: writer,
        existingPositionIds: [open.tokenId],
        tokenId: open.tokenId,
        settleTo: 'auto',
        slippageBps: 100n,
      })
      if (!close.available) throw close.error ?? new Error(`${close.reason}: ${close.detail}`)
      expect(close.settledTo).toBe(side === 'above' ? 'quote' : 'asset')
      const burn = await (
        await dispatch({ client, walletClient, account: writer, poolAddress, ...close.dispatch })
      ).wait()
      expect(burn.status).toBe('success')
      const closed = await getAccountCollateral({ client, poolAddress, account: writer })

      console.info({
        case: `${label} / ${side}`,
        funding: open.funding,
        simulations: open.simulations,
        positionSize: open.positionSize.toString(),
        swap: open.swap,
        mintCostLink: mintCost.toString(),
        usdcAfterMint: opened.token1.assets.toString(),
        swept: close.swept,
        closedLink: closed.token0.assets.toString(),
        closedUsdc: closed.token1.assets.toString(),
      })
      if (side === 'above') {
        expect(closed.token1.assets).toBeGreaterThanOrEqual(measured)
        expect(closed.token0.assets).toBeLessThan(parseUnits('0.00001', 18))
      } else {
        expect(closed.token0.assets).toBeGreaterThanOrEqual(measured)
        expect(closed.token1.assets).toBeLessThan(parseUnits('0.01', 6))
      }
    },
    300_000,
  )
})

describe.skipIf(RPC_URL === undefined)('Asset-only covered call round trip on V4', () => {
  let client: PublicClient
  let testClient: TestClient
  let snapshot: Hex
  const writerAccount = privateKeyToAccount(WRITER_KEY)
  const writer = writerAccount.address
  const whaleAccount = privateKeyToAccount(SWAPPER_KEY)
  const DEPOSIT = parseEther('20')
  const QUERY = requireChainDeployment(1).panoptic.v2.panopticQuery

  beforeAll(() => {
    client = createPublicClient({ chain: mainnet, transport: http(RPC_URL), cacheTime: 0 })
    testClient = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(RPC_URL) })
  })

  beforeEach(async () => {
    snapshot = await testClient.snapshot()
  })

  afterEach(async () => {
    await testClient.revert({ id: snapshot })
  })

  /** Sell enough of one collateral token through the PanopticPool to push its price past `target`. */
  async function moveTickPast(poolAddress: Address, target: bigint) {
    const pool = await getPool({ client, poolAddress, chainId: 1n })
    const down = target < pool.currentTick
    const whale = createWalletClient({
      account: whaleAccount,
      chain: mainnet,
      transport: http(RPC_URL),
    })
    const funds = down ? parseEther('200000') : parseUnits('500000000', 6)
    if (down) {
      await testClient.setBalance({ address: whaleAccount.address, value: funds * 2n })
    } else {
      await testClient.setStorageAt({
        address: USDC,
        index: keccak256(
          encodeAbiParameters(
            [{ type: 'address' }, { type: 'uint256' }],
            [whaleAccount.address, 9n],
          ),
        ),
        value: pad(toHex(funds)),
      })
      await client.waitForTransactionReceipt({
        hash: await whale.writeContract({
          account: whaleAccount,
          chain: mainnet,
          address: USDC,
          abi: erc20Abi,
          functionName: 'approve',
          args: [pool.collateralTracker1.address, funds],
        }),
      })
    }
    await depositAndWait({
      client,
      walletClient: whale,
      account: whaleAccount.address,
      collateralTrackerAddress: (down ? pool.collateralTracker0 : pool.collateralTracker1).address,
      assets: funds,
      isNativeETH: down,
    })
    const reach = (down ? pool.currentTick - target : target - pool.currentTick) + 200n
    const liquidities = await getPoolLiquidities({
      client,
      poolAddress,
      queryAddress: QUERY,
      startTick: pool.currentTick,
      nTicks: reach / pool.tickSpacing,
    })
    const amountIn = findMinimumSwapInput(funds, (candidate) => {
      const quote = quoteExactInputSwap({
        sqrtPriceX96: pool.sqrtPriceX96,
        profile: { ticks: liquidities.ticks, liquidity: liquidities.liquidityNets },
        feePips: pool.metadata.fee,
        zeroForOne: down,
        amountIn: candidate,
      })
      return down
        ? quote.sqrtPriceX96After <= tickToSqrtPriceX96(target)
        : quote.sqrtPriceX96After >= tickToSqrtPriceX96(target)
    })
    if (amountIn === undefined) throw new Error('The whale cannot move the price that far')
    const sold = down ? 0n : 1n
    const credit = buildUniqueCredit(
      pool.poolId,
      sold,
      sold,
      pool.currentTick,
      pool.tickSpacing,
      [],
      amountIn,
    )
    const receipt = await (
      await dispatch({
        client,
        walletClient: whale,
        account: whaleAccount.address,
        poolAddress,
        ...buildCreditWrappedDispatch({
          dispatch: {
            positionIdList: [],
            finalPositionIdList: [],
            positionSizes: [],
            tickAndSpreadLimits: [],
            usePremiaAsCollateral: false,
            builderCode: 0n,
          },
          creditTokenId: credit.tokenId,
          creditPositionSize: credit.adjustedSize,
          tickLimitLow: pool.currentTick - reach,
          tickLimitHigh: pool.currentTick + reach,
          direction: 'exact-in',
          placement: 'prepend',
        }),
      })
    ).wait()
    expect(receipt.status).toBe('success')
    for (let i = 0; i < 12; i++) {
      await testClient.increaseTime({ seconds: 70 })
      await testClient.mine({ blocks: 1 })
      await pokeOracleAndWait({
        client,
        walletClient: whale,
        account: whaleAccount.address,
        poolAddress,
      }).catch(() => undefined)
    }
  }

  it.each(['above', 'below'] as const)(
    'opens from 20 ETH through swap-at-mint and closes %s into one token',
    async (side) => {
      const walletClient = createWalletClient({
        account: writerAccount,
        chain: mainnet,
        transport: http(RPC_URL),
      })
      const deployment = await client.simulateContract({
        account: writerAccount,
        address: FACTORY_V4,
        abi: panopticFactoryV4Abi,
        functionName: 'deployNewPool',
        args: [
          {
            currency0: zeroAddress,
            currency1: USDC,
            fee: 500,
            tickSpacing: 10,
            hooks: zeroAddress,
          },
          RISK_ENGINE,
          BigInt(Date.now()),
        ],
      })
      await client.waitForTransactionReceipt({
        hash: await walletClient.writeContract(deployment.request),
      })
      const poolAddress = deployment.result
      const pool = await getPool({ client, poolAddress, chainId: 1n })
      await testClient.setBalance({ address: writer, value: parseEther('100') })
      await depositAndWait({
        client,
        walletClient,
        account: writer,
        collateralTrackerAddress: pool.collateralTracker0.address,
        assets: DEPOSIT,
        isNativeETH: true,
      })

      const strike = (pool.currentTick / pool.tickSpacing) * pool.tickSpacing
      const open = await planAssetOnlyCoveredCallOpen({
        client,
        poolAddress,
        chainId: 1n,
        account: writer,
        existingPositionIds: [],
        assetIdx: 0n,
        strike,
        width: WIDTH,
        deposit: DEPOSIT,
        slippageBps: 100n,
      })
      if (!open.available) throw open.error ?? new Error(`${open.reason}: ${open.detail}`)
      expect(open.funding).toBe('swap-at-mint')
      expect(open.simulations).toBe(1)
      const mint = await (
        await dispatch({ client, walletClient, account: writer, poolAddress, ...open.dispatch })
      ).wait()
      expect(mint.status).toBe('success')
      const opened = await getAccountCollateral({ client, poolAddress, account: writer })
      const mintCost = DEPOSIT - opened.token0.assets
      expect(mintCost * 10_000n).toBeLessThanOrEqual(open.positionSize * 30n)
      expect(opened.token1.assets).toBeLessThan(100n)

      const range = WIDTH * pool.tickSpacing
      await moveTickPast(poolAddress, side === 'above' ? strike + range : strike - range)
      const close = await planCoveredCallClose({
        client,
        poolAddress,
        chainId: 1n,
        account: writer,
        existingPositionIds: [open.tokenId],
        tokenId: open.tokenId,
        settleTo: 'auto',
        slippageBps: 100n,
      })
      if (!close.available) throw close.error ?? new Error(`${close.reason}: ${close.detail}`)
      expect(close.settledTo).toBe(side === 'above' ? 'quote' : 'asset')
      const burn = await (
        await dispatch({ client, walletClient, account: writer, poolAddress, ...close.dispatch })
      ).wait()
      expect(burn.status).toBe('success')
      const closed = await getAccountCollateral({ client, poolAddress, account: writer })
      console.info({
        case: `V4 / ${side}`,
        positionSize: open.positionSize.toString(),
        mintCostEth: mintCost.toString(),
        swept: close.swept,
        closedEth: closed.token0.assets.toString(),
        closedUsdc: closed.token1.assets.toString(),
      })
      if (side === 'above') {
        expect(closed.token0.assets).toBeLessThan(DEPOSIT / 1_000_000n)
        expect(closed.token1.assets).toBeGreaterThan(0n)
      } else {
        expect(closed.token1.assets).toBeLessThan(parseUnits('0.01', 6))
        expect(closed.token0.assets).toBeGreaterThan(DEPOSIT - DEPOSIT / 100n)
      }
    },
    300_000,
  )
})
