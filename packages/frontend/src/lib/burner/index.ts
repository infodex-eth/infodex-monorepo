// Barrel for `src/lib/burner/`. Keeps import sites tidy and gives M2+
// a single place to discover the public surface of the burner module.

export {
  deriveMaster,
  masterFromSignature,
  getCachedMaster,
  clearMasterCache,
  eip712Domain,
  EIP712_TYPES,
  EIP712_PRIMARY_TYPE,
  EIP712_MESSAGE,
  MASTER_HKDF_SALT,
  MASTER_HKDF_INFO,
  MASTER_LENGTH,
  type SignTypedDataFn,
} from "./master-key";

export {
  deriveBurner,
  deriveBurnerPrivateKey,
  signEip191,
  BURNER_HKDF_INFO,
  BURNER_KEY_LENGTH,
  type Burner,
  type BurnerEthereumSigner,
} from "./burner-signer";

export {
  useBurner,
  getCachedBurner,
  clearBurnerCaches,
  type UseBurner,
} from "./use-burner";
