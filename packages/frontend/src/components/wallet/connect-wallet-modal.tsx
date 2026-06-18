// Connect-wallet modal extracted out of `root-layout.tsx`.
//
// Beneath the wallet-address row this modal also renders the burner
// section via `DeriveBurnerButton`, so users who want to derive their
// burner up front can do it directly from the connect flow. The same
// button is reused on the publish page (`burner-gate.tsx`) per M2.

import { useRef } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { DeriveBurnerButton } from "./derive-burner-button";
import { FundingSplit } from "./funding-split";

export function ConnectWallet() {
  const { address, connect, disconnect, isConnecting } = useWallet();
  const modalRef = useRef<HTMLDialogElement>(null);

  const openModal = () => modalRef.current?.showModal();
  const closeModal = () => modalRef.current?.close();

  return (
    <>
      <button onClick={openModal} className="btn btn-sm btn-primary">
        <h6>{address ? `${address.slice(0, 6)}...${address.slice(-5)}` : "Connect Wallet"}</h6>
        <svg
          className="h-8 w-8 fill-current"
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
            <button className="btn btn-sm btn-square btn-outline absolute right-2 top-2">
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

              <button
                onClick={() => {
                  disconnect();
                  closeModal();
                }}
                className="btn btn-error btn-outline w-full"
              >
                <h6>Disconnect Wallet</h6>
              </button>
            </div>
          ) : (
            /* Wallet selection */
            <div className="space-y-3">
              <WalletOption
                name="MetaMask"
                icon="🦊"
                installed={!!window.ethereum?.isMetaMask}
                onClick={connect}
                connecting={isConnecting}
              />
              <WalletOption
                name="Brave Wallet"
                icon="🦁"
                installed={!!window.ethereum?.isBraveWallet}
                onClick={connect}
                connecting={isConnecting}
              />
              <WalletOption
                name="Rabby Wallet"
                icon="🐼"
                installed={!!window.ethereum?.isRabby}
                onClick={connect}
                connecting={isConnecting}
              />
              <WalletOption
                name="Other Available Wallets"
                icon="🌐"
                installed={
                  !!window.ethereum &&
                  !(
                    !!window.ethereum?.isRabby ||
                    !!window.ethereum?.isBraveWallet ||
                    !!window.ethereum?.isMetaMask
                  )
                }
                onClick={connect}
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
