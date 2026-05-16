import { FHEListingsGate } from "@/contracts";
import { useWallet } from "../providers/viem-wallet-provider";
import { useEffect, useState } from "preact/hooks";
import type { GetCapabilitiesReturnType, ReadContractReturnType } from "viem";
import { useViem } from "../providers/viem-provider";
import { useChain } from "../providers/chain-provider";
import ListingsGroup from "../listings-group";

export default function ListingsPage() {
  const { wallet, address } = useWallet();
  const client = useViem();
  const { chain } = useChain();

  const [caps, setCaps] = useState<GetCapabilitiesReturnType<number | undefined>>();
  const [listings, setListings] = useState<
    ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">
  >([[], []]);

  useEffect(() => {
    if (!wallet) return;

    async function fetchCaps() {
      const caps_ = await wallet!.getCapabilities({
        account: address as `0x${string}`,
        chainId: chain.id,
      });
      return caps_;
    }

    fetchCaps()
      .then((caps_) => setCaps(caps_))
      .catch((err) => console.error(err));
  }, [wallet, chain.id, address]);

  // Use useEffect to automatically read the contract when the component mounts or client changes
  useEffect(() => {
    async function readContract() {
      try {
        const listings_ = await client.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "getListings",
          args: [0n, 10, false],
        });
        setListings(listings_);
      } catch (err) {
        console.error("Error reading contract:", err);
      }
    }

    readContract();
  }, [client]);

  return (
    <div>
      <h3>Wallet Capabilities</h3>
      <p>{JSON.stringify(caps)}</p>

      <h3>Unsold Listings</h3>
      <p>number: {listings[0].length}</p>
      <ListingsGroup listings={listings} />
    </div>
  );
}
