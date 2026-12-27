# CLI: `simulate`

`kite-passport-spend-sim simulate` replays a sequence of paid calls against one
Kite Agent Passport spending session and prints every decision. It is offline:
it reads two local files, never signs, pays, or contacts a network, and a
decision is a simulation of the Passport rules, not proof of any payment.

## Usage

```bash
npm run build
node dist/cli.js simulate --policy policy.json --calls calls.jsonl
node dist/cli.js simulate --policy policy.json --calls calls.jsonl --json
```

After `npm link` or installing the package, the same command is available as
`kite-passport-spend-sim simulate ...` (the `bin` entry points to `dist/cli.js`).

| Option | Description |
| --- | --- |
| `-p, --policy <file>` | Session policy JSON file (required). |
| `-c, --calls <file>` | JSONL file with one call per line (required). |
| `--json` | Print one JSON document instead of the human-readable report. |
| `--now <time>` | Default evaluation time for lines without a timestamp: epoch milliseconds or an ISO 8601 date. Default: the policy's `createdAt`. |
| `--decimals <n>` | Decimals used to scale human policy limits (same as `validateSessionPolicy`, default 6). |
| `--amount-mode <m>` | `decimal` (default) or `atomic`: how integer policy limits are read. |
| `-h, --help` | Print usage and exit 0. |
| `-V, --version` | Print the version and exit 0. |

## Policy file

A JSON object accepted by `validateSessionPolicy` (see the Day 3 section of the
README): camelCase or the Passport snake_case names (`max_amount_per_tx`,
`max_total_amount`, `ttl`, `execution_constraints`, ...). A leading UTF-8 BOM is
ignored. If the policy omits `createdAt`/`createdAtMs`, the creation time is the
current clock, so give an explicit `createdAtMs` for reproducible runs.

```json
{
  "sessionId": "cli-sess",
  "maxAmountPerTx": "2",
  "maxTotalAmount": "10",
  "ttl": "1h",
  "createdAtMs": 1700000000000,
  "networks": ["kite-testnet", "kite"]
}
```

## Calls file (JSONL)

One JSON object per line. Blank lines are skipped; line numbers in error
messages are physical line numbers. Each object may contain:

| Field | Meaning |
| --- | --- |
| `challenge` | The x402 challenge: a v1/v2 challenge object, a JSON text body (v1), or a base64 `PAYMENT-REQUIRED` value (v2). |
| `paymentRequired` | A base64 `PAYMENT-REQUIRED` header value. |
| `response` | A full HTTP response: `{ "status": 402, "headers"?: {...}, "body"?: ... }`, parsed like `parseChallengeResponse`. A non-402 status is a denial, not an input error. |
| `url` | Called URL. Defaults to the challenge resource URL. |
| `method` | HTTP method. Defaults to `GET`. |
| `redirected` | `true` if the response was reached through a redirect. |
| `caller` | Caller identity, compared with `policy.owner` when set. |
| `timestamp` / `timestampMs` / `nowMs` | Evaluation time for this call: epoch milliseconds or an ISO 8601 string. Give at most one. |
| `idempotencyKey` | Idempotency key passed to the ledger. The same key and same request replay the original decision without charging again; the same key with a different request is rejected (`idempotency_conflict`). |
| `recorded` | `false` makes the line a dry run: it is evaluated against the current spend and reported, but not recorded or charged. Default `true`. |

Give at most one of `challenge`, `paymentRequired` and `response`. Unknown
fields are rejected so typos are not silently ignored. A challenge that fails
validation is still passed to the evaluator, which records the matching denial;
the parser issue codes are listed with the step as `challengeIssues`.

```jsonl
{"challenge": {"x402Version": 2, "resource": {"url": "https://seller.example/v1/weather"}, "accepts": [{"scheme": "exact", "network": "eip155:2368", "amount": "10000000000000000", "asset": "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "maxTimeoutSeconds": 300}]}}
{"url": "https://seller.example/v1/weather", "challenge": {"x402Version": 1, "accepts": []}, "timestamp": "2023-11-14T23:30:00Z"}
```

Calls are processed in file order through one `SessionLedger`, so
`max_total_amount` is enforced cumulatively and later lines see earlier spend.

## Human-readable output (default)

