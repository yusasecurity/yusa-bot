import { getAddress, hexToBigInt, type Address, type Hex } from "viem";
import { APPROVAL, APPROVAL_FOR_ALL, KNOWN_SPENDERS, PERMIT2, PERMIT2_APPROVAL, PERMIT2_PERMIT, UNLIMITED, TooManyLogs, type ApprovalReport, type ApprovalSource, type Log, type OpenApproval } from "./approvals.ts";

export interface Alert {
  owner: Address;
  token: Address;
  spender: Address;
  kind: "erc20" | "forAll" | "permit2";
  unlimited: boolean;
  spenderIsWallet: boolean;
  tx?: Hex;
}

export interface WatchStep {
  alerts: Alert[];
  /** Next block to read from. */
  next: bigint;
}

// Max blocks per poll (~11 s per 100 blocks at 0.11 s per block); a longer gap is skipped, not replayed.
export const MAX_SPAN = 6_000n;
const MAX_OWNERS_PER_QUERY = 200;

// Spender code rarely changes, and each lookup is a ~1.4 s RPC round trip.
const IS_CONTRACT = new Map<string, boolean>();
const CACHE_MAX = 20_000;

/**
 * Reads new Approval / ApprovalForAll logs for the watched wallets from `from` to head and alerts on
 * grants to a plain wallet, the drainer pattern. Grants to contracts stay quiet: on Robinhood Chain the
 * busiest router got unlimited approvals from 611 wallets in 93 minutes, so they are routine.
 */
