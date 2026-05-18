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
  type EncryptedAesKey,
  type FheNetwork,
} from "./fhe";

export {
  userDecrypt,
  decryptResultToKey16,
  type FheSignTypedDataFn,
} from "./fhe-recover";
