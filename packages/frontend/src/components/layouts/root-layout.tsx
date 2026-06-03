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

function Logo() {
  return (
    <Link to="/" className={(active) => `nav-link ${active && "text-accent"} hover:text-accent`}>
      <h3 className="m-0 p-0">InfoDEX</h3>
    </Link>
  );
}

function Listings() {
  return (
    <Link
      to="/listings"
      className={(active) => `nav-link ${active && "text-accent"} hover:text-accent`}
    >
      <h6>Listings</h6>
    </Link>
  );
}

function Publish() {
  return (
    <Link
      to="/publish"
      className={(active) => `nav-link ${active && "text-accent"} hover:text-accent`}
    >
      <h6>Publish</h6>
    </Link>
  );
}

function AccountBtn() {
  return (
    <Link to="/account">
      <button className="btn btn-sm btn-square btn-primary">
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
  );
}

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
          <div className="flex flex-row items-center space-x-8">
            {/* Network status */}
            <div className="text-sm items-center uppercase pr-2.5">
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
              <select
                className="select select-xs text-sm text-base-content/75 leading-normal font-mono w-fit"
                value={String(chain.id)}
                onChange={(e) => {
                  const id = Number(e.currentTarget.value);
                  const next =
                    id === mainnet.id ? mainnet : id === localhost.id ? localhost : sepolia;
                  setChain(next);
                }}
              >
                <option value={mainnet.id}>Ethereum (Mainnet)</option>
                <option value={sepolia.id}>Sepolia (Testnet)</option>
                <option value={localhost.id}>Hardhat (Local)</option>
              </select>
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
  );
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
