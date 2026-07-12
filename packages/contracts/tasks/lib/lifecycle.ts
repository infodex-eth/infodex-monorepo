import type { ContractTransactionResponse, Wallet } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
  JurorCourt,
} from "../../types";
import { deriveBurnerWallet } from "./burnerDerivation";
import {
  ensureBalanceForCall,
  finalizeDispute,
  type BurnerSigner,
  type CourtVoters,
  type JurorProxy,
} from "./court";

/// Live-network lifecycle primitives shared by `task:seed-demo-listings`,
/// `task:lifecycle-sepolia`, and `lib/buyerDecryptE2E`. The vote/finalize
/// machinery started as a copy of `tasks/arbitrate.ts`, but THIS module is
/// the maintained home — `chainNow` here gained the transient-RPC retry that
/// arbitrate's private copy still lacks. Treat `arbitrate.ts` as a frozen
/// fork pending a dedup refactor: import from here, never re-copy. The
/// buyer-side appeal helpers are NEW — the arbitrate bot can only appeal from
/// controlled voter wallets, while the lifecycle harness also drives the
/// buyer (`SEED_BUYER_KEY`), who files tie appeals (free) and buyer-side
/// majority appeals (at `appealCost`) as a plain EOA.
///
/// 60-second-window discipline (Sepolia vote/appeal windows): every round's
/// ballots MUST be pre-encrypted before the window opens (`preEncryptRound`),
/// voter burners pre-funded (`fundVoterBurners`), and votes cast in parallel
/// with boosted tips (`castRoundVotes`) — a mid-window relayer round-trip or
/// top-up tx costs a block and loses the race (live-discovered at 120s).

/// Gas budgets for the upfront `value + gasLimit × maxFeePerGas` balance
/// check — the FHE-carrying calls estimate well past 1M gas.
export const VOTE_GAS_BUDGET = 2_000_000n;
export const APPEAL_GAS_BUDGET = 1_200_000n;
/// Added on top of a vote's gas estimate: the vote that lands third runs the
/// all-voted trigger (`_markDecryptable`) that an estimate taken at
/// `votesCast < 2` never includes.
export const VOTE_TRIGGER_GAS_MARGIN = 400_000n;

/// EscrowLib.Status indices (EscrowLib.sol).
export const ESCROW_STATUS = [
  "AwaitingBuyerDecision",
  "Reviewed",
  "ChallengePeriodEnded",
  "InDispute",
  "AwaitingRetrial",
  "DisputeEndedBuyerWon",
  "DisputeEndedPublisherWon",
  "AwaitingFinalization",
] as const;
export const STATUS = {
  AwaitingBuyerDecision: 0n,
  Reviewed: 1n,
  ChallengePeriodEnded: 2n,
  InDispute: 3n,
  AwaitingRetrial: 4n,
  DisputeEndedBuyerWon: 5n,
  DisputeEndedPublisherWon: 6n,
  AwaitingFinalization: 7n,
} as const;
/// IArbitrator.DisputeStatus.
export const DISPUTE_WAITING = 0n;
export const DISPUTE_SOLVED = 2n;

export const RULING_NAME: Record<string, string> = {
  0: "no-majority",
  1: "seller-wins",
  2: "buyer-wins",
};

export const VOTER_NAMES = ["admin", "ai1", "ai2"] as const;
export type VoterName = (typeof VOTER_NAMES)[number];
export type RoundBallots = Partial<Record<VoterName, bigint>>;
/// Shape returned by `fhevm.createEncryptedInput(...).encrypt()`.
export type EncryptedBallot = { handles: unknown[]; inputProof: unknown };
export type { CourtVoters, JurorProxy, BurnerSigner };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const fmtBallots = (b: RoundBallots): string =>
  VOTER_NAMES.map((n) => `${n}=${b[n] ?? "abstain"}`).join(" ");

/// `latest`-block clock read with transient-error tolerance: over a 30-60min
/// sequential run the RPC occasionally throws one-off (sometimes
/// empty-message) provider errors; retry before failing the scenario.
export async function chainNow(hre: HardhatRuntimeEnvironment): Promise<bigint> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const block = await hre.ethers.provider.getBlock("latest");
      if (block) return BigInt(block.timestamp);
      lastError = new Error("getBlock('latest') returned null");
    } catch (error) {
      lastError = error;
    }
    await sleep(2000 * attempt);
  }
  throw lastError;
}

