/**
 * Simulation functions for the Panoptic v2 SDK.
 * @module v2/simulations
 */

export {
  type CoveredCallCloseAmendment,
  type CoveredCallClosePlan,
  type CoveredCallCloseSequence,
  type CoveredCallCloseUnavailableReason,
  type CoveredCallSettlement,
  type PlanCoveredCallCloseParams,
  getCoveredCallSweepAmount,
  planCoveredCallClose,
  resolveCoveredCallSettlement,
} from './coveredCallClosePlan'
export {
  type AssetOnlyCoveredCallOpenPlan,
  type CoveredCallFunding,
  type CoveredCallOpenAmendment,
  type CoveredCallOpenUnavailable,
  type CoveredCallOpenUnavailableReason,
  type PlanAssetOnlyCoveredCallOpenParams,
  planAssetOnlyCoveredCallOpen,
} from './coveredCallOpenPlan'
export {
  type RequiredWithdrawal,
  assertDispatchWithdrawal,
  WithdrawalShortfallError,
} from './dispatchWithdrawal'
export {
  type LiquidationGuard,
  type LiquidationTicks,
  type LockedCoveredCallAmendment,
  type LockedCoveredCallFunding,
  type LockedCoveredCallOpenDraft,
  type LockedCoveredCallOpenPlan,
  type LockedCoveredCallOpenRequest,
  type LockedCoveredCallQuoteCosts,
  type PendingCollateralDeposit,
  type PlanLockedCoveredCallOpenParams,
  draftLockedCoveredCallOpen,
  planLockedCoveredCallOpen,
} from './lockedCoveredCallOpenPlan'
export { getPremiumDustTolerance } from './premiumDust'
export {
  type SimulateBatchDispatchParams,
  type SimulateBatchDispatchResult,
  simulateBatchDispatch,
} from './simulateBatchDispatch'
export { type SimulateClosePositionParams, simulateClosePosition } from './simulateClosePosition'
export {
  type ClosePremiumProtectionSimulation,
  type SimulateClosePremiumProtectionParams,
  simulateClosePremiumProtection,
} from './simulateClosePremiumProtection'
export { type SimulateDispatchParams, simulateDispatch } from './simulateDispatch'
export { type SimulateForceExerciseParams, simulateForceExercise } from './simulateForceExercise'
export { type SimulateLiquidateParams, simulateLiquidate } from './simulateLiquidate'
export {
  type ManagedSettleSimulation,
  type SimulateManagedSettleParams,
  simulateManagedSettle,
} from './simulateManagedSettle'
export { type SimulateOpenPositionParams, simulateOpenPosition } from './simulateOpenPosition'
export { type SimulateSettleParams, simulateSettle } from './simulateSettle'
export {
  type SettlePremiumBatchResult,
  type SettlePremiumBatchTargetResult,
  type SettleSequenceSimulation,
  type SimulateSettlePremiumBatchParams,
  type SimulateSettleSequenceParams,
  simulateSettlePremiumBatch,
  simulateSettleSequence,
} from './simulateSettlePremiumBatch'
export {
  type SimulateSettlePremiumFromParams,
  simulateSettlePremiumFrom,
} from './simulateSettlePremiumFrom'
export {
  type SimulateDepositParams,
  type SimulateWithdrawParams,
  simulateDeposit,
  simulateWithdraw,
} from './simulateVault'

// SFPM simulations (mintTokenizedPosition / burnTokenizedPosition)
export {
  type SFPMSimulationResult,
  type SimulateSFPMParams,
  encodePoolKeyBytes,
  encodeV3PoolKeyBytes,
  simulateSFPMBurn,
  simulateSFPMMint,
} from './sfpm'

// Swap simulations
export {
  type SimulateSwapExactInParams,
  type SimulateSwapExactOutParams,
  type SwapSimulation,
  simulateSwapExactIn,
  simulateSwapExactOut,
} from './simulateSwap'

// Token flow utilities (uses PanopticPool.multicall + getAssetsOf)
export {
  type PoolTokens,
  type SimulateWithTokenFlowParams,
  type SimulateWithTokenFlowResult,
  type TokenFlow,
  getPoolTokensForSimulation,
  simulateWithTokenFlow,
} from './tokenFlow'
// Credit-wrapped dispatches (collateral swaps inside a single dispatch)
export {
  type BuildCreditWrappedDispatchParams,
  type CreditWrapDirection,
  type CreditWrapPlacement,
  buildCreditWrappedDispatch,
} from './creditWrap'
export {
  type OneTokenFlowQuote,
  type OneTokenFlowQuoteParams,
  type OneTokenFlowResult,
  type OneTokenFlowUnavailableReason,
  DEFAULT_MIN_SWAP_RATIO_BPS,
  quoteOneTokenFlow,
} from './oneTokenFlow'
export { quoteTokenShortfallSwap } from './quoteTokenShortfallSwap'
export {
  type SwapFundedMintQuote,
  type SwapFundedMintQuoteParams,
  type SwapFundedMintResult,
  quoteSwapFundedMint,
} from './swapFundedMint'
export {
  type BuildTemporaryLoanRecoveryDispatchParams,
  type TemporaryLoanRecoveryQuote,
  type TemporaryLoanRecoveryQuoteParams,
  type TemporaryLoanRecoveryResult,
  type TemporaryLoanRecoveryUnavailableReason,
  buildTemporaryLoanRecoveryDispatch,
  quoteTemporaryLoanRecovery,
} from './temporaryLoanRecovery'
export {
  type BuildTokenShortfallRecoveryDispatchParams,
  type DispatchIntent,
  type TokenShortfallRecoveryQuote,
  type TokenShortfallRecoveryQuoteParams,
  type TokenShortfallRecoveryResult,
  type TokenShortfallRecoveryUnavailableReason,
  buildTokenShortfallRecoveryDispatch,
  getNotEnoughTokensError,
  getTokenShortfallAmount,
  PoolLiquidityShortfallError,
  quoteTokenShortfallRecovery,
} from './tokenShortfallRecovery'
