import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
  JurorCourt,
} from "../types";
import { deriveBurnerWallet } from "./lib/burnerDerivation";
import {
  ensureBalanceForCall,
  finalizeDispute,
  type BurnerSigner,
  type CourtVoters,
  type JurorProxy,
} from "./lib/court";

/// Gas budgets for the upfront `value + gasLimit × maxFeePerGas` balance
/// check — the FHE-carrying calls estimate well past 1M gas.
const VOTE_GAS_BUDGET = 2_000_000n;
const APPEAL_GAS_BUDGET = 1_200_000n;
/// Added on top of a vote's gas estimate: the vote that lands third runs the
/// all-voted trigger (`_markDecryptable` — 3× `makePubliclyDecryptable` + the
/// FinalizationReady event) that an estimate taken at `votesCast < 2` never
/// includes. Without the margin the third vote of a parallel batch reverts
/// out-of-gas (live-discovered).
const VOTE_TRIGGER_GAS_MARGIN = 400_000n;

/**
 * The dumb-AI arbitration bot (JuryWiring deliverable 4). "Dumb AI" =
 * deterministic voters casting a predetermined ballot (no LLM), so every
 * quorum outcome — majority either way, no-majority/tie, abstention — is
 * scriptable for manual + e2e testing. The v1 voter set is `{admin, ai1,
 * ai2}`; admin reuses the deployer key, so the bot drives all three and can
 * force any verdict / appeal path on demand.
 *
 * Per dispute round the bot: casts the policy's encrypted ballots through
 * each voter's burner proxy (in parallel — the short-window stack's vote
 * window is ~30s and three sequential Sepolia txs would miss it), then
 * drives the permissionless M16.0 finalization: all-voted → the contract
 * already marked the round decryptable; otherwise wall-clock-wait past
 * `voteDeadline` → `requestFinalize`. Either way the round ends with the
 * off-chain `fhevm.publicDecrypt(ballots)` → `finalize(cleartexts, proof)`
 * round-trip, with on-chain `FHE.checkSignatures` as the trust anchor
 * (deliverable 5 — proven live by this task's first Sepolia run).
 *
 * After the court round it optionally settles the gate side once the appeal
 * window closes (`finalizeIfAppealWindowClosed` / `triggerDefaultFinalization`
 * / `executeAppealFallback`), or — `--appeals N` — files the next appeal
 * itself (loser-only majority appeal at `appealCost`, buyer-only tie appeal
 * at 0) when the appellant wallet is one of the controlled voters, then
 * re-votes the new round. On `task:seed-dispute` targets both deal parties
 * are the deployer, so every appeal trace is drivable from this package.
 *
 * Modes:
 *   --seed          seed listing+buy+dispute inline (task:seed-dispute) and
 *                   drive it — ballots are pre-encrypted before the dispute
 *                   opens so the votes land inside the short window
 *   --dispute <id>  drive an existing dispute (whatever round it is in)
 *   (neither)       daemon: watch DisputeCreation / AppealDecision and vote +
 *                   finalize + settle every dispute per the policy
 *
 * `--votes random` swaps the fixed policy for coin flips: fresh decisive
 * {1,2} ballots per dispute/round in daemon mode, resolved once per run in
 * the single-shot modes (the seed path pre-encrypts round 0 before the
 * dispute opens, so its ballots must be pinned up front).
 *
 * Usage:
 *   npx hardhat --network sepolia task:arbitrate --seed
 *   npx hardhat --network sepolia task:arbitrate --seed --votes "1,1,2|2,2,2" --appeals 1
 *   npx hardhat --network sepolia task:arbitrate --seed --votes "1,2,x" --appeals 2
 *   npx hardhat --network sepolia task:arbitrate --dispute 3
 *   npx hardhat --network sepolia task:arbitrate                 # daemon
 *   npx hardhat --network sepolia task:arbitrate --votes random  # daemon, coin-flip verdicts
 */

/// EscrowLib.Status indices (EscrowLib.sol).
const ESCROW_STATUS = [
  "AwaitingBuyerDecision",
  "Reviewed",
  "ChallengePeriodEnded",
  "InDispute",
  "AwaitingRetrial",
  "DisputeEndedBuyerWon",
  "DisputeEndedPublisherWon",
  "AwaitingFinalization",
] as const;
const InDispute = 3n;
const AwaitingRetrial = 4n;
const AwaitingFinalization = 7n;
/// IArbitrator.DisputeStatus.Waiting / .Solved.
const Waiting = 0n;
const Solved = 2n;

