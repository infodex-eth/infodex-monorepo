import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { ContractTransactionResponse, HDNodeWallet, Signer, Wallet } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { BurnerProxy, BurnerProxyFactory, BurnerRegistry, JurorCourt } from "../../types";

/// Task-importable court-automation lib (JuryWiring deliverable 2).
///
/// These are the M16.0 court helpers lifted out of `test/helpers.ts` so that
/// Hardhat tasks (`task:court-onboard`, `task:arbitrate`) can drive the same
/// burner-proxied vote → permissionless finalize flow on a real network:
///
///   - Every function takes a `CourtCtx` (`{ ethers, fhevm }` off the HRE)
///     instead of importing the `hardhat` singletons. `hardhat.config.ts`
///     imports `tasks/*` at startup, so a static import chain from a task
///     into the `hardhat` module would break task registration.
///   - Signer params accept raw `ethers.Wallet`s (`BurnerSigner` union) — on
///     Sepolia the AI voters are not Hardhat-managed signers.
///   - No `time.increase`: there is no chain time-control on a real network.
///     `ruleViaCourt` takes an injectable `waitPastVoteDeadline` instead; the
///     test wrappers in `test/helpers.ts` bind it to the Hardhat time helper,
///     while tasks wait wall-clock.
///
/// `test/helpers.ts` re-exports thin wrappers binding the Hardhat singletons,
/// so the (large) number of test call sites is unchanged.

/// The slice of the HRE these helpers need. Tasks pass `hre` directly; the
/// test wrappers construct `{ ethers, fhevm }` from the `hardhat` singletons.
export type CourtCtx = Pick<HardhatRuntimeEnvironment, "ethers" | "fhevm">;

/// Burner-style signer. Either a Hardhat-managed signer or an ephemeral /
/// env-derived `ethers.Wallet` — all expose `address`, `signTypedData`, and
/// the `Signer` surface contract calls need.
export type BurnerSigner = HardhatEthersSigner | Wallet | HDNodeWallet;

/// Top `address` up from `funder` so it can carry a call attaching
/// `valueWei` with `gasBudget` gas: nodes reject a tx upfront unless the
/// sender holds `value + gasLimit × maxFeePerGas` (the FHE-heavy
/// `executeBatch` calls estimate well past 1M gas, so a flat buffer is never
/// right). The trigger threshold is exact (1.0×) while the refill targets
/// 1.5× — an asymmetry that matters inside the ~30s vote window: a
/// margin-on-the-threshold design re-tops dust on every fee-estimate uptick,
/// and each such tx costs a block of the window (live-discovered: two dust
/// top-ups pushed all three round-0 votes past `VotingEnded`).
export async function ensureBalanceForCall(
  ctx: CourtCtx,
  funder: Signer,
  address: string,
  valueWei: bigint,
  gasBudget: bigint,
  label: string,
): Promise<void> {
  const feeData = await ctx.ethers.provider.getFeeData();
  const maxFee = feeData.maxFeePerGas ?? ctx.ethers.parseUnits("30", "gwei");
  const threshold = valueWei + gasBudget * maxFee;
  const balance = await ctx.ethers.provider.getBalance(address);
  if (balance >= threshold) return;
  const target = valueWei + (gasBudget * maxFee * 15n) / 10n;
  console.log(
    `   topping up ${label} ${ctx.ethers.formatEther(target - balance)} ETH ` +
      `(value ${ctx.ethers.formatEther(valueWei)} + ${gasBudget} gas headroom)`,
  );
  const tx = await funder.sendTransaction({ to: address, value: target - balance });
  await tx.wait();
}

