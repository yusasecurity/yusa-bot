import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { TooManyLogs, type ApprovalReport, type ApprovalSource, type Log, type OpenApproval } from "./approvals.ts";
import { formatAlert, formatDigest, MAX_SPAN, watchStep } from "./watch.ts";
import { Bot, type Chain } from "./handlers.ts";
import { Store } from "./store.ts";

const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925" as Hex;
const FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31" as Hex;
const ME = "0x1111111111111111111111111111111111111111" as Address;
const OTHER = "0x2222222222222222222222222222222222222222" as Address;
const TOKEN = "0xAaAaAaAaaAaAaaaAaAAAAAAAAaaaAaAaAaaAaaAa" as Address;
const DRAINER = "0x9f2C6E0B5A1D4C7E8F3a2b1c0d9E8f7a6B5c4d3E" as Address;
const DEX = "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" as Address;
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;
const pad = (a: string) => ("0x" + a.slice(2).toLowerCase().padStart(64, "0")) as Hex;
const amount = (n: bigint) => pad("0x" + n.toString(16));
const MAX = 2n ** 256n - 1n;

const approve = (owner: Address, spender: Address, n: bigint, block: bigint): Log & { block: bigint } =>
  ({ address: TOKEN, topics: [APPROVAL, pad(owner), pad(spender)], data: amount(n), transactionHash: pad("0x" + block.toString(16)), block });
const forAll = (owner: Address, op: Address, on: boolean, block: bigint): Log & { block: bigint } =>
  ({ address: TOKEN, topics: [FOR_ALL, pad(owner), pad(op)], data: amount(on ? 1n : 0n), block });

function source(logs: (Log & { block: bigint })[], head = 1_000n, maxPerQuery = Infinity, p2: (Log & { block: bigint })[] = []) {
  const queries: { owners: Address[]; from: bigint; to: bigint }[] = [];
  const pick = (list: (Log & { block: bigint })[], owners: Address[], from: bigint, to: bigint) => {
    const set = new Set(owners.map((o) => pad(o)));
    return list.filter((l) => l.block >= from && l.block <= to && set.has(l.topics[1]));
  };
  const src: ApprovalSource = {
    head: async () => head,
    logs: async () => [],
    logsFor: async (owners, from, to) => {
      queries.push({ owners, from, to });
      const hit = pick(logs, owners, from, to);
      if (hit.length > maxPerQuery) throw new TooManyLogs();
      return hit;
    },
    permit2LogsFor: async (owners, from, to) => pick(p2, owners, from, to),
    call: async () => "0x",
    isContract: async (a) => [DEX.toLowerCase(), PERMIT2.toLowerCase(), TOKEN.toLowerCase()].includes(a.toLowerCase()),
  };
  return { src, queries };
}

test("watch: alerts on grants to a plain wallet only; contracts, Permit2, revokes and other wallets stay quiet", async () => {
  const { src } = source([
    approve(ME, DRAINER, 5n, 900n),
    approve(ME, DEX, MAX, 901n),
    approve(ME, DEX, 100n, 902n),
    approve(ME, PERMIT2, MAX, 903n),
    approve(ME, DRAINER, 0n, 904n),
    forAll(ME, DRAINER, false, 905n),
    approve(OTHER, DRAINER, MAX, 906n),
  ]);
  const { alerts, next } = await watchStep([ME], 800n, src);
  assert.equal(next, 1_001n);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].spender.toLowerCase(), DRAINER.toLowerCase());
  assert.equal(alerts[0].spenderIsWallet, true);
  assert.equal(alerts[0].unlimited, false);
  assert.match(formatAlert(alerts[0]), /approved part of your 0xaaaa…aaaa to/i);
  assert.match(formatAlert(alerts[0]), /plain WALLET, not a contract/);
  assert.match(formatAlert(alerts[0]), /\/watch off/);
});

test("watch: a failed code lookup keeps the window for the next poll instead of dropping the alert", async () => {
  const W2 = "0x3333333333333333333333333333333333333333" as Address;
  const { src } = source([approve(ME, W2, MAX, 960n)]);
  let fail = true;
  const real = src.isContract;
  src.isContract = async (a) => {
    if (fail) throw new Error("rpc down");
    return real(a);
  };
  const first = await watchStep([ME], 900n, src);
  assert.equal(first.alerts.length, 0);
  assert.equal(first.next, 900n, "not advanced");
  fail = false;
  const second = await watchStep([ME], first.next, src);
  assert.equal(second.alerts.length, 1);
  assert.match(formatAlert(second.alerts[0]), /approved unlimited/);
});

