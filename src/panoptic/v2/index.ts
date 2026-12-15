/**
 * Panoptic v2 SDK
 *
 * A viem-native TypeScript SDK for interacting with Panoptic v2 protocol.
 *
 * @module v2
 */

// ============================================================================
// Utilities
// ============================================================================
export {
  type ClosedCallProceeds,
  getClosedCallProceeds,
  spendClosedCallProceeds,
} from './reads/closedCallProceeds'
export { type LpFundingPolicy, assertLpPositionFunded } from './reads/lpFunding'
export { getExecutableLpMaxSize } from './reads/lpMaxSize'
export type {
  DecodedOraclePack,
  OracleGap,
  OracleLag,
  OracleReference,
  OracleTiming,
} from './utils'
export type {
  OracleEmaPeriods,
  OracleRiskParameters,
  OracleSafeModeCause,
  OracleSafeModeDiagnosis,
} from './utils'
export {
  BPS_DENOMINATOR,
  decodeOraclePack,
  decodeOracleRiskParameters,
  decodeOracleTiming,
  diagnoseOracleSafeMode,
  getOracleLag,
  isOracleUpdatedThisEpoch,
  MAX_TICK,
  MAX_TRACKED_CHUNKS,
  MIN_TICK,
  NO_LOWER_LIQUIDATION_TICK,
  NO_UPPER_LIQUIDATION_TICK,
  ORACLE_EPOCH_SECONDS,
  oracleEpochAt,
  REORG_DEPTH,
  SCHEMA_VERSION,
  STORAGE_PREFIX,
  UTILIZATION_DENOMINATOR,
  // Constants
  WAD,
  ZERO_COLLATERAL,
  ZERO_VALUATION,
} from './utils'

// Factory utilities
export { type PanopticNFTMetadata, decodePanopticTokenURI } from './utils'

// Block interpolation
export { interpolateBlocks } from './utils'

// LeftRight decoding utilities
export { decodeLeftRightSigned, decodeLeftRightUnsigned } from './writes/utils'

// ============================================================================
// Errors
// ============================================================================
export type { ParsedError } from './errors'
export {
  // Contract errors
  AccountInsolventError,
  AlreadyInitializedError,
  BatchValidationError,
  BelowMinimumRedemptionError,
  CastingError,
  ChunkHasZeroLiquidityError,
  ChunkLimitError,
  CrossPoolError,
  DepositTooLargeError,
  DuplicateTokenIdError,
  EffectiveLiquidityAboveThresholdError,
  ExceedsMaximumRedemptionError,
  InputListFailError,
  InsufficientCreditLiquidityError,
  InvalidBuilderCodeError,
  InvalidHistoryRangeError,
  InvalidTickBoundError,
  InvalidTickError,
  InvalidTokenIdParameterError,
  InvalidUniswapCallbackError,
  isPanopticErrorType,
  LengthMismatchError,
  LiquidityTooHighError,
  LoanSlotExhaustedError,
  MaxRetriesExceededError,
  // SDK errors
  MissingPositionIdsError,
  NetLiquidityZeroError,
  NetworkMismatchError,
  NoLegsExercisableError,
  NotALongLegError,
  NotBuilderError,
  NotEnoughLiquidityInChunkError,
  NotEnoughTokensError,
  NotGuardianError,
  NotMarginCalledError,
  NotPanopticPoolError,
  OracleRateLimitedError,
  // Base
  PanopticError,
  PanopticHelperNotDeployedError,
  PanopticValidationError,
  // Error parsing
  parsePanopticError,
  PoolNotInitializedError,
  PositionCountNotZeroError,
  PositionNotOwnedError,
  PositionSnapshotNotFoundError,
  PositionTooLargeError,
  PriceBoundFailError,
  PriceImpactTooLargeError,
  ProviderLagError,
  ReentrancyError,
  RpcError,
  RpcResponseError,
  SafeModeError,
  StaleDataError,
  StaleOracleError,
  SwapTokenMismatchError,
  SyncTimeoutError,
  TokenIdHasZeroLegsError,
  TooManyLegsOpenError,
  TransferFailedError,
  UnauthorizedUniswapCallbackError,
  UnderOverFlowError,
  UnhealthyPoolError,
  UnsafePremiumSettlementError,
  WrongPoolIdError,
  WrongUniswapPoolError,
  ZeroAddressError,
  ZeroCollateralRequirementError,
} from './errors'

// ============================================================================
// Batch Dispatch (item-based mint/burn batching for PanopticPool.dispatch())
// ============================================================================
export type { BuildBatchDispatchArgsParams, BuildBatchDispatchArgsResult } from './batch/build'
export { buildBatchDispatchArgs } from './batch/build'
export type {
  BatchDiagnostic,
  BatchDiagnosticCode,
  BatchDispatchArgs,
  BatchOp,
  BatchOpBurn,
  BatchOpKind,
  BatchOpMint,
} from './batch/types'
export type { ValidateBatchParams } from './batch/validate'
export { validateBatch } from './batch/validate'

// ============================================================================
// Storage
// ============================================================================
export type { StorageAdapter } from './storage'
export {
  createFileStorage,
  // Adapters
  createMemoryStorage,
  getClosedPositionsKey,
  getPendingPositionsKey,
  getPoolMetaKey,
  getPoolPrefix,
  getPositionMetaKey,
  getPositionsKey,
  // Keys
  getSchemaVersionKey,
  getSyncCheckpointKey,
  getTrackedChunksKey,
  // Serializer
  jsonSerializer,
} from './storage'

// ============================================================================
// Client Utilities
// ============================================================================
export type {
  EstimateBlockNumbersParams,
  GetBlockMetaParams,
  MulticallContract,
  MulticallReadParams,
  ResolveBlockNumbersParams,
} from './clients'
export { estimateBlockNumbers, getBlockMeta, multicallRead, resolveBlockNumbers } from './clients'