export async function watchStep(owners: Address[], from: bigint, src: ApprovalSource): Promise<WatchStep> {
  const head = await src.head();
  if (!owners.length || !src.logsFor || from > head) return { alerts: [], next: head + 1n };
  if (head - from + 1n > MAX_SPAN) from = head + 1n - MAX_SPAN;

  const read = async (q: (o: Address[], f: bigint, t: bigint) => Promise<Log[]>, batch: Address[]) => {
    try {
      return await q(batch, from, head);
    } catch (e) {
      if (!(e instanceof TooManyLogs)) throw e;
      // Busy window: split once; the halves cover the same range.
      const mid = from + (head - from) / 2n;
      return [...(await q(batch, from, mid)), ...(await q(batch, mid + 1n, head))];
    }
  };
  const logs: Log[] = [];
  for (let i = 0; i < owners.length; i += MAX_OWNERS_PER_QUERY) {
    const batch = owners.slice(i, i + MAX_OWNERS_PER_QUERY);
    logs.push(...(await read(src.logsFor.bind(src), batch)));
    if (src.permit2LogsFor) logs.push(...(await read(src.permit2LogsFor.bind(src), batch)));
  }

  const candidates: Alert[] = [];
  for (const l of logs) {
    if (l.topics.length < 3) continue;
    const isPermit2 = l.address.toLowerCase() === PERMIT2.toLowerCase() && (l.topics[0] === PERMIT2_PERMIT || l.topics[0] === PERMIT2_APPROVAL);
    if (isPermit2) {
      if (l.topics.length !== 4) continue;
      const amt = l.data && l.data !== "0x" ? hexToBigInt(l.data.slice(0, 66) as Hex) : 0n;
      if (amt === 0n) continue;
      candidates.push({
        owner: getAddress("0x" + l.topics[1].slice(26)),
        token: getAddress("0x" + l.topics[2].slice(26)),
        spender: getAddress("0x" + l.topics[3].slice(26)),
        kind: "permit2",
        unlimited: amt >= UNLIMITED,
        spenderIsWallet: false,
        tx: l.transactionHash,
      });
      continue;
    }
    const isForAll = l.topics[0] === APPROVAL_FOR_ALL;
    if (!isForAll && !(l.topics[0] === APPROVAL && l.topics.length === 3)) continue;
    const raw = l.data && l.data !== "0x" ? hexToBigInt(l.data.slice(0, 66) as Hex) : 0n;
    if (raw === 0n) continue;
    const spender = getAddress("0x" + l.topics[2].slice(26));
    if (KNOWN_SPENDERS[spender.toLowerCase()]) continue;
    candidates.push({
      owner: getAddress("0x" + l.topics[1].slice(26)),
      token: getAddress(l.address),
      spender,
      kind: isForAll ? "forAll" : "erc20",
      unlimited: isForAll || raw >= UNLIMITED,
      spenderIsWallet: false,
      tx: l.transactionHash,
    });
  }

  const unknown = [...new Set(candidates.map((c) => c.spender.toLowerCase()))].filter((k) => !IS_CONTRACT.has(k));
  const checked = await Promise.all(unknown.map(async (k) => {
    try {
      return [k, await src.isContract(getAddress(k))] as const;
    } catch {
      return [k, null] as const;
    }
  }));
  if (IS_CONTRACT.size > CACHE_MAX) IS_CONTRACT.clear();
  const failed = new Set<string>();
  for (const [k, v] of checked) v === null ? failed.add(k) : IS_CONTRACT.set(k, v);
  // A failed lookup is retried next poll by not advancing past this window.
  if (failed.size) return { alerts: [], next: from };
  const alerts: Alert[] = [];
  for (const c of candidates) {
    c.spenderIsWallet = !IS_CONTRACT.get(c.spender.toLowerCase());
    if (c.spenderIsWallet) alerts.push(c);
  }
  return { alerts, next: head + 1n };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function formatAlert(a: Alert): string {
  const what = a.kind === "forAll" ? `all tokens of ${short(a.token)}` : a.unlimited ? `unlimited ${short(a.token)}` : `part of your ${short(a.token)}`;
  const head = a.kind === "permit2"
    ? `A Permit2 permission from your wallet ${short(a.owner)} was just used: ${a.spender} may now spend ${a.unlimited ? "unlimited" : "part of your"} ${short(a.token)} through Permit2. These come from a signature, so you may not have sent a transaction.`
    : `Your wallet ${short(a.owner)} just approved ${what} to ${a.spender}.`;
  return [
    "YUSA approval alert",
    "",
    head,
    "That spender is a plain WALLET, not a contract. This is how drainers take tokens. If you did not mean to, revoke it now at revoke.cash and move funds to a new wallet.",
    a.tx ? `Tx: ${a.tx}` : "",
    "",
    "Turn these alerts off with /watch off.",
  ].filter((l, i, arr) => l !== "" || arr[i - 1] !== "").join("\n");
}

const tokenOf = (o: OpenApproval) => (o.symbol ? "$" + o.symbol : short(o.token));

/**
 * The once-a-day digest of approvals still open on a watched wallet. Live grants stream through
 * `formatAlert`; this is the standing picture. Returns null when nothing is worth a nudge, so a clean
 * wallet is never messaged.
 */
export function formatDigest(owner: Address, r: ApprovalReport): string | null {
  const wallets = r.open.filter((o) => o.spenderIsWallet);
  const unlimited = r.open.filter((o) => !o.spenderIsWallet && !KNOWN_SPENDERS[o.spender.toLowerCase()] && o.unlimited);
  if (!wallets.length && !unlimited.length) return null;

  const lines = [
    "YUSA daily approval check",
    "",
    `Still open on your wallet ${short(owner)}:`,
    "",
  ];
  if (wallets.length) {
    lines.push(`⚠ ${wallets.length} approval${wallets.length === 1 ? "" : "s"} to a plain WALLET, not a contract — the drainer pattern:`);
    for (const o of wallets.slice(0, 5)) lines.push(`- ${o.spender} can spend ${o.kind === "forAll" ? "all of " + tokenOf(o) : o.unlimited ? "unlimited " + tokenOf(o) : tokenOf(o)}`);
    if (wallets.length > 5) lines.push(`- …and ${wallets.length - 5} more`);
    lines.push("");
  }
  if (unlimited.length) {
    lines.push(`${unlimited.length} unlimited approval${unlimited.length === 1 ? "" : "s"} to other contracts — fine if you still use them:`);
    for (const o of unlimited.slice(0, 5)) lines.push(`- ${short(o.spender)}: unlimited ${tokenOf(o)}`);
    if (unlimited.length > 5) lines.push(`- …and ${unlimited.length - 5} more`);
    lines.push("");
  }
  lines.push(
    "Revoke anything you no longer use at revoke.cash. Run /approvals for the full list.",
    "This is a once-a-day summary; /watch off to stop it.",
  );
  return lines.join("\n");
}
