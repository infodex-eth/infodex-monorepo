// Juror automation + court drives for the M16.4 case suites (viem/relayer-side,
// NOT UI). The Playwright-Node twin of `packages/contracts/tasks/lib/court.ts`
// (JuryWiring): same proven `castVote ×3 → requestFinalize → publicDecrypt →
// finalize` recipe, with the hardhat `fhevm` plugin swapped for
// `@zama-fhe/relayer-sdk/node` and ethers for viem.
//
// IMPORT-SAFETY: same rule as `onchain.ts` — Playwright's esbuild transform
// resolves no `@/` aliases, so only alias-free modules may be imported:
// `../src/contracts` (generated), `../src/lib/burner/{master-key,burner-signer,
// register-burner}` (pure noble/viem). The relayer SDK is loaded dynamically so
// gate-skipped runs never pay its native-module cost.
//
// Live timing rules baked in (JuryWiring carry-forward, live-discovered):
//   1. Ballots are encrypted BEFORE the vote window opens — encryption binds
//      only `(courtAddress, proxyAddr)`, never the disputeId.
//   2. All funding tops up happen BEFORE `raiseDispute`/`appeal` — a top-up tx
//      inside a short window costs a block and loses the race.
//   3. Vote txs go out in PARALLEL (independent burner EOAs) with a ~400k
//      gasLimit margin — the third vote runs the all-voted `_markDecryptable`
//      trigger that a `votesCast < 2`-time estimate misses.

import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  parseEventLogs,
  parseGwei,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { BurnerProxy, BurnerProxyFactory, BurnerRegistry, JurorCourt } from "../src/contracts";
import {
  EIP712_MESSAGE,
  EIP712_PRIMARY_TYPE,
  EIP712_TYPES,
  eip712Domain,
  masterFromSignature,
} from "../src/lib/burner/master-key";
import { deriveBurner, type Burner } from "../src/lib/burner/burner-signer";
import { signRegisterBurner } from "../src/lib/burner/register-burner";
import { E2E_RPC_URL, requirePk, type Role } from "./env";
import { COURT_TIER, GATE, GATE_ABI, getEscrow, waitForChainTimestamp } from "./onchain";

export const COURT = JurorCourt.address;
export const COURT_ABI = JurorCourt.abi;

/** Ballot cleartexts (`castVote` encoding): 1 = seller wins, 2 = buyer wins. */
export const VOTE = { seller: 1n, buyer: 2n } as const;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// ── relayer SDK (lazy, memoised — ~seconds of key material on first use) ──

type NodeSdk = typeof import("@zama-fhe/relayer-sdk/node");
type FhevmInstance = Awaited<ReturnType<NodeSdk["createInstance"]>>;

let _instance: Promise<FhevmInstance> | null = null;

/** Memoised relayer-SDK instance on the e2e RPC (Sepolia relayer config). */
export function fhevmInstance(): Promise<FhevmInstance> {
  if (_instance) return _instance;
  _instance = (async () => {
    const sdk = await import("@zama-fhe/relayer-sdk/node");
    return sdk.createInstance({ ...sdk.SepoliaConfig, network: E2E_RPC_URL });
  })();
  return _instance;
}

// ── proxy actors (wallet + deterministic burner + BurnerProxy) ──

/** A wallet with its app-derived burner and CREATE2 `BurnerProxy` — the shape
 *  every proxy-gated call (`castVote`, `appeal`, `delistListing`) routes
 *  through. The burner is the app's own deterministic EIP-712 → HKDF
 *  derivation, so this always resolves to the SAME proxy the app (and
 *  JuryWiring's onboarding) uses — never mint a different one: the registry
 *  has no wallet→burner reverse lookup, so a divergent derivation silently
 *  double-onboards. */
export interface ProxyActor {
  readonly role: Role;
  readonly wallet: Address;
  readonly account: PrivateKeyAccount;
  /** Wallet-keyed client (funds burners, sends wallet-direct txs). */
  readonly walletClient: WalletClient;
  readonly burner: Burner;
  /** Burner-keyed client (signs `executeBatch` proxy calls). */
  readonly burnerClient: WalletClient;
  readonly proxyAddr: Address;
}

