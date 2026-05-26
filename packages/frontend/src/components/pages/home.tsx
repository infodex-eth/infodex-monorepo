import { useViem } from "@/components/providers/viem-provider";
import { useEffect, useState } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { encodeFunctionData, etherUnits, parseAbi, parseEther } from "viem";
import { useChain } from "../providers/chain-provider";
import { featuresFor } from "@/lib/chain-config";

const loggerAbi = parseAbi(["function initialize() external payable", "function sayHi() external"]);

const call1Data = encodeFunctionData({
  abi: loggerAbi,
  functionName: "initialize",
});

const call2Data = encodeFunctionData({
  abi: loggerAbi,
  functionName: "sayHi",
});

export default function HomePage() {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();

  const features = featuresFor(chain.id);
  const loggerAvailable = features.loggerAddress !== null;

  const [blockNum, setBlockNum] = useState(0n);
  const [balance, setBalance] = useState(0n);

  useEffect(() => {
    const unwatch = client.watchBlockNumber({
      onBlockNumber: (blockNumber) => setBlockNum(blockNumber),
      pollingInterval: 5_000,
    });

    return unwatch;
  }, [client]);

  useEffect(() => {
    if (address) {
      client
        .withCache({ ttlSeconds: 3 })
        .getBalance({ address })
        .then(setBalance)
        .catch(console.error);
    }
  }, [address, client]);

  async function makeBatchedCall() {
    const loggerAddress = features.loggerAddress;
    if (!wallet || !address || !loggerAddress) {
      console.error("Wallet, address or Logger contract not available on this chain");
      return;
    }

    try {
      const currentChainId = await wallet.getChainId();
      if (currentChainId !== chain.id) {
        console.log(`Switching from chain ${currentChainId} to ${chain.name}...`);
        await wallet.switchChain({ id: chain.id });
        await new Promise((r) => setTimeout(r, 200));
      }

      const capabilities = await wallet.getCapabilities({
        account: address,
        chainId: chain.id,
      });
      console.log(`Wallet capabilities on ${chain.name}:`, capabilities);

      const result = await wallet.sendCalls({
        account: address,
        chain: chain,
        calls: [
          {
            to: loggerAddress,
            value: parseEther("0.001"),
            data: call1Data,
          },
          { to: loggerAddress, value: 0n, data: call2Data },
        ],
        forceAtomic: true,
      });

      console.log("✅ Batch submitted! Batch ID:", result.id);
    } catch (err: any) {
      console.error("wallet_sendCalls failed:", err);

      if (err.code === 4001) {
        alert("User rejected the chain switch or transaction");
      } else if (err.code === 4902) {
        alert(
          `${chain.name} is not added to your wallet yet. Please add it manually or use wallet_addEthereumChain.`
        );
      } else {
        alert("Error: " + (err.details || err.message));
      }
    }
  }

  return (
    <div>
      <h3>Current block number: {blockNum.toString()}</h3>
      <h6>Address: {address}</h6>
      <p>
        Balance: {Number((balance * BigInt(1000)) / BigInt(Math.pow(10, etherUnits.wei))) / 1000}
      </p>

      {loggerAvailable ? (
        <button onClick={makeBatchedCall} className="btn btn-primary">
          <h6>Make Batched Call</h6>
        </button>
      ) : (
        <div className="alert alert-info my-4">
          <span>
            The batched-call demo Logger contract is not deployed on {chain.name}. Switch to Sepolia
            to test wallet_sendCalls.
          </span>
        </div>
      )}
    </div>
  );
}
