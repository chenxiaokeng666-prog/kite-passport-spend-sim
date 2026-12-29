# kite-passport-spend-sim

Offline simulator for **Kite Agent Passport** spending sessions.

A Passport agent pays x402 services either from the owner's allowance or from a
spending session that the owner approves with a passkey. A session carries
limits such as `max_amount_per_tx`, `max_total_amount`, `ttl`, allowed assets and
`execution_constraints`. When a paid call breaks one of those rules, the Passport
backend refuses it with a documented code such as `session_rule_exceeded`,
`session_total_exceeded`, `session_endpoint_forbidden` or `session_asset_forbidden`.

This project reproduces that decision process locally, without a wallet, keys,
or real payments. Simulation itself makes no network calls. An optional
read-only settlement lookup can query a Kite RPC when the caller asks for it: given a session policy and a sequence of x402
`402 Payment Required` challenges, it decides allow/deny, explains the decision
with the Passport error codes and recovery hints, and keeps a ledger.

> Status: **Day 10 / v0.1.0**. The x402 challenge parser, the amount, asset, and network
> normalizer, the session policy model with its Passport error-code evaluation
> engine, the session ledger, the `simulate` CLI, scenario files with golden tests,
> settlement receipt verification, an optional read-only Kite RPC settlement
> check, CSV/Markdown report export, the Day 9 architecture, testing, and changelog docs,
> and the Day 10 malformed-input fixes, property tests, and package checks are implemented.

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