test("watch: a Permit2 grant to a wallet alerts; to a router, or with amount 0, it stays quiet", async () => {
  const P2_PERMIT = "0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec" as Hex;
  const P2_APPROVAL = "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b" as Hex;
  const p2 = (topic: Hex, spender: Address, n: bigint, block: bigint): Log & { block: bigint } =>
    ({ address: PERMIT2, topics: [topic, pad(ME), pad(TOKEN), pad(spender)], data: (amount(n) + "0".repeat(64)) as Hex, transactionHash: pad("0x" + block.toString(16)), block });
  const { src } = source([], 1_000n, Infinity, [
    p2(P2_PERMIT, DRAINER, 2n ** 160n - 1n, 910n),
    p2(P2_APPROVAL, DEX, 2n ** 160n - 1n, 911n),
    p2(P2_APPROVAL, DRAINER, 0n, 912n),
  ]);
  const { alerts } = await watchStep([ME], 900n, src);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "permit2");
  assert.equal(alerts[0].token.toLowerCase(), TOKEN.toLowerCase(), "token comes from topic 2, not the Permit2 address");
  assert.equal(alerts[0].unlimited, true);
  const out = formatAlert(alerts[0]);
  assert.match(out, /Permit2 permission/);
  assert.match(out, /from a signature/);
  assert.match(out, /plain WALLET/);
});

test("watch: setApprovalForAll to a wallet alerts", async () => {
  const { src } = source([forAll(ME, DRAINER, true, 950n)]);
  const { alerts } = await watchStep([ME], 900n, src);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "forAll");
  assert.match(formatAlert(alerts[0]), /all tokens of/);
});

test("watch: a long gap is capped, a busy window is split, nobody watched means no log query", async () => {
  const { src, queries } = source([approve(ME, DRAINER, 1n, 10n)], 100_000n);
  const r = await watchStep([ME], 1n, src);
  assert.equal(queries[0].from, 100_000n + 1n - MAX_SPAN, "old blocks are skipped, not replayed");
  assert.equal(r.alerts.length, 0);

  const busy = source([approve(ME, DRAINER, 1n, 950n), approve(ME, DRAINER, 2n, 990n)], 1_000n, 1);
  busy.src.isContract = async () => false;
  const s = await watchStep([ME], 900n, busy.src);
  assert.equal(s.alerts.length, 2);
  assert.equal(busy.queries.length, 3);

  const idle = source([]);
  assert.equal((await watchStep([], 5n, idle.src)).next, 1_001n);
  assert.equal(idle.queries.length, 0);
});

test("/watch needs a linked wallet in a private chat, and unlink turns it off", async () => {
  const chain = { approvals: source([]).src } as unknown as Chain;
  const store = new Store(join(mkdtempSync(join(tmpdir(), "yusa-watch-")), "state.json"));
  const bot = new Bot(store, chain, { gatingToken: TOKEN, minHold: 1, freePerDay: 2, holderPerDay: 5, linkPage: "https://x" });
  assert.match((await bot.handle({ userId: 7, private: false }, "/watch on"))!, /private chat/);
  assert.match((await bot.handle({ userId: 7, private: true }, "/watch on"))!, /Link the wallet first/);
  store.user(7).address = ME;
  assert.match((await bot.handle({ userId: 7, private: true }, "/watch on"))!, /alerts are ON/);
  assert.deepEqual(bot.watched(), [{ userId: 7, address: ME }]);
  assert.match((await bot.handle({ userId: 7, private: true }, "/watch"))!, /ON for/);
  await bot.handle({ userId: 7, private: true }, "/unlink");
  assert.deepEqual(bot.watched(), []);
});

const report = (open: OpenApproval[]): ApprovalReport =>
  ({ open, scannedFrom: 0n, head: 1_000n, historyComplete: true, pairsChecked: open.length, pairsSeen: open.length });

test("digest: a clean wallet is never messaged", () => {
  assert.equal(formatDigest(ME, report([])), null);
  assert.equal(
    formatDigest(ME, report([{ token: TOKEN, spender: DEX, kind: "erc20", amount: 5n, unlimited: false, spenderIsWallet: false }])),
    null,
    "a limited approval to a contract is not worth a nudge",
  );
});

test("digest: lists plain-wallet grants and unlimited contract approvals, skips known spenders", () => {
  const out = formatDigest(ME, report([
    { token: TOKEN, spender: DRAINER, kind: "erc20", amount: MAX, symbol: "YUSA", unlimited: true, spenderIsWallet: true },
    { token: TOKEN, spender: DEX, kind: "erc20", amount: MAX, unlimited: true, spenderIsWallet: false },
    { token: TOKEN, spender: PERMIT2, kind: "erc20", amount: MAX, unlimited: true, spenderIsWallet: false },
  ]));
  assert.ok(out);
  assert.match(out!, /1 approval to a plain WALLET/);
  assert.match(out!, new RegExp(DRAINER));
  assert.match(out!, /all of|unlimited \$YUSA/);
  assert.match(out!, /1 unlimited approval to other contracts/);
  assert.doesNotMatch(out!, new RegExp(PERMIT2), "Permit2 is a known spender, not flagged");
  assert.match(out!, /\/watch off/);
});