// ============================================================================
// TokenId Utilities
// ============================================================================
export type {
  DecodedLeg,
  DecodedTokenId,
  DeriveStrategy,
  DeriveUniqueTokenIdParams,
  DeriveUniqueTokenIdResult,
  EncodeLegParams,
  GenerateOverlappingTokenIdsParams,
  GenerateOverlappingTokenIdsResult,
  LegConfig,
  OverlappingOptionLegConfig,
  OverlappingOptionType,
  SplitTokenIdByTimescaleResult,
  Timescale,
  TokenIdBuilder,
} from './tokenId'
export {
  addLegToTokenId,
  countLegs,
  // Builder
  createTokenIdBuilder,
  decodeAllLegs,
  decodeLeg,
  decodePoolId,
  decodeTickSpacing,
  // Decoder
  decodeTokenId,
  decodeVegoid,
  DEFAULT_MAX_SPREAD,
  DEFAULT_VEGOID,
  deriveUniqueTokenId,
  encodeLeg,
  // Low-level encoding
  encodePoolId,
  encodeV4PoolId,
  ensureUniqueTokenId,
  generateOverlappingTokenIds,
  getAssetIndex,
  getSimpleLoanTokenIndex,
  getTokenIdValidationError,
  hasLoanOrCredit,
  hasLongLeg,
  isCredit,
  isCreditLeg,
  isLoan,
  isLoanLeg,
  isShortOnly,
  isSpread,
  LEG_BITS,
  LEG_LIMITS,
  LEG_MASKS,
  planDeriveStrategy,
  splitTokenIdByTimescale,
  // Constants
  STANDARD_TICK_WIDTHS,
  TOKEN_ID_BITS,
  validatePoolId,
} from './tokenId'

// ============================================================================
// SFPM Covered Calls
// ============================================================================
export type {
  ExecuteSfpmCoveredCallParams,
  PlanSfpmCoveredCallCloseParams,
  PlanSfpmCoveredCallCollectParams,
  PlanSfpmCoveredCallIncreaseParams,
  PlanSfpmCoveredCallOpenParams,
  SfpmCoveredCallCall,
  SfpmCoveredCallClose,
  SfpmCoveredCallCollect,
  SfpmCoveredCallFlows,
  SfpmCoveredCallOpen,
  SimulateSfpmCoveredCallParams,
} from './sfpmCoveredCall'
export {
  executeSfpmCoveredCall,
  planSfpmCoveredCallClose,
  planSfpmCoveredCallCollect,
  planSfpmCoveredCallIncrease,
  planSfpmCoveredCallOpen,
  simulateSfpmCoveredCall,
} from './sfpmCoveredCall'

// ============================================================================
// SFPM Off-Venue Swap
// ============================================================================
export type {
  EnsureSfpmV3PoolInitializedParams,
  EnsureSfpmV3PoolInitializedResult,
  ExecuteSfpmSwapParams,
  FetchSfpmV3PoolIdParams,
  QuoteSfpmSwapParams,
  SfpmSwapCalldata,
  SfpmSwapKind,
  SfpmSwapPlan,
  SfpmSwapPlanParams,
  SfpmSwapQuote,
} from './sfpmSwap'
export {
  buildSfpmSwapCalldata,
  buildSfpmSwapPlan,
  ensureSfpmV3PoolInitialized,
  executeSfpmSwap,
  fetchSfpmV3PoolId,
  quoteSfpmSwap,
  slippageBpsToTickDistance,
} from './sfpmSwap'

// ============================================================================
// SFPM Direct LP (Uniswap v3)
// ============================================================================
export type {
  BuildSfpmLpTokenIdParams,
  CloseSfpmLpPositionParams,
  CollectSfpmLpFeesParams,
  CreateSfpmLpPositionParams,
  GetSfpmLpPositionParams,
  PrepareSfpmLpCallParams,
  ResizeSfpmLpPositionParams,
  SfpmLpAction,
  SfpmLpBurnPlan,
  SfpmLpBurnTxResult,
  SfpmLpCall,
  SfpmLpChunk,
  SfpmLpLeg,
  SfpmLpPosition,
  SfpmLpPositionLeg,
  SfpmLpRange,
  SfpmLpSimulation,
  SfpmLpSizeChange,
  SfpmLpSizeChangeAtTick,
  SfpmLpStep,
  SfpmLpTarget,
  SimulateSfpmLpParams,
} from './sfpmLp'
export {
  buildSfpmLpTokenId,
  closeSfpmLpPosition,
  collectSfpmLpFees,
  createSfpmLpPosition,
  decodeSfpmLpLegs,
  decreaseSfpmLpPosition,
  getSfpmLpPosition,
  increaseSfpmLpPosition,
  minSfpmLpPositionSize,
  planSfpmLpBurn,
  prepareSfpmLpCall,
  sfpmLpLegLiquidity,
  simulateSfpmLp,
} from './sfpmLp'
// v3 QuoterV2 exact-in quote — used by the hedger to price the off-venue swap
// without the Safe holding the input token (unlike quoteSfpmSwap, which simulates
// the SFPM multicall and needs the caller funded).
export {
  type QuoteV3ExactInParams,
  type V3ExactInQuote,
  quoteV3ExactIn,
} from '../../uniswap/v3/router'

