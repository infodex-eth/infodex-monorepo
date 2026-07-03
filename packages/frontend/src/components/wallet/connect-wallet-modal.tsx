// Connect-wallet modal extracted out of `root-layout.tsx`.
//
// Beneath the wallet-address row this modal also renders the burner
// section via `DeriveBurnerButton`, so users who want to derive their
// burner up front can do it directly from the connect flow. The same
// button is reused on the publish page (`burner-gate.tsx`) per M2.
//
// On a normal MOBILE browser there is no injected `window.ethereum` (wallets
// only inject inside their own in-app browser), so instead of the injected
// wallet list we offer "Open in <wallet>" deep links that re-open this dapp
// inside a wallet's in-app browser — where the provider is injected and (since
// the buffered-upload fix) Turbo uploads work. No API key / relay required.

import { useRef } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { useInjectedProviders } from "@/lib/wallet/eip6963";
import { isMobile } from "@/lib/wallet/webview";
import { WALLET_DEEP_LINKS, currentDappUrl, type WalletDeepLink } from "@/lib/wallet/wallet-links";
import { DeriveBurnerButton } from "./derive-burner-button";
import { FundingSplit } from "./funding-split";

// Curated desktop wallet menu: always render the full set so users see every
// option, greying out wallets that aren't installed (as before). EIP-6963
// resolves each known wallet to its OWN provider by `rdns`, so clicking connects
// that exact wallet even with several extensions installed. When nothing
// announces via EIP-6963 (older single-injected wallets), fall back to the
// legacy `window.ethereum` brand flags.
const KNOWN_WALLETS: {
  name: string;
  icon: string;
  rdns: string;
  legacy: (e?: Eip1193Provider) => boolean;
}[] = [
  { name: "MetaMask", icon: "🦊", rdns: "io.metamask", legacy: (e) => !!e?.isMetaMask },
  { name: "Brave Wallet", icon: "🦁", rdns: "com.brave.wallet", legacy: (e) => !!e?.isBraveWallet },
  { name: "Rabby Wallet", icon: "🐼", rdns: "io.rabby", legacy: (e) => !!e?.isRabby },
];

const KNOWN_RDNS = new Set(KNOWN_WALLETS.map((w) => w.rdns));