```text
Session s1: status active, budget 10 (10000000 atomic), per-tx limit 2 (2000000 atomic)
  created 2023-11-14T22:13:20.000Z, expires 2023-11-14T23:13:20.000Z
#1 ALLOW GET https://seller.example/v1/weather  amount 0.01 (10000 atomic) on eip155:2368  spent 10000, remaining 9990000
#2 DENY  GET https://seller.example/v1/weather  session_forbidden (session_expired)  spent 10000, remaining 9990000
    session expired at 1700003600000 (evaluated at 1700004600000) Hint: ...
    challenge issues: ACCEPTS_EMPTY at accepts
Summary: 2 calls, 1 allowed, 1 denied
Spent 0.01 (10000 atomic) of 10 (10000000 atomic), remaining 9.99 (9990000 atomic); exit code 1
```

Each step line shows the step number, `ALLOW` or `DENY`, the ledger outcome
when it is not a plain `recorded` decision (`[replayed]`, `[rejected]`,
`[dry_run]`), the method and URL, then either the charged amount and network
or the Passport error code and denial reason, and the spend and remaining
budget after the step. Amounts are shown in the policy's budget units (default
6 decimals) and as atomic units.

## JSON output (`--json`)

One document on stdout:

- `ok`: `true` for a completed simulation.
- `exitCode`: the process exit code.
- `session`: `sessionId`, `status`, `decimals`, `createdAtMs`, `expiresAtMs`,
  `maxAmountPerTxAtomic`, `maxTotalAmountAtomic`, `defaultNowMs`.
- `summary`: `calls`, `allowed`, `denied`, `rejected`, `replayed`, `dryRuns`,
  `charged`, `spentAtomic`, `remainingBudgetAtomic`, `exitCode`.
- `steps[]`: `index`, `line`, `outcome` (`recorded`, `replayed`, `rejected`,
  `dry_run`), `decision` (`allow`/`deny`), `charged`, `method`, `url`,
  `nowMs`, `amountAtomic`, `spentAtomic`, `remainingBudgetAtomic`,
  `challengeIssues`, optional `idempotencyKey` and `seq`; for allowed steps
  `networkId`, `asset`, `payTo`; for denied steps `code`, `reason`,
  `message`, `hint`, and `rejection` for ledger rejections.
- `assetTotals[]`: per network/asset spend in that asset's own atomic units.

All `bigint` amounts are decimal strings. Input errors with `--json` print
`{ "ok": false, "error": "...", "exitCode": 2 }` on stdout.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The simulation ran and every call was allowed (replays of allowed payments and allowed dry runs count as allowed). `--help` and `--version` also exit 0. |
| 1 | The simulation ran and at least one call was denied or rejected by the ledger. |
| 2 | Usage or input error: no command, unknown command or option, missing `--policy`/`--calls`, unreadable file, policy that is not JSON or fails validation, malformed JSON line, non-object line, unknown field, invalid field type or timestamp. Nothing is simulated. |

Usage errors are written to stderr (or as JSON on stdout with `--json`).
With no arguments the usage text goes to stderr and the exit code is 2.

## Example

```bash
node dist/cli.js simulate --policy policy.json --calls calls.jsonl; echo "exit=$?"
node dist/cli.js simulate -p policy.json -c calls.jsonl --json > report.json
``````text
Session s1: status active, budget 10 (10000000 atomic), per-tx limit 2 (2000000 atomic)
  created 2023-11-14T22:13:20.000Z, expires 2023-11-14T23:13:20.000Z
#1 ALLOW GET https://seller.example/v1/weather  amount 0.01 (10000 atomic) on eip155:2368  spent 10000, remaining 9990000
#2 DENY  GET https://seller.example/v1/weather  session_forbidden (session_expired)  spent 10000, remaining 9990000
    session expired at 1700003600000 (evaluated at 1700004600000) Hint: ...
    challenge issues: ACCEPTS_EMPTY at accepts
Summary: 2 calls, 1 allowed, 1 denied
Spent 0.01 (10000 atomic) of 10 (10000000 atomic), remaining 9.99 (9990000 atomic); exit code 1
```
LI: `simulate`

`kite-passport-spend-sim simulate` replays a sequence of paid calls against one
Kite Agent Passport spending session and prints every decision. It is offline:
it reads two local files, never signs, pays, or contacts a network, and a
decision is a simulation of the Passport rules, not proof of any payment.

## Usage

```bash
npm run build
node dist/cli.js simulate --policy policy.json --calls calls.jsonl
node dist/cli.js simulate --policy policy.json --calls calls.jsonl --json
```

After `npm link` or installing the package, the same command is available as
`kite-passport-spend-sim simulate ...` (the `bin` entry points to `dist/cli.js`).

