import type { ComponentChildren } from "preact";
import { Link } from "wouter-preact";
import ThemeToggle from "../theme-toggle";
import { useOnlineStatus } from "../providers/network-status-provider";
import { useViem } from "../providers/viem-provider";
import { useChain } from "../providers/chain-provider";
import { mainnet, sepolia, localhost } from "viem/chains";
import { EthLogo } from "../svg-icons";
import { formatEther, formatUnits, parseAbi } from "viem";
import { useEffect, useState } from "preact/hooks";
import SearchBar from "../search-bar";
import { featuresFor } from "@/lib/chain-config";
import { ConnectWallet } from "../wallet/connect-wallet-modal";
import { PendingUploadsBanner } from "../publish/pending-uploads-banner";
import { GITHUB_URL, X_URL } from "@/lib/social-links";

function Logo() {
  return (
    <Link to="/" className={(active) => `nav-link ${active && "text-info"} hover:text-info`}>
      <h3 className="m-0 p-0">infodex</h3>
    </Link>
  );
}

function Listings() {
  return (
    <Link
      to="/listings"
      className={(active) => `nav-link ${active && "text-info"} hover:text-info`}
    >
      <h6 class="text-base lg:text-lg">Listings</h6>
    </Link>
  );
}

function Publish() {
  return (
    <Link to="/publish" className={(active) => `nav-link ${active && "text-info"} hover:text-info`}>
      <h6 class="text-base lg:text-lg">Publish</h6>
    </Link>
  );
}

function AccountBtn() {
  return (
    // flex kills the line box inside the anchor — otherwise the button sits
    // high on the text baseline and misaligns with its flex-row siblings
    <Link to="/account" className="flex">
      <button className="btn btn-xs lg:btn-sm btn-square btn-primary">
        <svg
          className="h-5 w-6 lg:h-7 lg:w-8 stroke-current stroke-2"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle cx="12" cy="7.25" r="5.73" />
          <path d="M1.5,23.48l.37-2.05A10.3,10.3,0,0,1,12,13h0a10.3,10.3,0,0,1,10.13,8.45l.37,2.05" />
        </svg>
      </button>
    </Link>
  );
}

// Short labels for the closed chain selector; the popup shows the full option text.
const CHAIN_SHORT_NAMES: Record<number, string> = {
  [mainnet.id]: "Mainnet",
  [sepolia.id]: "Sepolia",
  [localhost.id]: "Hardhat",
};

const abi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);

function TopHeader() {
  const online = useOnlineStatus();
  const viem = useViem();
  const { chain, setChain } = useChain();

  const [prices, setPrices] = useState<[string, string]>(["----.--", "-.---"]);

  useEffect(() => {
    const pollingIntSec = 30;

    // Clear prices when chain changes to indicate fetching
    setPrices(["----.--", "-.---"]);

    const { ethUsdFeedAddress } = featuresFor(chain.id);

    async function getPrices(): Promise<[string, string]> {
      // Gas price always works (eth_gasPrice is universal).
      const gasPricePromise = viem.withCache({ ttlSeconds: pollingIntSec }).getGasPrice();

      let ethPriceInUSD = "N/A";
      if (ethUsdFeedAddress) {
        const [roundData, decimals] = await Promise.all([
          viem.withCache({ ttlSeconds: pollingIntSec }).readContract({
            address: ethUsdFeedAddress,
            abi: abi,
            functionName: "latestRoundData",
          }),
          viem.withCache({ ttlSeconds: pollingIntSec }).readContract({
            address: ethUsdFeedAddress,
            abi: abi,
            functionName: "decimals",
          }),
        ]);

        const priceUnformatted = roundData[1];
        ethPriceInUSD = Number(formatUnits(priceUnformatted, decimals)).toFixed(2);
      }

      const gasPrice = await gasPricePromise;
      const gasPriceInGwei = Number(formatEther(gasPrice, "gwei")).toFixed(3);

      return [ethPriceInUSD, gasPriceInGwei];
    }

    async function fetchPrices() {
      try {
        const [ethPriceInUSD, gasPriceInEth] = await getPrices();
        setPrices([ethPriceInUSD, gasPriceInEth]);
      } catch (err) {
        console.error("Couldn't fetch prices, getPrices failed: ", err);
      }
    }

    // Fetch initially
    fetchPrices();

    const interval = setInterval(
      fetchPrices,
      pollingIntSec * 1000 + 100 // Convert to millis
    );

    return () => clearInterval(interval);
  }, [chain, viem]);

  const showEthPrice = featuresFor(chain.id).ethUsdFeedAddress !== null;

  return (
    <div className="h-13 bg-base-100 border-b border-base-content/10 shadow-sm">
      {/* Stats and theme */}
      <div className="max-w-7xl h-full mx-auto px-6 py-2 flex items-center justify-between lg:grid lg:grid-cols-2">
        {/* START */}
        <div className="flex items-center justify-self-start">
          <div className="flex flex-row items-center space-x-4 lg:space-x-8">
            {/* Network status */}
            <div className="hidden lg:flex text-sm items-center uppercase pr-2.5">
              {online ? (
                <div className="text-success animate-pulse">Live</div>
              ) : (
                <div className="text-error animate-pulse">Offline</div>
              )}
            </div>

            {/* Chain */}
            <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
              <div className="flex flex-row justify-center items-center">
                <small className="text-secondary">Chain:</small>
              </div>
              {/* The visible span shows the short chain name; the invisible native
                  select stretched over it provides the popup with the full labels.
                  (Native selects can't show different text closed vs. open, and
                  engines don't reliably clip/ellipsize their closed-state text.) */}
              <label className="select select-xs text-sm text-base-content/75 leading-normal font-mono w-fit relative">
                <span aria-hidden="true">{CHAIN_SHORT_NAMES[chain.id] ?? chain.name}</span>
                <select
                  className="absolute inset-0 m-0 w-full h-full opacity-0 cursor-pointer"
                  aria-label="Chain"
                  value={String(chain.id)}
                  onChange={(e) => {
                    const id = Number(e.currentTarget.value);
                    const next =
                      id === mainnet.id ? mainnet : id === localhost.id ? localhost : sepolia;
                    setChain(next);
                  }}
                >
                  <option value={mainnet.id} disabled>
                    Ethereum (Mainnet) — coming soon
                  </option>
                  <option value={sepolia.id}>Sepolia (Testnet)</option>
                  <option value={localhost.id}>Hardhat (Local)</option>
                </select>
              </label>
            </div>

            {/* ETH price (hidden on chains without a Chainlink feed) */}
            {showEthPrice && (
              <div className="flex-1 h-full flex flex-row space-x-1 justify-center items-center text-nowrap">
                <div className="flex flex-row justify-center items-center">
                  <small className="text-secondary">ETH Price:</small>
                </div>
                <small className="font-mono">${prices[0]}</small>
              </div>
            )}

            {/* Gas price */}
            <div className="hidden flex-1 h-full lg:flex flex-row space-x-1 justify-center items-center text-nowrap">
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
  );
}

