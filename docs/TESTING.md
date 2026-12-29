# Testing

## Run

Requires Node.js 22.18 or newer. Tests execute TypeScript directly with
`node:test`.

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run check    # typecheck, then tests, then build
```

There is no lint script and no formatter script in `package.json`.

GitHub Actions runs the same typecheck, test, and build steps on Node 22 and
Node 24 (`.github/workflows/ci.yml`).

## Suites

| File | Covers |
| --- | --- |
| `test/challenge.test.ts` | Valid v1 body and v2 header challenges, transport and envelope errors, requirement fields, amounts, multiple alternatives, and network resolution. |
| `test/normalize.test.ts` | Network normalization, asset normalization, decimal and atomic amounts, and combined payment targets. |
| `test/policy.test.ts` | `parseTtlMs`, limits, lifetime and status, assets and networks, and execution constraints. |
| `test/evaluator.test.ts` | Recovery guidance, allows, the nine Passport error codes, check order, and challenges with several options. |
| `test/ledger.test.ts` | Construction, spend tracking, cumulative totals, expiry, idempotent replay, and snapshots. |
| `test/cli.test.ts` | Help and version, usage errors, input file errors, simulation output, challenge encodings, denials and exit code 1, and the spawned process. |
| `test/scenario.test.ts` | Scenario files and comparison with golden transcripts. |
| `test/receipt.test.ts` | Receipt parsing, verification against the challenge, and tamper cases. |
| `test/receipt-cli.test.ts` | `verify-receipt` CLI behavior. |
| `test/onchain.test.ts` | Optional read-only Kite RPC settlement check, including skipped, confirmed, mismatch, and malformed results, using injected transports. |
| `test/day8-cli.test.ts` | `check-settlement` and `export-report` CLI behavior. |
| `test/report-export.test.ts` | CSV and Markdown rendering and escaping. |
| `test/docs-consistency.test.ts` | Documentation stays aligned with CLI help, public exports, Passport error codes, documented commands, and the RPC flags. These tests call the CLI and library. |
| `test/property-edges.test.ts` | Deterministic property checks for decimal amount round-trips, plus malformed challenge, base64, and scenario inputs that must not throw a raw TypeError. |
| `test/packaging.test.ts` | `npm pack` contents, installed `kite-passport-spend-sim` binary, `--version`, and the public library entry. |

## Fixtures

`test/fixtures/` holds challenge examples. See `test/fixtures/README.md`.

| File | Shape |
| --- | --- |
| `v1-body-base.json` | x402 v1 JSON body, Base USDC, from the Passport seller guide shape. |
| `v2-header-base-sepolia.json` | x402 v2 `PaymentRequired` object, normally base64 in `PAYMENT-REQUIRED`. |
| `v2-header-kite.json` | Synthetic v2 challenge advertising Kite testnet pieUSD and Kite mainnet USDC.e. |

Addresses other than token contracts are documentation examples. No fixture is a real payment.

## Golden scenarios

`scenarios/*.json` covers the documented Passport error cases and the recovery
flow after each denial. `scenarios/golden/*.golden.json` stores the stable
transcript from `renderScenarioGolden`.

```bash
npm run build
node dist/cli.js scenario scenarios/*.json --check-golden
```

Covered files:

- `session-rule-exceeded.json`
- `session-total-exceeded.json`
- `session-endpoint-forbidden.json`
- `session-asset-forbidden.json`
- `session-pending-approval.json`
- `session-paused-resume.json`
- `session-revoked.json`
- `session-expired.json`
- `session-owner-forbidden.json`
- `payment-target-forbidden.json`
- `payment-redirect-not-allowed.json`
- `session-request-forbidden.json`

## Boundaries covered

- Challenge size, canonical base64, version, scheme, network format, asset and
  payTo addresses, atomic amounts, and payment timeouts.
- Amount scaling, decimal versus atomic mode, uint256 limits, and decimals from
  0 through 77.
- Inclusive budget limits, expiry at `nowMs >= expiresAtMs`, and idempotent
  replay versus idempotency conflict.
- Session status denials: pending, paused, revoked, and expired.
- Endpoint, asset, payTo, redirect, owner, and malformed-request denials.
- Receipt tampering of amount, recipient, network, asset, and encoding, plus
  absent amount or payTo.
- On-chain checks that are skipped without an RPC source, and mocked RPC
  responses that do not use the live network.
- CLI exit codes `0`, `1`, and `2`.
- Null or non-object challenge responses, explicit `null` parse options, non-string base64, and non-string scenario text.
- Decimal formatting round-trips for generated atomic amounts.

## Network

The default test path does not contact a Kite RPC. On-chain tests inject a
transport or a mock response file. A live lookup happens only when a caller
passes `--rpc-url`.
