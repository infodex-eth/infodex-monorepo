// FHE Web Worker — owns the Zama relayer SDK instance and runs all heavy
// TFHE work (the `encrypt` ZK-proof, the `userDecrypt` threshold-decrypt,
// the court-finalize `publicDecrypt`) off the main thread, so the UI never
// freezes. See
// `fhe-worker-client.ts` for the rationale (Arweave can't serve COOP/COEP,
// so we don't rely on cross-origin isolation / threads).
//
// The SDK instance is memoised per chainId inside `fhe.ts` — which, in this
// worker, is this worker's OWN module instance — so a `decrypt-prepare`
// followed by `decrypt-finish` share one instance. The EIP-712 signature
// between them happens on the main thread (the wallet lives there).

import { getFhevmInstance, runEncrypt, runPublicDecrypt } from "./fhe";
import { runDecryptFinish, runDecryptPrepare } from "./fhe-recover";

type WorkerRequest =
  | { id: number; type: "encrypt"; payload: Parameters<typeof runEncrypt>[0] }
  | { id: number; type: "decrypt-prepare"; payload: Parameters<typeof runDecryptPrepare>[0] }
  | { id: number; type: "decrypt-finish"; payload: Parameters<typeof runDecryptFinish>[0] }
  | { id: number; type: "public-decrypt"; payload: Parameters<typeof runPublicDecrypt>[0] }
  | { id: number; type: "warmup"; payload: Parameters<typeof getFhevmInstance>[0] };

addEventListener("message", (ev: MessageEvent) => {
  const { id, type, payload } = ev.data as WorkerRequest;
  (async () => {
    try {
      let result: unknown;
      switch (type) {
        case "encrypt":
          result = await runEncrypt(payload);
          break;
        case "decrypt-prepare":
          result = await runDecryptPrepare(payload);
          break;
        case "decrypt-finish":
          result = await runDecryptFinish(payload);
          break;
        case "public-decrypt":
          result = await runPublicDecrypt(payload);
          break;
        case "warmup":
          // Pre-initialise this worker's memoised FHE instance so the first
          // real `encrypt` skips the WASM compile + public-key fetch.
          await getFhevmInstance(payload);
          result = { ok: true };
          break;
        default:
          throw new Error(`unknown FHE worker request type: ${String(type)}`);
      }
      postMessage({ id, ok: true, result });
    } catch (err) {
      postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});