const RULING_NAME: Record<string, string> = {
  0: "no-majority",
  1: "seller-wins",
  2: "buyer-wins",
};

const VOTER_NAMES = ["admin", "ai1", "ai2"] as const;
type VoterName = (typeof VOTER_NAMES)[number];
type RoundBallots = Partial<Record<VoterName, bigint>>;
/// Shape returned by `fhevm.createEncryptedInput(...).encrypt()`.
type EncryptedBallot = { handles: unknown[]; inputProof: unknown };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/// Parse `--votes "1,1,2|2,2,x"` into per-round ballot maps. Rounds past the
/// last spec reuse it (a 1-round spec is a constant policy).
function parsePolicy(spec: string): RoundBallots[] {
  return spec.split("|").map((roundSpec, i) => {
    const tokens = roundSpec.split(",").map((t) => t.trim().toLowerCase());
    if (tokens.length !== 3) {
      throw new Error(
        `--votes round ${i}: expected 3 comma-separated ballots (admin,ai1,ai2), got "${roundSpec}"`,
      );
    }
    const ballots: RoundBallots = {};
    VOTER_NAMES.forEach((name, j) => {
      const token = tokens[j];
      if (token === "1" || token === "2") ballots[name] = BigInt(token);
      else if (token !== "x" && token !== "" && token !== "abstain") {
        throw new Error(`--votes round ${i}, ${name}: "${token}" (use 1, 2, or x)`);
      }
    });
    return ballots;
  });
}

const ballotsFor = (round: number, policy: RoundBallots[]): RoundBallots =>
  policy[Math.min(round, policy.length - 1)];

/// `--votes random`: one decisive ballot per voter, drawn fresh per use —
/// {1,2} only (no abstains), so three binary votes always land a 2-of-3
/// majority and every dispute ends in a ruling. No-majority / abstention
/// traces stay scriptable through explicit policies.
const randomBallots = (): RoundBallots => {
  const ballots: RoundBallots = {};
  for (const name of VOTER_NAMES) ballots[name] = Math.random() < 0.5 ? 1n : 2n;
  return ballots;
};

const fmtBallots = (b: RoundBallots): string =>
  VOTER_NAMES.map((n) => `${n}=${b[n] ?? "abstain"}`).join(" ");

async function chainNow(hre: HardhatRuntimeEnvironment): Promise<bigint> {
  const block = await hre.ethers.provider.getBlock("latest");
  return BigInt(block!.timestamp);
}

/// Block until the chain's clock passes `target` (strictly greater — the
/// contracts' window checks are all `> deadline`).
async function waitForChainTime(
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

async function buildVoters(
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
    throw new Error(
      "Court voter set does not match the local keys — run task:court-onboard to diagnose.",
    );
  }
  return voters;
}

const jurorFor = (voters: CourtVoters, wallet: string): JurorProxy | undefined =>
  VOTER_NAMES.map((n) => voters[n]).find((j) => j.wallet.toLowerCase() === wallet.toLowerCase());

/// Encrypt one ballot scoped to `(court, proxy)` — the proxy is the on-chain
/// `msg.sender` of `castVote`.
const encryptBallot = (
  hre: HardhatRuntimeEnvironment,
  courtAddr: string,
  juror: JurorProxy,
  vote: bigint,
): Promise<EncryptedBallot> =>
  hre.fhevm.createEncryptedInput(courtAddr, juror.proxyAddr).add128(vote).encrypt();

/// Cast this round's policy ballots for all voters that have not voted yet,
/// in parallel (each voter's burner is an independent EOA, so the txs cannot
/// collide on nonces). A vote that lands after the window closes reverts
/// `VotingEnded` — logged and treated as an abstention, which the finalize
/// path already handles.
async function castRoundVotes(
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

  // Sequential top-ups (single funder nonce) before the parallel send; a
  // standing balance from court-onboard makes these no-op reads. The daemon
  // funds at startup / post-settle instead — a top-up tx inside the ~30s
  // window costs a block and loses the vote race (live-observed).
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

  // Boosted tips: the ~30s window leaves room for roughly two blocks after
  // the dispute opens, so a vote slipping one extra block reverts
  // `VotingEnded` (live-observed). Pay for inclusion.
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
        // Diagnose: a mined-but-reverted vote is almost always `VotingEnded`
        // — print how far past the deadline it landed, and retry once while
        // the window is still open (covers transient propagation slips).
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
/// voted, then `publicDecrypt` → `finalize` (deliverable 5's round-trip).
async function finalizeRound(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  voters: CourtVoters,
  disputeId: bigint,
): Promise<void> {
  const [deployer] = await hre.ethers.getSigners();
  const dispute = await court.disputes(disputeId);
  if (dispute.status !== Waiting) return;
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
    if ((await court.disputes(disputeId)).status === Solved) {
      console.log("   finalize already landed elsewhere");
    } else throw error;
  }
  const ruling = await court.currentRuling(disputeId);
  console.log(`   round ${round} finalized: ${RULING_NAME[ruling.toString()] ?? ruling}`);
}