function clientFor(account: PrivateKeyAccount): WalletClient {
  return createWalletClient({ account, chain: sepolia, transport: http(E2E_RPC_URL) });
}

/** Re-derive `role`'s burner exactly as the app does (one deterministic
 *  EIP-712 signature → HKDF master → burner key). */
export async function deriveRoleBurner(role: Role): Promise<{
  account: PrivateKeyAccount;
  burner: Burner;
}> {
  const account = privateKeyToAccount(requirePk(role));
  const signature = await account.signTypedData({
    domain: eip712Domain(sepolia.id),
    types: EIP712_TYPES,
    primaryType: EIP712_PRIMARY_TYPE,
    message: EIP712_MESSAGE,
  });
  return { account, burner: deriveBurner(masterFromSignature(signature)) };
}

/** Gas ceiling for the burner's `deployProxy` (mirrors the app's
 *  `ENSURE_DEPLOY_PROXY_GAS_LIMIT`). */
const DEPLOY_PROXY_GAS = 300_000n;

/** Assemble `role`'s proxy actor, onboarding the missing pieces (register /
 *  proxy deploy) idempotently — the live-stack equivalent of the app's
 *  `ensureBurnerStack` and JuryWiring's `task:court-onboard`. A burner owned
 *  by a DIFFERENT wallet is fatal drift (derivation mismatch), not a
 *  re-onboard opportunity. */
export async function proxyActor(pc: PublicClient, role: Role): Promise<ProxyActor> {
  const { account, burner } = await deriveRoleBurner(role);
  const walletClient = clientFor(account);
  const burnerClient = clientFor(privateKeyToAccount(burner.privateKeyHex));

  const [owner, proxyAddr] = await Promise.all([
    pc.readContract({
      address: BurnerRegistry.address,
      abi: BurnerRegistry.abi,
      functionName: "burnerOwner",
      args: [burner.address],
    }),
    pc.readContract({
      address: BurnerProxyFactory.address,
      abi: BurnerProxyFactory.abi,
      functionName: "predictProxyAddress",
      args: [burner.address],
    }),
  ]);

  if (owner.toLowerCase() !== account.address.toLowerCase()) {
    if (owner.toLowerCase() !== ZERO_ADDRESS) {
      throw new Error(
        `court.ts proxyActor(${role}): burner ${burner.address} is registered to ${owner}, ` +
          `not ${account.address} — derivation drift, refusing to double-onboard`,
      );
    }
    // Register + fund: `fundAndRegister` forwards msg.value to the burner EOA,
    // which then pays its own `deployProxy` gas.
    const fees = await pc.estimateFeesPerGas();
    const fundWei = (fees.maxFeePerGas ?? parseGwei("30")) * DEPLOY_PROXY_GAS + 10n ** 15n;
    const sig = await signRegisterBurner({
      burner,
      wallet: account.address,
      registryAddress: BurnerRegistry.address as Address,
      chainId: sepolia.id,
    });
    const hash = await walletClient.writeContract({
      address: BurnerRegistry.address,
      abi: BurnerRegistry.abi,
      functionName: "fundAndRegister",
      args: [burner.address, sig],
      value: fundWei,
      account,
      chain: sepolia,
    });
    await pc.waitForTransactionReceipt({ hash });
  }

  const code = await pc.getCode({ address: proxyAddr });
  if (!code || code === "0x") {
    const hash = await burnerClient.writeContract({
      address: BurnerProxyFactory.address,
      abi: BurnerProxyFactory.abi,
      functionName: "deployProxy",
      args: [burner.address],
      account: burnerClient.account!,
      chain: sepolia,
    });
    await pc.waitForTransactionReceipt({ hash });
  }

  return {
    role,
    wallet: account.address,
    account,
    walletClient,
    burner,
    burnerClient,
    proxyAddr,
  };
}

/** The fixed v1 fast-lane voter set, each behind its JuryWiring-onboarded
 *  proxy. Verifies the wallets actually match the live court's wired slots. */