/// Block until the chain's clock passes `target` (strictly greater — the
/// contracts' window checks are all `> deadline`).
export async function waitForChainTime(
  hre: HardhatRuntimeEnvironment,
  target: bigint,
  label: string,
): Promise<void> {
  for (;;) {
    const now = await chainNow(hre);
    if (now > target) return;
    const secs = Number(target - now) + 2;
    console.log(`   waiting for ${label} (~${secs}s of chain time)`);
    await sleep(Math.min(secs, 12) * 1000);
  }
}

/// Rebuild a voter's JurorProxy from its key alone (deterministic burner
/// derivation) and verify it is onboarded. Mirrors task:court-onboard's
/// read-side; any gap is an instruction to run that task, never a write.
async function buildJuror(
  hre: HardhatRuntimeEnvironment,
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  name: VoterName,
  signer: BurnerSigner,
): Promise<JurorProxy> {
  const { ethers } = hre;
  const { chainId } = await ethers.provider.getNetwork();
  const burner = await deriveBurnerWallet(signer, chainId, ethers.provider);
  const owner = await registry.burnerOwner(burner.address);
  if (owner !== signer.address) {
    throw new Error(
      `[${name}] burner ${burner.address} not registered to ${signer.address} ` +
        `(owner: ${owner}) — run task:court-onboard first.`,
    );
  }
  const proxyAddr = await factory.predictProxyAddress(burner.address);
  if ((await ethers.provider.getCode(proxyAddr)) === "0x") {
    throw new Error(
      `[${name}] BurnerProxy missing at ${proxyAddr} — run task:court-onboard first.`,
    );
  }
  const proxy = (await ethers.getContractAt("BurnerProxy", proxyAddr, burner)) as BurnerProxy;
  return { proxy, proxyAddr, burner, wallet: signer.address };
}

/// Assemble the fixed v1 voter set `{admin=deployer, ai1, ai2}` from env keys
/// and verify it matches the court's wiring.
export async function buildVoters(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
): Promise<CourtVoters> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const ai1Key = process.env.AI_ORACLE_VOTER_1_KEY;
  const ai2Key = process.env.AI_ORACLE_VOTER_2_KEY;
  if (!ai1Key || !ai2Key) {
    throw new Error("AI_ORACLE_VOTER_1_KEY / AI_ORACLE_VOTER_2_KEY missing from the environment.");
  }
  const voters: CourtVoters = {
    admin: await buildJuror(hre, registry, factory, "admin", deployer),
    ai1: await buildJuror(
      hre,
      registry,
      factory,
      "ai1",
      new ethers.Wallet(ai1Key, ethers.provider),
    ),
    ai2: await buildJuror(
      hre,
      registry,
      factory,
      "ai2",
      new ethers.Wallet(ai2Key, ethers.provider),
    ),
  };
  const [courtAdmin, courtAi1, courtAi2] = await Promise.all([
    court.admin(),
    court.ai1(),
    court.ai2(),
  ]);
  if (
    courtAdmin !== voters.admin.wallet ||
    courtAi1 !== voters.ai1.wallet ||
    courtAi2 !== voters.ai2.wallet
  ) {
    throw new Error("Court voter set does not match the local keys — run task:court-onboard.");
  }
  return voters;
}

/// Encrypt one ballot scoped to `(court, proxy)` — the proxy is the on-chain
/// `msg.sender` of `castVote`.
export const encryptBallot = (
  hre: HardhatRuntimeEnvironment,
  courtAddr: string,
  juror: JurorProxy,
  vote: bigint,
): Promise<EncryptedBallot> =>
  hre.fhevm.createEncryptedInput(courtAddr, juror.proxyAddr).add128(vote).encrypt();

/// Kick off the relayer encryptions for a round's ballots BEFORE the round's
/// vote window opens (the round-trip would otherwise eat most of the 60s).
export function preEncryptRound(
  hre: HardhatRuntimeEnvironment,
  courtAddr: string,
  voters: CourtVoters,
  ballots: RoundBallots,
): Map<VoterName, Promise<EncryptedBallot>> {
  const pre = new Map<VoterName, Promise<EncryptedBallot>>();
  for (const name of VOTER_NAMES) {
    const vote = ballots[name];
    if (vote !== undefined) pre.set(name, encryptBallot(hre, courtAddr, voters[name], vote));
  }
  return pre;
}

