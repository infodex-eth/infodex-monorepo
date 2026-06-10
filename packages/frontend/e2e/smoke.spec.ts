// M16.2 smoke spec — proves the hardest wallet-injection path (EIP-712 burner
// derivation) end-to-end before any case suite (M16.3 / M16.4) depends on it.
//
// Flow:
//   1. Pre-seeded localStorage (connectedAddress + selectedChain=sepolia) makes
//      the app auto-reconnect from the injected provider's eth_accounts.
//   2. The publish-page BurnerGate shows "Derive burner" (connected + Sepolia +
//      no cached burner).
//   3. Clicking it triggers `deriveMaster` → eth_signTypedData_v4 on the
//      injected wallet → HKDF → burner; the burner-ready strip renders.
//
// The assertion is exact: we independently sign the same EIP-712 doc with the
// publisher account and derive the burner address with the app's own pure
// functions, then assert the page renders that exact address. A passing test
// therefore proves the injected `eth_signTypedData_v4` is byte-correct, not
// merely that *some* address appeared.

import { privateKeyToAccount } from "viem/accounts";
import { test, expect } from "./fixtures";
import { E2E_CHAIN_ID, SMOKE_READY, E2E_SKIP_REASON, requirePk } from "./env";
import { ADDRESS_RE, burnerReadyStrip, deriveBurnerButton, routes } from "./selectors";
import {
  EIP712_MESSAGE,
  EIP712_PRIMARY_TYPE,
  EIP712_TYPES,
  eip712Domain,
  masterFromSignature,
} from "../src/lib/burner/master-key";
import { deriveBurner } from "../src/lib/burner/burner-signer";

test.describe("M16.2 smoke — injected wallet + EIP-712 burner derivation", () => {
  test.skip(!SMOKE_READY, E2E_SKIP_REASON);

  test("publisher auto-reconnects and derives the burner via eth_signTypedData_v4", async ({
    wallets,
  }) => {
    const { page, address, calls } = await wallets.session("publisher");

    // 1) Load /#/publish. The wallet provider auto-reconnects from the seeded
    //    localStorage, calling eth_accounts on the injected provider.
    await page.goto(routes.publish);

    const deriveBtn = deriveBurnerButton(page);
    await expect(deriveBtn).toBeVisible();
    // Auto-reconnect actually went through the injected provider.
    expect(calls["eth_accounts"] ?? 0).toBeGreaterThanOrEqual(1);

    // 2) Independently compute the burner address: sign the same EIP-712 doc
    //    directly with the publisher account, then run the app's pure HKDF +
    //    key-derivation. If the injected signTypedData is correct, the app must
    //    render this exact address.
    const account = privateKeyToAccount(requirePk("publisher"));
    const signature = await account.signTypedData({
      domain: eip712Domain(E2E_CHAIN_ID),
      types: EIP712_TYPES,
      primaryType: EIP712_PRIMARY_TYPE,
      message: EIP712_MESSAGE,
    });
    const expectedBurner = deriveBurner(masterFromSignature(signature)).address;
    expect(expectedBurner).toMatch(ADDRESS_RE);
    // The burner is distinct from the funding wallet (sanity: not echoing back
    // the connected address).
    expect(expectedBurner.toLowerCase()).not.toBe(address.toLowerCase());

    // 3) Trigger derivation — this is wallet popup #1 (eth_signTypedData_v4).
    await deriveBtn.click();

    // 4) The burner-ready strip renders the derived address. The address also
    //    appears in the header wallet area, so scope to `main` to stay
    //    single-match (Playwright strict mode rejects a 2-element locator).
    await expect(burnerReadyStrip(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("main").getByText(expectedBurner)).toBeVisible();

    // The EIP-712 popup was genuinely served by the injected wallet.
    expect(calls["eth_signTypedData_v4"] ?? 0).toBeGreaterThanOrEqual(1);
  });
});
