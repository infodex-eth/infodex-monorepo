# FHEVM Hardhat Template

A Hardhat-based template for developing Fully Homomorphic Encryption (FHE)
enabled Solidity smart contracts using the FHEVM protocol by Zama.

## Quick Start

For detailed instructions see:
[FHEVM Hardhat Quick Start Tutorial](https://docs.zama.ai/protocol/solidity-guides/getting-started/quick-start-tutorial)

### Prerequisites

- **Node.js**: Version 20 or higher
- **npm or yarn/pnpm**: Package manager

### Installation

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Set up environment variables**

   ```bash
   npx hardhat vars set MNEMONIC

   # Set your Infura API key for network access
   npx hardhat vars set INFURA_API_KEY

   # Optional: Set Etherscan API key for contract verification
   npx hardhat vars set ETHERSCAN_API_KEY
   ```

3. **Compile and test**

   ```bash
   npm run compile
   npm run test
   ```

4. **Deploy to local network**

   ```bash
   # Start a local FHEVM-ready node
   npx hardhat node
   # Deploy to local network
   npx hardhat deploy --network localhost
   ```

5. **Deploy to Sepolia Testnet**

   ```bash
   # Deploy to Sepolia
   npx hardhat deploy --network sepolia
   # Verify contract on Etherscan
   npx hardhat verify --network sepolia <CONTRACT_ADDRESS>
   ```

6. **Test on Sepolia Testnet**

   ```bash
   # Once deployed, you can run a simple test on Sepolia.
   npx hardhat test --network sepolia
   ```

## 📁 Project Structure

```
fhevm-hardhat-template/
├── contracts/           # Smart contract source files
│   └── FHECounter.sol   # Example FHE counter contract
├── deploy/              # Deployment scripts
├── tasks/               # Hardhat custom tasks
├── test/                # Test files
├── hardhat.config.ts    # Hardhat configuration
└── package.json         # Dependencies and scripts
```

## 📜 Available Scripts

| Script             | Description              |
| ------------------ | ------------------------ |
| `npm run compile`  | Compile all contracts    |
| `npm run test`     | Run all tests            |
| `npm run coverage` | Generate coverage report |
| `npm run lint`     | Run linting checks       |
| `npm run clean`    | Clean build artifacts    |

## 📚 Documentation

- [FHEVM Documentation](https://docs.zama.ai/fhevm)
- [FHEVM Hardhat Setup Guide](https://docs.zama.ai/protocol/solidity-guides/getting-started/setup)
- [FHEVM Testing Guide](https://docs.zama.ai/protocol/solidity-guides/development-guide/hardhat/write_test)
- [FHEVM Hardhat Plugin](https://docs.zama.ai/protocol/solidity-guides/development-guide/hardhat)

## 📄 License

This project is licensed under the BSD-3-Clause-Clear License. See the
[LICENSE](LICENSE) file for details.

## 🆘 Support

- **GitHub Issues**:
  [Report bugs or request features](https://github.com/zama-ai/fhevm/issues)
- **Documentation**: [FHEVM Docs](https://docs.zama.ai)
- **Community**: [Zama Discord](https://discord.gg/zama)

---

**Built with ❤️ by the Zama team**

## Notes

The ListingsGate contract should manage listings with a doubly linked list `L`
starting with a sentinel node. Each node in `L` only stores an index into array
of listings and pointers to prev and next nodes.

This allows for O(1) insert and remove. Every time a listing is purchased it
should be removed from `L`.

Maybe it makes sense to manage another list `L2` just like `L` but for purchased
listings.

Listing should be uploaded to Arweave as a folder containing 2 files -
publicListing.md and encryptedListing.bin - manifest's index points to
publicListing.md and it'll be the listing page. Also, tags will include a short
title, short description and all the fields that a Listing instance in the
contract has and maybe some other for quick querying (like for listings having
specific tags, title or price range).

UX NOTE: When listing card is hovered a preview of a listing page should appear.

Listing structure in contract should hold a hash of the publicListing.md,
another hash of the encryptedListing.bin and another hash of all the Arweave
tags the upload has to ensure the integrity of the data from the initial upload.

So the request from client to fetch a listing makes 2 round trips:

`Client -> Contract -> Client -> Arweave -> Client`

All requests are cached on the client and each fetch is checked against the
client store, since the database is immutable (except the `sold` flag, so fetch
it periodically from a view function).

When the Arweave returns the tags and the publicListing.md, check that all the
values of the listing that came from the contract and the values in Arweave's
tags are the same. After that check the hashes stored in the contract against
hashed tags from Arweave and the publicListing.md. If any of the checks fail,
show warning screen saying that the data has been tempered with (integrity is
compromised).

### on finality in Arbitrum

How to decide based on your specific app

The level of security you choose should strictly depend on the value of the
secret key:

Low Value (e.g., unlocking a $10 digital comic, a basic API key, a game item):
Wait time: Instant (0 seconds). Why: Accept the Sequencer soft confirmation. The
risk of the Sequencer crashing at that exact second is microscopic, and if it
happens, you only lose $10. It is not worth ruining your application's UX.

Medium Value (e.g., a $500 software license, a whitelist spot): Wait time: 1 to
3 minutes ("safe" block). Why: This ensures the transaction is safely on
Ethereum L1. Users will tolerate a 2-minute "Processing Payment..." loading
screen for a moderately valuable purchase.

High Value (e.g., a key to unlock a $50,000 Bitcoin wallet, a highly sensitive
corporate database password): Wait time: 15 to 22 minutes ("finalized" block).
Why: You must eliminate all trust assumptions. The user must wait. For
high-stakes security, UX takes a back seat to absolute mathematical certainty.

### TODOs in approximate order (mark complete when implemented and tested)

- [ ] Move fee collection from publisher from listing upload to purchase. 1% fee
      upto $10.
- [ ] Implement escrow payment holding for challenge period.
- [ ] Implement listing withdrawal via publisher buying their listing.
- [ ] Define and implement trustworthiness score for publishers.
- [ ] Implement staking for trustworthiness score. Stake 105% of listing price
      for %100 score.
- [ ] Add events for cheap searching using indexer like The Graph.

### Work + test LLM-aided cycle

- Achieve a TODO or a set of related TODOs.
- Run `cat2 [file1,...]` and paste output into LLM with text: "Above I pasted
  updated files from my hardhat project. I updated solidity files and need you
  to revisit the testing code and make sure that the existing tests are adapted
  to and work with the new solidity logic. Also, make sure to cover any new edge
  cases and workflows that are not yet covered by the old tests. At the same
  time scrutinize the code for any security issues, bugs, and inefficiencies
  that might have been introduced in the new code. Remember that a test suite
  only catches what it explicitly tests for. So think extra hard about how to
  include the "negative tests" (exploit simulations) that break the program as
  that is exactly what I need, not more of the existing tests that pass - they
  don't give me additional useful information."
- LLM updates tests and generates new ones, you run tests and fix bugs.
- Go to first step.
