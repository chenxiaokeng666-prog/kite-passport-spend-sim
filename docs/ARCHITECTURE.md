# Architecture

`kite-passport-spend-sim` is an offline simulator for Kite Agent Passport
spending sessions. It parses x402 `402 Payment Required` challenges, checks
them against a session policy, records decisions in a ledger, and can compare a
settlement receipt with the challenge. Simulation does not sign, pay, or open a
network connection. The optional settlement lookup is the only module that can
send JSON-RPC, and only when the caller supplies an RPC URL or transport.

## Modules

| Module | Role |
| --- | --- |
| `src/networks.ts` | Network profiles. Kite mainnet is `eip155:2366` (USDC.e, 6 decimals). Kite testnet is `eip155:2368` (pieUSD, 18 decimals). Also Base and Base Sepolia USDC. `resolveNetwork` maps legacy names and CAIP-2 ids. |
| `src/challenge.ts` | Parses an x402 challenge from a v1 JSON body (`accepts[].maxAmountRequired`) or a v2 base64 `PAYMENT-REQUIRED` header (`accepts[].amount`, CAIP-2). Returns normalized requirements or structured issue codes. |
| `src/normalize.ts` | Canonicalizes networks, assets, and amounts with `bigint` arithmetic. Human decimals and atomic units stay distinct. Rejects malformed, negative, scientific, or out-of-uint256 amounts. |
| `src/policy.ts` | Validates a session description into a `ValidatedSessionPolicy`: per-transaction and total limits, lifetime, status, asset/network scope, and `executionConstraints`. |
| `src/evaluator.ts` | Pure allow/deny decision for one call. Denials use the Passport error codes in `PASSPORT_ERROR_CODES` and attach recovery guidance. |
| `src/ledger.ts` | `SessionLedger` applies the evaluator with the session's own spent total, records entries, tracks expiry and per-asset totals, and replays idempotent keys. |
| `src/scenario.ts` | Runs a scenario document: ordered calls and recovery steps through a ledger, then renders a stable golden transcript. |
| `src/receipt.ts` | Parses a settlement receipt (`PAYMENT-RESPONSE` or `X-PAYMENT-RESPONSE`) and matches network, amount, and payTo against the challenge. |
| `src/onchain.ts` | Optional read-only lookup with `eth_chainId` and `eth_getTransactionReceipt`. Skipped when no RPC URL and no mock responses are supplied. |
| `src/report-export.ts` | Formats `simulate`, `verify-receipt`, `check-settlement`, or `scenario` JSON as CSV or Markdown. |
| `src/cli.ts` | Commands `simulate`, `scenario`, `verify-receipt`, `check-settlement`, and `export-report`. |
| `src/index.ts` | Public library exports. |

## Data flow

```
policy JSON ---> validateSessionPolicy ---> ValidatedSessionPolicy
                                              |
x402 challenge --> parseChallenge* --> requirements
                                              |
                         call + requirements + spent
                                              |
                                              v
                                    evaluatePaymentCall
                                              |
                                              v
                                      SessionLedger.pay
                                       /            \
                          simulate CLI          scenario runner
                                                      |
                                              golden transcript

settlement receipt + challenge --> verifySettlementReceipt
                                          |
                                          v
                               checkSettlementOnChain (optional)
                                          |
report JSON ----------------------> exportReport (csv | markdown)
```

### Challenge parser

`parseChallengeResponse` accepts an HTTP status, headers, and body.
`parseChallengeObject` validates an already decoded object. A valid
`accepts[]` entry becomes a `NormalizedRequirement` with scheme, advertised
network, canonical `networkId`, asset, amount as a decimal string and
`amountAtomic` as `bigint`, `payTo`, and `maxTimeoutSeconds`. Invalid
alternatives can be dropped while valid ones are kept; their indexes are listed
in `rejectedIndexes`. The parser does not decide whether a session may pay.

### Normalize

`normalizeNetwork`, `normalizeAsset`, `normalizePaymentAmount`, and
`normalizePaymentTarget` produce canonical ids used by later comparisons.
Legacy names such as `kite-testnet` become CAIP-2 ids. EVM assets compare in
lowercase. Amount conversion uses `bigint` only.

### Policy

`validateSessionPolicy` accepts camelCase and Passport snake_case fields.
Limits become exact atomic `bigint` values. `maxTotalAmount` defaults to
`maxAmountPerTx`. Status is `active`, `pending`, `paused`, or `revoked`.
Expiry is `nowMs >= expiresAtMs`.

### Evaluator

Checks run in this order:

1. Session state and expiry → `session_forbidden`
2. Owner match when the policy sets an owner → `session_owner_forbidden`
3. Redirect without `allowRedirects` → `payment_redirect_not_allowed`
4. Endpoint constraints → `session_request_forbidden` or `session_endpoint_forbidden`
5. Requirement validity → `session_request_forbidden`
6. Network and asset allowlists → `session_asset_forbidden`
7. `payTo` allowlist → `payment_target_forbidden`
8. Per-transaction limit → `session_rule_exceeded`
9. Cumulative limit → `session_total_exceeded`

