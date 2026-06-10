# Solidity API

## BurnerProxy

Minimal forwarding proxy deployed once per burner EOA via
        `CREATE2(deployer = burnerEOA, salt = burnerEOA, code =
        BurnerProxy(burnerEOA).creationCode)`. The deterministic address
        lets the dApp address the proxy off-chain before deployment, so
        that the wallet-funded transaction can target it.

_The proxy is the on-chain identity that calls
        `FHEListingsGate.createListing` and `JurorCourt.castVote` from a
        user's burner. Those callees resolve the underlying wallet via
        `BurnerProxy(msg.sender).burner()` → `BurnerRegistry.burnerOwner`.

        No reentrancy guard is required: the proxy holds no state beyond
        the immutable `burner` and never reads from or writes to storage
        during `executeBatch`. The only authorised caller is the burner
        EOA itself, so a malicious downstream callee cannot re-enter
        `executeBatch` directly (it would be `msg.sender == proxyAddr`,
        which fails the `NotBurner` check)._

### NotBurner

```solidity
error NotBurner()
```

Reverted when `executeBatch` is invoked by anyone other than
        the owning burner EOA.

### Call

A single sub-call within an `executeBatch` invocation.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |

```solidity
struct Call {
  address to;
  uint256 value;
  bytes data;
}
```

### burner

```solidity
address burner
```

The burner EOA that controls this proxy. Set once at
        construction; fixed for the lifetime of the proxy.

### constructor

```solidity
constructor(address _burner) public
```

Bind the proxy to its controlling burner. Typically deployed
        via CREATE2 from the burner itself with `salt = burnerEOA`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _burner | address | The burner EOA that may invoke `executeBatch`. |

### executeBatch

```solidity
function executeBatch(struct BurnerProxy.Call[] calls) external payable
```

Execute a batch of sub-calls atomically. Reverts on the first
        failing sub-call, bubbling up the inner revert data so that
        downstream custom errors / require strings remain inspectable
        by the burner EOA's wallet client.

_Only the burner may call this. Sub-calls are forwarded with
        their requested `value`, so the proxy's balance + `msg.value`
        attached to this call must cover the sum of `calls[i].value`.
        No explicit reentrancy guard: state never mutates inside the
        loop, and the `msg.sender == burner` gate keeps a reentrant
        call from a sub-call target from re-entering `executeBatch`._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| calls | struct BurnerProxy.Call[] | The ordered list of sub-calls to execute. |

### receive

```solidity
receive() external payable
```

Accept plain ETH transfers so that wallet-funded top-ups
        (subsequent-listing flow) can deposit value directly to the
        proxy when desired. The dApp typically funds the burner EOA
        instead, but accepting ETH here keeps the proxy a viable
        destination for refunds from delisted listings / top-ups.

