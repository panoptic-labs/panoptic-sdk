/**
 * Per-chain Uniswap v4 infrastructure addresses (Universal Router, V4Quoter,
 * PoolManager, Permit2).
 *
 * Supports Ethereum mainnet, Robinhood, Ink, Base, Arbitrum, Unichain and BNB; other chains throw {@link UnsupportedChainError}
 * unless every address is supplied via the `overrides` argument (e.g. anvil
 * fork tests, or bots targeting a not-yet-listed chain).
 *
 * @module uniswap/v4/addresses
 */

import type { Address } from 'viem'

import { UnsupportedChainError } from './router/errors'

/**
 * Uniswap v4 contract addresses required for a Universal Router spot swap.
 */
export interface UniswapV4Addresses {
  /** Universal Router (v4-capable build) — entrypoint for `execute(...)`. */
  universalRouter: Address
  /** V4Quoter — `quoteExactInputSingle` (revert/staticcall-based). */
  v4Quoter: Address
  /** Uniswap v4 PoolManager (singleton). */
  poolManager: Address
  /** Uniswap v4 PositionManager (posm) — ERC721 LP position NFTs. */
  positionManager: Address
  /** Canonical Permit2 (same address on every chain). */
  permit2: Address
}

/**
 * Canonical Permit2, identical across all chains.
 */
export const PERMIT2_ADDRESS: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3'

/**
 * Verified Uniswap v4 deployment addresses keyed by chainId.
 *
 * Sourced from the official Uniswap v4 deployments. Add a chain here only after
 * verifying each address against the canonical Uniswap deployment listing —
 * Universal Router in particular is NOT the same address across chains.
 */
export const UNISWAP_V4_ADDRESSES: Record<number, UniswapV4Addresses> = {
  // Ethereum mainnet
  1: {
    universalRouter: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
    v4Quoter: '0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203',
    poolManager: '0x000000000004444c5dc75cB358380D2e3dE08A90',
    positionManager: '0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e',
    permit2: PERMIT2_ADDRESS,
  },
  4663: {
    universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
    v4Quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
    poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
    positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
    permit2: PERMIT2_ADDRESS,
  },
  // Base and Arbitrum: each contract's poolManager() is the chain's PoolManager.
  8453: {
    universalRouter: '0x6fF5693b99212Da76ad316178A184AB56D299b43',
    v4Quoter: '0x0d5e0F971ED27FBfF6c2837bf31316121532048D',
    poolManager: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
    positionManager: '0x7C5f5A4bBd8fD63184577525326123B519429bDc',
    permit2: PERMIT2_ADDRESS,
  },
  42161: {
    universalRouter: '0xA51afAFe0263b40EdaEf0Df8781eA9aa03E381a3',
    v4Quoter: '0x3972C00f7ed4885e145823eb7C655375d275A1C5',
    poolManager: '0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32',
    positionManager: '0xd88F38F930b7952f2DB2432Cb002E7abbF3dD869',
    permit2: PERMIT2_ADDRESS,
  },
  // Ink: the Universal Router's and V4Quoter's poolManager() is this PoolManager.
  57073: {
    universalRouter: '0x112908dac86e20e7241b0927479ea3bf935d1fa0',
    v4Quoter: '0x3972c00f7ed4885e145823eb7c655375d275a1c5',
    poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    positionManager: '0x1b35d13a2e2528f192637f14b05f0dc0e7deb566',
    permit2: PERMIT2_ADDRESS,
  },
  // Unichain and BNB: each contract's poolManager() is the chain's PoolManager.
  130: {
    universalRouter: '0xEf740bf23aCaE26f6492B10de645D6B98dC8Eaf3',
    v4Quoter: '0x333E3C607B141b18fF6de9f258Db6e77fE7491E0',
    poolManager: '0x1F98400000000000000000000000000000000004',
    positionManager: '0x4529A01c7A0410167c5740C487A8DE60232617bf',
    permit2: PERMIT2_ADDRESS,
  },
  56: {
    universalRouter: '0x1906c1d672b88cD1B9aC7593301cA990F94Eae07',
    v4Quoter: '0x9F75dD27D6664c475B90e105573E550ff69437B0',
    poolManager: '0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF',
    positionManager: '0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b',
    permit2: PERMIT2_ADDRESS,
  },
}

/**
 * Resolve the Uniswap v4 addresses for a chain, applying optional overrides.
 *
 * @param chainId - Target chain ID.
 * @param overrides - Partial override of any address (e.g. for fork tests).
 * @returns Fully-resolved {@link UniswapV4Addresses}.
 * @throws {UnsupportedChainError} when the chain is not listed and the
 *   overrides do not supply every required address.
 */
export function getUniswapV4Addresses(
  chainId: bigint,
  overrides?: Partial<UniswapV4Addresses>,
): UniswapV4Addresses {
  const base = UNISWAP_V4_ADDRESSES[Number(chainId)]

  const merged: Partial<UniswapV4Addresses> = {
    ...base,
    ...overrides,
    permit2: overrides?.permit2 ?? base?.permit2 ?? PERMIT2_ADDRESS,
  }

  if (
    merged.universalRouter === undefined ||
    merged.v4Quoter === undefined ||
    merged.poolManager === undefined ||
    merged.positionManager === undefined ||
    merged.permit2 === undefined
  ) {
    throw new UnsupportedChainError(chainId)
  }

  return merged as UniswapV4Addresses
}