/// File the next appeal when the appellant (majority loser / tie buyer) is a
/// wallet we control. Returns false when no appeal is possible from here.
async function fileAppeal(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  gateAddr: string,
  court: JurorCourt,
  voters: CourtVoters,
  escrowId: bigint,
  disputeId: bigint,
): Promise<boolean> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const escrow = await gate.getEscrow(escrowId);
  const round = Number(await court.getAppealRound(disputeId));
  if (round >= 2) {
    console.log("   appeal rounds exhausted (2-round cap)");
    return false;
  }

  let appellantWallet: string;
  let cost = 0n;
  if (escrow.status === AwaitingFinalization) {
    const ruling = await court.currentRuling(disputeId);
    const listing = await gate.getListing(escrow.itemIdx);
    appellantWallet = ruling === 1n ? escrow.buyer : listing.publisher;
    cost = await court.appealCost(disputeId, "0x");
  } else if (escrow.status === AwaitingRetrial) {
    appellantWallet = escrow.buyer; // tie appeals are buyer-only and free
  } else {
    console.log(`   escrow not appealable (status ${ESCROW_STATUS[Number(escrow.status)]})`);
    return false;
  }

  const juror = jurorFor(voters, appellantWallet);
  if (!juror) {
    console.log(`   cannot appeal: appellant ${appellantWallet} is not a controlled voter wallet`);
    return false;
  }
  await ensureBalanceForCall(
    hre,
    deployer,
    juror.burner.address,
    cost,
    APPEAL_GAS_BUDGET,
    "appellant burner",
  );

  console.log(
    cost > 0n
      ? `   filing majority appeal as ${appellantWallet} (stake ${ethers.formatEther(cost)} ETH)...`
      : `   filing free tie appeal as buyer ${appellantWallet}...`,
  );
  const data = gate.interface.encodeFunctionData("appeal", [escrowId, 0]);
  await (
    await juror.proxy
      .connect(juror.burner)
      .executeBatch([{ to: gateAddr, value: cost, data }], { value: cost })
  ).wait();
  console.log(`   appeal filed — round ${round + 1} voting is open`);
  return true;
}

/// Print where the value went — each party's `pendingWithdrawals` after the
/// terminal state (the wallet-only payout invariant means this is the whole
/// story besides `feeStoreBalanceWei`).
async function printSummary(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  voters: CourtVoters,
  escrowId: bigint,
): Promise<void> {
  const escrow = await gate.getEscrow(escrowId);
  console.log(`\nEscrow ${escrowId} terminal status: ${ESCROW_STATUS[Number(escrow.status)]}`);
  const addresses = new Map<string, string>();
  addresses.set(escrow.buyer.toLowerCase(), "buyer");
  const label = (addr: string, name: string) => {
    const key = addr.toLowerCase();
    addresses.set(key, addresses.has(key) ? `${addresses.get(key)}+${name}` : name);
  };
  label(escrow.seller, "seller");
  label(voters.admin.wallet, "admin");
  label(voters.ai1.wallet, "ai1");
  label(voters.ai2.wallet, "ai2");
  for (const [addr, name] of addresses) {
    const pending = await gate.getPendingBalance(addr);
    console.log(`   pendingWithdrawals[${name} ${addr}] = ${hre.ethers.formatEther(pending)} ETH`);
  }
}

