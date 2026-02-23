import type { ComponentChildren } from "preact"
import { Link } from "wouter-preact"
import ThemeToggle from "../theme-toggle"
import { useOnlineStatus } from "../providers/network-status-provider"
import { useViem } from "../providers/viem-provider"
import { EthLogo } from "../svg-icons"
import { formatEther, formatUnits, parseAbi } from "viem"
import { useEffect, useState, useRef } from "preact/hooks"
import { useWallet } from "../providers/viem-wallet-provider"

function Logo() {
  return (
    <Link to="/">
      <h3 className="nav-link m-0 p-0">InfoDEX</h3>
    </Link>
  )
}

function Listings() {
  return (
    <Link to="/listings" className="nav-link hover:text-accent">
      <h6>Listings</h6>
    </Link>
  )
}

function Publish() {
  return (
    <Link to="/publish" className="nav-link hover:text-accent">
      <h6>Publish</h6>
    </Link>
  )
}

function AccountBtn() {
  return (
    <Link to="/account">
      <button className="btn btn-sm btn-primary btn-square border-2">
        <svg
          className="h-7 w-8 stroke-current stroke-2"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle cx="12" cy="7.25" r="5.73" />
          <path d="M1.5,23.48l.37-2.05A10.3,10.3,0,0,1,12,13h0a10.3,10.3,0,0,1,10.13,8.45l.37,2.05" />
        </svg>
      </button>
    </Link>
  )
}

export function ConnectWallet() {
  const { address, connect, disconnect, isConnecting } = useWallet()
  const modalRef = useRef<HTMLDialogElement>(null)

  const openModal = () => modalRef.current?.showModal()
  const closeModal = () => modalRef.current?.close()

  return (
    <>
      <button
        onClick={openModal}
        className="btn btn-sm btn-primary"
      >
        <h6>
          {address
            ? `${address.slice(0, 6)}...${address.slice(-5)}`
            : "Connect Wallet"}
        </h6>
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

          <h3 className="text-center mt-4">
            {address ? "Wallet Connected" : "Connect your wallet"}
          </h3>

          {address ? (
            /* Already connected view */
            <div className="text-center space-y-6 py-4">
              <div className="bg-base-200 p-4 rounded-lg">
                <p className="font-mono break-all">{address}</p>
              </div>
              <button
                onClick={() => {
                  disconnect()
                  closeModal()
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
                installed={!!window.ethereum}
                onClick={connect}
                connecting={isConnecting}
              />
            </div>
          )}
        </div>

        {/* Click outside to close */}
        <form
          method="dialog"
          id="close-backdrop-btn"
          className="modal-backdrop"
        >
          <button>close</button>
        </form>
      </dialog>
    </>
  )
}

function WalletOption({
  name,
  icon,
  installed,
  onClick,
  connecting,
}: {
  name: string
  icon: string
  installed: boolean
  onClick: () => void
  connecting: boolean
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
          <small className="text-success">
            Installed - click to connect
          </small>
        ) : (
          <small className="text-base-content/60">
            Not installed
          </small>
        )}
      </div>
      {connecting && (
        <span className="loading loading-spinner loading-md" />
      )}
    </button>
  )
}

const CHAINLINK_ETH_USD_FEED =
  "0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165"

const abi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
])

function TopHeader() {
  const online = useOnlineStatus()
  const viem = useViem()

  const [prices, setPrices] = useState<[string, string]>([
    "----.--",
    "-.---",
  ])

  useEffect(() => {
    const pollingIntSec = 30

    async function getPrices(): Promise<[string, string]> {
      // Read the latest price data
      const [roundData, decimals, gasPrice] = await Promise.all([
        viem.withCache({ ttlSeconds: pollingIntSec }).readContract({
          address: CHAINLINK_ETH_USD_FEED,
          abi: abi,
          functionName: "latestRoundData",
        }),
        viem.withCache({ ttlSeconds: pollingIntSec }).readContract({
          address: CHAINLINK_ETH_USD_FEED,
          abi: abi,
          functionName: "decimals",
        }),
        viem.withCache({ ttlSeconds: pollingIntSec }).getGasPrice(),
      ])

      // Extract the price (answer) from the returned array/object
      const priceUnformatted = roundData[1]

      let ethPriceInUSD = formatUnits(priceUnformatted, decimals)
      ethPriceInUSD = Number(ethPriceInUSD).toFixed(2)

      let gasPriceInEth = formatEther(gasPrice, "gwei")
      gasPriceInEth = Number(gasPriceInEth).toFixed(3)

      return [ethPriceInUSD, gasPriceInEth]
    }

    async function fetchPrices() {
      try {
        const [ethPriceInUSD, gasPriceInEth] = await getPrices()
        setPrices([ethPriceInUSD, gasPriceInEth])
      } catch (err) {
        console.error(
          "Couldn't fetch eth price, getPrices failed: ",
          err
        )
      }
    }

    // Fetch initially
    fetchPrices()

    const interval = setInterval(
      fetchPrices,
      pollingIntSec * 1000 + 100 // Convert to millis
    )

    return () => clearInterval(interval)
  }, [])

  return (
    <div className="bg-base-100 border-b border-base-300 shadow-sm">
      {/* Stats and theme */}
      <div className="max-w-7xl mx-auto px-6 py-2 flex items-center justify-between lg:grid lg:grid-cols-2">
        {/* START */}
        <div className="flex items-center justify-self-start">
          <div className="flex flex-row space-x-8">
            {/* Network status */}
            <div className="pt-0.75 text-xs uppercase pr-2.5">
              {online ? (
                <div className="text-success animate-pulse">
                  Live
                </div>
              ) : (
                <div className="text-error animate-pulse">
                  Offline
                </div>
              )}
            </div>

            {/* ETH price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="flex flex-row justify-center items-center">
                <small className="text-secondary">Chain:</small>
              </div>
              <small className="font-mono">Arbitrum One</small>
            </div>

            {/* ETH price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="flex flex-row justify-center items-center">
                <small className="text-secondary">ETH Price:</small>
              </div>
              <small className="font-mono">${prices[0]}</small>
            </div>

            {/* Gas price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="flex flex-row justify-center items-center">
                <EthLogo />
                <small className="text-secondary">Gas:</small>
              </div>
              <small className="font-mono">{prices[1]} Gwei</small>
            </div>
          </div>
        </div>

        {/* END */}
        <div className="flex items-center justify-self-end">
          <ThemeToggle />
        </div>
      </div>
    </div>
  )
}