// ============================================================================
// Read Functions
// ============================================================================
export type {
  GetFactoryConstructMetadataParams,
  GetFactoryOwnerOfParams,
  GetFactoryTokenURIParams,
  GetPanopticPoolAddressParams,
  GetPanopticPoolFromPoolIdParams,
  GetPoolMetadataParams,
  MinePoolAddressParams,
  MinePoolAddressResult,
  ResolvePanopticPoolFromPoolIdParams,
  ResolvePanopticPoolFromPoolIdResult,
  SimulateDeployNewPoolParams,
} from './reads'
export type {
  // Account buying power params
  AccountBuyingPower,
  AccountFunds,
  AccountGreeksCurveResult,
  AccountGreeksResult,
  AccountPremia,
  CalculateAccountGreeksPureParams,
  CheckCollateralAcrossTicksParams,
  ChunkInput,
  ChunkLiquidityResult,
  CollateralAcrossTicks,
  CollateralDataPoint,
  // Collateral estimation params
  CreateFlowNeutralTokenIdParams,
  DeltaHedgeResult,
  // Pool read params
  EnforcedTickLimits,
  // ERC4626 params
  ERC4626PreviewParams,
  ERC4626PreviewResult,
  EstimateCollateralRequiredParams,
  // fetchPoolId params/result
  FetchPoolIdParams,
  FetchPoolIdResult,
  FlowNeutralTokenId,
  ForfeitablePremium,
  GetAccountBuyingPowerParams,
  // Account read params
  GetAccountCollateralParams,
  // Account greeks params
  GetAccountGreeksParams,
  // Premia params
  GetAccountPremiaParams,
  GetAccountSummaryBasicParams,
  GetAccountSummaryRiskParams,
  // Chunk liquidity params
  GetChunkLiquiditiesParams,
  GetChunkLiquiditiesResult,
  // Collateral read params
  GetCollateralDataParams,
  GetCurrentPositionSizesParams,
  GetCurrentRatesParams,
  // Delta hedge params
  GetDeltaHedgeParamsInput,
  GetEnforcedTickLimitsParams,
  GetForfeitablePremiumParams,
  // Guardian unlock params + state
  GetGuardianLockAuthorityParams,
  GetGuardianUnlockStateParams,
  GetInterestStateParams,
  // Collateral estimation params/result
  GetItmAmountsParams,
  GetLiquidationPricesParams,
  // Margin buffer params
  GetMarginBufferParams,
  GetMaxPositionSizeParams,
  GetMaxRedeemParams,
  GetMaxWithdrawableParams,
  GetNativeTokenPriceParams,
  GetNetLiquidationValueParams,
  GetNetLiquidationValuesParams,
  // Open position preview params
  GetOpenPositionPreviewParams,
  GetOracleRiskParametersParams,
  GetOracleStateParams,
  GetOracleStatesParams,
  // Pool liquidity params
  GetPoolLiquiditiesParams,
  GetPoolParams,
  // PanopticQuery params
  GetPortfolioValueParams,
  // Enrichment params
  GetPositionEnrichmentDataParams,
  GetPositionEnrichmentDataResult,
  GetPositionGreeksParams,
  // Position read params
  GetPositionParams,
  GetPositionsParams,
  GetPositionsWithPremiaParams,
  GetPostDispatchLiquidationPricesParams,
  GetRequiredCreditForITMParams,
  GetRiskParametersParams,
  // Safe mode params
  GetSafeModeDiagnosisParams,
  GetSafeModeParams,
  GetUtilizationParams,
  GuardianLockAuthority,
  GuardianUnlockState,
  InterestShortfall,
  InterestState,
  IrmCurrent,
  IrmMarketStateInputs,
  IrmPoint,
  // Check params
  IsLiquidatableParams,
  ItmAmounts,
  LiquidationCheck,
  MarginBuffer,
  MaxPositionSize,
  NeutralLeg,
  OpenPositionPreview,
  OptimizeTokenIdRiskPartnersParams,
  OracleRiskParametersState,
  OracleStateResult,
  PoolLiquidities,
  // Pool metadata
  PoolMetadata,
  PortfolioValue,
  PositionEnrichmentResult,
  PositionInput,
  PositionsWithPremiaResult,
  PositionWithPremia,
  RequiredCreditForITM,
  SafeModeDiagnosisState,
  TokenInterestShortfall,
  TokenInterestState,
} from './reads'
export {
  getFactoryConstructMetadata,
  getFactoryOwnerOf,
  getFactoryTokenURI,
  getPanopticPoolAddress,
  getPanopticPoolFromPoolId,
  getPoolMetadata,
  minePoolAddress,
  resolvePanopticPoolFromPoolId,
  simulateDeployNewPool,
} from './reads'
export {
  // Collateral share price
  type CollateralSharePriceData,
  // Collateral reads
  BORROW_INDEX_BITS,
  BPS_SCALE,
  calculateAccountGreeksPure,
  checkCollateralAcrossTicks,
  computeInterestShortfall,
  convertToAssets,
  convertToShares,
  // Collateral estimation
  createFlowNeutralTokenId,
  deriveSupplyRatePerSecWad,
  estimateCollateralRequired,
  // Pool ID fetch
  fetchPoolId,
  // Account buying power
  getAccountBuyingPower,
  // Account reads
  getAccountCollateral,
  getAccountFunds,
  // Account greeks
  getAccountGreeks,
  // Account trade history
  getAccountHistory,
  // Premia
  getAccountPremia,
  getAccountSummaryBasic,
  getAccountSummaryRisk,
  // Chunk liquidity breakdown (via SFPM)
  getChunkLiquidities,
  // Collateral reads
  getCollateralAddresses,
  getCollateralData,
  getCollateralRequiredBase,
  getCollateralSharePrices,
  // Collateral total assets
  getCollateralTotalAssetsBatch,
  getCurrentPositionSizes,
  getCurrentRates,
  // Delta hedging
  getDeltaHedgeParams,
  // Pool reads
  getEnforcedTickLimits,
  getForfeitablePremium,
  // Guardian unlock state
  getGuardianLockAuthority,
  getGuardianUnlockState,
  getInterestShortfall,
  getInterestState,
  getIrmCurrent,
  getIrmCurve,
  getItmAmounts,
  getLiquidationPrices,
  // Margin buffer
  getMarginBuffer,
  getMaxPositionSize,
  getMaxRedeem,
  getMaxWithdrawable,
  getNativeTokenPrice,
  getNetLiquidationValue,
  getNetLiquidationValues,
  // Open position preview
  getOpenPositionPreview,
  getOracleRiskParameters,
  getOracleState,
  getOracleStates,
  getOwedInterest,
  getPool,
  getPoolCurrentTick,
  // Pool liquidity
  getPoolLiquidities,
  getPoolMintBuffer,
  // PanopticQuery utilities
  getPortfolioValue,
  // Position reads
  getPosition,
  // Position enrichment
  getPositionEnrichmentData,
  getPositionGreeks,
  getPositions,
  getPositionsWithPremia,
  getPostDispatchLiquidationPrices,
  getRequiredCreditForITM,
  getRiskParameters,
  // Safe mode
  getSafeMode,
  getSafeModeDiagnosis,
  getUtilization,
  getWithdrawalPreview,
  // Checks
  isLiquidatable,
  MARKET_EPOCH_BITS,
  MARKET_EPOCH_SHIFT,
  optimizeTokenIdRiskPartners,
  packMarketState,
  // ERC4626 vault previews
  previewDeposit,
  previewMint,
  previewRedeem,
  previewWithdraw,
  RATE_AT_TARGET_BITS,
  ratePerSecWadToAprPct,
  REQUIRED_BASE_ERROR_SENTINEL,
  scaleCollateralRequired,
  SECONDS_PER_YEAR,
  UNREALIZED_INTEREST_BITS,
  utilizationBpsToWad,
  utilizationPctToWad,
  validateBuilderCode,
} from './reads'