/// Single-shot driver: take `disputeId` through vote → finalize → (appeal |
/// settle) rounds until the escrow is terminal.
async function driveDispute(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  courtAddr: string,
  gate: FHEListingsGate,
  gateAddr: string,
  voters: CourtVoters,
  disputeId: bigint,
  policy: RoundBallots[],
  appealsLeft: number,
  settle: boolean,
  preEncrypted?: Map<VoterName, Promise<EncryptedBallot>>,
): Promise<void> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const escrowId = await gate.disputeToEscrow(disputeId);
  console.log(`Driving dispute ${disputeId} (escrow ${escrowId})`);

  // Ballots pre-encrypted for the NEXT Waiting round — consumed once. Seeded
  // by the caller for round 0; re-armed before each appeal we file (the
  // relayer round-trip would otherwise eat the fresh ~30s window).
  let pendingBallots = preEncrypted;

  for (;;) {
    const dispute = await court.disputes(disputeId);
    if (dispute.arbitrable === ethers.ZeroAddress) {
      throw new Error(`Dispute ${disputeId} does not exist on ${courtAddr}`);
    }

    if (dispute.status === Waiting) {
      const round = Number(dispute.appealRound);
      console.log(`\nRound ${round} (vote deadline ${dispute.voteDeadline})`);
      if ((await chainNow(hre)) <= dispute.voteDeadline) {
        await castRoundVotes(
          hre,
          court,
          courtAddr,
          voters,
          disputeId,
          round,
          dispute.voteDeadline,
          ballotsFor(round, policy),
          pendingBallots,
        );
      } else {
        console.log("   vote window already closed — unvoted ballots count as abstentions");
      }
      pendingBallots = undefined;
      await finalizeRound(hre, court, voters, disputeId);
    }

    const escrow = await gate.getEscrow(escrowId);
    const status = escrow.status;

    if (status === InDispute) continue; // appeal bumped the round — re-vote

    if (status === AwaitingFinalization || status === AwaitingRetrial) {
      const round = Number(await court.getAppealRound(disputeId));
      if (appealsLeft > 0 && round < 2) {
        const nextBallots = ballotsFor(round + 1, policy);
        const nextPre = new Map<VoterName, Promise<EncryptedBallot>>();
        for (const name of VOTER_NAMES) {
          const vote = nextBallots[name];
          if (vote !== undefined)
            nextPre.set(name, encryptBallot(hre, courtAddr, voters[name], vote));
        }
        if (await fileAppeal(hre, gate, gateAddr, court, voters, escrowId, disputeId)) {
          appealsLeft -= 1;
          pendingBallots = nextPre;
          continue;
        }
      }
      if (!settle) {
        console.log(
          `Escrow holding at ${ESCROW_STATUS[Number(status)]}; --skip-settle set — exiting.`,
        );
        return;
      }
      await waitForChainTime(hre, escrow.retrialDeadline, "appeal/retrial window close");
      if (status === AwaitingFinalization) {
        console.log("finalizeIfAppealWindowClosed (settling the majority ruling)...");
        await (await gate.connect(deployer).finalizeIfAppealWindowClosed(escrowId)).wait();
      } else if (round === 0) {
        console.log("triggerDefaultFinalization (buyer abandoned the dispute)...");
        await (await gate.connect(deployer).triggerDefaultFinalization(escrowId)).wait();
      } else if (round === 2) {
        console.log("executeAppealFallback (two-round no-majority → 50/50 split)...");
        await (await gate.connect(deployer).executeAppealFallback(escrowId)).wait();
      } else {
        console.log(
          `Round-${round} no-majority with no further appeal cannot settle ` +
            "(triggerDefaultFinalization is round-0-only; fallback needs round 2) — exiting.",
        );
        return;
      }
      continue; // re-read: the next iteration prints the terminal state
    }

    await printSummary(hre, gate, voters, escrowId);
    return;
  }
}

