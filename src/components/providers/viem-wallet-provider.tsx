import { createContext, type ComponentChildren } from "preact"
import {
  useContext,
  useState,
  useEffect,
  useMemo,
} from "preact/hooks"
import {
  createWalletClient,
  custom,
  type WalletClient,
  type Address,
} from "viem"
import { arbitrumSepolia } from "viem/chains"

const WalletContext = createContext<{
  initializing: boolean
  address: Address | null
  walletClient: WalletClient | null
  isConnected: boolean
  isConnecting: boolean
  connect: () => Promise<void>
  disconnect: () => void
} | null>(null)

export function WalletProvider({
  children,
}: {
  children: ComponentChildren
}) {
  const [initializing, setInitializing] = useState(true)
  const [walletClient, setWalletClient] =
    useState<WalletClient | null>(null)
  const [address, setAddress] = useState<Address | null>(null)
  const [isConnecting, setIsConnecting] = useState(false)

  // Auto-reconnect on page reload
  // Runs only once when the app loads, uses localStorage + injected provider
  useEffect(() => {
    const savedAddress = localStorage.getItem("connectedAddress")
    if (!savedAddress || !window.ethereum) return

    const client = createWalletClient({
      chain: arbitrumSepolia,
      transport: custom(window.ethereum),
    })

    client
      .getAddresses()
      .then(([addr]) => {
        if (addr.toLowerCase() === savedAddress.toLowerCase()) {
          setWalletClient(client)
          setAddress(addr)
        } else {
          localStorage.removeItem("connectedAddress")
        }
      })
      .catch(() => {
        localStorage.removeItem("connectedAddress")
      })
      .finally(() => setInitializing(false))
  }, [])

  const connect = async () => {
    if (!window.ethereum) {
      alert(
        "No injected wallet found. Please install MetaMask, Brave Wallet, or Rabby."
      )
      return
    }

    setIsConnecting(true)
    try {
      await window.ethereum.request({
        method: "eth_requestAccounts",
      })

      const client = createWalletClient({
        chain: arbitrumSepolia,
        transport: custom(window.ethereum),
      })

      const [userAddress] = await client.getAddresses()

      setWalletClient(client)
      setAddress(userAddress)
      localStorage.setItem("connectedAddress", userAddress)
    } catch (err: any) {
      if (err.code !== 4001)
        console.error("Connection rejected:", err) // 4001 = user cancelled
    } finally {
      setIsConnecting(false)
    }
  }

  const disconnect = () => {
    setWalletClient(null)
    setAddress(null)
    localStorage.removeItem("connectedAddress")
  }

  // Prevent unnecessary re-renders
  const value = useMemo(
    () => ({
      initializing,
      address,
      walletClient,
      isConnected: !!address,
      isConnecting,
      connect,
      disconnect,
    }),
    [address, walletClient, isConnecting]
  )

  return (
    <WalletContext.Provider value={value}>
      {children}
    </WalletContext.Provider>
  )
}

export function useWallet() {
  const context = useContext(WalletContext)
  if (context === null)
    throw new Error("useWallet must be used within WalletProvider")
  return context
}
