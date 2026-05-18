# Listing creation flow

The publish page (`src/components/pages/publish.tsx`) orchestrates a multi-step flow whose modules live under `src/lib/publish/` and `src/lib/burner/`. The flow is gated by `featuresFor(chainId).fheWritesEnabled` (Sepolia today, future-mainnet later) — on chains where the flag is false the whole flow is disabled with a "coming soon" placeholder.

## Inputs the user provides

- **Title** (`bytes32`, UTF-8 ≤ 32 bytes).
- **Public counterpart**: a single Markdown document edited in a two-tab Edit/Preview component. Images pasted, dropped, or inserted via button are embedded as `data:image/...;base64,...` URIs — there is no multi-file image manifest, the public counterpart is one inlined `.md`.
- **Private counterpart**: a single file of any type, encrypted client-side with AES-128-GCM. The 16-byte AES key is fresh per listing (`crypto.getRandomValues`), the 12-byte IV is fresh per listing, and the key is FHE-encrypted via Zama into an `externalEuint128` handle + proof. The IV is committed on-chain in plaintext alongside the FHE handle (IVs in GCM only need to be unique per key, not secret). The private file is mandatory.
- **Price (USD cents, uint64), copies enum, numCopies (when copies = N), release strategy, optional stake (ETH → `msg.value`)** — same semantics as the contract ABI. Example of a successful `createListing` contract write with current architecture (subject to change with this spec's implementation) is available in `src/components/pages/publish.tsx`.

## Burner gate

The publish page renders nothing useful until a burner is available for the connected `{wallet, chainId}`. If none is cached:

- The form is rendered disabled with an overlay/CTA: **"Derive a burner to publish"**.
- Clicking the CTA triggers `eth_signTypedData_v4` (wallet prompt #1).
- On success, the master and burner are computed and held in memory; the form unlocks.

The same derivation flow is reachable from the connect-wallet modal so users who want to do it up front can.

## Pre-flight (no on-chain writes yet)

1. AES-128-GCM encrypt private file with the fresh `(key, iv)` → `/private.enc` bytes (`12-byte IV ‖ ciphertext+GCM tag`).
2. Zama-FHE encrypt the AES key as `euint128` → `inputKeyCt` (bytes32 handle) + `inputProof` (bytes).
3. Build `/metaEvidence.json` — ERC-1497 conforming, referencing `./public.md` as `fileURI` and `./private.enc` under a custom `infodex` namespace. Mirrors on-chain fields for indexer + dispute use.
4. Deterministically sign 3 ANS-104 data items (`public.md`, `private.enc`, `metaEvidence.json`) using the master-derived **upload signer** (the burner key reused for ANS-104 signing).
5. Build `/manifest.json` (Arweave path manifest, index → `metaEvidence.json`) and sign as the 4th data item; this signature's hash is the `manifestId`.
6. `metaEvidenceURI = "https://arweave.net/<manifestId>"`.
7. Compute Turbo cost per data item that individually exceeds 100 KiB (free-tier threshold). Compare against the upload signer's Turbo balance. `turboDeficit = max(0, ceil(cost * 1.1) - balance)`.
8. Look up `burnerOwner[burnerEOA]` on the registry and `BurnerProxy.codeSize` at the CREATE2-predicted proxy address to determine whether this burner has been registered and whether its proxy is deployed.
9. Persist `{ dataItems, manifestId, formArgs, chainId, walletAddr, burnerAddr, proxyAddr, ivHex, status }` to IndexedDB _before_ asking for any wallet prompt.

## On-chain commit (no `wallet_sendCalls`)

The single user-visible step is **wallet prompt #2: pay from your wallet to publish**. The wallet sends ETH directly to either the registry (first listing for this burner) or the burner EOA (subsequent listings). After that confirms, the dApp signs everything else in-browser with the burner key and shows a spinner. The flow has two shapes:

**First listing for this burner** (burner not yet registered):

1. Wallet calls `registry.fundAndRegister{value: deployGas + turboDeficit + stake + gasBuffer}(burnerEOA)`. The registry:
   - Requires `burnerOwner[burnerEOA] == address(0)` (front-run protection: only the first wallet to register wins; subsequent re-registration attempts revert).
   - Sets `burnerOwner[burnerEOA] = msg.sender`.
   - Forwards `msg.value` to `burnerEOA`.
2. Burner-signed tx: deploy `BurnerProxy(burnerEOA)` via CREATE2 with `salt = burnerEOA`. Address is deterministic and identical on every device for the same burner.
3. Burner-signed tx: `proxy.executeBatch([turboTopUp, createListing])` — atomic by virtue of being one Ethereum transaction. `createListing(title, priceCentsUSD, copies, releaseStrategy, numCopies, inputKeyCt, inputProof, iv, metaEvidenceURI)` with optional stake forwarded by the proxy.

**Subsequent listings** (burner already registered, proxy already deployed):

1. Wallet sends raw ETH to `burnerEOA`, amount = `turboDeficit + stake + gasBuffer`. Pure value transfer, no contract interaction.
2. Burner-signed tx: `proxy.executeBatch([turboTopUp, createListing])`.

Deploy-then-batch is intentionally not atomic — a spinner covers the burner-signed steps. If `executeBatch` fails after deploy succeeded, retry costs only gas; the proxy stays usable. If the wallet's funding tx confirms but the burner steps fail catastrophically, residual ETH stays on the burner (recoverable on next attempt).

`createListing` resolves the FHE-ACL recipient through the registry on every call:

```solidity
address burnerEOA = BurnerProxy(msg.sender).burner();
address wallet   = burnerRegistry.burnerOwner(burnerEOA);
require(wallet != address(0), "burner not registered");

euint128 keyCt = FHE.fromExternal(inputKeyCt, inputProof);
FHE.allow(keyCt, wallet);            // recoverable by the wallet via userDecrypt
FHE.allow(keyCt, address(this));     // for sale/dispute flows
listings[id].iv = iv;                // stored in plaintext
```

Master leak after registration lets the attacker drain the burner's ETH float and submit grief listings, but **cannot** redirect FHE ACL: the wallet recipient is sealed in the registry at first publish and the contract refuses to set it elsewhere.

## Upload phase

After the burner-signed batch is mined, the user clicks **"Upload now"** and the four pre-signed data items are streamed to Turbo from IndexedDB. The order is `public.md → private.enc → metaEvidence.json → manifest.json`. On successful upload of all four, the IndexedDB entry is deleted. The publish page surfaces a **Pending uploads banner** that lists recoverable IndexedDB entries (matched against current `{wallet, chainId}`) so users can resume after a tab close or crash between commit and upload.

## Cross-device recovery from a brick

If the device dies between the on-chain batch mining and the Turbo upload completing, recovery from a fresh device requires only the wallet plus the original input files:

1. Wallet connects → user clicks "Derive burner" → same burner EOA / upload signer / Turbo credit balance.
2. Wallet authenticates to the Zama relayer (`userDecrypt`) — one wallet prompt — using the FHE ACL granted to the wallet at `createListing` time. Returns the 16-byte AES key.
3. Read `iv` from the on-chain listing.
4. User re-supplies the original `private` file and the original Markdown text for `public.md`.
5. dApp re-encrypts `private.enc` with the recovered `(key, iv)` → byte-identical to original.
6. Re-build `metaEvidence.json` and `manifest.json` deterministically from the same inputs.
7. Re-sign all four ANS-104 data items with the upload signer (deterministic ECDSA + identical content → identical data-item IDs → identical `manifestId`, matches what's already on chain).
8. Resume Turbo upload — credits are already on the burner EOA.

## Master key & burner identity

On every fresh wallet connection where the publisher needs a burner (or the user opts in via the connect-modal button):

1. Prompt `eth_signTypedData_v4` over a fixed EIP-712 message (`{ domain: { name: "InfoDEX", version: "1", chainId }, primaryType: "Burner", message: { purpose: "Derive InfoDEX burner key" } }`). The default EIP-712 chain-binding is preserved — **one master/burner per `{wallet, chainId}` pair**, cached in memory only.
2. `masterKey = HKDF-SHA-256(signature, salt="infodex-master-v1", info="master", 32 bytes)`.
3. `burnerPrivKey = HKDF(masterKey, info="burner-v1", 32 bytes)` → secp256k1 → `burnerEOA`. This single key serves two roles:
   - **Off-chain**: signs ANS-104 data items for Turbo (deterministic ECDSA via `@noble/secp256k1` + RFC 6979, so identical content → identical data-item IDs across devices).
   - **On-chain**: signs Ethereum transactions from the burner EOA (deploy `BurnerProxy`, call `proxy.executeBatch(...)`).
4. The BurnerProxy address is `CREATE2(deployer=burnerEOA, salt=burnerEOA, code=BurnerProxy(burnerEOA).creationCode)` — deterministic and predictable before deployment.

Because every component (master, burner key, upload signer, proxy address) is a deterministic function of `(wallet, chainId)`, recovery from a fresh device requires nothing beyond the wallet. Re-derivation reproduces every address and key. The AES file-encryption key is the only per-listing randomness, and it is recovered separately via the FHE ACL on chain (see "Cross-device recovery from a brick").

## Burner contracts (in `../../contracts/`)

```solidity
// BurnerRegistry.sol
contract BurnerRegistry {
    mapping(address => address) public burnerOwner;
    event BurnerRegistered(address indexed burner, address indexed wallet);

    function fundAndRegister(address burnerEOA) external payable {
        require(burnerOwner[burnerEOA] == address(0), "already registered");
        burnerOwner[burnerEOA] = msg.sender;
        emit BurnerRegistered(burnerEOA, msg.sender);
        if (msg.value > 0) {
            (bool ok, ) = burnerEOA.call{value: msg.value}("");
            require(ok, "fund forward failed");
        }
    }
}

// BurnerProxy.sol — one deployed per burner via CREATE2(salt=burnerEOA)
contract BurnerProxy {
    address public immutable burner;
    struct Call { address to; uint256 value; bytes data; }
    constructor(address _burner) { burner = _burner; }
    function executeBatch(Call[] calldata calls) external payable {
        require(msg.sender == burner, "not burner");
        for (uint i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) { assembly { revert(add(ret, 32), mload(ret)) } }
        }
    }
    receive() external payable {}
}
```

`FHEListingsGate.createListing` and `JurorCourt.castVote` (any write that grants FHE ACL on behalf of a wallet) chase `BurnerProxy(msg.sender).burner()` → `burnerRegistry.burnerOwner(burnerEOA)` to resolve the wallet. Buyer-side functions (`buy(listingId)` etc.) accept `msg.sender` directly as the wallet — no registry indirection — so buyers never need a burner.

## Zama SDK / WASM packaging

SDK: **`@zama-fhe/relayer-sdk@^0.4.1`** (browser entry `/web`). Docs: <https://docs.zama.org/protocol/relayer-sdk-guides>. Matches the SDK family pinned by `packages/contracts` (`@zama-fhe/relayer-sdk@0.4.1`) — same protocol, no handle/proof format drift between Hardhat tests and the frontend.

NOT the newer `@zama-fhe/sdk` (v3.0.0-alpha). That package is a higher-level token-API layer (ERC-7984 confidential tokens, hooks like `useConfidentialBalance` / `useConfidentialTransfer`), still in alpha, and does not expose the low-level `createEncryptedInput(contract, signer).add128(...).encrypt()` builder this flow needs to encrypt against a predicted `BurnerProxy` address (which is not the connected wallet — see "Burner contracts" above).

The relayer-sdk's JS + WASM crypto engine bundle into the npm package and therefore Vite-bundle into the static app — both ride along with the single-file-on-Arweave dApp at zero extra cost.

- The SDK is **lazy-loaded** (dynamic `import("@zama-fhe/relayer-sdk/web")`) only when the publish flow or `userDecrypt`-based recovery flow first runs; Vite code-splits it into the publish chunk so the base bundle (read-only browsing, listings) stays lean.
- `createInstance(SepoliaConfig)` is memoised at module scope; repeat publishes in the same session reuse the instance.
- The only true Zama runtime dependency is their hosted **relayer + KMS** services — used during `createInstance` to fetch public-key material (cached in IndexedDB by the SDK) and during `userDecrypt` to authorise threshold decryption. These are live HTTP services that compute per-request; they cannot be statically mirrored to Arweave. Achieving full Zama independence would require operating our own relayer node and/or participating in a KMS — out of scope for this roadmap.

## Turbo SDK constraints

- Free-tier threshold is **per data item ≤ 100 KiB**, not per bundle. The cost calculation sums only items that individually exceed the threshold.
- Top-up amount uses a **1.1× buffer** over the queried cost-minus-balance.
- Turbo credits are keyed by signer address. With per-chain burners, the user has separate Turbo balances on Mainnet vs Sepolia derived addresses; this is acceptable.
- The on-chain top-up call inside `proxy.executeBatch` has `msg.sender == proxyAddr`, so Turbo's payment receiver MUST accept an explicit credit-recipient parameter (the burner EOA) rather than implicitly crediting `msg.sender`. Verify against `@ardrive/turbo-sdk` at the start of implementation. If Turbo strictly credits `msg.sender`, the top-up moves outside `executeBatch` to a separate burner-signed tx before the publish batch — both still run behind the same spinner, with an inert ordering invariant (top-up first, then `createListing`), and the failure-recovery story is the same (Turbo credits persist on the burner).

## Module layout

```
src/lib/burner/
├── master-key.ts           # EIP-712 derive + in-memory cache, keyed by {wallet, chainId}
├── burner-signer.ts        # HKDF master → secp256k1 privKey, viem account for tx signing,
│                           # also exposed as ANS-104 EthereumSigner for Turbo
├── registry.ts             # fundAndRegister wallet-side call, burnerOwner reads
├── proxy.ts                # CREATE2 address prediction, deploy, executeBatch encoding
└── use-burner.ts           # Hook: derive on demand, expose {burner, proxy, isRegistered, ...}

src/lib/publish/
├── aes.ts                  # AES-128-GCM encrypt/decrypt via WebCrypto
├── fhe.ts                  # Lazy-load @zama-fhe/relayer-sdk/web, encrypt euint128 against predicted proxy
├── fhe-recover.ts          # userDecrypt path for recovering the AES key from FHE ACL
├── arweave-bundle.ts       # ANS-104 data-item signing, manifest + metaEvidence builders
├── turbo.ts                # Lazy-load @ardrive/turbo-sdk, cost/balance/topUp/upload
├── pending-uploads.ts      # IndexedDB CRUD for resumable uploads
├── erc1497.ts              # ERC-1497 JSON builder + types
└── use-publish-flow.ts     # Orchestrator hook: pre-flight → wallet pay → burner txs → upload

src/components/wallet/
├── connect-wallet-modal.tsx   # Extracted from root-layout.tsx, includes burner section
└── derive-burner-button.tsx   # Reused in modal + publish-page gate

src/components/publish/
├── markdown-editor.tsx
├── private-file-picker.tsx
├── status-panel.tsx
├── pending-uploads-banner.tsx
└── burner-gate.tsx            # Disabled-form overlay with "Derive burner" CTA
```

## What does NOT change

- `featuresFor(chainId)` remains the single source of truth for per-chain capability gating; burner derivation is itself gated by `fheWritesEnabled` (no point deriving on a chain that can't FHE-encrypt).
- `src/contracts.ts` continues to mirror the last Hardhat deploy regardless of target chain; the registry + proxy ABIs are exported the same way.
- The chain selector in the header stays the user's primary chain-switching surface; the publish page reads `useChain()` and gates itself.
- ERC-1497 conformance, ANS-104 deterministic signing, the four-data-item upload order, and the pending-uploads banner all behave as before.