/// Daemon: poll DisputeCreation / AppealDecision and advance every tracked
/// dispute one step per tick — vote while the window is open, finalize when
/// votes are in or the window lapses, settle terminators when their windows
/// close. Appeals are party actions and are never filed by the daemon.
async function runDaemon(
  hre: HardhatRuntimeEnvironment,
  court: JurorCourt,
  courtAddr: string,
  gate: FHEListingsGate,
  voters: CourtVoters,
  policy: RoundBallots[],
  randomMode: boolean,
  settle: boolean,
  pollSecs: number,
  fromBlock: number,
): Promise<void> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const tracked = new Map<bigint, { escrowId: bigint; warned?: boolean }>();
  let cursor = fromBlock;
  console.log(
    `Daemon watching ${courtAddr} from block ${cursor} (poll ${pollSecs}s, policy ${
      randomMode ? "random (fresh per dispute/round)" : fmtBallots(ballotsFor(0, policy))
    })`,
  );

  // Funding happens OUTSIDE the vote race: a top-up tx inside the ~30s
  // window costs a block and the votes revert VotingEnded (live-observed).
  const fundVoterBurners = async () => {
    for (const name of VOTER_NAMES) {
      await ensureBalanceForCall(
        hre,
        deployer,
        voters[name].burner.address,
        0n,
        VOTE_GAS_BUDGET,
        `${name} burner`,
      );
    }
  };
  await fundVoterBurners();

  for (;;) {
    try {
      const latest = await ethers.provider.getBlockNumber();
      if (latest >= cursor) {
        const [created, appealed] = await Promise.all([
          court.queryFilter(court.filters.DisputeCreation(), cursor, latest),
          court.queryFilter(court.filters.AppealDecision(), cursor, latest),
        ]);
        for (const event of [...created, ...appealed]) {
          const disputeId = event.args._disputeID;
          if (!tracked.has(disputeId)) {
            tracked.set(disputeId, { escrowId: await gate.disputeToEscrow(disputeId) });
          }
          console.log(`block ${event.blockNumber}: ${event.eventName} dispute ${disputeId}`);
        }
        cursor = latest + 1;
      }

      for (const [disputeId, info] of tracked) {
        const dispute = await court.disputes(disputeId);
        if (dispute.status === Waiting) {
          const round = Number(dispute.appealRound);
          // Kick the relayer encryptions off first so they overlap the
          // bookkeeping reads — every second counts against the short window.
          // Random mode redraws per tick, which stays self-consistent: the
          // pre-encryptions below come from this same `ballots` object, and
          // `hasVoted` keeps already-landed ballots from being re-cast.
          const ballots = randomMode ? randomBallots() : ballotsFor(round, policy);
          const preEncrypted = new Map<VoterName, Promise<EncryptedBallot>>();
          for (const name of VOTER_NAMES) {
            const vote = ballots[name];
            if (vote !== undefined)
              preEncrypted.set(name, encryptBallot(hre, courtAddr, voters[name], vote));
          }
          const now = await chainNow(hre);
          if (now <= dispute.voteDeadline) {
            await castRoundVotes(
              hre,
              court,
              courtAddr,
              voters,
              disputeId,
              round,
              dispute.voteDeadline,
              ballots,
              preEncrypted,
              { skipFunding: true },
            );
            if ((await court.disputes(disputeId)).votesCast === 3n) {
              await finalizeRound(hre, court, voters, disputeId);
            }
          } else {
            await finalizeRound(hre, court, voters, disputeId);
          }
          continue;
        }

        const escrow = await gate.getEscrow(info.escrowId);
        if (escrow.status === AwaitingFinalization || escrow.status === AwaitingRetrial) {
          if (!settle) continue;
          if ((await chainNow(hre)) <= escrow.retrialDeadline) continue; // appeal window open
          const round = Number(await court.getAppealRound(disputeId));
          if (escrow.status === AwaitingFinalization) {
            console.log(`dispute ${disputeId}: finalizeIfAppealWindowClosed...`);
            await (await gate.connect(deployer).finalizeIfAppealWindowClosed(info.escrowId)).wait();
          } else if (round === 0) {
            console.log(`dispute ${disputeId}: triggerDefaultFinalization...`);
            await (await gate.connect(deployer).triggerDefaultFinalization(info.escrowId)).wait();
          } else if (round === 2) {
            console.log(`dispute ${disputeId}: executeAppealFallback...`);
            await (await gate.connect(deployer).executeAppealFallback(info.escrowId)).wait();
          } else if (!info.warned) {
            info.warned = true;
            console.log(
              `dispute ${disputeId}: round-${round} no-majority, unsettleable — leaving to parties`,
            );
          }
          continue;
        }
        if (escrow.status !== InDispute) {
          console.log(
            `dispute ${disputeId}: terminal (${ESCROW_STATUS[Number(escrow.status)]}) — untracking`,
          );
          tracked.delete(disputeId);
          await fundVoterBurners(); // restock vote gas between disputes
        }
      }
    } catch (error) {
      console.log(
        `daemon tick error (retrying next poll): ${error instanceof Error ? error.message : error}`,
      );
    }
    await sleep(pollSecs * 1000);
  }
}

