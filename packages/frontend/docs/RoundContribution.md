# Solidity API

## RoundContribution

Per-round appeal contributions. `ownTopUpWei` flows with the
        appellant's stake (refunds with their side); `contingentTo-
        OpponentWei` sits in the opposing side and refunds to the
        appellant only if they are the final loser (game-theory.md
        §"Appeals" contingent-contribution rule).

```solidity
struct RoundContribution {
  address appellant;
  uint128 ownTopUpWei;
  uint128 contingentToOpponentWei;
}
```

