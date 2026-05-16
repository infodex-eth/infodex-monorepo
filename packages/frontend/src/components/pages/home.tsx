import { useViem } from "@/components/providers/viem-provider";
import { useEffect, useState } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { encodeFunctionData, etherUnits, parseAbi, parseEther } from "viem";
import { useTurbo } from "../providers/turbo-provider";
import { useChain } from "../providers/chain-provider";
import type { TargetedEvent } from "preact";
import { ETHToTokenAmount } from "@ardrive/turbo-sdk/web";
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
  const turbo = useTurbo();
  const { chain } = useChain();

  const features = featuresFor(chain.id);
  const turboAvailable = turbo !== null && features.turboEnabled;
  const loggerAvailable = features.loggerAddress !== null;

  const [blockNum, setBlockNum] = useState(0n);
  const [balance, setBalance] = useState(0n);
  const [turboPriceMB, setTurboPriceMB] = useState("-");
  const [turboBalance, setTurboBalance] = useState("-");
  const [uploadText, setUploadText] = useState("");
  const [turboTopUpAmount, setTurboTopUpAmount] = useState("");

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

  useEffect(() => {
    async function getTurboPriceMb() {
      if (!turbo) return "-";
      try {
        const [{ winc }] = await turbo.getUploadCosts({ bytes: [1000000] });
        return winc;
      } catch (err) {
        console.error("Failed to fetch upload cost", err);
        return "-";
      }
    }

    async function getTurboBalance() {
      if (!turbo) return "-";
      try {
        const bal = await turbo.getBalance();
        return bal.winc;
      } catch (err) {
        console.error("Failed to fetch balance", err);
        return "-";
      }
    }

    if (!turboAvailable) {
      setTurboPriceMB("-");
      setTurboBalance("-");
      return;
    }

    getTurboPriceMb().then(setTurboPriceMB);
    getTurboBalance().then(setTurboBalance);
  }, [turbo, turboAvailable]);

  async function uploadToTurbo() {
    if (!turbo) {
      console.error("Turbo not ready");
      return;
    }

    try {
      // Determine upload price (using TextEncoder is a safer browser-native alternative to Buffer)
      const uploadSizeBytes = new TextEncoder().encode(uploadText).length;
      const [{ winc }] = await turbo.getUploadCosts({ bytes: [uploadSizeBytes] });

      console.log(`Cost to upload ${uploadSizeBytes} bytes: ${winc} Winston Credits`);

      if (parseInt(winc) > 0) {
        console.log(
          "On-Demand (JIT) funding is skipped because Sepolia only supports manual top-up..."
        );
      }

      // 💡 USE `upload()` directly with the text string and explicitly provide tags
      const uploadResult = await turbo.upload({
        data: uploadText,
        dataItemOpts: {
          tags: [
            { name: "Content-Type", value: "text/markdown" },
            { name: "File-Name", value: "upload.md" },
          ],
        },
      });

      console.log("Upload result:", uploadResult);

      // You can also dynamically generate the link to click right from the console!
      console.log(`View your file instantly at: https://turbo-gateway.com/${uploadResult.id}`);
    } catch (err) {
      console.error("Upload failed", err);
    }
  }

  async function makeBatchedCall() {
    const loggerAddress = features.loggerAddress;
    if (!wallet || !address || !loggerAddress) {
      console.error("Wallet, address or Logger contract not available on this chain");
      return;
    }

    try {
      // 1. Switch to the currently selected chain if needed
      const currentChainId = await wallet.getChainId();
      if (currentChainId !== chain.id) {
        console.log(`Switching from chain ${currentChainId} to ${chain.name}...`);
        await wallet.switchChain({ id: chain.id });
        await new Promise((r) => setTimeout(r, 200));
      }

      // 2. Check capabilities on the correct chain
      const capabilities = await wallet.getCapabilities({
        account: address,
        chainId: chain.id,
      });
      console.log(`Wallet capabilities on ${chain.name}:`, capabilities);

      // 3. Send the atomic batch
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

  function handleTextUpdate(e: TargetedEvent<HTMLTextAreaElement, InputEvent>) {
    setUploadText(e.currentTarget.value);
  }

  function updateTopUpAmount(e: TargetedEvent<HTMLInputElement, InputEvent>) {
    const val = e.currentTarget.value;
    if (!/^\d*\.?\d*$/.test(val)) return;
    setTurboTopUpAmount(val);
  }

  async function handleTopUp() {
    if (!turbo) {
      console.error("Turbo must be connected to top up balance.");
      return;
    }

    const finalAmount = Number(turboTopUpAmount);

    if (finalAmount > 0) {
      try {
        const tokenAmount = ETHToTokenAmount(finalAmount);
        // Note: Sepolia currently supports only manual top-up, JIT funding is disabled.
        const receipt = await turbo.topUpWithTokens({ tokenAmount });
        console.log("Funded successfully:", receipt);

        // Refresh balance
        const bal = await turbo.getBalance();
        setTurboBalance(bal.winc);
      } catch (err) {
        console.error("Failed to top up:", err);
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

      {turboAvailable ? (
        <>
          <p>Turbo balance (Winston Credits): {turboBalance}</p>
          <button
            className="btn btn-warning mb-2"
            onClick={async () => {
              if (!turbo) return;
              try {
                // REPLACE THIS STRING WITH YOUR NEW TRANSACTION HASH FROM METAMASK
                const txId = "0x0d021b634efd44d6939cb869ee84bba13311de03c71025d1e667b4922be6ff9d";

                console.log(`Submitting dropped transaction: ${txId}...`);
                const result = await turbo.submitFundTransaction({ txId });

                console.log("Recovered funds successfully! Backend receipt:", result);

                // Refresh your Turbo balance
                const bal = await turbo.getBalance();
                setTurboBalance(bal.winc);
              } catch (err) {
                console.error("Failed to recover funds:", err);
              }
            }}
          >
            Recover Dropped Top-Up
          </button>
          <p>Turbo price per MB (Winston Credits): {turboPriceMB}</p>

          <fieldset className="fieldset">
            <legend className="fieldset-legend">Upload to Turbo</legend>
            <textarea
              className="textarea h-24"
              placeholder="Write some MarkDown"
              value={uploadText}
              onInput={handleTextUpdate}
            ></textarea>

            <button onClick={uploadToTurbo} className="btn btn-primary">
              <h6>Upload Text to Turbo</h6>
            </button>
          </fieldset>
        </>
      ) : (
        <div className="alert alert-info my-4">
          <span>
            To use Turbo (Arweave bundler) on {chain.name}, connect a wallet and switch to Sepolia
            or Mainnet (localhost not supported).
          </span>
        </div>
      )}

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

      {turboAvailable && (
        <>
          <div className="divider">Top up Turbo balance</div>

          <fieldset className="fieldset">
            <legend className="fieldset-legend">Amount to send (ETH)</legend>
            <input
              type="text"
              className="input validator"
              value={turboTopUpAmount}
              onInput={updateTopUpAmount}
              placeholder="0.00"
            />
            <button
              onClick={handleTopUp}
              className="btn btn-primary"
              disabled={!turboTopUpAmount || Number(turboTopUpAmount) === 0}
            >
              <h6>Send</h6>
            </button>
          </fieldset>
        </>
      )}
    </div>
  );
}