function SearchBar() {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/") {
        const el = inputRef.current
        if (!el || el.offsetParent === null) return

        const target = e.target as HTMLElement

        // 1. Always block Textareas and ContentEditable (Rich Text Editors)
        if (
          target.tagName === "TEXTAREA" ||
          target.isContentEditable
        )
          return

        // 2. Only block INPUTs if they are text-entry fields.
        // We explicitly ALLOW: checkbox, radio, button, range, file, etc.
        if (target.tagName === "INPUT") {
          const t = (target as HTMLInputElement).type
          // If the input type is NOT in this list, we assume it's a text field
          // (like "text", "password", "email", "search", "number", etc.) and block the shortcut.
          const safeTypes = [
            "checkbox",
            "radio",
            "range",
            "button",
            "submit",
            "reset",
            "file",
            "color",
          ]

          // If it's NOT a safe type, it's a text input -> Don't hijack focus
          if (!safeTypes.includes(t)) return
        }

        e.preventDefault()
        el.focus()
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () =>
      document.removeEventListener("keydown", handleKeyDown)
  }, [])

  return (
    <div className="hidden lg:flex -my-2 items-center justify-self-center w-full">
      <label className="input input-bordered flex items-center gap-2 w-full">
        <svg
          className="h-[1em] opacity-50"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
        >
          <g
            strokeLinejoin="round"
            strokeLinecap="round"
            strokeWidth="2.5"
            fill="none"
            stroke="currentColor"
          >
            <circle cx="11" cy="11" r="8"></circle>
            <path d="m21 21-4.3-4.3"></path>
          </g>
        </svg>
        <input
          ref={inputRef}
          type="search"
          className="grow"
          placeholder="Search"
        />
        <kbd className="kbd kbd-sm">/</kbd>
      </label>
    </div>
  )
}

function Header() {
  return (
    <>
      {/* Price and theme switcher */}
      <TopHeader />

      {/* Sticky miscelaneous items */}
      <header className="sticky top-0 z-50 bg-base-100 border-b border-base-300 shadow-sm">
        <div className="max-w-7xl mx-auto px-6 py-2 flex items-center justify-between lg:grid lg:grid-cols-3 lg:items-center">
          {/* START */}
          <div className="flex items-center justify-self-start">
            <Logo />
            <div className="flex flex-row pl-10 space-x-8">
              <Listings />
              <Publish />
            </div>
          </div>

          {/* MIDDLE */}
          <SearchBar />

          {/* END */}
          <div className="flex items-center justify-self-end">
            <div className="flex flex-row pr-4 space-x-4 items-center">
              <AccountBtn />
            </div>
            <ConnectWallet />
          </div>
        </div>
      </header>
    </>
  )
}

function Footer() {
  return (
    <footer className="footer footer-horizontal bg-base-200 text-base-content px-6 py-10 max-w-7xl mx-auto rounded-none xl:rounded-t-xl">
      {/* Column 1 */}
      <div>
        <span className="footer-title">Services</span>
        <Link to="#" className="link-hover">
          Branding
        </Link>
        <Link to="#" className="link-hover">
          Design
        </Link>
        <Link to="#" className="link-hover">
          Marketing
        </Link>
        <Link to="#" className="link-hover">
          Advertisement
        </Link>
      </div>

      {/* Column 2 */}
      <div>
        <span className="footer-title">Company (not really)</span>
        <Link to="#" className="link-hover">
          About us
        </Link>
        <Link to="#" className="link-hover">
          Contact
        </Link>
        <Link to="#" className="link-hover">
          Jobs
        </Link>
        <Link to="#" className="link-hover">
          Press kit
        </Link>
      </div>

      {/* Column 3 */}
      <div>
        <span className="footer-title">Legal</span>
        <Link to="#" className="link-hover">
          Terms of use
        </Link>
        <Link to="#" className="link-hover">
          Privacy policy
        </Link>
        <Link to="#" className="link-hover">
          Cookie policy
        </Link>
      </div>

      {/* Social icons – right-aligned on md+ */}
      <nav className="grid-flow-row justify-self-end gap-4 md:grid-flow-col md:place-self-end-safe">
        <Link to="#">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="currentColor"
            className="h-8 w-8"
            viewBox="0 0 16 16"
          >
            <path d="M12.6.75h2.454l-5.36 6.142L16 15.25h-4.937l-3.867-5.07-4.425 5.07H.316l5.733-6.57L0 .75h5.063l3.495 4.633L12.601.75Zm-.86 13.028h1.36L4.323 2.145H2.865z" />
          </svg>
        </Link>
      </nav>
    </footer>
  )
}

export default function RootLayout({
  children,
}: {
  children: ComponentChildren
}) {
  return (
    <div className="flex flex-col min-h-screen">
      <Header />

      <main className="flex-1 w-full max-w-7xl mx-auto px-6 py-4">
        {children}
      </main>

      <Footer />
    </div>
  )
}