export interface CourtVoters {
  readonly admin: ProxyActor;
  readonly ai1: ProxyActor;
  readonly ai2: ProxyActor;
}

export type VoterName = keyof CourtVoters;
export const VOTER_ORDER: readonly VoterName[] = ["admin", "ai1", "ai2"];

let _voters: Promise<CourtVoters> | null = null;

/** Assemble (and cache for the worker) the three juror actors, asserting the
 *  env keys match the court's one-shot `setAIVoters` wiring. */
export function courtVoters(pc: PublicClient): Promise<CourtVoters> {
  if (_voters) return _voters;
  _voters = (async () => {
    const [admin, ai1, ai2] = await Promise.all([
      proxyActor(pc, "admin"),
      proxyActor(pc, "ai1"),
      proxyActor(pc, "ai2"),
    ]);
    const onChain = await Promise.all(
      (["admin", "ai1", "ai2"] as const).map((fn) =>
        pc.readContract({ address: COURT, abi: COURT_ABI, functionName: fn }),
      ),
    );
    const local = [admin.wallet, ai1.wallet, ai2.wallet];
    onChain.forEach((addr, i) => {
      if (addr.toLowerCase() !== local[i].toLowerCase()) {
        throw new Error(
          `court.ts courtVoters: live court voter slot ${i} is ${addr}, env key derives ${local[i]}`,
        );
      }
    });
    return { admin, ai1, ai2 };
  })();
  return _voters;
}

// ── funding hygiene (JuryWiring `ensureBalanceForCall` port) ──

/** Top `address` up from `funder` so it can carry a call attaching `valueWei`
 *  with `gasBudget` gas. Exact 1.0× trigger threshold, 1.5× refill target —
 *  the asymmetry that keeps dust top-ups from burning window blocks. Call this
 *  BEFORE the window opens, never inside it. */
export async function ensureFunds(
  pc: PublicClient,
  funder: WalletClient,
  address: Address,
  valueWei: bigint,
  gasBudget: bigint,
): Promise<void> {
  const fees = await pc.estimateFeesPerGas();
  const maxFee = fees.maxFeePerGas ?? parseGwei("30");
  const threshold = valueWei + gasBudget * maxFee;
  const balance = await pc.getBalance({ address });
  if (balance >= threshold) return;
  const target = valueWei + (gasBudget * maxFee * 15n) / 10n;
  const hash = await funder.sendTransaction({
    account: funder.account!,
    chain: sepolia,
    to: address,
    value: target - balance,
  });
  await pc.waitForTransactionReceipt({ hash });
}

/** Vote-tx gas budget: the FHE-weight `executeBatch(castVote)` estimates past
 *  1M; reserve enough that the upfront `value + gas × maxFee` node check
 *  passes (JuryWiring observed ~0.03–0.07 ETH reserved at 13–25 gwei). */
const VOTE_GAS_BUDGET = 1_600_000n;
/** All-voted `_markDecryptable` margin on top of a live per-vote estimate. */
const VOTE_GAS_MARGIN = 400_000n;

/** Fund every voter burner for `rounds` upcoming vote txs. Run BEFORE the
 *  dispute/appeal that opens the window. */
export async function fundVotersForRounds(
  pc: PublicClient,
  voters: CourtVoters,
  funder: WalletClient,
  rounds: number,
): Promise<void> {
  for (const name of VOTER_ORDER) {
    await ensureFunds(
      pc,
      funder,
      voters[name].burner.address as Address,
      0n,
      VOTE_GAS_BUDGET * BigInt(Math.max(1, rounds)),
    );
  }
}

// ── ballots: pre-encrypt → parallel cast → permissionless finalize ──

export interface EncryptedBallot {
  readonly voter: VoterName;
  readonly handle: Hex;
  readonly proof: Hex;
}

function toHex(bytes: Uint8Array): Hex {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return `0x${s}` as Hex;
}

/** Relayer-encrypt the given per-juror ballots, scoped to
 *  `(COURT, voter.proxyAddr)` — the proxy is `castVote`'s `msg.sender`.
 *  Dispute-independent: produce these BEFORE the window opens. */