| Option | Description |
| --- | --- |
| `-p, --policy <file>` | Session policy JSON file (required). |
| `-c, --calls <file>` | JSONL file with one call per line (required). |
| `--json` | Print one JSON document instead of the human-readable report. |
| `--now <time>` | Default evaluation time for lines without a timestamp: epoch milliseconds or an ISO 8601 date. Default: the policy's `createdAt`. |
| `--decimals <n>` | Decimals used to scale human policy limits (same as `validateSessionPolicy`, default 6). |
| `--amount-mode <m>` | `decimal` (default) or `atomic`: how integer policy limits are read. |
| `-h, --help` | Print usage and exit 0. |
| `-V, --version` | Print the version and exit 0. |

## Policy file

A JSON object accepted by `validateSessionPolicy` (see the Day 3 section of the
README): camelCase or the Passport snake_case names (`max_amount_per_tx`,
`max_total_amount`, `ttl`, `execution_constraints`, ...). A leading UTF-8 BOM is
ignored. If the policy omits `createdAt`/`createdAtMs`, the creation time is the
current clock, so give an explicit `createdAtMs` for reproducible runs.

```json
{
  "sessionId": "cli-sess",
  "maxAmountPerTx": "2",
  "maxTotalAmount": "10",
  "ttl": "1h",
  "createdAtMs": 1700000000000,
  "networks": ["kite-testnet", "kite"]
}
```

## Calls file (JSONL)

One JSON object per line. Blank lines are skipped; line numbers in error
messages are physical line numbers. Each object may contain:

| Field | Meaning |
| --- | --- |
| `challenge` | The x402 challenge: a v1/v2 challenge object, a JSON text body (v1), or a base64 `PAYMENT-REQUIRED` value (v2). |
| `paymentRequired` | A base64 `PAYMENT-REQUIRED` header value. |
| `response` | A full HTTP response: `{ "status": 402, "headers"?: {...}, "body"?: ... }`, parsed like `parseChallengeResponse`. A non-402 status is a denial, not an input error. |
| `url` | Called URL. Defaults to the challenge resource URL. |
| `method` | HTTP method. Defaults to `GET`. |
| `redirected` | `true` if the response was reached through a redirect. |
| `caller` | Caller identity, compared with `policy.owner` when set. |
| `timestamp` / `timestampMs` / `nowMs` | Evaluation time for this call: epoch milliseconds or an ISO 8601 string. Give at most one. |
| `idempotencyKey` | Idempotency key passed to the ledger. The same key and same request replay the original decision without charging again; the same key with a different request is rejected (`idempotency_conflict`). |
| `recorded` | `false` makes the line a dry run: it is evaluated against the current spend and reported, but not recorded or charged. Default `true`. |

Give at most one of `challenge`, `paymentRequired` and `response`. Unknown
fields are rejected so typos are not silently ignored. A challenge that fails
validation is still passed to the evaluator, which records the matching denial;
the parser issue codes are listed with the step as `challengeIssues`.

```jsonl
{"challenge": {"x402Version": 2, "resource": {"url": "https://seller.example/v1/weather"}, "accepts": [{"scheme": "exact", "network": "eip155:2368", "amount": "10000000000000000", "asset": "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "maxTimeoutSeconds": 300}]}, "idempotencyKey": "req-1"}
{"challenge": {"x402Version": 2, "resource": {"url": "https://seller.example/v1/weather"}, "accepts": [{"scheme": "exact", "network": "eip155:2368", "amount": "10000000000000000", "asset": "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "maxTimeoutSeconds": 300}]}, "idempotencyKey": "req-1"}
{"url": "https://seller.example/v1/weather", "challenge": {"x402Version": 1, "accepts": []}, "timestamp": "2023-11-14T23:30:00Z"}
```

Calls are processed in file order through one `SessionLedger`, so
`max_total_amount` is enforced cumulatively and later lines see earlier spend.

## Human-readable output (default)

```text
Session cli-sess: status active, budget 10 (10000000 atomic), per-tx limit 2 (2000000 atomic)
  created 2023-11-14T22:13:20.000Z, expires 2023-11-14T23:13:20.000Z
#1 ALLOW GET https://seller.example/v1/weather  amount 0.01 (10000 atomic) on eip155:2368  spent 10000, remaining 9990000
#2 ALLOW [replayed] GET https://seller.example/v1/weather  amount 0.01 (10000 atomic) on eip155:2368  spent 10000, remaining 9990000
#3 DENY  GET https://seller.example/v1/weather  session_request_forbidden (accepts_empty)
    ...denial message... Hint: ...
Summary: 3 calls, 2 allowed, 1 denied, 1 replayed
Spent 0.01 (10000 atomic) of 10 (10000000 atomic), remaining 9.99 (9990000 atomic); exit code 1
```

