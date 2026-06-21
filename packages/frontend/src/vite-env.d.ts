/// <reference types="vite/client" />

// Injected-wallet typings: a minimal EIP-1193 provider shape plus the EIP-6963
// multi-wallet discovery events.
//
// EIP-6963 lets each installed wallet announce itself with a stable `rdns` and
// its OWN provider object, instead of every extension fighting over the single
// `window.ethereum` global. The connect flow uses these to let the user pick a
// specific wallet (see `src/lib/wallet/eip6963.ts`).
declare global {
  interface Eip1193Provider {
    isMetaMask?: boolean
    isBraveWallet?: boolean
    isRabby?: boolean
    request: (args: {
      method: string
      params?: any[]
    }) => Promise<any>
    on?: (
      event: string,
      handler: (...args: any[]) => void
    ) => void
    removeListener?: (
      event: string,
      handler: (...args: any[]) => void
    ) => void
  }

  // EIP-6963 — https://eips.ethereum.org/EIPS/eip-6963
  interface EIP6963ProviderInfo {
    uuid: string
    name: string
    icon: string // RFC-2397 data: URI
    rdns: string
  }

  interface EIP6963ProviderDetail {
    info: EIP6963ProviderInfo
    provider: Eip1193Provider
  }

  interface EIP6963AnnounceProviderEvent
    extends CustomEvent<EIP6963ProviderDetail> {
    type: "eip6963:announceProvider"
  }

  interface Window {
    ethereum?: Eip1193Provider
  }

  interface WindowEventMap {
    "eip6963:announceProvider": EIP6963AnnounceProviderEvent
  }
}

export {}