export async function preEncryptBallots(
  voters: CourtVoters,
  votes: Partial<Record<VoterName, bigint>>,
): Promise<EncryptedBallot[]> {
  const instance = await fhevmInstance();
  const out: EncryptedBallot[] = [];
  for (const voter of VOTER_ORDER) {
    const vote = votes[voter];
    if (vote === undefined) continue;
    const built = await instance
      .createEncryptedInput(COURT, voters[voter].proxyAddr)
      .add128(vote)
      .encrypt();
    out.push({ voter, handle: toHex(built.handles[0]), proof: toHex(built.inputProof) });
  }
  return out;
}

/** Cast pre-encrypted ballots through each juror's proxy, in parallel (the
 *  three burners are independent EOAs; sequential submission misses the short
 *  window). Per-vote gas is estimated immediately before send, plus the
 *  all-voted-trigger margin. */
export async function castBallots(
  pc: PublicClient,
  voters: CourtVoters,
  disputeId: bigint,
  ballots: EncryptedBallot[],
): Promise<void> {
  await Promise.all(
    ballots.map(async ({ voter, handle, proof }) => {
      const actor = voters[voter];
      const calls = [
        {
          to: COURT as Address,
          value: 0n,
          data: encodeFunctionData({
            abi: COURT_ABI,
            functionName: "castVote",
            args: [disputeId, handle, proof],
          }),
        },
      ];
      const gas = await pc
        .estimateContractGas({
          address: actor.proxyAddr,
          abi: BurnerProxy.abi,
          functionName: "executeBatch",
          args: [calls],
          account: actor.burnerClient.account!,
        })
        .then((g) => g + VOTE_GAS_MARGIN)
        .catch(() => VOTE_GAS_BUDGET); // estimate raced the window — send with the full budget
      const hash = await actor.burnerClient.writeContract({
        address: actor.proxyAddr,
        abi: BurnerProxy.abi,
        functionName: "executeBatch",
        args: [calls],
        gas,
        account: actor.burnerClient.account!,
        chain: sepolia,
      });
      await pc.waitForTransactionReceipt({ hash });
    }),
  );
}

/** `JurorCourt.disputes(id)` named-field read. */
export async function courtDispute(pc: PublicClient, disputeId: bigint) {
  const [arbitrable, choices, fee, voteDeadline, status, finalRuling, numJurors, votesCast, tier, appealRound, snapshotCourtCostWei] =
    await pc.readContract({
      address: COURT,
      abi: COURT_ABI,
      functionName: "disputes",
      args: [disputeId],
    });
  return { arbitrable, choices, fee, voteDeadline, status, finalRuling, numJurors, votesCast, tier, appealRound, snapshotCourtCostWei };
}

export function getAppealRound(pc: PublicClient, disputeId: bigint): Promise<number> {
  return pc.readContract({
    address: COURT,
    abi: COURT_ABI,
    functionName: "getAppealRound",
    args: [disputeId],
  });
}

/** Drive the permissionless finalize for the dispute's CURRENT round and
 *  return the executed ruling. `sender` may be ANY funded wallet (that
 *  permissionlessness is the M16.0 redesign). With fewer than three votes the
 *  vote window must close first (`requestFinalize`); with all three the
 *  in-`castVote` trigger already marked the round. */
