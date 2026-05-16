/// <reference types="vite/client" />

// This gives full EIP-1193 typing (request, on, etc.) + your wallet flags
declare global {
  interface Window {
    ethereum?: {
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
  }
}

export {}
