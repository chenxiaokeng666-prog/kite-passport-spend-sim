# kite-passport-spend-sim

Offline simulator for **Kite Agent Passport** spending sessions.

A Passport agent pays x402 services either from the owner's allowance or from a
spending session that the owner approves with a passkey. A session carries
limits such as `max_amount_per_tx`, `max_total_amount`, `ttl`, allowed assets and
`execution_constraints`. When a paid call breaks one of those rules, the Passport
backend refuses it with a documented code such as `session_rule_exceeded`,
`session_total_exceeded`, `session_endpoint_forbidden` or `session_asset_forbidden`.

This project reproduces that decision process locally, without a wallet, keys,
network calls or real payments: given a session policy and a sequence of x402
`402 Payment Required` challenges, it decides allow/deny, explains the decision
with the Passport error codes and recovery hints, and keeps a ledger.

> Status: **Day 1**. The x402 challenge parser and validator are implemented and
> tested. Session policy evaluation, the ledger, the CLI and reports are planned
> for the following days (see [Roadmap](#roadmap)).

## Why this relates to Kite AI

- **Kite Agent Passport payments.** Passport agents pay services that answer with
  an x402 `402` challenge; see the Passport docs:
  [Payments](https://docs.gokite.ai/passport/payments),
  [Allowance and sessions](https://docs.gokite.ai/passport/payments/allowance) and
  the [Service Provider Guide](https://docs.gokite.ai/passport/seller). The
  session error codes this simulator will emit are the ones in
  [Error Codes](https://docs.gokite.ai/reference/error-codes).
- **x402 wire formats.** The parser understands both forms an agent can receive:
  the x402 v1 JSON body with `accepts[].maxAmountRequired` (the shape shown in the
  Passport seller guide) and the x402 v2 `PAYMENT-REQUIRED` header carrying
  base64 JSON with `accepts[].amount` and CAIP-2 network ids
  ([x402 HTTP transport spec](https://github.com/coinbase/x402/blob/main/specs/transports-v2/http.md)).
- **Kite networks.** `src/networks.ts` includes Kite mainnet (`eip155:2366`,
  USDC.e, 6 decimals) and Kite testnet (`eip155:2368`, pieUSD, 18 decimals),
  using the constants published in
  [BrKDDD/kite-x402-hono `src/networks.ts`](https://github.com/BrKDDD/kite-x402-hono/blob/main/src/networks.ts)
  (one of the KiteAI incentive repositories). Known assets are annotated with
  symbol and decimals so later budget checks can compare amounts correctly.

Everything here is offline analysis of challenge data. A parsed challenge is a
price quote from a server, not proof that any payment was authorized or settled.

## Install and run

Requires Node.js 22.18+ (tests run TypeScript directly).

```bash
git clone https://github.com/chenxiaokeng666-prog/kite-passport-spend-sim.git
cd kite-passport-spend-sim
npm ci
npm run check   # typecheck + tests + build
```

Use it as a library after `npm run build`:

```js
import { parseChallengeResponse } from "./dist/index.js";
import { readFileSync } from "node:fs";

const challenge = readFileSync("test/fixtures/v2-header-kite.json", "utf8");
const result = parseChallengeResponse({
  status: 402,
  headers: { "payment-required": Buffer.from(challenge).toString("base64") },
});

if (result.ok) {
  for (const r of result.challenge.requirements) {
    console.log(r.networkId, r.amount, r.assetProfile?.symbol, "->", r.payTo);
  }
} else {
  console.log(result.issues.map((i) => i.code + " at " + i.path));
}
```

## Day 1: x402 challenge parser and validator

Exports (`src/index.ts`):

| Function | Purpose |
| --- | --- |
| `parseChallengeResponse({ status, headers, body }, options?)` | Parse an HTTP 402 response from its `PAYMENT-REQUIRED` header and/or JSON body. |
| `parseChallengeObject(value, options?)` | Validate an already decoded challenge object (e.g. a fixture). |
| `decodeBase64Strict(text)` | Canonical base64 decoding (rejects bad padding and non-canonical trailing bits). |
| `resolveNetwork(name)` | Map legacy x402 names (`base`, `kite-testnet`, ...) or CAIP-2 ids to a network profile. |
| `isKiteRequirement(requirement)` | Whether a requirement is on Kite mainnet or testnet. |

Each valid `accepts[]` entry becomes a `NormalizedRequirement` with `scheme`,
the advertised `network` plus canonical `networkId`, `asset` (with
`assetProfile` when known), `amount` as a canonical decimal string and
`amountAtomic` as `bigint`, `payTo`, and `maxTimeoutSeconds`. When some
alternatives are invalid, the valid ones are still returned and the rejected
indexes are listed in `rejectedIndexes`.

Validation rules:

- HTTP status must be 402; the challenge must be a JSON object with
  `x402Version` 1 or 2 and a non-empty `accepts` array (at most 100 entries).
- The header must be canonical base64 of UTF-8 JSON; decoded challenges and
  bodies are limited to 64 KiB. If the header and body carry different
  challenges, the result is `CHALLENGE_SOURCE_CONFLICT`.
- `scheme` must be supported (`exact` by default, the scheme Passport uses).
- `network` must be a known legacy name or a CAIP-2 id; v2 challenges must use
  CAIP-2 unless `strictV2NetworkFormat: false`.
- `asset` and `payTo` must be 20-byte EVM addresses on `eip155` networks
  (zero address rejected), or base58 on `solana` networks.
- Amounts must be canonical positive decimal strings of atomic units within
  uint256; `amount` and `maxAmountRequired` must agree if both are present.
- `maxTimeoutSeconds` (the server's payment window) must be a positive integer,
  at most 86400 by default.

### Structured issue codes

| Code | Meaning |
| --- | --- |
| `NOT_PAYMENT_REQUIRED` | Response status is not 402 |
| `CHALLENGE_MISSING` | Neither header nor body carries a challenge |
| `CHALLENGE_TOO_LARGE` | Header or body exceeds the size limit |
| `HEADER_INVALID_BASE64` | `PAYMENT-REQUIRED` is not canonical base64 UTF-8 |
| `BODY_INVALID_JSON` | Body or decoded header is not valid JSON |
| `CHALLENGE_NOT_OBJECT`, `VERSION_MISSING`, `VERSION_UNSUPPORTED` | Envelope problems |
| `VERSION_TRANSPORT_MISMATCH` | Warning: v2 in body or v1 in header |
| `CHALLENGE_SOURCE_CONFLICT` | Header and body disagree |
| `ACCEPTS_MISSING`, `ACCEPTS_EMPTY`, `ACCEPTS_TOO_MANY`, `NO_VALID_REQUIREMENT` | `accepts` problems |
| `RESOURCE_INVALID` | Warning: malformed v2 `resource` metadata |
| `REQUIREMENT_NOT_OBJECT` | An `accepts[]` entry is not an object |
| `SCHEME_MISSING`, `SCHEME_UNSUPPORTED` | Scheme problems |
| `NETWORK_MISSING`, `NETWORK_INVALID`, `NETWORK_FORMAT_MISMATCH` | Network problems |
| `ASSET_MISSING`, `ASSET_INVALID`, `ASSET_ZERO_ADDRESS` | Asset problems |
| `AMOUNT_MISSING`, `AMOUNT_INVALID`, `AMOUNT_ZERO`, `AMOUNT_EXCEEDS_UINT256`, `AMOUNT_FIELDS_CONFLICT` | Amount problems |
| `PAYTO_MISSING`, `PAYTO_INVALID`, `PAYTO_ZERO_ADDRESS` | Recipient problems |
| `TIMEOUT_MISSING`, `TIMEOUT_INVALID`, `TIMEOUT_TOO_LARGE` | Payment window problems |
| `EXTRA_INVALID` | `extra` is present but not an object |

## Tests

```bash
npm test        # node:test, 73 tests
npm run typecheck
```

Fixtures live in `test/fixtures/` and are documented there. They use
documentation example addresses only.

## Roadmap

1. **Day 1 (done):** repository scaffold, CI, x402 challenge parser and validator.
2. Day 2: session policy model (`max_amount_per_tx`, `max_total_amount`, `ttl`, assets, `execution_constraints`) with validation.
3. Day 3: policy engine mapping challenges to allow/deny with Passport error codes and recovery hints.
4. Day 4: session ledger (spend tracking, expiry, cumulative totals, idempotent replays).
5. Day 5: CLI `simulate --policy p.json --calls calls.jsonl`.
6. Day 6: scenario files and golden tests.
7. Day 7: settlement receipt matching against the challenge.
8. Day 8: optional read-only Kite RPC receipt lookup (mockable), CSV/Markdown export.
9. Day 9: architecture, testing and changelog docs.
10. Day 10: fuzz/edge cases, packaging, v0.1.0.

## License

Apache-2.0. See [LICENSE](LICENSE).
