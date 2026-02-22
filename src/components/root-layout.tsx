import type { ComponentChildren } from "preact"
import { Link } from "wouter-preact"
import ThemeToggle from "./theme-toggle"
import { useOnlineStatus } from "./providers/network-status-provider"
import { useViem } from "./providers/wallet"
import { EthLogo } from "./svg-icons"
import { formatEther, formatUnits, parseAbi } from "viem"
import { useEffect, useState } from "preact/hooks"

function Logo() {
  return (
    <Link to="/" className="text-2xl font-[Times_new_Roman]">
      InfoDEX
    </Link>
  )
}

function Listings() {
  return (
    <Link to="/listings" className="hover:text-accent">
      Listings
    </Link>
  )
}

function Publish() {
  return (
    <Link to="/publish" className="hover:text-accent">
      Publish
    </Link>
  )
}

function Account() {
  return (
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
  )
}

function ConnectWallet() {
  return (
    <button className="btn btn-sm btn-primary text-lg font-medium">
      Connect Wallet
      <svg
        className="h-8 w-8 fill-current"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
      >
        <path d="M19 4H5a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3zm1 10.3H17a2.3 2.3 0 0 1 0-4.6h3zM20 8H17a4 4 0 0 0 0 8h3v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1zm-4 4a1 1 0 1 0 1-1 1 1 0 0 0-1 1z" />
      </svg>
    </button>
  )
}

const CHAINLINK_ETH_USD_FEED =
  "0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165"

const abi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
])

function FirstHeader() {
  const online = useOnlineStatus()
  const viem = useViem()

  const [prices, setPrices] = useState<[string, string]>([
    "----.--",
    "-.---",
  ])

  useEffect(() => {
    async function getEthPrice(): Promise<[string, string]> {
      // Read the latest price data
      const [roundData, decimals, gasPrice] = await Promise.all([
        viem.withCache({ ttlSeconds: 30 }).readContract({
          address: CHAINLINK_ETH_USD_FEED,
          abi: abi,
          functionName: "latestRoundData",
        }),
        viem.withCache({ ttlSeconds: 30 }).readContract({
          address: CHAINLINK_ETH_USD_FEED,
          abi: abi,
          functionName: "decimals",
        }),
        viem.withCache({ ttlSeconds: 30 }).getGasPrice(),
      ])

      // Extract the price (answer) from the returned array/object
      const priceUnformatted = roundData[1]

      let priceInUSD = formatUnits(priceUnformatted, decimals)
      priceInUSD = Number(priceInUSD).toFixed(2)

      let gasPriceInEth = formatEther(gasPrice, "gwei")
      gasPriceInEth = Number(gasPriceInEth).toFixed(3)

      return [priceInUSD, gasPriceInEth]
    }

    getEthPrice().then(setPrices)
  }, [])

  return (
    <div className="bg-base-100 border-b border-base-300 shadow-sm">
      {/* Stats and theme */}
      <div className="max-w-7xl mx-auto px-6 py-2 flex items-center justify-between xl:grid xl:grid-cols-2">
        {/* START */}
        <div className="flex items-center justify-self-start">
          <div className="flex flex-row space-x-8">
            {/* Network status */}
            <div className="pt-0.5 text-xs uppercase pr-3">
              {online ? (
                <div className="text-success animate-pulse">
                  Online
                </div>
              ) : (
                <div className="text-error animate-pulse">
                  Offline
                </div>
              )}
            </div>

            {/* ETH price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="text-sm flex flex-row justify-center items-center">
                <div className="text-secondary">Chain:</div>
              </div>
              <div className="text-sm font-mono">Arbitrum One</div>
            </div>

            {/* ETH price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="text-sm flex flex-row justify-center items-center">
                <div className="text-secondary">ETH Price:</div>
              </div>
              <div className="text-sm font-mono">${prices[0]}</div>
            </div>

            {/* Gas price */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="text-sm flex flex-row justify-center items-center">
                <EthLogo />
                <div className="text-secondary">Gas:</div>
              </div>
              <div className="text-sm font-mono">
                {prices[1]} Gwei
              </div>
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

function Header() {
  return (
    <>
      {/* Price and theme */}
      <FirstHeader />

      {/* Sticky miscelaneous items */}
      <header className="sticky top-0 z-50 bg-base-100 border-b border-base-300 shadow-sm">
        <div className="max-w-7xl mx-auto px-6 py-2 flex items-center justify-between xl:grid xl:grid-cols-3 xl:items-center">
          {/* START */}
          <div className="flex items-center justify-self-start">
            <Logo />
            <div className="flex flex-row pl-10 space-x-8">
              <Listings />
              <Publish />
            </div>
          </div>

          {/* MIDDLE */}
          <div className="hidden xl:flex items-center justify-self-center w-full">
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
                type="search"
                className="grow"
                placeholder="Search"
              />
              <kbd className="kbd kbd-sm">/</kbd>
            </label>
          </div>

          {/* END */}
          <div className="flex items-center justify-self-end">
            <div className="flex flex-row pr-4 space-x-4 items-center">
              <Account />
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
    <footer className="footer footer-horizontal bg-base-200 text-base-content px-6 py-10 max-w-7xl mx-auto md:rounded-t-xl">
      {/* Column 1 */}
      <div>
        <span className="footer-title">Services</span>
        <a className="link link-hover">Branding</a>
        <a className="link link-hover">Design</a>
        <a className="link link-hover">Marketing</a>
        <a className="link link-hover">Advertisement</a>
      </div>

      {/* Column 2 */}
      <div>
        <span className="footer-title">Company (not really)</span>
        <a className="link link-hover">About us</a>
        <a className="link link-hover">Contact</a>
        <a className="link link-hover">Jobs</a>
        <a className="link link-hover">Press kit</a>
      </div>

      {/* Column 3 */}
      <div>
        <span className="footer-title">Legal</span>
        <a className="link link-hover">Terms of use</a>
        <a className="link link-hover">Privacy policy</a>
        <a className="link link-hover">Cookie policy</a>
      </div>

      {/* Social icons – right-aligned on md+ */}
      <nav className="grid-flow-row justify-self-end gap-4 md:grid-flow-col md:place-self-end-safe">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          fill="currentColor"
          className="h-8 w-8 text-accent"
          viewBox="0 0 16 16"
        >
          <path d="M12.6.75h2.454l-5.36 6.142L16 15.25h-4.937l-3.867-5.07-4.425 5.07H.316l5.733-6.57L0 .75h5.063l3.495 4.633L12.601.75Zm-.86 13.028h1.36L4.323 2.145H2.865z" />
        </svg>
        <svg
          xmlns="http://www.w3.org/2000/svg"
          fill="currentColor"
          className="h-8 w-8 text-accent"
          viewBox="0 0 16 16"
        >
          <path d="M12.6.75h2.454l-5.36 6.142L16 15.25h-4.937l-3.867-5.07-4.425 5.07H.316l5.733-6.57L0 .75h5.063l3.495 4.633L12.601.75Zm-.86 13.028h1.36L4.323 2.145H2.865z" />
        </svg>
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
