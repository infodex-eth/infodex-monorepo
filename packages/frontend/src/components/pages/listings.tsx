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
  const [trustValuesBps, setTrustValuesBps] = useState<ReadonlyMap<bigint, number>>(new Map());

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
        // TODO (post-v1): under-staked surface — read sentinel 3 via
        // `getListings(3n, 10, false)` and surface a UI toggle.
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

  // Batch `getTrustValue(idx)` per listing through viem's multicall
  // (publicClient has `batch.multicall = true`). One round-trip per page
  // load; results dropped into a Map keyed by listingIdx.
  useEffect(() => {
    const idxs = listings[1];
    if (idxs.length === 0) {
      setTrustValuesBps(new Map());
      return;
    }
    async function readTrustValues() {
      try {
        const results = await client.multicall({
          contracts: idxs.map((idx) => ({
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "getTrustValue" as const,
            args: [idx],
          })),
        });
        const map = new Map<bigint, number>();
        results.forEach((r, i) => {
          if (r.status === "success") map.set(idxs[i], Number(r.result as bigint));
        });
        setTrustValuesBps(map);
      } catch (err) {
        console.error("Error reading trust values:", err);
      }
    }
    readTrustValues();
  }, [client, listings]);

  return (
    <div>
      <h3>Wallet Capabilities</h3>
      <p>{JSON.stringify(caps)}</p>

      <h3>Unsold Listings</h3>
      <p>number: {listings[0].length}</p>
      <ListingsGroup listings={listings} trustValuesBps={trustValuesBps} />
    </div>
  );
}