/// Top up every voting burner from the deployer OUTSIDE the vote race.
export async function fundVoterBurners(
  hre: HardhatRuntimeEnvironment,
  voters: CourtVoters,
  ballots?: RoundBallots,
): Promise<void> {
  const [deployer] = await hre.ethers.getSigners();
  for (const name of VOTER_NAMES) {
    if (ballots && ballots[name] === undefined) continue;
    await ensureBalanceForCall(
      hre,
      deployer,
      voters[name].burner.address,
      0n,
      VOTE_GAS_BUDGET,
      `${name} burner`,
    );
  }
}

/// Cast this round's ballots for all voters that have not voted yet, in
/// parallel (each voter's burner is an independent EOA, so the txs cannot
/// collide on nonces). A vote that lands after the window closes reverts
/// `VotingEnded` — logged and treated as an abstention. Copied from
/// `tasks/arbitrate.ts::castRoundVotes`.
export async function castRoundVotes(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  courtAddr: string,
  voters: CourtVoters,
  disputeId: bigint,
  round: number,
  voteDeadline: bigint,
  ballots: RoundBallots,
  preEncrypted?: Map<VoterName, Promise<EncryptedBallot>>,
  opts?: { skipFunding?: boolean },
): Promise<void> {
  const named = VOTER_NAMES.filter((name) => ballots[name] !== undefined);
  const alreadyVoted = await Promise.all(
    named.map((name) => court.hasVoted(disputeId, round, voters[name].wallet)),
  );
  const pending: { name: VoterName; juror: JurorProxy; vote: bigint }[] = [];
  named.forEach((name, i) => {
    if (alreadyVoted[i]) console.log(`   [${name}] already voted this round`);
    else pending.push({ name, juror: voters[name], vote: ballots[name]! });
  });
  if (pending.length === 0) return;

  if (!opts?.skipFunding) {
    const [deployer] = await hre.ethers.getSigners();
    for (const { name, juror } of pending) {
      await ensureBalanceForCall(
        hre,
        deployer,
        juror.burner.address,
        0n,
        VOTE_GAS_BUDGET,
        `${name} burner`,
      );
    }
  }

  // A vote mined past the deadline just burns gas reverting `VotingEnded` —
  // re-check after the (possible) top-up latency and bail to the
  // requestFinalize path instead.
  if ((await chainNow(hre)) > voteDeadline) {
    console.log("   vote window closed before ballots went out — abstaining this round");
    return;
  }

  // Boosted tips: the short window leaves room for only a couple of blocks,
  // so a vote slipping one extra block reverts `VotingEnded`. Pay for
  // inclusion.
  const feeData = await hre.ethers.provider.getFeeData();
  const priority = (feeData.maxPriorityFeePerGas ?? hre.ethers.parseUnits("1", "gwei")) * 4n;
  const maxFee = (feeData.maxFeePerGas ?? hre.ethers.parseUnits("30", "gwei")) * 2n;
  const overrides = {
    maxPriorityFeePerGas: priority,
    maxFeePerGas: maxFee > priority ? maxFee : priority,
  };

  console.log(`   casting ${pending.length} ballot(s) in parallel: ${fmtBallots(ballots)}`);
  const results = await Promise.allSettled(
    pending.map(async ({ name, juror, vote }) => {
      const enc = await (preEncrypted?.get(name) ?? encryptBallot(hre, courtAddr, juror, vote));
      const data = court.interface.encodeFunctionData("castVote", [
        disputeId,
        enc.handles[0] as unknown as string,
        enc.inputProof as unknown as string,
      ]);
      const attempt = async () => {
        const calls = [{ to: courtAddr, value: 0n, data }];
        const estimate = await juror.proxy.connect(juror.burner).executeBatch.estimateGas(calls);
        const tx = await juror.proxy
          .connect(juror.burner)
          .executeBatch(calls, { ...overrides, gasLimit: estimate + VOTE_TRIGGER_GAS_MARGIN });
        await tx.wait();
      };
      try {
        await attempt();
      } catch (error) {
        const receipt = (error as { receipt?: { blockNumber?: number } }).receipt;
        if (receipt?.blockNumber !== undefined) {
          const block = await hre.ethers.provider.getBlock(receipt.blockNumber);
          if (block) {
            console.log(
              `   [${name}] vote reverted in block ${receipt.blockNumber} ` +
                `(${BigInt(block.timestamp) - voteDeadline}s past the vote deadline)`,
            );
          }
        }
        if ((await chainNow(hre)) > voteDeadline) throw error;
        console.log(`   [${name}] retrying vote (window still open)`);
        await attempt();
      }
    }),
  );
  results.forEach((result, i) => {
    if (result.status === "fulfilled") console.log(`   [${pending[i].name}] ballot landed`);
    else {
      const message =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.log(
        `   [${pending[i].name}] vote failed → counts as abstention: ${message.slice(0, 160)}`,
      );
    }
  });
}

