import { type Hex, encodePacked, keccak256 } from 'viem'
import { describe, expect, it } from 'vitest'

import { findLeafForTargetAndSignature } from '../utils/buildManageArgs'
import { convertJsonTreeToArray, getProofsFromDigests } from '../utils/merkleTreeHelper'
import { MAINNET_USDC_V21_ARTIFACTS, MAINNET_WETH_V21_ARTIFACTS } from './mainnetV21Artifacts'
import {
  MAINNET_USDC_REPLACEMENT_ARTIFACTS,
  MAINNET_WETH_REPLACEMENT_ARTIFACTS,
} from './replacementPoolArtifacts'

const cases = [
  {
    name: 'WETH',
    current: MAINNET_WETH_REPLACEMENT_ARTIFACTS,
    next: MAINNET_WETH_V21_ARTIFACTS,
    root: '0x96bdd69ce432c541fdf17733538c43bf04546a6b3eb49358728c74b8708a226f',
    count: 28,
  },
  {
    name: 'USDC',
    current: MAINNET_USDC_REPLACEMENT_ARTIFACTS,
    next: MAINNET_USDC_V21_ARTIFACTS,
    root: '0x608e4e53ad530dec145497f4ef965954305688589e2f88c2330e247416dec425',
    count: 26,
  },
] as const

describe('mainnet v2.1 dual-pool artifacts', () => {
  it.each(cases)(
    'preserves and proves both $name pool permission sets',
    ({ current, next, root, count }) => {
      const leaves = next.strategistLeaves.leafs.filter(({ Description }) => Description !== '')
      const digests = leaves.map(({ LeafDigest }) => LeafDigest as Hex)
      expect(next.strategistLeaves.metadata.ManageRoot).toBe(root)
      expect(leaves).toHaveLength(count)
      expect(new Set(digests).size).toBe(count)
      for (const leaf of current.strategistLeaves.leafs.filter(
        ({ Description }) => Description !== '',
      )) {
        expect(digests).toContain(leaf.LeafDigest)
      }
      const proofs = getProofsFromDigests(
        digests,
        convertJsonTreeToArray(next.strategistLeaves.MerkleTree),
      )
      for (const [index, digest] of digests.entries()) {
        const proof = proofs[index]
        if (proof === undefined) throw new Error('Missing leaf proof')
        const recovered = proof.reduce(
          (hash, sibling) =>
            keccak256(
              encodePacked(
                ['bytes32', 'bytes32'],
                hash < sibling ? [hash, sibling] : [sibling, hash],
              ),
            ),
          digest,
        )
        expect(recovered).toBe(root)
      }
    },
  )

  it.each(cases)(
    'binds $name automation to the new pool without retiring current permissions',
    ({ current, next }) => {
      expect(next.automation).toEqual({
        primaryPool: next.deployment.panopticPool,
        windDownPools: [current.deployment.panopticPool],
      })
      expect(next.vaultPoolInfos.poolInfos.map(({ pool }) => pool)).toEqual([
        current.deployment.panopticPool,
        next.deployment.panopticPool,
      ])
      expect(
        next.vaultPoolInfos.poolInfos.map(({ maxPriceDeviation }) => maxPriceDeviation),
      ).toEqual([250, 250])
      expect(next.vaultPoolInfos.poolInfos[1]?.positionScanFromBlock).toBe(26_636_684n)
      const vault = next.vaultPoolInfos.vaultAddress
      for (const tracker of [
        next.deployment.collateralTracker0,
        next.deployment.collateralTracker1,
      ]) {
        expect(
          findLeafForTargetAndSignature(
            next.strategistLeaves,
            tracker,
            'deposit(uint256,address)',
            [vault],
          ).CanSendValue,
        ).toBe(false)
        for (const signature of [
          'withdraw(uint256,address,address)',
          'withdraw(uint256,address,address,uint256[],bool)',
        ]) {
          expect(
            findLeafForTargetAndSignature(next.strategistLeaves, tracker, signature, [vault, vault])
              .CanSendValue,
          ).toBe(false)
        }
      }
    },
  )
})