// Collateral strategy classification + per-strategy requirement attribution.
// The classification mirrors the RiskEngine's own branches exactly; the
// per-group numbers are attribution weights against an authoritative total.
export type {
  CollateralBreakdown,
  CollateralStrategyKind,
  EstimateCollateralBreakdownParams,
  StrategyAllocation,
  StrategyGroup,
} from './reads'
export {
  apportion,
  classifyStrategyGroups,
  collateralRuleKindFor,
  estimateCollateralBreakdown,
  isolateGroupTokenId,
} from './reads'

// Mint-time margin buffer (RiskEngine.BP_DECREASE_BUFFER / DECIMALS).
// Use these instead of hand-rolling the ratio: they apply it per token, round
// up like the contract, and must run BEFORE any price conversion.
export type { MintBufferRatio } from './reads'
export {
  applyMintBuffer,
  applyMintBufferPerToken,
  DEFAULT_MINT_BUFFER,
  MINT_BUFFER,
  MINT_BUFFER_DENOMINATOR,
  mintableAfterBuffer,
} from './reads'

// Streamia History
export type {
  GetStreamiaHistoryParams,
  SettledEvent,
  StreamiaHistoryResult,
  StreamiaLeg,
  StreamiaSnapshot,
} from './reads'
export { getStreamiaHistory } from './reads'

// Permissionless pool discovery from factory events
export type { PanopticFactories, PanopticPoolDeployment, PanopticPoolDeployments } from './reads'
export { getPanopticPoolDeployments } from './reads'

// Uniswap Fee History (standalone, no Panoptic pool required)
export type {
  GetUniswapFeeHistoryParams,
  GetUniswapLpFeeHistoryParams,
  LiquidityScheduleEntry,
  UniswapBlockData,
  UniswapFeeHistoryResult,
  UniswapFeeSnapshot,
} from './reads'
export {
  feeGrowthInsideX128,
  fetchUniswapFeeData,
  getUniswapFeeHistory,
  getUniswapLpFeeHistory,
} from './reads'

// Price History (historical tick + sqrtPriceX96)
export type { GetPriceHistoryParams, PriceHistoryResult, PriceSnapshot } from './reads'
export { getPriceHistory } from './reads'

// SFPM reads (poolId resolution)
export type { GetUniswapV3PoolFromIdParams, GetUniswapV4PoolKeyFromIdParams } from './reads'
export { getUniswapV3PoolFromId, getUniswapV4PoolKeyFromId } from './reads'

// Direct Uniswap V3/V4 pool reads (no Panoptic deployment required)
export type {
  GetUniswapV3PoolInfoParams,
  GetUniswapV3PoolLiquiditiesParams,
  GetUniswapV4PoolInfoParams,
  GetUniswapV4PoolLiquiditiesParams,
  ResolveUniswapV4PoolKeyParams,
  UniswapV3Liquidities,
  UniswapV3PoolInfo,
  UniswapV3PoolToken,
  UniswapV4PoolInfo,
  UniswapV4PoolKey,
} from './reads'
export type { GetUniswapV4PoolBasicStateParams, UniswapV4PoolBasicState } from './reads'
export {
  computeV4PoolId,
  getUniswapV3PoolInfo,
  getUniswapV3PoolLiquidities,
  getUniswapV4PoolBasicState,
  getUniswapV4PoolInfo,
  getUniswapV4PoolLiquidities,
  resolveUniswapV4PoolKey,
} from './reads'

// Direct Uniswap V3/V4 LP position reads (no Panoptic deployment required)
export type {
  GetUniswapV3LpPositionStateParams,
  GetUniswapV4LpPositionStateParams,
  UniswapLpPositionState,
  UniswapV3LpPositionState,
} from './reads'
export {
  feesFromFeeGrowthDelta,
  getUniswapV3LpPositionState,
  getUniswapV4LpPositionState,
} from './reads'