/// Drive the current round from "votes are in (or the window lapsed)" to a
/// landed `finalize`: window-close `requestFinalize` when fewer than three
/// voted, then `publicDecrypt` → `finalize`. Copied from
/// `tasks/arbitrate.ts::finalizeRound`.
export async function finalizeRound(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  voters: CourtVoters,
  disputeId: bigint,
): Promise<void> {
  const [deployer] = await hre.ethers.getSigners();
  const dispute = await court.disputes(disputeId);
  if (dispute.status !== DISPUTE_WAITING) return;
  const round = Number(dispute.appealRound);

  if (dispute.votesCast < 3n) {
    await waitForChainTime(hre, dispute.voteDeadline, `round ${round} vote window close`);
    if (!(await court.decryptionPending(disputeId, round))) {
      console.log("   requestFinalize (window-close path)...");
      await (await court.connect(deployer).requestFinalize(disputeId)).wait();
    }
  }

  console.log("   publicDecrypt of the round ballots (KMS-signed)...");
  try {
    const tx = await finalizeDispute(hre, court, voters, disputeId, deployer);
    await tx.wait();
  } catch (error) {
    // Finalization is permissionless — someone else may have landed it.
    if ((await court.disputes(disputeId)).status === DISPUTE_SOLVED) {
      console.log("   finalize already landed elsewhere");
    } else throw error;
  }
  const ruling = await court.currentRuling(disputeId);
  console.log(`   round ${round} finalized: ${RULING_NAME[ruling.toString()] ?? ruling}`);
}

/// Mirror the contract's scale-then-divide snapshot math EXACTLY (the
/// `weiPerCent` multiply happens BEFORE the `/100`, else cheap prices
/// truncate below the on-chain snapshot). From `tasks/seedDispute.ts`.
export async function computeSnapshots(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  priceCents: bigint,
): Promise<{
  weiPerCent: bigint;
  courtCostWei: bigint;
  deterrenceWei: bigint;
  stakeWei: bigint;
  listingCostWei: bigint;
}> {
  const ethPriceUsd8Dec = await gate.currentEthPriceUsd8Dec();
  const weiPerCent = 10n ** 24n / ethPriceUsd8Dec;
  const courtCostWei = hre.ethers.parseEther("0.0025") + (priceCents * 3n * weiPerCent) / 100n;
  const deterrenceWei = (priceCents * 10n * weiPerCent) / 100n;
  return {
    weiPerCent,
    courtCostWei,
    deterrenceWei,
    stakeWei: courtCostWei + deterrenceWei,
    listingCostWei: priceCents * weiPerCent,
  };
}

/// The deployer's onboarded deterministic burner proxy (the publisher
/// identity every seed/demo listing is created through). Throws with a
/// court-onboard instruction when not provisioned.
export async function deployerPublisherProxy(
  hre: HardhatRuntimeEnvironment,
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
): Promise<{ proxy: BurnerProxy; proxyAddr: string; burner: Wallet }> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  const burner = await deriveBurnerWallet(deployer, chainId, ethers.provider);
  if ((await registry.burnerOwner(burner.address)) !== deployer.address) {
    throw new Error(
      `Deployer burner ${burner.address} is not registered — run task:court-onboard first.`,
    );
  }
  const proxyAddr = await factory.predictProxyAddress(burner.address);
  if ((await ethers.provider.getCode(proxyAddr)) === "0x") {
    throw new Error(`Deployer BurnerProxy missing at ${proxyAddr} — run task:court-onboard first.`);
  }
  const proxy = (await ethers.getContractAt("BurnerProxy", proxyAddr, burner)) as BurnerProxy;
  return { proxy, proxyAddr, burner };
}

