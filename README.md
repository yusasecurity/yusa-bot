# YUSA bot

Telegram bot for [YUSA](https://github.com/yusasecurity/yusa), the prompt-injection firewall for AI agents. Live at [@yusasecuritybot](https://t.me/yusasecuritybot).

| Command | What it does |
|---|---|
| `/scan <text>` | Scans text for prompt injection: hidden Unicode, look-alike letters, fake system prompts, drain and exfiltration orders. In a private chat, just send the text. |
| `/ca <address>` | Scans a Robinhood Chain token. For Pons launches it reads the description and socials from the launch transaction, the text an agent would read. |
| `/url <link>` | Fetches a public web page and scans what an agent would read from it, including HTML comments and text hidden with CSS. In a private chat, just send the link. |
| `/tx <hash>` | Explains what a Robinhood Chain transaction does to your tokens: approvals (flags unlimited ones and approvals to a plain wallet, the drainer pattern), transfers, setApprovalForAll, permit and Permit2. Before signing: `/tx <contract> <calldata>`. Reads calldata only; it does not simulate. |
| `/approvals <wallet>` | Lists token approvals still open on a wallet, grouped by spender: approvals to a plain wallet (the drainer pattern) first, then unlimited ones to unknown contracts, then routine ones like Permit2. Reads the live allowance, so revoked approvals are not listed. Says how much history it covered. Needs `LOGS_RPC_URL`. One per user per minute. |
| `/guard on` | Group admins: the bot checks every token address, link and transaction hash members post, plus text hidden in a message, and warns about pasted private keys or seed phrases. It only replies when something looks wrong. Needs Group Privacy off in @BotFather, or the bot as a group admin. 200 checks per group per day. |
| `/watch on` | Messages you when your linked wallet approves a plain wallet to spend its tokens, by `approve`, `setApprovalForAll` or a Permit2 signature. Approvals to contracts and revokes stay quiet. Needs a linked wallet and `LOGS_RPC_URL`. |
| `/me` | Your tier and scans left today. |
| `/link <wallet>` | Links a wallet for the holder tier. |

In a private chat you can skip the commands: send a token address, a wallet address, a link, a transaction hash or any text.

Free: 5 scans a day. Holding the configured amount of $YUSA in a linked wallet raises the limit. YUSA itself stays free and open source; holding the token is not required to use it.

## Sharing a scan

A token scan in a private chat comes with a **Share this scan** button. It opens Telegram's share sheet with a link of the form `t.me/<bot>?start=ca_<address>`. Whoever opens it gets a fresh scan of that token, counted against their own daily limit, so a shared result can't go stale or be faked. Only `ca_` and `w_` followed by a 40-hex address are accepted; anything else shows the normal welcome.

A wallet check comes with **Tell a friend to check theirs**. That link opens the bot and nothing else: your wallet address is never put in a shared link or its text.

## Wallet linking

The bot asks for a signature, never a transaction, approval, private key or seed phrase. `/link` returns a message and a link to [yusasecurity.xyz/link.html](https://yusasecurity.xyz/link.html), which only calls `personal_sign`, only signs the bot's exact message template, and makes no network requests. The bot checks the signature with `verifyMessage` (EOA and ERC-1271), then reads the balance on-chain. A signature is bound to one Telegram user, one wallet, a nonce and a 15-minute expiry, and one wallet links to one Telegram account at a time.

## `/url` and fetching untrusted links

Anyone can send the bot a link, so the fetcher refuses anything a public page has no business reaching:

- http and https only, ports 80 and 443, no credentials in the URL;
- no private, loopback, link-local, CGNAT, multicast or reserved addresses, including IPv4-mapped IPv6 and this host's own addresses, and no local names (`localhost`, `.local`, `.internal`);
- the check runs on the resolved address at connect time, so a public name that resolves to a private address (`localtest.me`, DNS rebinding) is refused, and so is a name with any private record;
- every redirect is checked again (at most 3), the body is capped at 1 MB and 8 seconds, and only text content types are read.

Script, style and inline SVG bodies are not scanned, because browsing tools do not hand them to the model. Pages that write about prompt injection quote attack phrases and will score high; when every finding is in visible text, the reply says so.

## Run it

The bot imports the YUSA engine from a sibling checkout, so clone both side by side:

```bash
git clone https://github.com/yusasecurity/yusa
git clone https://github.com/yusasecurity/yusa-bot
cd yusa-bot && npm install
cp .env.example .env   # add TELEGRAM_BOT_TOKEN from @BotFather
npm test
node src/bot.ts        # Node 22.6+ runs the TypeScript directly
```

`.env` keys: `TELEGRAM_BOT_TOKEN`, `YUSA_TOKEN` (gating token address), `YUSA_MIN_HOLD`, `FREE_PER_DAY`, `HOLDER_PER_DAY`, `LINK_PAGE`, optional `RPC_URL`. State (update offset, linked wallets, daily counts) lives in `data/state.json`, written atomically with mode 600. One runtime dependency: [viem](https://viem.sh).

Typecheck (the test runner strips types without checking them): `npx tsc -p .` with `@types/node` available.

## License

MIT