export async function finalizeRound(
  pc: PublicClient,
  sender: WalletClient,
  disputeId: bigint,
  opts: { allVoted: boolean },
): Promise<{ ruling: number; round: number }> {
  const round = await getAppealRound(pc, disputeId);
  if (!opts.allVoted) {
    const { voteDeadline } = await courtDispute(pc, disputeId);
    await waitForChainTimestamp(pc, voteDeadline, { timeoutMs: 180_000 });
    const hash = await sender.writeContract({
      address: COURT,
      abi: COURT_ABI,
      functionName: "requestFinalize",
      args: [disputeId],
      account: sender.account!,
      chain: sepolia,
    });
    await pc.waitForTransactionReceipt({ hash });
  }

  const voters = await courtVoters(pc);
  const handles = await Promise.all(
    VOTER_ORDER.map((v) =>
      pc.readContract({
        address: COURT,
        abi: COURT_ABI,
        functionName: "ballotOf",
        args: [disputeId, round, voters[v].wallet],
      }),
    ),
  );
  const instance = await fhevmInstance();
  const { abiEncodedClearValues, decryptionProof } = await instance.publicDecrypt(handles);
  const hash = await sender.writeContract({
    address: COURT,
    abi: COURT_ABI,
    functionName: "finalize",
    args: [disputeId, abiEncodedClearValues, decryptionProof],
    account: sender.account!,
    chain: sepolia,
  });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  const [executed] = parseEventLogs({
    abi: COURT_ABI,
    logs: receipt.logs,
    eventName: "RulingExecuted",
  });
  return { ruling: Number(executed.args.ruling), round: Number(executed.args.round) };
}

/** One full vote round: cast the (pre-encrypted) ballots, then finalize from
 *  `sender`. Returns the executed ruling (1 seller / 2 buyer / 0 no-majority). */
export async function runVoteRound(
  pc: PublicClient,
  voters: CourtVoters,
  disputeId: bigint,
  ballots: EncryptedBallot[],
  sender: WalletClient,
): Promise<{ ruling: number; round: number }> {
  if (ballots.length > 0) await castBallots(pc, voters, disputeId, ballots);
  return finalizeRound(pc, sender, disputeId, { allVoted: ballots.length === 3 });
}

// ── dispute / appeal drives (gate side) ──

/** `raiseDispute` gas ceiling: createDispute + 3 ballot-slot inits + 3 juror
 *  `FHE.allow`s on the content key are ACL/FHE-heavy. Passing an explicit
 *  limit skips viem's estimate/fill round-trips — see `raiseDisputeRaw`. */
const RAISE_DISPUTE_GAS = 2_000_000n;

/** Raw buyer `raiseDispute(escrowId, Small)`; resolves the disputeId from the
 *  ERC-1497 `Dispute` event in the same receipt.
 *
 *  The dispute window (120s on the e2e stack) starts at the BUY block, so
 *  this tx broadcasts without detours. Everything that costs a round-trip is
 *  preempted:
 *  explicit gas (no estimate, no `eth_fillTransaction` pre-simulation — both
 *  added seconds AND made viem refuse to broadcast once the window closed),
 *  explicit nonce, and pre-fetched fees with a priority boost for same-block
 *  inclusion (live-discovered: the default prepare pipeline missed the window
 *  on ~half the attempts). */
export async function raiseDisputeRaw(
  pc: PublicClient,
  buyer: WalletClient,
  escrowId: bigint,
  stakes: { snapshotCourtCostWei: bigint; snapshotDeterrenceWei: bigint },
  fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
): Promise<bigint> {
  const account = buyer.account!;
  const [nonce, feeEstimate] = await Promise.all([
    pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
    fees ? Promise.resolve(null) : pc.estimateFeesPerGas(),
  ]);
  const maxPriorityFeePerGas =
    fees?.maxPriorityFeePerGas ?? (feeEstimate!.maxPriorityFeePerGas ?? parseGwei("1")) * 2n;
  const maxFeePerGas = fees?.maxFeePerGas ?? (feeEstimate!.maxFeePerGas ?? parseGwei("30")) * 2n;
  const hash = await buyer.writeContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "raiseDispute",
    args: [escrowId, COURT_TIER.Small],
    value: stakes.snapshotCourtCostWei + stakes.snapshotDeterrenceWei,
    gas: RAISE_DISPUTE_GAS,
    nonce,
    maxFeePerGas,
    maxPriorityFeePerGas,
    account,
    chain: sepolia,
  });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(
      `raiseDisputeRaw: tx ${hash} reverted — most likely the dispute window ` +
        `(opens at the buy block) closed before inclusion`,
    );
  }
  const disputes = parseEventLogs({ abi: GATE_ABI, logs: receipt.logs, eventName: "Dispute" });
  const mine = disputes.find((l) => l.args._evidenceGroupID === escrowId);
  if (!mine) throw new Error(`raiseDisputeRaw: no Dispute event for escrow ${escrowId}`);
  return mine.args._disputeID;
}

