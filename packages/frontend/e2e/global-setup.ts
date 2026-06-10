// Pre-run wallet hygiene (M16.3-Live).
//
// The app's pay-from-wallet funding tx tops the burner up by a fixed,
// gas-price-scaled buffer on EVERY publish, ignoring the burner's existing
// balance — so residue accumulates on the burner while the wallet drains.
// Across a full suite (~14 publishes) the wallet dips below the next funding
// amount and every later publish dies at the wallet popup with "total cost
// exceeds the balance of the account" (live-run-discovered). Sweeping the
// residue back before the run makes repeated runs self-sustaining.
//
// The burner key is re-derived exactly as the app does it: deterministic
// EIP-712 signature → HKDF master → HKDF burner key (the same pure modules
// the smoke spec imports for its byte-correctness assertion).

import { createPublicClient, createWalletClient, formatEther, http, parseEther, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { E2E_RPC_URL, SMOKE_READY, pkFor } from "./env";
import {
  EIP712_MESSAGE,
  EIP712_PRIMARY_TYPE,
  EIP712_TYPES,
  eip712Domain,
  masterFromSignature,
} from "../src/lib/burner/master-key";
import { deriveBurner } from "../src/lib/burner/burner-signer";

/** Keep this much on the burner (gas headroom for its next batch). */
const BURNER_KEEP_WEI = parseEther("0.01");
/** Don't bother sweeping less than this above the keep amount (dust). */
const SWEEP_MIN_WEI = parseEther("0.02");

export default async function globalSetup(): Promise<void> {
  if (!SMOKE_READY) return; // no keys / not opted in → nothing to sweep
  const pk = pkFor("publisher");
  if (!pk) return;

  const wallet = privateKeyToAccount(pk);
  const signature = await wallet.signTypedData({
    domain: eip712Domain(sepolia.id),
    types: EIP712_TYPES,
    primaryType: EIP712_PRIMARY_TYPE,
    message: EIP712_MESSAGE,
  });
  const burner = privateKeyToAccount(deriveBurner(masterFromSignature(signature)).privateKeyHex);

  const pc = createPublicClient({ chain: sepolia, transport: http(E2E_RPC_URL) });
  const balance = await pc.getBalance({ address: burner.address });
  if (balance < BURNER_KEEP_WEI + SWEEP_MIN_WEI) return;

  const wc = createWalletClient({ account: burner, chain: sepolia, transport: http(E2E_RPC_URL) });
  const hash = await wc.sendTransaction({ to: wallet.address, value: balance - BURNER_KEEP_WEI });
  await pc.waitForTransactionReceipt({ hash });
  const walletBal = await pc.getBalance({ address: wallet.address });
  console.log(
    `[e2e global-setup] swept ${formatEther(balance - BURNER_KEEP_WEI)} ETH burner→publisher ` +
      `(wallet now ${formatEther(walletBal)} ETH)`,
  );
}
