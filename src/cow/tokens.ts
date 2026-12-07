/**
 * Resolve token symbols to addresses using the token lists CoW Swap trades
 * from. Lets a UI route any listed token (e.g. xStocks like NVDAx) to the
 * order book without maintaining a static registry.
 *
 * Sources, in priority order:
 * 1. CoW's curated list (canonical entries for blue-chip symbols like UNI)
 * 2. CoinGecko's full per-chain list (carries the long tail, incl. xStocks)
 *
 * Lists are fetched lazily and cached in-module for an hour.
 *
 * @module cow/tokens
 */

import { type Address, getAddress } from 'viem'

/** Resolved token-list entry. */
export interface CowTokenInfo {
  chainId: number
  address: Address
  symbol: string
  name: string
  decimals: number
  logoURI?: string
}

/** Parameters for {@link findCowToken}. */
export interface FindCowTokenParams {
  /** Chain to resolve on. */
  chainId: bigint
  /** Token symbol, case-insensitive (e.g. 'nvdax'). */
  symbol: string
  /** Override the token-list URLs (e.g. tests). */
  listUrls?: string[]
}

/** CoinGecko per-chain list slugs for the chains CoW supports here. */
const COINGECKO_CHAIN_SLUGS: Partial<Record<number, string>> = {
  1: 'ethereum',
}

function tokenListUrls(chainId: number): string[] {
  const urls = ['https://files.cow.fi/tokens/CowSwap.json']
  const slug = COINGECKO_CHAIN_SLUGS[chainId]
  if (slug) urls.push(`https://tokens.coingecko.com/${slug}/all.json`)
  return urls
}

interface RawTokenList {
  tokens: {
    chainId?: number
    address: string
    symbol: string
    name: string
    decimals: number
    logoURI?: string
  }[]
}

const LIST_CACHE_TTL_MS = 3_600_000
const LIST_FETCH_TIMEOUT_MS = 3_000

interface IndexedTokenList {
  byChainAndSymbol: Map<string, CowTokenInfo>
}

function indexTokenList(raw: RawTokenList): IndexedTokenList {
  const byChainAndSymbol = new Map<string, CowTokenInfo>()
  for (const t of raw.tokens) {
    if (!t || typeof t.symbol !== 'string' || typeof t.address !== 'string') continue
    const symbolUpper = t.symbol.toUpperCase()
    const chainKey = t.chainId === undefined ? 'any' : String(t.chainId)
    const key = `${chainKey}:${symbolUpper}`
    if (byChainAndSymbol.has(key)) continue
    let address: Address
    try {
      address = getAddress(t.address)
    } catch {
      continue
    }
    byChainAndSymbol.set(key, {
      chainId: t.chainId ?? 0,
      address,
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      logoURI: t.logoURI,
    })
  }
  return { byChainAndSymbol }
}

const listCache = new Map<string, { fetchedAt: number; list: Promise<IndexedTokenList | null> }>()

/** Fetch a token list with an in-module 1h cache; resolves null on any failure. */
function fetchTokenList(url: string): Promise<IndexedTokenList | null> {
  const cached = listCache.get(url)
  if (cached && Date.now() - cached.fetchedAt < LIST_CACHE_TTL_MS) return cached.list

  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(LIST_FETCH_TIMEOUT_MS)
      : undefined
  const list = fetch(url, signal ? { signal } : undefined)
    .then((res) => (res.ok ? (res.json() as Promise<RawTokenList>) : null))
    .catch(() => null)
    .then((parsed) => {
      // Drop failures from the cache so the next call retries.
      if (parsed === null || !Array.isArray(parsed.tokens)) {
        listCache.delete(url)
        return null
      }
      try {
        return indexTokenList(parsed)
      } catch {
        listCache.delete(url)
        return null
      }
    })
  listCache.set(url, { fetchedAt: Date.now(), list })
  return list
}

/**
 * Find a token by symbol on the given chain across CoW's token lists. The
 * first list containing a (case-insensitive) symbol match wins; within a
 * list the first match wins, which favors canonical entries on collisions.
 * Returns null when no list resolves the symbol (or all fetches fail).
 *
 * Resolution only proves the token is listed — whether solvers can actually
 * fill a given pair/size is answered by `quoteCowSwap`.
 */
export async function findCowToken(params: FindCowTokenParams): Promise<CowTokenInfo | null> {
  const { chainId, symbol, listUrls } = params
  const chain = Number(chainId)
  const wanted = symbol.toUpperCase()

  for (const url of listUrls ?? tokenListUrls(chain)) {
    const list = await fetchTokenList(url)
    if (!list) continue
    // CoW's own list omits chainId on some entries (single-chain lists).
    const match =
      list.byChainAndSymbol.get(`${chain}:${wanted}`) ?? list.byChainAndSymbol.get(`any:${wanted}`)
    if (match) {
      return { ...match, chainId: chain }
    }
  }
  return null
}
