// Shared Playwright fixtures for the e2e suite (M16.2).
//
// `wallets.session(role)` lazily mints an isolated browser context whose
// `window.ethereum` is backed by that role's injected viem account, with
// `localStorage` pre-seeded for auto-reconnect. Contexts are cached per role
// (so a spec can re-fetch the same role's page) and torn down at test end.
//
// `sepoliaPublic` is a viem public client on the same RPC for on-chain
// assertions and raw reads. Each `RoleSession` also exposes a `walletClient`
// for raw on-chain writes that bypass the UI (M16.4 juror automation,
// seller-only `withdrawFromEscrow`, etc.).

import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import { createPublicClient, http, type PublicClient, type WalletClient } from "viem";
import { sepolia } from "viem/chains";
import { E2E_RPC_URL, SELECTED_CHAIN, requirePk, type Role } from "./env";
import { createInjectedWallet, INJECT_PROVIDER_FN } from "./injected-wallet";

export interface RoleSession {
  role: Role;
  page: Page;
  context: BrowserContext;
  address: `0x${string}`;
  /** Local-account wallet client for raw on-chain writes (UI-bypassing). */
  walletClient: WalletClient;
  /** Per-method EIP-1193 call tally served to this role's page. */
  calls: Readonly<Record<string, number>>;
}

export interface Wallets {
  /** Create (or return the cached) context+page for `role`. */
  session(role: Role): Promise<RoleSession>;
}

interface E2EFixtures {
  wallets: Wallets;
  sepoliaPublic: PublicClient;
}

/** Name of the Node binding the page-side provider forwards requests to. */
const RPC_BINDING = "__e2eWalletRpc";

export const test = base.extend<E2EFixtures>({
  sepoliaPublic: async ({}, use) => {
    const client = createPublicClient({ chain: sepolia, transport: http(E2E_RPC_URL) });
    await use(client as unknown as PublicClient);
  },

  wallets: async ({ browser }, use) => {
    const sessions = new Map<Role, RoleSession>();

    async function session(role: Role): Promise<RoleSession> {
      const cached = sessions.get(role);
      if (cached) return cached;

      const wallet = createInjectedWallet(requirePk(role));
      const context = await browser.newContext();
      // Node-side EIP-1193 handler, reachable from the page as
      // `window.__e2eWalletRpc(method, params)`. Registered before the init
      // script so the binding exists when the provider shim first calls it.
      await context.exposeFunction(RPC_BINDING, (method: string, params: unknown[]) =>
        wallet.request(method, params),
      );
      await context.addInitScript(INJECT_PROVIDER_FN, {
        address: wallet.address,
        selectedChain: SELECTED_CHAIN,
        rpcBinding: RPC_BINDING,
      });

      const page = await context.newPage();
      const sess: RoleSession = {
        role,
        page,
        context,
        address: wallet.address,
        walletClient: wallet.walletClient,
        calls: wallet.calls,
      };
      sessions.set(role, sess);
      return sess;
    }

    await use({ session });

    for (const sess of sessions.values()) {
      await sess.context.close();
    }
  },
});

export { expect };
