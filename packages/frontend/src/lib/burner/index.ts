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

export {
  signRegisterBurner,
  REGISTER_BURNER_DOMAIN_NAME,
  REGISTER_BURNER_DOMAIN_VERSION,
  REGISTER_BURNER_PRIMARY_TYPE,
  REGISTER_BURNER_TYPES,
} from "./register-burner";

export {
  predictProxyAddress,
  burnerProxyInitCode,
  burnerProxySalt,
  BURNER_PROXY_CREATION_CODE,
} from "./predict-proxy-address";

export {
  encodeExecuteBatch,
  encodeFactoryDeployProxy,
  encodeFundAndRegister,
  type ProxyCall,
} from "./registry";

export {
  createBurnerBroadcaster,
  type BurnerBroadcaster,
} from "./sign-and-broadcast";

export {
  ensureBurnerStack,
  ENSURE_DEPLOY_PROXY_GAS_LIMIT,
  ENSURE_STACK_WALLET_BUFFER_WEI,
  type EnsureBurnerStackDeps,
  type EnsureBurnerStackResult,
  type EnsureStackPhase,
} from "./ensure-stack";
