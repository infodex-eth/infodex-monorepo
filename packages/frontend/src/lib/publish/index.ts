// Barrel for `src/lib/publish/`. Single import point for the publish-flow
// modules consumed by the M11 orchestrator.

export {
  generateKey,
  generateIv,
  encryptPrivate,
  decryptPrivate,
  AES_KEY_BYTES,
  AES_IV_BYTES,
  AES_TAG_BITS,
  AES_TAG_BYTES,
} from "./aes";

export {
  encryptAesKey,
  getFhevmInstance,
  keyToBigInt,
  warmFheInstance,
  type EncryptedAesKey,
  type FheNetwork,
} from "./fhe";

export {
  userDecrypt,
  decryptResultToKey16,
  type FheSignTypedDataFn,
} from "./fhe-recover";

export {
  recoverPrivateFile,
  type RecoverPrivateFileArgs,
  type RecoverPrivatePhase,
} from "./recover-content";

export {
  prependFileHeader,
  stripFileHeader,
  sniffContentType,
  type RecoveredFile,
} from "./file-metadata";

export {
  rebuildRecoveryBundle,
  stageRecoveryUpload,
  formNumCopiesFromChain,
  RecoveryManifestMismatchError,
  type RebuildRecoveryBundleArgs,
  type StageRecoveryUploadArgs,
} from "./recover-listing";

export {
  getCost,
  getBalance,
  getTurboPaymentWallet,
  buildTopUpTx,
  submitFundTransaction,
  uploadDataItem,
  uploadPublicFileFree,
  warmTurboSdk,
  wincToWei,
  FREE_UPLOAD_MAX_BYTES,
  TURBO_DESTINATION_MEMO_PREFIX,
} from "./turbo";

export {
  buildMetaEvidence,
  metaEvidenceToBytes,
  buildEvidence,
  evidenceToBytes,
  parseEvidence,
  META_EVIDENCE_FILENAME,
  PRIVATE_ENC_FILENAME,
  PUBLIC_MD_FILENAME,
  ERC1497_INFODEX_QUESTION,
  ERC1497_INFODEX_RULING_TITLES,
  ERC1497_INFODEX_RULING_DESCRIPTIONS,
  type MetaEvidence,
  type InfodexMetaEvidenceFields,
  type BuildMetaEvidenceArgs,
  type Evidence,
  type BuildEvidenceArgs,
} from "./erc1497";

export {
  buildSignedBundle,
  signSingleDataItem,
  MANIFEST_FILENAME,
  ARWEAVE_MANIFEST_CONTENT_TYPE,
  ARWEAVE_MANIFEST_VERSION,
  type SignedDataItem,
  type SignedBundle,
  type ArweavePathManifest,
  type BuildSignedBundleArgs,
} from "./arweave-bundle";

export {
  put as putPendingUpload,
  getById as getPendingUploadById,
  getByWalletChain as getPendingUploadsByWalletChain,
  deletePending as deletePendingUpload,
  markStatus as markPendingUploadStatus,
  update as updatePendingUpload,
  type PendingUpload,
  type PendingUploadStatus,
  type SignedDataItemRefs,
} from "./pending-uploads";

export {
  runUploads,
  resumeUpload,
  PUBLISHED_LISTINGS_LINK_PHRASE,
  type RunUploadsDeps,
  type ResumeUploadDeps,
  type UploadPhase,
  type UploadResult,
  type WhichUpload,
} from "./upload";

export {
  BASE_COURT_COST_WEI,
  SUGGESTED_STAKE_HEADROOM_PERCENT,
  stakeThresholdWei,
  suggestedStakeWei,
  weiPerCentFrom,
} from "./stake";

export {
  commitListing,
  makeRegistryStateReader,
  runPreflight,
  BURNER_DEPLOY_PROXY_GAS_LIMIT,
  BURNER_EXECUTE_BATCH_GAS_LIMIT,
  BURNER_TOPUP_GAS_LIMIT,
  DEFAULT_COMMIT_GAS_BUFFER_WEI,
  type CommitListingDeps,
  type CommitListingInput,
  type CommitListingOutput,
  type CommitPhase,
  type FundingPlan,
  type PublishFormInputs,
  type PreflightDeps,
  type PreflightOutput,
  type PreflightCreateListingArgs,
  type PreflightTopUp,
  type RegistryStateReader,
} from "./use-publish-flow";