Each step line shows the step number, `ALLOW` or `DENY`, the ledger outcome
when it is not a plain `recorded` decision (`[replayed]`, `[rejected]`,
`[dry_run]`), the method and URL, then either the charged amount and network
or the Passport error code and denial reason, and the spend and remaining
budget after the step. Amounts are shown in the policy's budget units (default
6 decimals) and as atomic units.

## JSON output (`--json`)

One document on stdout:

- `ok`: `true` for a completed simulation.
- `exitCode`: the process exit code.
- `session`: `sessionId`, `status`, `decimals`, `createdAtMs`, `expiresAtMs`,
  `maxAmountPerTxAtomic`, `maxTotalAmountAtomic`, `defaultNowMs`.
- `summary`: `calls`, `allowed`, `denied`, `rejected`, `replayed`, `dryRuns`,
  `charged`, `spentAtomic`, `remainingBudgetAtomic`, `exitCode`.
- `steps[]`: `index`, `line`, `outcome` (`recorded`, `replayed`, `rejected`,
  `dry_run`), `decision` (`allow`/`deny`), `charged`, `method`, `url`,
  `nowMs`, `amountAtomic`, `spentAtomic`, `remainingBudgetAtomic`,
  `challengeIssues`, optional `idempotencyKey` and `seq`; for allowed steps
  `networkId`, `asset`, `payTo`; for denied steps `code`, `reason`,
  `message`, `hint`, and `rejection` for ledger rejections.
- `assetTotals[]`: per network/asset spend in that asset's own atomic units.

All `bigint` amounts are decimal strings. Input errors with `--json` print
`{ "ok": false, "error": "...", "exitCode": 2 }` on stdout.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The simulation ran and every call was allowed (replays of allowed payments and allowed dry runs count as allowed). `--help` and `--version` also exit 0. |
| 1 | The simulation ran and at least one call was denied or rejected by the ledger. |
| 2 | Usage or input error: no command, unknown command or option, missing `--policy`/`--calls`, unreadable file, policy that is not JSON or fails validation, malformed JSON line, non-object line, unknown field, invalid field type or timestamp. Nothing is simulated. |

Usage errors are written to stderr (or as JSON on stdout with `--json`).
With no arguments the usage text goes to stderr and the exit code is 2.

## Example

```bash
node dist/cli.js simulate --policy policy.json --calls calls.jsonl; echo "exit=$?"
node dist/cli.js simulate -p policy.json -c calls.jsonl --json > report.json
```

## `verify-receipt` (day 7)

`verify-receipt --challenge <file> --receipt <file>` checks a settlement
receipt (`PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`, base64 or JSON) against the
challenge it pays. Exit codes: `0` verified, `1` not verified, `2` usage or
input error. See [RECEIPTS.md](RECEIPTS.md).

## `check-settlement` (day 8)

Optional, read-only lookup of a settlement transaction through a Kite JSON-RPC.
It never signs or sends a transaction and never needs a private key.

```text
check-settlement --receipt <file> [--challenge <file>] [--rpc-url <url>|--rpc-response <file>] [--json]
check-settlement --tx <hash> --network <id> [--rpc-url <url>|--rpc-response <file>] [--json]
```

Without `--rpc-url` or `--rpc-response`, the check is skipped and the command
exits 0. `--rpc-response` is a mock JSON object keyed by RPC method, so tests
do not use the live network. The RPC URL is configurable. Documented endpoints
are listed in [ONCHAIN.md](ONCHAIN.md).

Exit codes: `0` confirmed or skipped, `1` mismatch, not found, failed,
malformed, unsupported network, or RPC error, `2` usage or input error.

## `export-report` (day 8)

```text
export-report --input <file> --format csv|markdown [--output <file>]
```

Writes CSV or Markdown for JSON produced by `simulate --json`,
`verify-receipt --json`, `check-settlement --json`, or `scenario --json`.
CSV quotes fields that contain commas, quotes, or newlines. Markdown escapes
pipes and line breaks. See [ONCHAIN.md](ONCHAIN.md).

