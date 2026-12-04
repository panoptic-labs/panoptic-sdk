/**
 * Per-chain Uniswap v3 addresses needed for spot quoting via the Universal
 * Router. The Universal Router itself is shared with v4 (see
 * `uniswap/v4/addresses`); only the v3 QuoterV2 is specific to v3.
 *
 * Supports Ethereum mainnet, Robinhood, Ink, Base, Arbitrum, Unichain and BNB; other chains throw {@link UnsupportedChainError}
 * unless the address is supplied via overrides (fork tests / new chains).
 *
 * @module uniswap/v3/addresses
 */

import type { Address } from 'viem'

import { UnsupportedChainError } from '../v4/router/errors'

export interface UniswapV3Addresses {
  /** Uniswap v3 QuoterV2 — `quoteExactInputSingle` (revert/staticcall-based). */
  quoterV2: Address
  /** Uniswap v3 NonfungiblePositionManager — ERC721 LP position NFTs. */
  nonfungiblePositionManager: Address
}

/**
 * Verified Uniswap v3 QuoterV2 addresses keyed by chainId. Add a chain only
 * after verifying against the canonical Uniswap v3 deployment listing.
 */
export const UNISWAP_V3_ADDRESSES: Record<number, UniswapV3Addresses> = {
  // Ethereum mainnet
  1: {
    quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    nonfungiblePositionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
  },
  4663: {
    quoterV2: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
    nonfungiblePositionManager: '0x73991a25c818bf1f1128deaab1492d45638de0d3',
  },
  // Base and Arbitrum: QuoterV2.factory() and the NFPM's factory() are each chain's v3 factory.
  8453: {
    quoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
    nonfungiblePositionManager: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
  },
  42161: {
    quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    nonfungiblePositionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
  },
  // Ink: QuoterV2.factory() is Ink's v3 factory 0x640887a9…3424.
  57073: {
    quoterV2: '0x96b572D2d880cf2Fa2563651BD23ADE6f5516652',
    nonfungiblePositionManager: '0xc0836e5b058bbe22ae2266e1ac488a1a0fd8dce8',
  },
  // Unichain and BNB: QuoterV2.factory() and the NFPM's factory() are each chain's v3 factory.
  130: {
    quoterV2: '0x385A5cf5F83e99f7BB2852b6A19C3538b9FA7658',
    nonfungiblePositionManager: '0x943e6e07a7E8E791dAFC44083e54041D743C46E9',
  },
  56: {
    quoterV2: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077',
    nonfungiblePositionManager: '0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613',
  },
}

/**
 * Resolve Uniswap v3 addresses for a chain, applying optional overrides.
 *
 * @throws {UnsupportedChainError} when the chain is not listed and overrides do
 *   not supply every required address.
 */
export function getUniswapV3Addresses(
  chainId: number | bigint,
  overrides?: Partial<UniswapV3Addresses>,
): UniswapV3Addresses {
  const id = Number(chainId)
  const base = UNISWAP_V3_ADDRESSES[id]
  const merged = { ...base, ...overrides }
  if (!merged.quoterV2 || !merged.nonfungiblePositionManager) {
    throw new UnsupportedChainError(BigInt(id))
  }
  return merged as UniswapV3Addresses
}
