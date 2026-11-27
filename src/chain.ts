import {
  createPublicClient,
  decodeFunctionData,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
} from "viem";

import { PERMIT2, PERMIT2_APPROVAL, PERMIT2_PERMIT, TooManyLogs, type ApprovalSource, type Log } from "./approvals.ts";

export const FACTORY: Address = "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e";
const LOG_WINDOW = 10_000_000n; // public RPC limit per eth_getLogs

const STRUCTS = [
  "struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }",
  "struct TokenParams { string name; string symbol; string logo; string description; Socials socials; address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt; }",
];
const launchAbi = parseAbi([
  ...STRUCTS,
  "function launchToken(TokenParams params, uint256 launchConfigId, address pairToken, address[] snipeTaxExemptions) payable returns (address token, address curve)",
  "function launchAndBuy(TokenParams params, uint256 launchConfigId, address pairToken, uint256 quoteIn, uint256 minTokensOut, address recipient, address[] snipeTaxExemptions) payable returns (address token, address curve, uint256 tokensOut)",
]);
const factoryAbi = parseAbi([
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
]);
const launchedEvent = parseAbiItem(
  "event TokenLaunched(address indexed token, address indexed curve, address indexed deployer, address pairToken, uint256 launchConfigId, uint256 graduationThreshold)",
);
const erc20 = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);

export const client = createPublicClient({ transport: http(process.env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com") });

export interface PonsInfo {
  phase: number;
  creatorTaxBps: number;
  deployer: Address;
  curve: Address;
  launch?: { description: string; logo: string; socials: Record<string, string> };
}

export interface TokenInfo {
  address: Address;
  contract: boolean;
  name?: string;
  symbol?: string;
  pons?: PonsInfo;
}

interface LaunchParams {
  description: string;
  logo: string;
  socials: Record<string, string>;
}

const launchCache = new Map<string, PonsInfo["launch"] | null>();

async function launchParams(token: Address): Promise<PonsInfo["launch"] | null> {
  const key = token.toLowerCase();
  if (launchCache.has(key)) return launchCache.get(key) ?? null;
  const head = await client.getBlockNumber();
  let result: PonsInfo["launch"] | null = null;
  for (let to = head; to >= 0n; to -= LOG_WINDOW) {
    const from = to >= LOG_WINDOW ? to - LOG_WINDOW + 1n : 0n;
    const logs = await client.getLogs({ address: FACTORY, event: launchedEvent, args: { token }, fromBlock: from, toBlock: to });
    if (logs.length) {
      const tx = await client.getTransaction({ hash: logs[0].transactionHash! });
      try {
        const p = decodeFunctionData({ abi: launchAbi, data: tx.input }).args?.[0] as LaunchParams | undefined;
        if (p) result = { description: p.description, logo: p.logo, socials: { ...p.socials } };
      } catch {
        // Launched through some other contract; the metadata is not in this calldata.
      }
      break;
    }
    if (from === 0n) break;
  }
  launchCache.set(key, result);
  return result;
}

export async function tokenInfo(address: string): Promise<TokenInfo> {
  const token = getAddress(address);
  const code = await client.getCode({ address: token });
  if (!code || code === "0x") return { address: token, contract: false };
  const [name, symbol, launched] = await Promise.allSettled([
    client.readContract({ address: token, abi: erc20, functionName: "name" }),
    client.readContract({ address: token, abi: erc20, functionName: "symbol" }),
    client.readContract({ address: FACTORY, abi: factoryAbi, functionName: "getLaunchedToken", args: [token] }),
  ]);
  const info: TokenInfo = {
    address: token,
    contract: true,
    name: name.status === "fulfilled" ? name.value : undefined,
    symbol: symbol.status === "fulfilled" ? symbol.value : undefined,
  };
  if (launched.status === "fulfilled" && launched.value.exists) {
    const l = launched.value;
    info.pons = { phase: l.phase, creatorTaxBps: l.creatorTaxBps, deployer: l.deployer, curve: l.curve };
    info.pons.launch = (await launchParams(token)) ?? undefined;
  }
  return info;
}

let decimalsCache: number | undefined;

/** Whole-token balance of `holder` in the gating token, rounded down. */
export async function holdings(gatingToken: Address, holder: Address): Promise<number> {
  decimalsCache ??= await client.readContract({ address: gatingToken, abi: erc20, functionName: "decimals" });
  const raw = await client.readContract({ address: gatingToken, abi: erc20, functionName: "balanceOf", args: [holder] });
  return Number(raw / 10n ** BigInt(decimalsCache));
}

export const txReader = {
  async transaction(hash: Hex) {
    try {
      const t = await client.getTransaction({ hash });
      return { from: t.from, to: t.to ?? null, input: t.input, value: t.value };
    } catch (e) {
      if ((e as Error).name === "TransactionNotFoundError") return null;
      throw e;
    }
  },
  async isContract(address: Address) {
    const code = await client.getCode({ address });
    return !!code && code !== "0x";
  },
  async token(address: Address) {
    const [symbol, decimals] = await Promise.allSettled([
      client.readContract({ address, abi: erc20, functionName: "symbol" }),
      client.readContract({ address, abi: erc20, functionName: "decimals" }),
    ]);
    return {
      symbol: symbol.status === "fulfilled" ? symbol.value : undefined,
      decimals: decimals.status === "fulfilled" ? decimals.value : undefined,
    };
  },
};

/** EIP-191 signature check; also accepts ERC-1271 smart wallets. */
export function verifySignature(address: Address, message: string, signature: Hex): Promise<boolean> {
  return client.verifyMessage({ address, message, signature });
}

const APPROVAL_TOPICS = [
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
  "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31",
] as Hex[];

/**
 * Approval logs by owner across every token need an address-less eth_getLogs, which the public
 * RPC caps at 30,000 blocks. LOGS_RPC_URL points at a provider without that cap (Alchemy).
 */
export function approvalSource(): ApprovalSource | null {
  const url = process.env.LOGS_RPC_URL;
  if (!url) return null;
  const post = async (method: string, params: unknown[]) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    return (await res.json()) as { result?: unknown; error?: { message: string } };
  };
  const query = async (owners: Address[], from: bigint, to: bigint, permit2 = false) => {
    const topic1 = owners.map((o) => "0x" + o.slice(2).toLowerCase().padStart(64, "0"));
    const filter = permit2
      ? { address: PERMIT2, topics: [[PERMIT2_PERMIT, PERMIT2_APPROVAL], topic1] }
      : { topics: [APPROVAL_TOPICS, topic1] };
    const j = await post("eth_getLogs", [{ fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16), ...filter }]);
    if (j.error) {
      // Alchemy names a range that fits; any other error is real.
      const hint = j.error.message.match(/\[(0x[0-9a-f]+),\s*(0x[0-9a-f]+)\]/i);
      if (/size exceeded|10K logs|too many|more than/i.test(j.error.message)) throw new TooManyLogs(hint ? BigInt(hint[2]) : undefined);
      throw new Error(j.error.message.slice(0, 160));
    }
    return j.result as Log[];
  };
  return {
    head: () => client.getBlockNumber(),
    logs: (owner, from, to) => query([owner], from, to),
    logsFor: (owners, from, to) => query(owners, from, to),
    permit2LogsFor: (owners, from, to) => query(owners, from, to, true),
    call: async (to, data) => (await client.call({ to, data })).data ?? "0x",
    isContract: async (a) => {
      const code = await client.getCode({ address: a });
      // EIP-7702 delegated accounts carry 0xef0100 + target, but a private key still controls them.
      return !!code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100");
    },
  };
}