/** Raw `buyListing` + immediate `raiseDispute` — the window-critical pair.
 *  The escrowId comes off the buy receipt's own `CopyPurchased` log (no extra
 *  round-trip) and the raise broadcasts with pre-staged fee params. */
export async function buyAndRaise(
  pc: PublicClient,
  buyer: WalletClient,
  listingIdx: bigint,
  listing: { priceCentsUSD: bigint; snapshotCourtCostWei: bigint; snapshotDeterrenceWei: bigint },
  costWei: bigint,
): Promise<{ escrowId: bigint; disputeId: bigint }> {
  const account = buyer.account!;
  const feeEstimate = await pc.estimateFeesPerGas();
  const fees = {
    maxPriorityFeePerGas: (feeEstimate.maxPriorityFeePerGas ?? parseGwei("1")) * 2n,
    maxFeePerGas: (feeEstimate.maxFeePerGas ?? parseGwei("30")) * 2n,
  };
  const hash = await buyer.writeContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "buyListing",
    args: [listingIdx],
    value: costWei,
    account,
    chain: sepolia,
  });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  const purchases = parseEventLogs({
    abi: GATE_ABI,
    logs: receipt.logs,
    eventName: "CopyPurchased",
  });
  const escrowId = purchases[0]?.args.escrowId;
  if (escrowId === undefined) throw new Error("buyAndRaise: buy receipt carried no CopyPurchased");
  const disputeId = await raiseDisputeRaw(pc, buyer, escrowId, listing, fees);
  return { escrowId, disputeId };
}

/** Appeal-batch gas ceiling (FHE-free, but proxy + court round re-init). */
const APPEAL_GAS_BUDGET = 1_200_000n;

/** Pre-fund `actor`'s burner for an upcoming appeal of `valueWei`. MUST run
 *  before the verdict that opens the appeal window — a top-up between verdict
 *  and appeal costs a block of the 90s window (JuryWiring rule 2). */
export function prefundAppeal(
  pc: PublicClient,
  actor: ProxyActor,
  valueWei: bigint,
): Promise<void> {
  return ensureFunds(
    pc,
    actor.walletClient,
    actor.burner.address as Address,
    valueWei,
    APPEAL_GAS_BUDGET,
  );
}

/** File `appeal(escrowId, Small)` through `actor`'s proxy at `valueWei`
 *  (`2×/4× courtCost` for a majority-loser appeal, 0 for the buyer tie
 *  appeal). The burner must already be funded (`prefundAppeal`, before the
 *  window opened); the residual `ensureFunds` here only fires on drift. */
export async function appealViaProxy(
  pc: PublicClient,
  actor: ProxyActor,
  escrowId: bigint,
  valueWei: bigint,
): Promise<void> {
  await ensureFunds(pc, actor.walletClient, actor.burner.address as Address, valueWei, APPEAL_GAS_BUDGET);
  const calls = [
    {
      to: GATE as Address,
      value: valueWei,
      data: encodeFunctionData({
        abi: GATE_ABI,
        functionName: "appeal",
        args: [escrowId, COURT_TIER.Small],
      }),
    },
  ];
  const hash = await actor.burnerClient.writeContract({
    address: actor.proxyAddr,
    abi: BurnerProxy.abi,
    functionName: "executeBatch",
    args: [calls],
    value: valueWei,
    account: actor.burnerClient.account!,
    chain: sepolia,
  });
  await pc.waitForTransactionReceipt({ hash });
}

/** Wait out the escrow's appeal/retrial window, then run one of the three
 *  permissionless gate terminators from `sender`. */
export async function settleAfterWindow(
  pc: PublicClient,
  sender: WalletClient,
  escrowId: bigint,
  terminator: "finalizeIfAppealWindowClosed" | "executeAppealFallback" | "triggerDefaultFinalization",
): Promise<void> {
  const escrow = await getEscrow(pc, escrowId);
  await waitForChainTimestamp(pc, BigInt(escrow.retrialDeadline), { timeoutMs: 180_000 });
  const hash = await sender.writeContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: terminator,
    args: [escrowId],
    account: sender.account!,
    chain: sepolia,
  });
  await pc.waitForTransactionReceipt({ hash });
}