/// Build a `RegisterBurner({wallet})` EIP-712 signature with `burner` as the
/// signer. The domain mirrors the on-chain `EIP712("infodex-BurnerRegistry",
/// "1")` constructor, with `verifyingContract = registry`.
export async function signRegisterBurner(
  ctx: CourtCtx,
  burner: BurnerSigner,
  registry: BurnerRegistry,
  wallet: string,
): Promise<string> {
  const network = await ctx.ethers.provider.getNetwork();
  const registryAddr = await registry.getAddress();
  const domain = {
    name: "infodex-BurnerRegistry",
    version: "1",
    chainId: network.chainId,
    verifyingContract: registryAddr,
  };
  const types = {
    RegisterBurner: [{ name: "wallet", type: "address" }],
  };
  const value = { wallet };
  return burner.signTypedData(domain, types, value);
}

/// Register `burner` under `wallet` in the registry (using the burner's
/// EIP-712 sig over the wallet) and CREATE2-deploy `wallet`'s `BurnerProxy`
/// through the factory. Returns the proxy bound to the burner signer so the
/// caller can `executeBatch` straight away. The proxy is funded with whatever
/// `value` is passed (0 by default). On a real network the registration value
/// also forwards to the burner EOA, which then pays the `deployProxy` gas.
export async function setupBurnerProxy(
  ctx: CourtCtx,
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  wallet: BurnerSigner,
  burner: BurnerSigner,
  opts?: { fundWei?: bigint },
): Promise<{ proxy: BurnerProxy; proxyAddr: string }> {
  const sig = await signRegisterBurner(ctx, burner, registry, wallet.address);
  const registerTx = await registry
    .connect(wallet)
    .fundAndRegister(burner.address, sig, { value: opts?.fundWei ?? 0n });
  await registerTx.wait();
  const deployTx = await factory.connect(burner).deployProxy(burner.address);
  await deployTx.wait();
  const proxyAddr = await factory.predictProxyAddress(burner.address);
  const proxy = (await ctx.ethers.getContractAt("BurnerProxy", proxyAddr, burner)) as BurnerProxy;
  return { proxy, proxyAddr };
}

/// A single v1 juror wired to a burner proxy, so encrypted `castVote` calls
/// route through `JurorCourt._resolveWallet()` to the juror wallet.
export type JurorProxy = {
  proxy: BurnerProxy;
  proxyAddr: string;
  burner: BurnerSigner;
  /// The resolved juror wallet (admin / ai1 / ai2 address) — the canonical
  /// key into `ballotOf` and the order `finalize` rebuilds handles in.
  wallet: string;
};

/// The fixed v1 fast-lane voter set `{admin, ai1, ai2}`, each behind a proxy.
export type CourtVoters = {
  admin: JurorProxy;
  ai1: JurorProxy;
  ai2: JurorProxy;
};

/// Wire the AI voter slots on the court and stand up burner proxies for all
/// three v1 jurors. `admin` must be the court's deployer/admin (its resolved
/// wallet is `admin.address`). Returns the bundle consumed by `ruleViaCourt`.
/// Only valid on a freshly deployed court (`setAIVoters` is one-shot) — the
/// onboarding task assembles `CourtVoters` from already-wired pieces instead.
export async function setupCourtVoters(
  ctx: CourtCtx,
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  court: JurorCourt,
  admin: BurnerSigner,
  adminBurner: BurnerSigner,
  ai1: BurnerSigner,
  ai1Burner: BurnerSigner,
  ai2: BurnerSigner,
  ai2Burner: BurnerSigner,
): Promise<CourtVoters> {
  const wireTx = await court.connect(admin).setAIVoters(ai1.address, ai2.address);
  await wireTx.wait();
  const a = await setupBurnerProxy(ctx, registry, factory, admin, adminBurner);
  const b = await setupBurnerProxy(ctx, registry, factory, ai1, ai1Burner);
  const c = await setupBurnerProxy(ctx, registry, factory, ai2, ai2Burner);
  return {
    admin: { ...a, burner: adminBurner, wallet: admin.address },
    ai1: { ...b, burner: ai1Burner, wallet: ai1.address },
    ai2: { ...c, burner: ai2Burner, wallet: ai2.address },
  };
}