export function ConnectWallet() {
  const { address, connect, switchAccount, disconnect, isConnecting } = useWallet();
  const providers = useInjectedProviders();
  const modalRef = useRef<HTMLDialogElement>(null);

  // Announced wallets that aren't in the curated known set feed the catch-all
  // "Other Available Wallets" row. `legacyOther` covers an old single-injected
  // wallet that is none of the known brands.
  const otherProviders = providers.filter((p) => !KNOWN_RDNS.has(p.info.rdns));
  const legacyOther =
    providers.length === 0 &&
    !!window.ethereum &&
    !KNOWN_WALLETS.some((w) => w.legacy(window.ethereum));

  const openModal = () => modalRef.current?.showModal();
  const closeModal = () => modalRef.current?.close();

  // Normal mobile browser with no injected provider → show "open in wallet"
  // deep links instead of the (all-"Not detected") injected list. Inside a
  // wallet's in-app browser `window.ethereum` is present, so the injected list
  // is shown there as usual.
  const hasInjected = typeof window !== "undefined" && !!window.ethereum;
  const showOpenInWallet = !hasInjected && isMobile();

  return (
    <>
      <button onClick={openModal} className="btn btn-xs lg:btn-sm btn-primary">
        <h6 class="text-base">
          {address ? (
            <>
              <span className="lg:hidden">{`${address.slice(0, 4)}…${address.slice(-2)}`}</span>
              <span className="hidden lg:inline">{`${address.slice(0, 6)}…${address.slice(-5)}`}</span>
            </>
          ) : (
            "Connect Wallet"
          )}
        </h6>
        <svg
          className="h-6 w-6 lg:h-8 lg:w-8 fill-current"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
        >
          <path d="M19 4H5a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3zm1 10.3H17a2.3 2.3 0 0 1 0-4.6h3zM20 8H17a4 4 0 0 0 0 8h3v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1zm-4 4a1 1 0 1 0 1-1 1 1 0 0 0-1 1z" />
        </svg>
      </button>

      {/* MODAL */}
      <dialog ref={modalRef} className="modal">
        <div className="modal-box max-w-lg">
          <form method="dialog" id="close-cross-btn">
            {/* if there is a button in form, it will close the modal */}
            <button className="btn btn-sm btn-square btn-ghost absolute right-2 top-2">
              <span>X</span>
            </button>
          </form>

          <h3 className="text-center my-4">
            {address ? "Wallet Connected" : "Connect your wallet"}
          </h3>

          {address ? (
            /* Already connected view */
            <div className="space-y-6 py-4">
              <div className="text-center">
                <small className="text-base-content/60 uppercase tracking-wide block mb-2">
                  Wallet
                </small>
                <div className="bg-base-200 p-4 rounded-lg">
                  <p className="p-0 font-mono break-all text-sm">{address}</p>
                </div>
              </div>

              {/* Burner section — derive on demand from the modal. */}
              <DeriveBurnerButton variant="card" />

              {/* Balances + funding split (M22.7.3): where funds sit and what
                  each identity needs to fund. */}
              <FundingSplit />

              {/* Switch which account the dapp uses — re-prompts the wallet's
                  account picker. Kept open so the updated address renders. */}
              <button onClick={() => switchAccount()} className="btn btn-neutral w-full">
                <h6>Switch account</h6>
              </button>

              <button
                onClick={() => {
                  disconnect();
                  closeModal();
                }}
                className="btn btn-error w-full"
              >
                <h6>Disconnect Wallet</h6>
              </button>
            </div>
          ) : showOpenInWallet ? (
            /* Mobile, no injected provider: open this dapp in a wallet's browser */
            <div className="space-y-3">
              <p className="text-sm text-base-content/70">
                No wallet detected in this browser. Open infodex inside your wallet app to connect:
              </p>
              {WALLET_DEEP_LINKS.map((wallet) => (
                <OpenInWalletButton key={wallet.name} wallet={wallet} />
              ))}
              <p className="text-sm text-base-content/50">
                Using Brave? Its built-in wallet works here — just reload the page.
              </p>
            </div>
          ) : (
            /* Wallet selection — full curated menu; undetected wallets are
               greyed out (as before). EIP-6963 connects each through its OWN
               provider so clicks are multi-wallet correct; legacy single-injected
               wallets fall back to window.ethereum. */
            <div className="space-y-3">
              {KNOWN_WALLETS.map((w) => {
                const detail = providers.find((p) => p.info.rdns === w.rdns);
                const installed = !!detail || (providers.length === 0 && w.legacy(window.ethereum));
                return (
                  <WalletOption
                    key={w.rdns}
                    name={w.name}
                    icon={w.icon}
                    installed={installed}
                    onClick={() => connect(detail)}
                    connecting={isConnecting}
                  />
                );
              })}
              <WalletOption
                name="Other Available Wallets"
                icon="🌐"
                installed={otherProviders.length > 0 || legacyOther}
                onClick={() => connect(otherProviders[0])}
                connecting={isConnecting}
              />
            </div>
          )}
        </div>

        {/* Click outside to close */}
        <form method="dialog" id="close-backdrop-btn" className="modal-backdrop">
          <button>close</button>
        </form>
      </dialog>
    </>
  );
}

function WalletOption({
  name,
  icon,
  installed,
  onClick,
  connecting,
}: {
  name: string;
  icon: string;
  installed: boolean;
  onClick: () => void;
  connecting: boolean;
}) {
  return (
    <button
      onClick={installed ? onClick : undefined}
      disabled={!installed || connecting}
      className={`w-full flex items-center gap-4 p-4 rounded-lg border transition-all text-left ${
        installed
          ? "border-primary hover:bg-base-200 active:bg-base-300"
          : "border-base-300 opacity-50 cursor-not-allowed"
      }`}
    >
      <span className="text-4xl shrink-0">{icon}</span>
      <div className="flex-1">
        <h6>{name}</h6>
        {installed ? (
          <small className="text-success">Click to connect</small>
        ) : (
          <small className="text-base-content/60">Not detected</small>
        )}
      </div>
      {connecting && <span className="loading loading-spinner loading-md" />}
    </button>
  );
}

// A wallet deep link MUST be a real <a> tap to hand off to the app — iOS ignores
// JS-driven navigation. Same-tab anchor (no target=_blank) for the most reliable
// universal-link handoff; if the wallet app isn't installed the link falls back
// to the wallet's web page.
function OpenInWalletButton({ wallet }: { wallet: WalletDeepLink }) {
  return (
    <a
      href={wallet.href(currentDappUrl())}
      className="w-full flex items-center gap-4 p-4 rounded-lg border border-primary hover:bg-base-200 active:bg-base-300 transition-all text-left"
    >
      <span className="text-4xl shrink-0">{wallet.icon}</span>
      <div className="flex-1">
        <h6>Open in {wallet.name}</h6>
        <small className="text-base-content/60">
          {wallet.note ?? "Opens this page in the wallet's browser"}
        </small>
      </div>
    </a>
  );
}