/// Pull one named arg out of the first matching event in a receipt's logs,
/// scoped to the expected emitter. From `tasks/seedDispute.ts`.
export function parseEventArg(
  iface: {
    parseLog(log: {
      topics: string[];
      data: string;
    }): { name: string; args: Record<string, unknown> } | null;
  },
  logs: readonly { address: string; topics: readonly string[]; data: string }[],
  emitter: string,
  eventName: string,
  argName: string,
): bigint {
  for (const log of logs) {
    if (log.address.toLowerCase() !== emitter.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === eventName) return parsed.args[argName] as bigint;
    } catch {
      // not one of the emitter's events — keep scanning
    }
  }
  throw new Error(`Event ${eventName} not found in receipt`);
}

/// Collect every event with `eventName` emitted by `emitter` in a receipt.
export function parseEvents(
  iface: {
    parseLog(log: {
      topics: string[];
      data: string;
    }): { name: string; args: Record<string, unknown> } | null;
  },
  logs: readonly { address: string; topics: readonly string[]; data: string }[],
  emitter: string,
  eventName: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== emitter.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === eventName) out.push(parsed.args as Record<string, unknown>);
    } catch {
      // not one of the emitter's events — keep scanning
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Buyer / publisher appeal helpers (the capabilities arbitrate.ts lacks).
// ---------------------------------------------------------------------------

/// Free tie appeal after a no-majority round — buyer-only, `msg.value == 0`,
/// filed wallet-direct (the `msg.sender == escrow.buyer` short-circuit in
/// `FHEListingsGate.appeal`).
export async function buyerAppealTie(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  escrowId: bigint,
  buyer: Wallet,
): Promise<ContractTransactionResponse> {
  const [deployer] = await hre.ethers.getSigners();
  await ensureBalanceForCall(
    hre,
    deployer,
    buyer.address,
    0n,
    APPEAL_GAS_BUDGET,
    "buyer (tie appeal)",
  );
  console.log(`   buyer files FREE tie appeal on escrow ${escrowId}...`);
  return gate.connect(buyer).appeal(escrowId, 0, { value: 0n });
}

/// Majority appeal by the losing BUYER — wallet-direct, `msg.value` must
/// equal the round's `appealCost` exactly (2C for round 1, 4C for round 2).
export async function buyerAppealMajority(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  court: JurorCourt,
  escrowId: bigint,
  disputeId: bigint,
  buyer: Wallet,
): Promise<ContractTransactionResponse> {
  const [deployer] = await hre.ethers.getSigners();
  const cost = await court.appealCost(disputeId, "0x");
  await ensureBalanceForCall(
    hre,
    deployer,
    buyer.address,
    cost,
    APPEAL_GAS_BUDGET,
    "buyer (majority appeal)",
  );
  console.log(
    `   buyer files majority appeal on escrow ${escrowId} (stake ${hre.ethers.formatEther(cost)} ETH)...`,
  );
  return gate.connect(buyer).appeal(escrowId, 0, { value: cost });
}

/// Majority appeal by the losing PUBLISHER — routed through the publisher's
/// burner proxy (`_resolveWallet` path; an EOA publisher reverts).
export async function publisherAppealMajority(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  gateAddr: string,
  court: JurorCourt,
  escrowId: bigint,
  disputeId: bigint,
  publisher: { proxy: BurnerProxy; burner: BurnerSigner },
): Promise<ContractTransactionResponse> {
  const [deployer] = await hre.ethers.getSigners();
  const cost = await court.appealCost(disputeId, "0x");
  await ensureBalanceForCall(
    hre,
    deployer,
    publisher.burner.address,
    cost,
    APPEAL_GAS_BUDGET,
    "publisher burner (majority appeal)",
  );
  console.log(
    `   publisher files majority appeal on escrow ${escrowId} (stake ${hre.ethers.formatEther(cost)} ETH)...`,
  );
  const data = gate.interface.encodeFunctionData("appeal", [escrowId, 0]);
  return publisher.proxy
    .connect(publisher.burner)
    .executeBatch([{ to: gateAddr, value: cost, data }], { value: cost });
}
