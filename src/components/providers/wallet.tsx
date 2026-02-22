import { createCachedSdk, type CachedSdk } from "@/lib/sdk-cacher"
import { createContext, type ComponentChildren } from "preact"
import { useContext, useMemo } from "preact/hooks"
import { createPublicClient, http, type PublicClient } from "viem"
import { arbitrumSepolia } from "viem/chains"

// 1. Create the Context object
const ViemContext = createContext<CachedSdk<PublicClient> | null>(
  null
)

export function ViemProvider({
  children,
}: {
  children: ComponentChildren
}) {
  // 2. Initialize the client inside useMemo
  // This ensures the client is only created ONCE when the app loads,
  // rather than every time this component re-renders.
  const publicClient = useMemo(() => {
    const rawSdk = createPublicClient({
      batch: { multicall: true },
      chain: arbitrumSepolia,
      transport: http(),
    })
    return createCachedSdk(rawSdk, "viem")
  }, []) // Empty dependency array = run once

  return (
    <ViemContext.Provider value={publicClient}>
      {children}
    </ViemContext.Provider>
  )
}

export function useViem() {
  const client = useContext(ViemContext)

  // 3. Safety check: ensure the hook is used inside the Provider
  if (client === null) {
    throw new Error("useViem must be used within a ViemProvider")
  }

  return client
}