/// Cast one encrypted ballot (1 = seller wins, 2 = buyer wins) through a
/// juror's proxy. The FHE input is encrypted relative to
/// `(courtAddress, proxyAddr)` because the proxy is the on-chain `msg.sender`
/// of `castVote`.
export async function castVoteViaProxy(
  ctx: CourtCtx,
  court: JurorCourt,
  courtAddress: string,
  juror: JurorProxy,
  disputeId: bigint | number,
  vote: bigint,
): Promise<ContractTransactionResponse> {
  const enc = await ctx.fhevm
    .createEncryptedInput(courtAddress, juror.proxyAddr)
    .add128(vote)
    .encrypt();
  const data = court.interface.encodeFunctionData("castVote", [
    disputeId,
    enc.handles[0] as unknown as string,
    enc.inputProof as unknown as string,
  ]);
  return juror.proxy.connect(juror.burner).executeBatch([{ to: courtAddress, value: 0n, data }]);
}

/// Read the round's three ballot handles in the canonical `{admin, ai1, ai2}`
/// order, fetch their KMS-signed public decryption, and submit `finalize`
/// from `from` (any signer — finalization is permissionless). Assumes the
/// round was already marked decryptable (all-voted trigger or
/// `requestFinalize`). Returns the (un-awaited) finalize tx so callers can
/// assert on its events.
export async function finalizeDispute(
  ctx: CourtCtx,
  court: JurorCourt,
  voters: CourtVoters,
  disputeId: bigint | number,
  from: Signer,
): Promise<ContractTransactionResponse> {
  const round = await court.getAppealRound(disputeId);
  const handles = [
    await court.ballotOf(disputeId, round, voters.admin.wallet),
    await court.ballotOf(disputeId, round, voters.ai1.wallet),
    await court.ballotOf(disputeId, round, voters.ai2.wallet),
  ];
  const { abiEncodedClearValues, decryptionProof } = await ctx.fhevm.publicDecrypt(handles);
  return court.connect(from).finalize(disputeId, abiEncodedClearValues, decryptionProof);
}

/// End-to-end one-round drive: cast the given per-juror ballots inside the
/// vote window, then run the permissionless finalize path. `votes` maps
/// jurors to 1 (seller) / 2 (buyer); omit a juror to abstain. With fewer than
/// three voters the window must close before `requestFinalize`, and there is
/// no chain time-control on a real network — callers supply
/// `opts.waitPastVoteDeadline` (tests bind `time.increase`; tasks wait
/// wall-clock). Pass `opts.allVoted` when all three vote (the in-`castVote`
/// trigger already marked the round, so no wait). `from` drives
/// `requestFinalize` + `finalize` — any signer, to exercise
/// permissionlessness.
export async function ruleViaCourt(
  ctx: CourtCtx,
  court: JurorCourt,
  courtAddress: string,
  voters: CourtVoters,
  disputeId: bigint | number,
  votes: { admin?: bigint; ai1?: bigint; ai2?: bigint },
  from: Signer,
  opts?: { allVoted?: boolean; waitPastVoteDeadline?: () => Promise<void> },
): Promise<ContractTransactionResponse> {
  if (votes.admin !== undefined)
    await castVoteViaProxy(ctx, court, courtAddress, voters.admin, disputeId, votes.admin);
  if (votes.ai1 !== undefined)
    await castVoteViaProxy(ctx, court, courtAddress, voters.ai1, disputeId, votes.ai1);
  if (votes.ai2 !== undefined)
    await castVoteViaProxy(ctx, court, courtAddress, voters.ai2, disputeId, votes.ai2);

  if (!opts?.allVoted) {
    if (!opts?.waitPastVoteDeadline) {
      throw new Error(
        "ruleViaCourt: fewer than three votes requires opts.waitPastVoteDeadline " +
          "(no chain time-control outside the Hardhat network)",
      );
    }
    await opts.waitPastVoteDeadline();
    const requestTx = await court.connect(from).requestFinalize(disputeId);
    await requestTx.wait();
  }
  return finalizeDispute(ctx, court, voters, disputeId, from);
}