Equality is allowed at each limit. For several `accepts[]` options, the first
allowed option in advertised order is selected. If none is allowed, the denial
that got furthest is returned, and each option's rejection is listed.

### Ledger

`SessionLedger.pay` evaluates with the ledger's spent total, so
`max_total_amount` is cumulative. Outcomes are `recorded`, `replayed`, or
`rejected`. A repeated idempotency key with the same request replays the
original decision and is not charged again. The same key with a different
request is `idempotency_conflict`. Denied calls are recorded but do not change
spend. Dry runs (`recorded: false`) are evaluated and not stored.

### Scenario

A scenario is one policy plus ordered steps. A step is a paid call or a
recovery action after a denial. `retry_same_session` stays denied.
Replacement, approval, resume, and owner-session recovery install a new policy
only when `userConfirmed` is true. `renderScenarioGolden` writes the stable
transcript compared with `scenarios/golden/`.

### Receipt

`verifySettlementReceipt` checks that the receipt is well formed, reports
success, and agrees with the selected challenge requirement on network, and on
amount and payTo when those fields are present. An absent amount or payTo is a
warning unless `requireAmount` or `requirePayTo` is set. A verified receipt
is a consistency check, not on-chain proof.

### On-chain check

`checkSettlementOnChain` is optional and read-only. It never signs or sends a
transaction. With no RPC URL and no mock, the status is `skipped`.
`defaultKiteRpcUrl` returns `https://rpc.gokite.ai/` for `eip155:2366` and
`https://rpc-testnet.gokite.ai/` for `eip155:2368`. It does not resolve legacy
names. The CLI calls an RPC only when `--rpc-url` is given, or uses
`--rpc-response` for a mock.

### Report export

`exportReport` reads JSON from the CLI commands and emits rows with columns
`kind`, `index`, `status`, `network`, `transaction`, `amount`,
`payTo`, and `detail`. It does not contact a network.

### CLI

| Command | Behavior |
| --- | --- |
| `simulate --policy <file> --calls <file>` | Replays JSONL calls in order through one `SessionLedger`. |
| `scenario <file>... [--check-golden]` | Runs scenario files and optionally compares golden transcripts. |
| `verify-receipt --challenge <file> --receipt <file>` | Matches a settlement receipt to a challenge. |
| `check-settlement --receipt <file> [--rpc-url <url>\| --rpc-response <file>]` | Optional read-only settlement lookup. |
| `export-report --input <file> --format csv\|markdown` | Formats an existing JSON report. |

Exit codes for `simulate`: `0` every call allowed, `1` at least one call
denied or rejected, `2` usage or input error. Other commands document their
own codes in [CLI.md](CLI.md), [SCENARIOS.md](SCENARIOS.md),
[RECEIPTS.md](RECEIPTS.md), and [ONCHAIN.md](ONCHAIN.md).

## Configuration

The library and CLI do not read environment variables. Optional RPC access is
selected with `--rpc-url` or `--rpc-response`, or with the library options
`rpcUrl` and `rpcResponses`. See [`.env.example`](../.env.example).

## Public library exports

`src/index.ts` exports these runtime values:

`DEFAULT_POLICY_DECIMALS`, `ERC20_TRANSFER_TOPIC`, `HTTP_METHODS`,
`KITE_MAINNET_CAIP2`, `KITE_MAINNET_RPC_URL`, `KITE_TESTNET_CAIP2`,
`KITE_TESTNET_RPC_URL`, `MAX_TOKEN_DECIMALS`, `NETWORK_PROFILES`,
`PASSPORT_ERROR_CODES`, `SESSION_STATUSES`, `ScenarioError`, `SessionLedger`,
`UINT256_MAX`, `checkSettlementOnChain`, `csvEscape`, `decodeBase64Strict`,
`defaultKiteRpcUrl`, `evaluatePaymentCall`, `evaluateRequirement`,
`exportReport`, `findAsset`, `formatAtomicAmount`, `isKiteRequirement`,
`isSessionExpired`, `markdownEscape`, `normalizeAsset`, `normalizeNetwork`,
`normalizePaymentAmount`, `normalizePaymentTarget`, `parseAtomicAmount`,
`parseChallengeObject`, `parseChallengeResponse`, `parseDecimalAmount`,
`parseScenario`, `parseSettlementReceipt`, `parseTtlMs`, `pathHasPrefix`,
`recoveryGuidance`, `renderCsv`, `renderMarkdown`, `renderScenarioGolden`,
`reportRows`, `resolveNetwork`, `runScenario`, `validateSessionPolicy`,
`verifySettlementReceipt`.

Type-only exports are omitted from this list.