function Header() {
  return (
    <>
      {/* Price and theme switcher */}
      <TopHeader />

      {/* Sticky miscelaneous items */}
      <header className="sticky h-15 top-0 z-50 bg-base-100 border-b border-base-content/10 shadow-xs">
        <div className="max-w-7xl h-full mx-auto px-6 py-2 flex items-center justify-between lg:grid lg:grid-cols-3">
          {/* START */}
          <div className="flex flex-row items-center justify-self-start">
            <Logo />
            <div className="flex flex-row items-center mt-1 lg:mt-0 pl-7 lg:pl-10 space-x-5 lg:space-x-8">
              <Listings />
              <Publish />
            </div>
          </div>

          {/* MIDDLE */}
          <SearchBar />

          {/* END */}
          <div className="flex gap-4 items-center justify-self-end">
            <AccountBtn />
            <ConnectWallet />
          </div>
        </div>
      </header>
    </>
  );
}

function Footer() {
  return (
    <footer className="footer footer-horizontal bg-base-200 text-base-content px-6 py-10 max-w-7xl mx-auto rounded-none xl:rounded-t-xl">
      {/* Marketplace */}
      <div>
        <span className="footer-title">Marketplace</span>
        <Link to="/listings" className="link-hover">
          Listings
        </Link>
        <Link to="/publish" className="link-hover">
          Publish
        </Link>
        <Link to="/account" className="link-hover">
          Your account
        </Link>
      </div>

      {/* About */}
      <div>
        <span className="footer-title">About</span>
        <Link to="/notes/about" className="link-hover">
          About infodex
        </Link>
        <Link to="/notes/terms" className="link-hover">
          Terms of use
        </Link>
        <Link to="/notes/privacy" className="link-hover">
          Privacy policy
        </Link>
      </div>

      {/* Social icons – right-aligned on md+. External links, so plain `<a>`
          with `target=_blank` + `rel=noopener noreferrer` (wouter `<Link>` is for
          in-app routes). Handles centralized in `@/lib/social-links`. */}
      <nav className="grid-flow-row justify-self-end gap-4 md:grid-flow-col md:place-self-end-safe">
        <a href={X_URL} target="_blank" rel="noopener noreferrer" aria-label="infodex on X">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="currentColor"
            className="h-8 w-8"
            viewBox="0 0 16 16"
          >
            <path d="M12.6.75h2.454l-5.36 6.142L16 15.25h-4.937l-3.867-5.07-4.425 5.07H.316l5.733-6.57L0 .75h5.063l3.495 4.633L12.601.75Zm-.86 13.028h1.36L4.323 2.145H2.865z" />
          </svg>
        </a>
        <a
          href={GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="infodex on GitHub"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="currentColor"
            className="h-8 w-8"
            viewBox="0 0 16 16"
          >
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.76-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z" />
          </svg>
        </a>
      </nav>
    </footer>
  );
}

export default function RootLayout({ children }: { children: ComponentChildren }) {
  return (
    <div className="flex flex-col min-h-screen">
      <Header />

      <main className="flex-1 w-full max-w-7xl mx-auto px-6 py-4">
        <PendingUploadsBanner />
        {children}
      </main>

      <Footer />
    </div>
  );
}