task("task:arbitrate", "Dumb-AI juror bot: votes, finalizes, and settles court disputes")
  .addOptionalParam("dispute", "Dispute id to drive single-shot (omit for daemon mode)")
  .addFlag("seed", "Seed listing+buy+dispute first (task:seed-dispute) and drive it")
  .addOptionalParam(
    "votes",
    "Per-round ballots 'admin,ai1,ai2' joined by '|' (1=seller, 2=buyer, x=abstain); later rounds reuse the last spec. 'random' draws fresh decisive ballots per dispute. Default: JURY_POLICY env or '1,1,2'",
  )
  .addOptionalParam(
    "appeals",
    "File up to N appeals after non-final verdicts (controlled wallets only)",
    "0",
  )
  .addOptionalParam("priceCents", "Listing price for --seed", "1000")
  .addOptionalParam("poll", "Daemon poll interval in seconds", "6")
  .addOptionalParam("fromBlock", "Daemon backfill start block (default: latest)")
  .addFlag("skipSettle", "Do not drive the gate terminators after rulings")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments, fhevm } = hre;
    await fhevm.initializeCLIApi();

    const spec = ((taskArguments.votes as string) || process.env.JURY_POLICY || "1,1,2")
      .trim()
      .toLowerCase();
    const randomMode = spec === "random";
    // Single-shot/seed runs resolve the coin flips ONCE: driveDispute and the
    // seed path's round-0 pre-encryption must agree on the same ballots.
    const policy = randomMode ? [randomBallots()] : parsePolicy(spec);
    if (randomMode && (taskArguments.seed || taskArguments.dispute !== undefined)) {
      console.log(`--votes random resolved for this run: ${fmtBallots(policy[0])}`);
    }
    const appeals = parseInt(taskArguments.appeals as string, 10);
    const settle = !taskArguments.skipSettle;

    const courtAddr = (await deployments.get("JurorCourt")).address;
    const gateAddr = (await deployments.get("FHEListingsGate")).address;
    const court = (await ethers.getContractAt("JurorCourt", courtAddr)) as unknown as JurorCourt;
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      gateAddr,
    )) as unknown as FHEListingsGate;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;

    const voters = await buildVoters(hre, court, registry, factory);
    console.log(
      `Voters ready: admin=${voters.admin.wallet} ai1=${voters.ai1.wallet} ai2=${voters.ai2.wallet}`,
    );

    if (taskArguments.seed) {
      // Fund the voting burners BEFORE the dispute opens — a mid-window
      // top-up tx would eat a block of the ~30s vote window.
      const [deployer] = await ethers.getSigners();
      const round0 = ballotsFor(0, policy);
      for (const name of VOTER_NAMES) {
        if (round0[name] === undefined) continue;
        await ensureBalanceForCall(
          hre,
          deployer,
          voters[name].burner.address,
          0n,
          VOTE_GAS_BUDGET,
          `${name} burner`,
        );
      }
      // Pre-encrypt round-0 ballots BEFORE the dispute opens: encryption only
      // binds (court, proxy), and the relayer round-trip would otherwise eat
      // most of the ~30s vote window.
      const preEncrypted = new Map<VoterName, Promise<EncryptedBallot>>();
      for (const name of VOTER_NAMES) {
        const vote = round0[name];
        if (vote !== undefined)
          preEncrypted.set(name, encryptBallot(hre, courtAddr, voters[name], vote));
      }
      const seeded = (await hre.run("task:seed-dispute", {
        priceCents: taskArguments.priceCents as string,
      })) as { disputeId: bigint };
      await driveDispute(
        hre,
        court,
        courtAddr,
        gate,
        gateAddr,
        voters,
        seeded.disputeId,
        policy,
        appeals,
        settle,
        preEncrypted,
      );
      return;
    }

    if (taskArguments.dispute !== undefined) {
      await driveDispute(
        hre,
        court,
        courtAddr,
        gate,
        gateAddr,
        voters,
        BigInt(taskArguments.dispute as string),
        policy,
        appeals,
        settle,
      );
      return;
    }

    if (appeals > 0)
      console.log("note: --appeals is ignored in daemon mode (appeals are party actions)");
    const fromBlock =
      taskArguments.fromBlock !== undefined
        ? parseInt(taskArguments.fromBlock as string, 10)
        : await ethers.provider.getBlockNumber();
    await runDaemon(
      hre,
      court,
      courtAddr,
      gate,
      voters,
      policy,
      randomMode,
      settle,
      parseInt(taskArguments.poll as string, 10),
      fromBlock,
    );
  });
