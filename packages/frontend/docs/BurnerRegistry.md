# Solidity API

## BurnerRegistry

Maps a publisher-controlled burner EOA to the original wallet that
        authorised it. Used by `FHEListingsGate.createListing` and
        `JurorCourt.castVote` to resolve the wallet identity behind a
        burner-signed transaction, in particular to scope FHE ACL grants
        to that wallet for cross-device recovery.

_Registration requires an EIP-712 signature from the burner over the
        claiming wallet's address. This forecloses the front-run vector
        where an attacker observes the victim's `fundAndRegister(B)` in the
        mempool and submits their own with higher gas: without the burner's
        private key the attacker cannot produce a valid signature binding
        `B` to their wallet.

        The mapping is mutable through `revokeBurner` (callable by the
        current owner wallet only), enabling recovery if a burner key
        leaks. After revocation, the slot can be reclaimed by re-running
        `fundAndRegister` with a fresh signature. Cross-wallet
        re-registration is structurally impossible without the burner's
        private key, so an honest user can always reclaim a burner they
        previously revoked.

        The contract is deliberately minimal — no admin, no upgrades — so
        that the `wallet` derived from a burner is a function of immutable
        on-chain state plus the burner's own signing capability._

### AlreadyRegistered

```solidity
error AlreadyRegistered()
```

Reverted when `fundAndRegister` is called for a burner that is
        currently registered. Re-registration is only permitted after
        `revokeBurner` clears the slot.

### FundForwardFailed

```solidity
error FundForwardFailed()
```

Reverted when forwarding `msg.value` to the burner EOA fails.
        A burner is expected to be a freshly derived EOA with no code,
        so this should only fire if the burner address happens to host
        a contract that rejects ETH (e.g. via a reverting `receive`).

### InvalidBurnerSignature

```solidity
error InvalidBurnerSignature()
```

Reverted when the EIP-712 signature does not recover to
        `burnerEOA`. The signature must be produced by the burner
        itself over the claiming wallet's address.

### NotBurnerOwner

```solidity
error NotBurnerOwner()
```

Reverted when `revokeBurner` is called by anyone other than the
        wallet that currently owns the burner registration.

### REGISTER_BURNER_TYPEHASH

```solidity
bytes32 REGISTER_BURNER_TYPEHASH
```

EIP-712 typehash for the `RegisterBurner` payload. The burner
        signs this to authorise a specific wallet to claim it.

### burnerOwner

```solidity
mapping(address => address) burnerOwner
```

burnerEOA → wallet that registered it. `address(0)` for an
        unregistered (or revoked) burner. Public so callers (including
        the gate contracts) can resolve the wallet via the
        auto-generated getter.

### BurnerRegistered

```solidity
event BurnerRegistered(address burner, address wallet)
```

Emitted on a successful registration of a burner. Re-emits on
        each post-revoke re-registration so indexers see the latest
        owner.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burner | address | The burner EOA being registered. |
| wallet | address | The wallet that authorised the burner. |

### BurnerRevoked

```solidity
event BurnerRevoked(address burner, address wallet)
```

Emitted on a successful revocation of a burner registration.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burner | address | The burner EOA whose ownership slot is cleared. |
| wallet | address | The wallet that previously owned the burner (the caller). |

### constructor

```solidity
constructor() public
```

### domainSeparator

```solidity
function domainSeparator() external view returns (bytes32)
```

Domain separator exposed so off-chain signers can verify their
        construction matches the on-chain expectation.

### hashRegisterBurner

```solidity
function hashRegisterBurner(address wallet) public view returns (bytes32 digest)
```

Compute the EIP-712 digest the burner must sign to authorise
        `wallet` as its owner. Off-chain code can call this view to
        double-check digest construction.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| wallet | address | The wallet that will own the burner after registration. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| digest | bytes32 | The EIP-712 digest to sign. |

### fundAndRegister

```solidity
function fundAndRegister(address burnerEOA, bytes sig) external payable
```

Register `burnerEOA` as owned by `msg.sender` and forward any
        attached ETH to the burner. The burner must have signed an
        EIP-712 `RegisterBurner({wallet: msg.sender})` payload.

_Storage is updated before the value forward (checks-effects-
        interactions). Reverts:
          - `InvalidBurnerSignature` if `sig` does not recover to
            `burnerEOA` (or recovers to `address(0)`).
          - `AlreadyRegistered` if the burner is currently registered.
          - `FundForwardFailed` if the forward call fails._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burnerEOA | address | The burner address being registered. |
| sig | bytes | EIP-712 signature by `burnerEOA` over                   `RegisterBurner({wallet: msg.sender})`. |

### revokeBurner

```solidity
function revokeBurner(address burnerEOA) external
```

Clear the burner → wallet mapping. Only the wallet that
        currently owns the burner may revoke. After revocation the
        burner can be re-registered (same wallet only, unless a new
        signature from the burner authorises a different wallet —
        which requires the burner's private key).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burnerEOA | address | The burner EOA to revoke. |