// ============================================================================
// Position Tracking & Sync
// ============================================================================
export type {
  AddPendingPositionParams,
  AddTrackedChunksParams,
  ConfirmPendingPositionParams,
  DetectReorgParams,
  DispatchCalldata,
  EventReconstructionParams,
  EventReconstructionResult,
  FailPendingPositionParams,
  GetChunkSpreadsParams,
  GetOpenPositionIdsParams,
  GetPendingPositionsParams,
  GetPositionChunkDataParams,
  GetPositionChunkDataResult,
  GetRealizedPnLParams,
  GetSyncStatusParams,
  GetTrackedChunksParams,
  GetTrackedPositionIdsParams,
  GetTradeHistoryParams,
  LegChunkData,
  LiquidityChunkKey,
  LiquidityChunkSpread,
  PendingPosition,
  PositionChunkData,
  RecoverSnapshotFromTxParams,
  RecoverSnapshotParams,
  RemoveTrackedChunksParams,
  SaveCheckpointParams,
  SaveClosedPositionParams,
  ScanChunksParams,
  ScanChunksResult,
  ScannedChunk,
  SnapshotRecoveryResult,
  SyncPositionsParams,
  SyncPositionsResult,
  SyncProgressEvent,
  SyncStatusResult,
} from './sync'
export {
  addPendingPosition,
  addTrackedChunks,
  calculateResyncBlock,
  calculateSpreadWad,
  cleanupStalePendingPositions,
  clearCheckpoint,
  clearPendingPositions,
  clearTrackedChunks,
  clearTrackedPositions,
  clearTradeHistory,
  confirmPendingPosition,
  decodeAllDispatchCalldata,
  decodeDispatchCalldata,
  detectReorg,
  failPendingPosition,
  getChunkSpreads,
  getClosedPositions,
  getOpenPositionIds,
  getPendingPositions,
  getPoolDeploymentBlock,
  getPositionChunkData,
  getRealizedPnL,
  getSyncStatus,
  getTrackedChunks,
  getTrackedPositionIds,
  getTradeHistory,
  isPositionTracked,
  loadCheckpoint,
  reconstructFromEvents,
  recoverSnapshot,
  recoverSnapshotFromTx,
  removeTrackedChunks,
  saveCheckpoint,
  saveClosedPosition,
  scanChunks,
  selectDispatchForAccount,
  syncPositions,
  verifyBlockContinuity,
} from './sync'

// ============================================================================
// Liquidator helpers (PanopticLiquidator)
// ============================================================================
export type {
  HelperLiquidateParams,
  LiquidationGateTicks,
  LiquidationQuote,
  QuoteLiquidationParams,
  ScreenAccountExactParams,
  ScreenAccountExactResult,
} from './liquidator'
export { emptyLiquidateParams, quoteLiquidation, screenAccountExact } from './liquidator'

// ============================================================================
// Write Functions
// ============================================================================
export type {
  ApprovalStatus,
  ApproveParams,
  ApprovePoolParams,
  BorrowParams,
  BuildProtectedSettleDispatchParams,
  CancelParams,
  CheckApprovalParams,
  ClosePositionParams,
  CreditSwapCall,
  CreditSwapCallParams,
  DeployNewPoolParams,
  DepositParams,
  DispatchParams,
  ExecuteBatchDispatchParams,
  ExecuteSettleSequenceParams,
  ForceExerciseParams,
  LiquidateParams,
  LockPoolAsBuilderParams,
  MintParams,
  OpenPositionParams,
  PokeOracleParams,
  PositionStorageParams,
  PreviewBorrowParams,
  PreviewBorrowResult,
  PreviewRepayParams,
  PreviewWrapParams,
  ProtectedSettlePlan,
  RedeemParams,
  RepayParams,
  RollPositionParams,
  SettleParams,
  SettlePremiumFromParams,
  SettleSequenceCallsParams,
  SettleSequenceClose,
  SettleSequenceTarget,
  SmartRepayParams,
  SpeedUpParams,
  SupplyParams,
  SwapExactInParams,
  SwapExactOutParams,
  TickAndSpreadLimits,
  UnsupplyParams,
  UnwrapWethParams,
  UnwrapXstockParams,
  WithdrawParams,
  WithdrawWithPositionsParams,
  WrapEthParams,
  WrapXstockParams,
  WriteConfig,
} from './writes'
export {
  // Approval
  approve,
  approveAndWait,
  approvePool,
  // Lending
  borrow,
  borrowAndWait,
  buildCreditSwapCall,
  // Position operations
  buildOpenPositionCalldata,
  buildProtectedSettleDispatch,
  buildProtectedSettlePlan,
  buildSettleSequenceCalls,
  // Loan utilities
  buildUniqueCredit,
  buildUniqueLoan,
  buildUniqueWidthZeroLeg,
  cancelTransaction,
  checkApproval,
  closePosition,
  closePositionAndWait,
  createNonceManager,
  // Factory deployment
  deployNewPool,
  deployNewPoolAndWait,
  // Vault operations
  deposit,
  depositAndWait,
  // Dispatch
  dispatch,
  dispatchAndWait,
  // Item-based batch dispatch
  executeBatchDispatch,
  executeBatchDispatchAndWait,
  executeSettleSequence,
  executeSettleSequenceAndWait,
  // Force exercise
  forceExercise,
  forceExerciseAndWait,
  isInputListFailError,
  // Liquidation
  liquidate,
  liquidateAndWait,
  // Oracle
  lockPoolAsBuilder,
  mint,
  mintAndWait,
  openPosition,
  openPositionAndWait,
  // Settlement
  orderListForSettle,
  pokeOracle,
  pokeOracleAndWait,
  previewBorrow,
  previewRepay,
  previewUnwrap,
  previewWrap,
  // Broadcaster
  publicBroadcaster,
  redeem,
  redeemAndWait,
  repay,
  repayAndWait,
  resolveTokenIndex,
  rollPosition,
  rollPositionAndWait,
  settleAccumulatedPremia,
  settleAccumulatedPremiaAndWait,
  settlePremiumFrom,
  settlePremiumFromAndWait,
  smartRepay,
  smartRepayAndWait,
  // Transaction management
  speedUpTransaction,
  supply,
  supplyAndWait,
  // Swap
  swapExactIn,
  swapExactInAndWait,
  swapExactOut,
  swapExactOutAndWait,
  unsupply,
  unsupplyAndWait,
  // ETH/WETH wrap / unwrap
  unwrapWeth,
  unwrapWethAndWait,
  // xStock wrap / unwrap
  unwrapXstock,
  unwrapXstockAndWait,
  wethWrapAbi,
  withdraw,
  withdrawAndWait,
  withdrawWithPositions,
  withdrawWithPositionsAndWait,
  wrapEth,
  wrapEthAndWait,
  wrapXstock,
  wrapXstockAndWait,
  xstockWrapperAbi,
} from './writes'