/** `appealContributions(disputeId, round)` struct read. */
export async function appealContribution(pc: PublicClient, disputeId: bigint, round: number) {
  const [appellant, ownTopUpWei, contingentToOpponentWei] = await pc.readContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "appealContributions",
    args: [disputeId, round],
  });
  return { appellant, ownTopUpWei, contingentToOpponentWei };
}

// ── userDecrypt (juror content access, M16.1) ──

/** Relayer `userDecrypt` of an FHE handle as `account` — the Node-side mirror
 *  of the app's buyer-receive path (`fhe-recover.ts`). Succeeds only when the
 *  account holds an on-chain `FHE.allow` for the handle; the relayer rejects
 *  everyone else (the case suites assert both directions). */
export async function userDecryptHandle(
  account: PrivateKeyAccount,
  handle: Hex,
  contractAddress: Address = GATE as Address,
): Promise<bigint> {
  const instance = await fhevmInstance();
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 1;
  const eip712 = instance.createEIP712(publicKey, [contractAddress], startTimestamp, durationDays);
  const signature = await account.signTypedData({
    domain: eip712.domain,
    types: eip712.types,
    primaryType: eip712.primaryType,
    message: eip712.message,
  } as unknown as Parameters<typeof account.signTypedData>[0]);
  const results = (await instance.userDecrypt(
    [{ handle, contractAddress }],
    privateKey,
    publicKey,
    signature,
    [contractAddress],
    account.address,
    startTimestamp,
    durationDays,
  )) as Record<string, bigint | boolean | string>;
  const raw = results[handle] ?? results[handle.toLowerCase()] ?? Object.values(results)[0];
  if (raw === undefined) throw new Error("userDecrypt returned no result for handle");
  return typeof raw === "bigint" ? raw : BigInt(raw as string);
}

// ── funding hygiene: pendingWithdrawals + platform fee store ──

/** Drain the caller's gate `pendingWithdrawals` (no-op when empty). Returns
 *  the amount drained. Dispute traces park every refund here — drain between
 *  groups so wallet balances stay assertable and float stays usable. */
export async function drainPendingWithdrawals(pc: PublicClient, wc: WalletClient): Promise<bigint> {
  const pending = await pc.readContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "getPendingBalance",
    args: [wc.account!.address],
  });
  if (pending === 0n) return 0n;
  const hash = await wc.writeContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "withdrawFromEscrow",
    args: [],
    account: wc.account!,
    chain: sepolia,
  });
  await pc.waitForTransactionReceipt({ hash });
  return pending;
}

/** Drain `feeStoreBalanceWei` via the admin's `ogWithdraw` and return the
 *  amount (admin balance delta + gas). The fee store has NO public getter —
 *  this round-trip is the only read, so cases zero the baseline with it and
 *  measure platform credit as the next drain's return. Returns 0n when the
 *  store is already empty (`FeeBalanceIs0`). */
export async function drainFeeStore(pc: PublicClient, admin: WalletClient): Promise<bigint> {
  const addr = admin.account!.address;
  const before = await pc.getBalance({ address: addr });
  let hash: Hex;
  try {
    hash = await admin.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "ogWithdraw",
      args: [],
      account: admin.account!,
      chain: sepolia,
    });
  } catch (err) {
    if (/FeeBalanceIs0/.test(String(err))) return 0n;
    throw err;
  }
  const receipt = await pc.waitForTransactionReceipt({ hash });
  const gas = receipt.gasUsed * receipt.effectiveGasPrice;
  const after = await pc.getBalance({ address: addr });
  return after - before + gas;
}

// ── case-11 helper: court extraData blob ──

/** ERC-792 extraData `(uint256 courtCostWei, CourtTier tier)` encoder. */
export function courtExtraData(courtCostWei: bigint, tier: number): Hex {
  return encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint8" }],
    [courtCostWei, tier],
  );
}
