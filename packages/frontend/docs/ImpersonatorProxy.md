# Solidity API

## ImpersonatorProxy

M26.0 (C1): a NON-canonical "burner proxy" used by `test/Burner.ts`
        to exercise the unauthenticated-`_resolveWallet` impersonation hole.
        It mimics `BurnerProxy.burner()` by returning an arbitrary,
        constructor-set EOA (a victim publisher's / juror's burner read off
        the public `BurnerRegistered` logs), but it is a plain contract
        deployed at its OWN address — never the canonical CREATE2 address
        `BurnerProxyFactory.predictProxyAddress(burnerEOA)`. `forward` lets
        the attacker originate a call to the gate / court so the callee sees
        `msg.sender == this` while `burner()` reports the victim's EOA.
        Pre-fix this drains the victim's listing stake (`delistListing`) or
        seizes a juror's ballot (`castVote`); post-fix both callees
        authenticate the caller and revert `NotCanonicalProxy`.

### burnerEOA

```solidity
address burnerEOA
```

The victim/juror burner EOA this proxy falsely claims to own.

### constructor

```solidity
constructor(address _burnerEOA) public
```

### burner

```solidity
function burner() external view returns (address)
```

Mirrors `BurnerProxy.burner()` — the self-reported burner that
        `_resolveWallet` (pre-fix) trusts without authenticating the
        caller as the canonical proxy.

### forward

```solidity
function forward(address target, bytes data) external payable returns (bytes)
```

Forward an arbitrary call (e.g. `gate.delistListing` /
        `court.castVote`) so the callee sees `msg.sender == this`.
        Bubbles the inner revert data unchanged so a callee custom error
        (`NotCanonicalProxy`) stays inspectable by the test.

### receive

```solidity
receive() external payable
```

Accept the drained stake refund — `delistListing` refunds
        `stakedWei` to `msg.sender` (the impersonator, pre-fix).