// ============================================================================
// Simulation Functions
// ============================================================================
export type {
  AssetOnlyCoveredCallOpenPlan,
  BuildCreditWrappedDispatchParams,
  BuildTemporaryLoanRecoveryDispatchParams,
  BuildTokenShortfallRecoveryDispatchParams,
  ClosePremiumProtectionSimulation,
  CoveredCallCloseAmendment,
  CoveredCallClosePlan,
  CoveredCallCloseSequence,
  CoveredCallCloseUnavailableReason,
  CoveredCallFunding,
  CoveredCallOpenAmendment,
  CoveredCallOpenUnavailable,
  CoveredCallOpenUnavailableReason,
  CoveredCallSettlement,
  CreditWrapDirection,
  CreditWrapPlacement,
  DispatchIntent,
  LiquidationGuard,
  LiquidationTicks,
  LockedCoveredCallAmendment,
  LockedCoveredCallFunding,
  LockedCoveredCallOpenPlan,
  LockedCoveredCallQuoteCosts,
  ManagedSettleSimulation,
  OneTokenFlowQuote,
  OneTokenFlowQuoteParams,
  OneTokenFlowResult,
  OneTokenFlowUnavailableReason,
  PendingCollateralDeposit,
  PlanAssetOnlyCoveredCallOpenParams,
  PlanCoveredCallCloseParams,
  PlanLockedCoveredCallOpenParams,
  SettlePremiumBatchResult,
  SettlePremiumBatchTargetResult,
  SettleSequenceSimulation,
  SFPMSimulationResult,
  SimulateBatchDispatchParams,
  SimulateBatchDispatchResult,
  SimulateClosePositionParams,
  SimulateClosePremiumProtectionParams,
  SimulateDepositParams,
  SimulateDispatchParams,
  SimulateForceExerciseParams,
  SimulateLiquidateParams,
  SimulateManagedSettleParams,
  SimulateOpenPositionParams,
  SimulateSettleParams,
  SimulateSettlePremiumBatchParams,
  SimulateSettlePremiumFromParams,
  SimulateSettleSequenceParams,
  SimulateSFPMParams,
  SimulateSwapExactInParams,
  SimulateSwapExactOutParams,
  SimulateWithdrawParams,
  SimulateWithTokenFlowParams,
  SimulateWithTokenFlowResult,
  SwapFundedMintQuote,
  SwapFundedMintQuoteParams,
  SwapFundedMintResult,
  SwapSimulation,
  TemporaryLoanRecoveryQuote,
  TemporaryLoanRecoveryQuoteParams,
  TemporaryLoanRecoveryResult,
  TemporaryLoanRecoveryUnavailableReason,
  TokenShortfallRecoveryQuote,
  TokenShortfallRecoveryQuoteParams,
  TokenShortfallRecoveryResult,
  TokenShortfallRecoveryUnavailableReason,
} from './simulations'
export {
  buildCreditWrappedDispatch,
  buildTemporaryLoanRecoveryDispatch,
  buildTokenShortfallRecoveryDispatch,
  DEFAULT_MIN_SWAP_RATIO_BPS,
  encodePoolKeyBytes,
  encodeV3PoolKeyBytes,
  getNotEnoughTokensError,
  getPremiumDustTolerance,
  getTokenShortfallAmount,
  planAssetOnlyCoveredCallOpen,
  planCoveredCallClose,
  planLockedCoveredCallOpen,
  PoolLiquidityShortfallError,
  quoteOneTokenFlow,
  quoteSwapFundedMint,
  quoteTemporaryLoanRecovery,
  quoteTokenShortfallRecovery,
  quoteTokenShortfallSwap,
  resolveCoveredCallSettlement,
  simulateBatchDispatch,
  simulateClosePosition,
  simulateClosePremiumProtection,
  simulateDeposit,
  simulateDispatch,
  simulateForceExercise,
  simulateLiquidate,
  simulateManagedSettle,
  simulateOpenPosition,
  simulateSettle,
  simulateSettlePremiumBatch,
  simulateSettlePremiumFrom,
  simulateSettleSequence,
  simulateSFPMBurn,
  simulateSFPMMint,
  simulateSwapExactIn,
  simulateSwapExactOut,
  simulateWithdraw,
  simulateWithTokenFlow,
} from './simulations'
export {
  type RequiredWithdrawal,
  assertDispatchWithdrawal,
  WithdrawalShortfallError,
} from './simulations/dispatchWithdrawal'

// ============================================================================
// Events
// ============================================================================
export type {
  CreateEventPollerParams,
  CreateEventSubscriptionParams,
  EventPoller,
  EventSubscriptionHandle,
  PoolSwap,
  PoolSwapKey,
  PoolSwapStream,
  PoolSwapTransport,
  PoolSwapWatcher,
  ReconnectConfig,
  StreamPoolSwapsParams,
  SubscribePoolSwapsParams,
  SwapPoolRef,
  SwapStreamEventSource,
  SwapStreamEventSourceFactory,
  WatchEventsParams,
  WatchPoolSwapsParams,
} from './events'
export {
  // HTTP polling alternative
  createEventPoller,
  // Resilient subscription with auto-reconnect
  createEventSubscription,
  DEFAULT_RECONNECT_CONFIG,
  fetchPoolSwaps,
  parseCollateralLog,
  // Internal utilities (for advanced use)
  parsePoolLog,
  parseStreamedKey,
  parseStreamedSwap,
  parseSwapLog,
  streamPoolSwaps,
  subscribePoolSwaps,
  // Simple WebSocket watching
  watchEvents,
  // Pool-filtered Uniswap Swap polling
  watchPoolSwaps,
} from './events'

