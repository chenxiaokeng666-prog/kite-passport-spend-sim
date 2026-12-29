# Changelog

Dates are Beijing dates (Asia/Shanghai) of each day's commit.

## Day 10 — 2026-12-29

- `parseChallengeResponse()` returns `CHALLENGE_NOT_OBJECT` for a null or
  non-object response instead of throwing, and treats an explicit `null`
  options value as the default options.
- `decodeBase64Strict()` returns `undefined` for a non-string instead of
  throwing.
- `parseScenario()` throws `ScenarioError` for non-string input instead of a
  `TypeError`.
- Added deterministic property tests for decimal amount round-trips and
  malformed-input edges.
- `npm pack` rebuilds `dist` through `prepack`, and the tarball includes
  `CHANGELOG.md`. A packaging test installs the tarball and runs the
  `kite-passport-spend-sim` binary.
- README status and roadmap mark v0.1.0.

## Day 9 — 2026-12-28

- Added `docs/ARCHITECTURE.md` for the challenge parser, normalization, policy,
  evaluator, ledger, scenario runner, receipt verification, optional on-chain
  check, report export, and CLI.
- Added `docs/TESTING.md` for how to run tests, the suites, fixtures, golden
  scenarios, and covered boundaries.
- Added `.env.example`. The code reads no environment variables; optional RPC
  use is through `--rpc-url` or `--rpc-response`.
- Expanded the README section on the relationship to Kite AI, with the source
  pointers already cited in this repository.
- Added documentation-consistency tests that execute the CLI help and public
  exports and fail if the docs drift from commands, exports, Passport error
  codes, or RPC flags.

## Day 8 — 2026-12-27

- Optional read-only Kite RPC settlement check (`src/onchain.ts`,
  `check-settlement`) using `eth_chainId` and `eth_getTransactionReceipt`.
- CSV and Markdown report export (`src/report-export.ts`, `export-report`).
- `docs/ONCHAIN.md` and CLI documentation for the new commands.

## Day 7 — 2026-12-26

- Settlement receipt verification against the challenge by network, amount, and
  payTo, with tamper tests (`src/receipt.ts`, `verify-receipt`).
- `docs/RECEIPTS.md`.

## Day 6 — 2026-12-25

- Scenario files for the documented Passport error cases and recovery flows.
- Scenario runner, golden transcripts under `scenarios/golden/`, and
  `docs/SCENARIOS.md`.

## Day 5 — 2026-12-24

- CLI `simulate --policy <file> --calls <file>` with human and JSON output and
  exit codes.
- `docs/CLI.md`.

## Day 4 — 2026-12-23

- Session ledger with spend tracking, expiry, cumulative totals, and idempotent
  replay (`src/ledger.ts`).

## Day 3 — 2026-12-22

- Session policy model (`src/policy.ts`) and Passport error-code evaluation
  engine (`src/evaluator.ts`).

## Day 2 — 2026-12-21

- Normalization of networks, assets, and payment amounts (`src/normalize.ts`),
  including legacy names, CAIP-2 ids, and exact decimal/atomic conversion.

## Day 1 — 2026-12-20

- Repository scaffold, Apache-2.0 license, CI on Node 22 and 24.
- x402 `402` challenge parser and validator for the v1 JSON body and the v2
  base64 `PAYMENT-REQUIRED` header, with fixtures.
- GitHub also created an initial LICENSE commit, later merged with the scaffold.