- **Kite RPC, used only when asked.** The optional read-only settlement check
  uses the endpoints listed in
  [Network Information](https://docs.gokite.ai/kite-chain/1-getting-started/network-information):
  `https://rpc.gokite.ai/` for mainnet (`eip155:2366`) and
  `https://rpc-testnet.gokite.ai/` for testnet (`eip155:2368`). The CLI does not
  call them unless `--rpc-url` is given. See [docs/ONCHAIN.md](docs/ONCHAIN.md).
- **Passport error codes.** Denials use the codes documented at
  [Error Codes](https://docs.gokite.ai/reference/error-codes):
  `session_rule_exceeded`, `session_total_exceeded`,
  `session_endpoint_forbidden`, `session_asset_forbidden`,
  `session_forbidden`, `session_owner_forbidden`, `payment_target_forbidden`,
  `payment_redirect_not_allowed`, and `session_request_forbidden`.

Everything here is offline analysis of challenge data. A parsed challenge is a
price quote from a server, not proof that any payment was authorized or settled.

Further documentation:

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules and data flow.
- [docs/TESTING.md](docs/TESTING.md): how to run tests, suites, fixtures, and golden scenarios.
- [CHANGELOG.md](CHANGELOG.md): day-by-day changes.
- [.env.example](.env.example): the CLI reads no environment variables; optional RPC access uses flags.

## Install and run

Requires Node.js 22.18+ (tests run TypeScript directly).

```bash
git clone https://github.com/chenxiaokeng666-prog/kite-passport-spend-sim.git
cd kite-passport-spend-sim
npm ci
npm run check   # typecheck + tests + build
```

The package metadata exposes the `kite-passport-spend-sim` binary and the
library entry at `dist/index.js`. `npm pack` runs the build first, and the
packed tarball includes `dist`, the README, the license, `docs/`, and
`CHANGELOG.md`. This repository does not claim that v0.1.0 has been published
to the npm registry; the GitHub release is the v0.1.0 source snapshot.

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

## Day 2: amount, asset, and network normalization

`src/normalize.ts` turns an untrusted network, token id, and amount into canonical
values the session policy engine can compare. Conversion uses `bigint` only, so
amounts above `Number.MAX_SAFE_INTEGER` stay exact. A failure is
`{ ok: false, code, message, issues }`.

| Function | Purpose |
| --- | --- |
| `normalizeNetwork(value)` | Map a legacy name or CAIP-2 id to a canonical CAIP-2 id, family, and profile. |
| `normalizeAsset(asset, network)` | Check an ERC-20 address or SPL mint and attach a known asset profile. |
| `parseDecimalAmount(amount, decimals)` | Scale a human decimal string (or a bigint whole-token count) to atomic units. |
| `parseAtomicAmount(amount)` | Validate a uint256 atomic amount (`bigint` or canonical integer string). |
| `formatAtomicAmount(amount, decimals, options?)` | Format atomic units as a human decimal string. |
| `normalizePaymentAmount(amount, options?)` | Normalize one amount, including its trimmed decimal form when decimals are known. |
| `normalizePaymentTarget({ network, asset, amount, mode?, decimals? })` | Normalize a network, asset, and amount together. |

Network rules:

- Legacy names `kite`, `kite-mainnet`, `kite-testnet`, `base`, and `base-sepolia`
  are case-insensitive and become `eip155:2366`, `eip155:2368`, `eip155:8453`,
  and `eip155:84532`.
- Unknown CAIP-2 ids are accepted. The namespace is lowercased and the reference
  keeps its case, so Solana genesis hashes are unchanged.
- An `eip155` reference must be a positive decimal chain id with no leading zeros
  (`eip155:0`, `eip155:01`, and `eip155:02366` are rejected).
- Empty strings, non-strings, and any whitespace are rejected.

Asset rules:

- EVM assets are `0x` plus 40 hex characters. Comparison and the returned `id`
  are lowercase. The zero address is rejected.
- Solana mints are base58 (32–44 characters) and stay case-sensitive.
- Known tokens bring their symbol and decimals: Kite mainnet USDC.e (6), Kite
  testnet pieUSD (18), Base USDC (6), and Base Sepolia USDC (6).

Amount rules:

- `decimals` is a safe integer from 0 through 77 (`MAX_TOKEN_DECIMALS`).
  `10^77` still fits in a uint256; `10^78` does not. `UINT256_MAX` is `2^256 - 1`.
- Integer strings and bigints are atomic units. A string with a decimal point,
  or `mode: "decimal"`, is a human amount and needs decimals from the caller or
  from a known asset profile. `"1"` in decimal mode on USDC is `1000000` atomic;
  the same string in atomic mode is `1` atomic (`0.000001` USDC).
- The default format trims insignificant trailing zeros (`1.50` → `1.5`).
  `fixed: true` or `fractionDigits` keeps a fixed width and refuses to drop a
  non-zero digit.
- Rejected inputs include negatives, whitespace, scientific notation,
  `NaN` / `Infinity`, a second decimal point, too many fractional digits,
  non-string and non-bigint values, and amounts greater than or equal to `2^256`.
  Zero is a valid amount.

| Code | Meaning |
| --- | --- |
| `NETWORK_NOT_STRING`, `NETWORK_EMPTY`, `NETWORK_WHITESPACE`, `NETWORK_INVALID` | Network shape |
| `NETWORK_CHAIN_ID_INVALID` | `eip155` reference is not a canonical positive chain id |
| `ASSET_NOT_STRING`, `ASSET_EMPTY`, `ASSET_WHITESPACE`, `ASSET_INVALID` | Asset shape |
| `ASSET_ZERO_ADDRESS` | EVM zero address |
| `ASSET_UNSUPPORTED_FAMILY` | Network family has no asset format |
| `AMOUNT_TYPE`, `AMOUNT_EMPTY`, `AMOUNT_WHITESPACE`, `AMOUNT_INVALID` | Amount shape |
| `AMOUNT_NEGATIVE`, `AMOUNT_NOT_FINITE`, `AMOUNT_SCIENTIFIC`, `AMOUNT_MULTIPLE_DECIMALS` | Rejected amount syntax |
| `AMOUNT_EXCESS_FRACTION` | More fractional digits than `decimals`, or a fixed format would drop a non-zero digit |
| `AMOUNT_EXCEEDS_UINT256` | Atomic value is greater than or equal to `2^256` |
| `DECIMALS_INVALID`, `DECIMALS_REQUIRED`, `DECIMALS_MISMATCH` | Decimals missing, out of range, or different from the asset profile |
| `AMOUNT_MODE_INVALID`, `AMOUNT_OPTIONS_INVALID`, `TARGET_NOT_OBJECT` | Bad options or target envelope |

```js
import { normalizePaymentTarget } from "./dist/index.js";

const payment = normalizePaymentTarget({
  network: "kite-testnet",
  asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
  amount: "0.01",
});

if (payment.ok) {
  console.log(payment.value.network.id, payment.value.asset.symbol, payment.value.amount.atomic.toString());
  // eip155:2368 pieUSD 10000000000000000
}
```


## Day 3: session policy model and evaluation engine

`src/policy.ts` validates a session description into a `ValidatedSessionPolicy`.
`src/evaluator.ts` checks a paid call against it and returns allow/deny with the
Passport error codes from [Error Codes](https://docs.gokite.ai/reference/error-codes).

| Function | Purpose |
| --- | --- |
| `validateSessionPolicy(input, options?)` | Validate and normalize limits, lifetime, status, assets, networks, and `executionConstraints`. Returns `{ ok: true, policy }` or `{ ok: false, issues }`. |
| `parseTtlMs(ttl)` | Parse seconds (`3600`, `"3600"`) or durations (`"24h"`, `"30m"`, `"7d"`, `"3600s"`, `"1h30m"`) into milliseconds. |
| `isSessionExpired(policy, nowMs)` | `true` when `nowMs >= policy.expiresAtMs`. |
| `evaluateRequirement(policy, call, requirement, context?)` | Evaluate one `NormalizedRequirement`. |
| `evaluatePaymentCall(policy, call, context?)` | Evaluate a `ParsedChallenge` (or raw `accepts[]`, a requirements list, or one requirement) on `call`. |
| `recoveryGuidance(code)` | Structured recovery guidance for a Passport error code. |

Policy rules:

- Limits accept human decimal strings and numbers (`"2"`, `0.5`), scaled by
  `decimals` (default 6), and atomic bigints. `amountMode: "atomic"` reads
  integer strings as atomic units. Limits must be positive and
  `maxAmountPerTx <= maxTotalAmount`; an omitted `maxTotalAmount` defaults to
  `maxAmountPerTx`.
- The lifetime comes from `ttl`/`ttlMs`, `expiresAtMs`, or both (they must
  agree). `createdAtMs` defaults to `options.nowMs` or the current time.
- `status` is `active`, `pending`, `paused`, or `revoked` (default `active`).
- `assets` accepts known symbols (`USDC`, `USDC.e`, `pieUSD`) or token
  addresses; `networks` accepts legacy names or CAIP-2 ids. Empty means any.
- `executionConstraints` supports `allowedEndpoints` (an exact URL, an
  origin such as `https://api.example.com`, a trailing `/` or `*` path prefix,
  or delegation entries `{ method, host, path_prefix }`), `allowedHosts`
  (exact host or `*.example.com`, which excludes the apex), `allowedPaths`
  (prefix on segment boundaries, or exact with a trailing `$`),
  `allowedMethods` (case-insensitive), `allowedPayTo` (EVM case-insensitive,
  Solana exact), and `allowRedirects` (default `false`). camelCase, snake_case,
  and the nested `execution_constraints.x402` delegation form are accepted.
- snake_case Passport names (`max_amount_per_tx`, `payment_policy`,
  `task.summary`) are accepted alongside camelCase.

Checks run in this order:

1. Session state and expiry (revoked, paused, pending, expired) → `session_forbidden`
2. Owner match when `policy.owner` is set → `session_owner_forbidden`
3. `call.redirected === true` without `allowRedirects` → `payment_redirect_not_allowed`
4. Endpoint constraints: unparseable URL → `session_request_forbidden`; host, path, endpoint, or method mismatch → `session_endpoint_forbidden`
5. Requirement validity (empty `accepts`, invalid amount) → `session_request_forbidden`
6. Network and asset allowlists → `session_asset_forbidden`
7. `payTo` allowlist → `payment_target_forbidden`
8. Per-transaction limit (`amount > maxAmountPerTx`) → `session_rule_exceeded`
9. Cumulative limit (`spent + amount > maxTotalAmount`) → `session_total_exceeded`

Equality is allowed at every limit. Requirement amounts of known assets whose
decimals differ from the policy decimals (for example pieUSD with 18 decimals)
are rescaled into the policy's budget units, rounding any remainder up.
`context.spentAtomic` is the amount already spent, in those budget units.

For a challenge with several `accepts[]` options, options are tried in
advertised order and the first allowed one is selected. If none is allowed, the
denial of the option that got furthest through the checks is returned, and every
option's rejection is listed in `optionRejections`.

Every denial includes `code`, `message`, `hint`, `details.reason`, and
`recovery` with `requiresUserConfirmation: true`, `retrySameSession: false`,
`reauthenticate: false`, a `suggestedAction`, and `suggestedParams` such as a
higher `max_amount_per_tx` or `max_total_amount`.

```js
import { validateSessionPolicy, evaluatePaymentCall, parseChallengeObject } from "./dist/index.js";
import { readFileSync } from "node:fs";

const created = Date.parse("2026-12-22T00:00:00Z");
const result = validateSessionPolicy({
  sessionId: "sess-1",
  max_amount_per_tx: "2",
  max_total_amount: "10",
  ttl: "24h",
  assets: ["USDC.e"],
  createdAtMs: created,
  executionConstraints: { allowedHosts: ["seller.example"], allowedMethods: ["GET"] },
});
if (!result.ok) throw new Error(JSON.stringify(result.issues));

const challenge = parseChallengeObject(
  JSON.parse(readFileSync("test/fixtures/v2-header-kite.json", "utf8")),
).challenge;

const decision = evaluatePaymentCall(
  result.policy,
  { url: "https://seller.example/v1/weather", method: "GET", challenge },
  { nowMs: created + 60_000, spentAtomic: 0n },
);

if (decision.decision === "allow") {
  console.log("pay", decision.selectedRequirement.networkId, "remaining", decision.remainingBudgetAtomic);
} else {
  console.log(decision.code, "-", decision.hint, decision.recovery.suggestedParams ?? "");
}
// pay eip155:2366 remaining 9990000n
```

## Day 4: session ledger

`SessionLedger` (`src/ledger.ts`) wraps one `ValidatedSessionPolicy` and keeps
the running record of a session's paid calls:

- `ledger.pay(call, { nowMs, caller, idempotencyKey })` evaluates the call with
  the Day 3 engine using the ledger's own spent total, so `max_total_amount` is
  enforced cumulatively across payments. It returns `outcome` (`recorded`,
  `replayed`, or `rejected`), the evaluation `result`, `charged`, the recorded
  `entry`, a `receipt` for allowed payments, and the current `spentAtomic` and
  `remainingBudgetAtomic`. All amounts are exact `bigint` values in the policy's
  budget units.
- Limits are inclusive: a payment that brings the total to exactly
  `max_total_amount` is allowed; one atomic unit more is denied with
  `session_total_exceeded`. Denied calls are recorded as entries but never
  change spend, payment counts, or per-asset totals.
- Expiry uses the policy rule `nowMs >= expiresAtMs`: a payment 1 ms before
  `expiresAtMs` can still be paid, and at `expiresAtMs` it is denied with
  `session_forbidden` / `session_expired`. `ledger.isExpired(nowMs)` and
  `ledger.sessionState(nowMs)` report the same boundary.
- Idempotency: with an `idempotencyKey`, a recorded key is looked up first. The
  same request (same URL, method, redirect flag, caller, and payment
  requirements, regardless of evaluation time or JSON key order) replays the
  original decision or receipt with `outcome: "replayed"` and is not charged
  again, even after the session has expired. The same key with a different
  request is `rejected` with `idempotency_conflict` and changes nothing. Keys
  must be non-empty strings without surrounding whitespace. An invalid clock
  (`context_invalid`) is rejected without recording or binding the key.
- Audit reads: `spentAtomic`, `remainingBudgetAtomic`, `paymentCount`,
  `deniedCount`, `assetTotals()` (per network/asset, in that asset's own atomic
  units), `entries()`, and `snapshot()`. Entries store their own copy of the
  decision, and returned entries and snapshots are deep-frozen copies.

```js
import { SessionLedger } from "./dist/index.js";

const ledger = new SessionLedger(result.policy);
const first = ledger.pay(
  { url: "https://seller.example/v1/weather", method: "GET", challenge },
  { nowMs: created + 60_000, idempotencyKey: "req-1" },
);
const retry = ledger.pay(
  { url: "https://seller.example/v1/weather", method: "GET", challenge },
  { nowMs: created + 61_000, idempotencyKey: "req-1" },
);
console.log(first.outcome, retry.outcome, ledger.spentAtomic); // recorded replayed <amount>
```

## Day 5: CLI

`simulate` replays a JSONL file of paid calls against one session policy through
a `SessionLedger` and prints each decision. Full reference: [docs/CLI.md](docs/CLI.md).

```bash
npm run build
node dist/cli.js simulate --policy policy.json --calls calls.jsonl        # human-readable
node dist/cli.js simulate --policy policy.json --calls calls.jsonl --json # one JSON document
node dist/cli.js --help
```

- Each calls line is a JSON object with the x402 challenge (`challenge` object,
  JSON text or base64 `PAYMENT-REQUIRED` value, `paymentRequired`, or a full
  `response`) plus optional `url`, `method`, `redirected`, `caller`, a timestamp
  (`timestamp`, `timestampMs` or `nowMs`), `idempotencyKey`, and `recorded: false`
  for a dry run that is evaluated but not recorded or charged.
- Lines without a timestamp are evaluated at `--now`, or at the policy's
  `createdAt` by default, so runs are reproducible.
- Exit codes: `0` every call allowed, `1` at least one call denied or rejected,
  `2` usage or input error (missing arguments, unreadable file, invalid policy,
  malformed JSON line, unknown field). `--help` and `--version` exit `0`.
- `package.json` declares the `kite-passport-spend-sim` bin (`dist/cli.js`).

## Day 6: scenario files and golden tests

Scenario files under `scenarios/` cover the nine documented Passport error codes
and the recovery flow after each denial: retrying the same session stays denied,
a replacement session is installed only after explicit user confirmation, and
request fixes or another payment option can recover on the same session.

```bash
node dist/cli.js scenario scenarios/*.json --check-golden
```

Golden transcripts live in `scenarios/golden/`. See [docs/SCENARIOS.md](docs/SCENARIOS.md).

## Day 7: settlement receipt verification

After payment, the server returns a settlement receipt in the `PAYMENT-RESPONSE`
(v2) or `X-PAYMENT-RESPONSE` (v1) header: base64 JSON with `success`,
`transaction`, `network`, and optionally `payer` and `amount`.
`verifySettlementReceipt(receipt, challenge, options)` decodes that receipt (or a
JSON receipt body) and matches it to the challenge requirement:

- **network**, after normalization, so legacy names and CAIP-2 ids compare equal;
- **amount**, which must equal the required amount for the `exact` scheme;
- **payTo**, when the receipt echoes it (top level or `extra`); the standard
  receipt does not include `payTo`;
- **asset**, when echoed, plus settlement success and a well-formed transaction.

Tampered amounts, recipients, networks, assets, and corrupted encodings are
reported with stable codes such as `AMOUNT_MISMATCH`, `PAYTO_MISMATCH` and
`NETWORK_MISMATCH`. A receipt that omits `amount` or `payTo` reports that field
as `absent` with a warning; `requireAmount` and `requirePayTo` turn that into a
failure. The CLI command `verify-receipt --challenge c.json --receipt r.txt`
exits `0` when verified, `1` when not, and `2` on usage errors.

```bash
npm run build
node dist/cli.js verify-receipt --challenge test/fixtures/v2-header-kite.json --receipt receipt.txt
```

A verified receipt is a consistency check, not on-chain proof. Details:
[docs/RECEIPTS.md](docs/RECEIPTS.md).

## Day 8: optional read-only on-chain check and report export

`checkSettlementOnChain` optionally looks up a settlement transaction with
`eth_chainId` and `eth_getTransactionReceipt`. It is read-only: it never signs
or sends a transaction and never needs a private key. If no RPC URL and no mock
are supplied, the result is `skipped`. Tests inject a transport or a mock
response file, so they do not depend on the live network.

The RPC URL is configurable with `--rpc-url`. Documented Kite endpoints, from
[Network Information](https://docs.gokite.ai/kite-chain/1-getting-started/network-information),
are `https://rpc-testnet.gokite.ai/` for testnet (`eip155:2368`, chain id 2368)
and `https://rpc.gokite.ai/` for mainnet (`eip155:2366`, chain id 2366). The CLI
does not call them unless `--rpc-url` is given.

`export-report --input <file> --format csv|markdown` turns `simulate`,
`verify-receipt`, `check-settlement`, or `scenario` JSON into CSV or Markdown.

```bash
npm run build
node dist/cli.js check-settlement --receipt receipt.json --rpc-response mock-rpc.json
node dist/cli.js export-report --input sim.json --format csv
```

Details: [docs/ONCHAIN.md](docs/ONCHAIN.md).

## Tests

```bash
npm test        # node:test
npm run typecheck
```

Fixtures live in `test/fixtures/` and are documented there. They use
documentation example addresses only.

## Roadmap

1. **Day 1 (done):** repository scaffold, CI, x402 challenge parser and validator.
2. **Day 2 (done):** amount, asset, and network normalization (legacy names, CAIP-2, decimals) with malformed-input tests.
3. **Day 3 (done):** session policy model and engine (`max_amount_per_tx`, `max_total_amount`, `ttl`, assets, `execution_constraints`) mapping challenges to allow/deny with Passport error codes and recovery hints.
4. **Day 4 (done):** session ledger (spend tracking, expiry, cumulative totals, idempotent replays).
5. **Day 5 (done):** CLI `simulate --policy p.json --calls calls.jsonl` with JSON and human output, exit codes, and docs/CLI.md.
6. **Day 6 (done):** scenario files for documented error cases and recovery flows, with golden-file tests.
7. **Day 7 (done):** settlement receipt verification (PAYMENT-RESPONSE / X-PAYMENT-RESPONSE) matched to the challenge by network, amount, and payTo, with tamper tests.
8. **Day 8 (done):** optional read-only Kite RPC settlement check (mockable), CSV/Markdown export.
9. **Day 9 (done):** architecture, testing and changelog docs.
10. **Day 10 (done):** malformed-input edge cases, deterministic property tests, npm pack/bin checks, and the v0.1.0 release snapshot.

## License

Apache-2.0. See [LICENSE](LICENSE).
