# About infodex

infodex is an experimental marketplace for **encrypted digital goods**, running
on the Ethereum Sepolia testnet. Sellers publish a public description plus a
private file; buyers pay into escrow and receive the file only after a finality
window, with an on-chain court to arbitrate disputes.

## How it works

- **Publish.** Your private file is encrypted in your browser (AES-128-GCM). The
  encryption key is sealed on-chain with Fully Homomorphic Encryption (FHE) so
  only an authorized buyer can recover it. The encrypted blob and a public
  description are stored permanently on Arweave.
- **Buy.** You pay the listing price into escrow from your wallet in a single
  prompt. After the seller's finality window you decrypt and download the file.
- **Disputes.** Within the challenge window a buyer can raise a dispute. An
  on-chain court rules on it, and staked collateral backs the outcome.
- **Burner identity.** Write actions are signed by a burner key deterministically
  derived from one wallet signature, so publishing doesn't spam your wallet with
  prompts. It lives in memory only and is re-derived on demand.

## Limitations of v1

The v1 court is a small platform-controlled juror set, and to rule on a dispute a
juror is granted decryption access to the disputed content — access that is never
revoked in v1. **Don't publish anything you're unwilling to disclose to the
platform operator.** The app surfaces these limitations at the point of every buy
and dispute.

See the [Terms of Use](/notes/terms) and [Privacy Policy](/notes/privacy).