// ============================================================================
// Formatters
// ============================================================================
export type { PoolFormatterConfig, PoolFormatters, TickLimitsResult } from './formatters'
export {
  annualizePerSecondRateWad,
  // Pool-bound formatters
  createPoolFormatters,
  formatBlockNumber,
  // Percentages
  formatBps,
  formatCompact,
  formatDatetime,
  formatDuration,
  formatDurationSeconds,
  formatFeeTier,
  formatGas,
  formatGwei,
  formatPerSecondRateWadAsAprPct,
  formatPerSecondRateWadAsApyPct,
  formatPoolIdHex,
  formatPriceRange,
  formatRateWad,
  formatRatioPercent,
  formatTick,
  formatTickRange,
  formatTimestamp,
  formatTimestampLocale,
  // Token amounts
  formatTokenAmount,
  formatTokenAmountSigned,
  formatTokenDelta,
  formatTokenFlow,
  formatTokenIdHex,
  formatTokenIdShort,
  formatTxHash,
  formatUtilization,
  // WAD
  formatWad,
  formatWadPercent,
  formatWadSigned,
  formatWei,
  getPoolDisplayId,
  getPricesAtTick,
  getTickSpacing,
  // Token list utilities
  getTokenListId,
  parseBps,
  parseTokenAmount,
  parseTokenListId,
  parseWad,
  priceToTick,
  roundToTickSpacing,
  sqrtPriceX96ToPriceDecimalScaled,
  sqrtPriceX96ToTick,
  tickLimits,
  // Tick and price
  tickToPrice,
  tickToPriceDecimalScaled,
  tickToSqrtPriceX96,
  // Display formatters
  truncateAddress,
} from './formatters'

// ============================================================================
// Strike ladder (pure, width-scaled)
// ============================================================================
export type { LadderStrike, StrikeClassification, StrikeOrientation } from './strike'
export {
  classifyStrike,
  inRangeLadderStrikes,
  ladderStrikeSequence,
  resolveLadderStrike,
  STRIKE_LADDER_TARGET_STRIKES,
} from './strike'

// ============================================================================
// Greeks (Client-side)
// ============================================================================
export type { PositionGreeksInput, PositionGreeksResult } from './greeks'
export {
  // Portfolio (multi-position) aggregates
  calculatePortfolioDelta,
  calculatePortfolioGamma,
  calculatePortfolioGreeks,
  calculatePortfolioValue,
  calculatePositionDelta,
  calculatePositionDeltaDebtOnly,
  calculatePositionDeltaWithSwap,
  calculatePositionGamma,
  calculatePositionGreeks,
  // Position-level greeks
  calculatePositionValue,
  calculatePositionValues,
  getLegDelta,
  getLegDeltaInVaultFrame,
  getLegGamma,
  // Leg-level greeks
  getLegNetValueWidth0,
  getLegValue,
  getPositionDeltaMetrics,
  // Helpers
  isCall,
  isDefinedRisk,
  preparePositionValue,
  toVaultFrameAtTick,
} from './greeks'
export { getLegLiquidityRange, getLegTokenInventory } from './greeks/legLiquidity'

// ============================================================================
// Bot Utilities
// ============================================================================
export type { DataWithMeta } from './bot'
export {
  assertCanBurn,
  assertCanForceExercise,
  assertCanLiquidate,
  assertCanMint,
  // Assertions
  assertFresh,
  assertHealthy,
  assertTradeable,
  isGasError,
  isNonceError,
  // RPC error classification
  isRetryableRpcError,
} from './bot'

// ============================================================================
// Types
// ============================================================================
export type {
  AccountCollateral,
  AccountLiquidatedEvent,
  AccountSummaryBasic,
  AccountSummaryRisk,
  BaseEvent,
  // Meta
  BlockMeta,
  ChunkData,
  ChunkKey,
  ChunkMetadata,
  // Chunk types
  ChunkSpread,
  ChunkStats,
  ClosedPosition,
  ClosePositionSimulation,
  CollateralEstimate,
  CollateralTracker,
  CurrentRates,
  DepositEvent,
  DepositSimulation,
  DispatchCall,
  DispatchSimulation,
  EventSubscription,
  ForcedExercisedEvent,
  ForceExerciseSimulation,
  LegGreeksParams,
  LegUpdate,
  LiquidateSimulation,
  LiquidationPrices,
  NetLiquidationValue,
  NetLiquidationValues,
  NonceManager,
  OpenPositionSimulation,
  OptionBurntEvent,
  OptionMintedEvent,
  OracleState,
  PanopticEvent,
  // Event types
  PanopticEventType,
  // Pool types
  Pool,
  PoolHealthStatus,
  PoolKey,
  // Pool config (V3/V4)
  PoolVersionConfig,
  // Position types
  Position,
  PositionGreeks,
  PremiumSettledEvent,
  RealizedPnL,
  ReorgDetection,
  RiskEngine,
  RiskParameters,
  // Oracle types
  SafeMode,
  SafeModeState,
  SettlePremiumFromSimulation,
  SettleSimulation,
  // Simulation types
  SimulationResult,
  SyncCheckpoint,
  SyncEvent,
  SyncOptions,
  SyncResult,
  SyncState,
  // Sync types
  SyncStatus,
  // Account types
  TokenCollateral,
  TokenFlow,
  TokenIdLeg,
  TxBroadcaster,
  TxOverrides,
  TxReceipt,
  // Transaction types
  TxResult,
  TxResultWithReceipt,
  Utilization,
  V3PoolConfig,
  V4PoolConfig,
  WithdrawEvent,
  WithdrawSimulation,
} from './types/index'

