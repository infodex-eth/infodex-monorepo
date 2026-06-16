import { createContext, type ComponentChildren } from "preact";
import { useContext, useState } from "preact/hooks";
import { mainnet, sepolia, localhost, type Chain } from "viem/chains";

type ChainContextType = {
  chain: Chain;
  setChain: (chain: Chain) => void;
};

const ChainContext = createContext<ChainContextType | null>(null);

export function ChainProvider({ children }: { children: ComponentChildren }) {
  const [chain, setChainState] = useState<Chain>(() => {
    const saved = localStorage.getItem("selectedChain");
    if (saved === "mainnet") return mainnet;
    if (saved === "sepolia") return sepolia;
    if (saved === "localhost") return localhost; // preserve an explicit local-dev selection
    return sepolia; // Default to Sepolia (the supported remote/testnet target)
  });

  const setChain = (newChain: Chain) => {
    setChainState(newChain);
    let chainString = "localhost";
    if (newChain.id === mainnet.id) chainString = "mainnet";
    if (newChain.id === sepolia.id) chainString = "sepolia";

    localStorage.setItem("selectedChain", chainString);
  };

  return <ChainContext.Provider value={{ chain, setChain }}>{children}</ChainContext.Provider>;
}

export function useChain() {
  const context = useContext(ChainContext);
  if (!context) throw new Error("useChain must be used within ChainProvider");
  return context;
}

