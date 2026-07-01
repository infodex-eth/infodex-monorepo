# Privacy Policy

infodex is a **static, client-side app**. There is no infodex backend that
collects your data — but the systems it talks to are public and permanent. Read
this before you publish.

## What is public and permanent

- **The blockchain.** Every listing, purchase, stake, dispute, vote, and rating
  is an on-chain transaction tied to your wallet address. It is public forever.
- **Arweave.** A listing's public description is stored as plaintext on Arweave.
  The private file is encrypted, but the encrypted blob is public and permanent.
- **Your wallet address** links all of the above together.

## Private content is not private from the platform

The private file is AES-encrypted and its key is FHE-encrypted on-chain, so it is
confidential **from other buyers**. It is **not** confidential from the platform:
to resolve a dispute, a juror (the platform in v1) is granted decryption access to
the content, and that access is never revoked. **Do not publish anything you are
unwilling to disclose to the platform operator.**

## Third parties

The app reads from public Ethereum RPC endpoints, Chainlink price feeds, Zama's
hosted FHE relayer, and the Turbo / Arweave gateways. Each sees your IP address
and the requests your browser makes, under its own policy. We do not control them.

## What stays on your device

Your burner key lives in memory only and is re-derived from a wallet signature.
Draft notes and pending uploads are kept in your browser's IndexedDB — local to
your device, never transmitted to us.

_This is a testnet disclaimer, not a production privacy notice._