// ============================================================================
// Node-safe re-exports for bots
// ============================================================================
// The root entry ('.') eagerly re-exports wagmi/react hooks, so Node-only
// consumers (bots) importing it need wagmi installed. Re-export the handful of
// non-React symbols bots need here so they can stay on '@panoptic-eng/sdk/v2'.

export type { BetaResult } from '../../analytics/beta'
export { logReturns, realizedBeta } from '../../analytics/beta'
export type {
  IndicatorCandle,
  IndicatorPoint,
  MarketIndicator,
} from '../../analytics/market-indicators'
export {
  calculateMarketIndicator,
  calculateVarianceProfile,
  MARKET_INDICATOR_PERIODS,
  prepareIndicatorCandles,
  VARIANCE_RATIO_LAG,
} from '../../analytics/market-indicators'
export {
  collateralTrackerV2Abi,
  panopticGuardianAbi,
  panopticLiquidatorAbi,
  panopticPoolV2Abi,
  panopticQueryAbi,
  riskEngineAbi,
} from '../../generated'
export type { ChainDeployment, ProtocolDeployment } from '../../hypoVault/chainDeployments'
export {
  getChainDeployment,
  getProtocolDeployment,
  isSupportedChain,
  PROTOCOL_CHAIN_IDS,
  requireChainDeployment,
} from '../../hypoVault/chainDeployments'
export type { PositionMintProofParams } from './events/mintProof'
export {
  getPositionMintHistory,
  getPositionMintProof,
  mintedLegsEqualPosition,
  mintedShortsCoverPosition,
  mintedShortsOverlapPosition,
} from './events/mintProof'
export {
  marketPnlInQuote,
  marketRiskFromValues,
  marketScenario,
  netLiquidationValueInQuote,
} from './greeks/marketPnl'
export {
  type PositionVolatilityObservation,
  type VolatilityComparisonReason,
  calculatePositionVolatilityMetrics,
  prepareLiquidityGamma,
  preparePositionGamma,
  valuePositionAccrual,
} from './greeks/positionVolatility'
export {
  estimateCloseZapSwap,
  getClosePositionTransferEstimate,
} from './reads/closePositionTransferEstimate'
export {
  collateralCurveTicks,
  getCollateralCurve,
  getCollateralCurveInputs,
} from './reads/collateralCurve'
export {
  getCoveredCallCapitalExclusion,
  getCoveredCallOpeningCapital,
} from './reads/coveredCallCapital'
export { getCoveredCallClosingValue } from './reads/coveredCallClosingValue'
export { getCoveredCallOpeningDeposit } from './reads/coveredCallOpeningDeposit'
export {
  type CoveredCallPayment,
  type CoveredCallWithdrawal,
  getCoveredCallPayments,
  matchCoveredCallPayments,
} from './reads/coveredCallPayments'
export { getDailyFeeEstimate } from './reads/dailyFeeEstimate'
export { type HedgeLimitEstimate, getHedgeLimits } from './reads/hedgeLimits'
export { fitsAccountLegCapacity, getAccountLegCapacity } from './reads/legCapacity'
export type { FillabilityChunks, FillabilityPosition } from './reads/positionFillability'
export { getPositionsFillability, isPositionFillable } from './reads/positionFillability'
export { type PositionMintFundingParams, getPositionMintFunding } from './reads/positionMintFunding'
export {
  type PositionValueCurve,
  type PositionValueInput,
  getPositionValueCurve,
  positionValueKey,
  positionValueTicks,
  preparePositionValueCurve,
} from './reads/positionValueCurve'
export { getPositionVolatilityHistory } from './reads/positionVolatilityHistory'
export { getShortOptionFeeMultipliers } from './reads/shortOptionFeeMultipliers'
export {
  buildCoveredCallPositions,
  buildCoveredCallTokenId,
  buildEarnCoveredCallTokenId,
  buildUpfrontCoveredCallTokenId,
  computeLoanStrikeForNotional,
  COVERED_CALL_CREDIT_RATIO,
  estimateCoveredCallPremium,
  findCoveredCallTokenIds,
  getCoveredCallAdvance,
  getCoveredCallCreditNotional,
  getCoveredCallOutcome,
  getEarnCoveredCallLiquidity,
  getMaxCoveredCallSize,
  hasCoveredCallFingerprint,
  isCoveredCallTokenId,
  isEarnCoveredCallTokenId,
  isUpfrontCoveredCallTokenId,
} from './tokenId/coveredCall'
export { getEarnCoveredCallCloseSummary } from './tokenId/coveredCallCloseSummary'
export { projectCoveredCallFees } from './tokenId/coveredCallFeeProjection'
export { getCoveredCallPerformance } from './tokenId/coveredCallPerformance'
export { inferPipsFeeBaseline, projectCoveredCallPips } from './tokenId/coveredCallPipsProjection'
export {
  type SellCollateralCurve,
  allocateCoveredCallCollateral,
  estimateCoveredCallLocks,
  getEarnCollateralFunding,
  isCoveredByAccruedPremium,
} from './tokenId/coveredCallPortfolio'
export {
  type CoveredCallResizeDispatch,
  type CoveredCallResizeDispatchParams,
  type DispatchTickLimits,
  buildCoveredCallCollectDispatch,
  buildCoveredCallIncreaseDispatch,
  buildCoveredCallResizeDispatch,
  coveredCallSiblingTokenId,
} from './tokenId/coveredCallResize'
export {
  getCoveredCallDepositReturn,
  getCoveredCallEntryBenchmark,
  getCoveredCallMarkToMarket,
  getCoveredCallNotional,
  getCoveredCallPositionProceeds,
} from './tokenId/coveredCallReturn'
export { type ResizeCoveredCallParams, resizeCoveredCall } from './writes/coveredCallResize'
