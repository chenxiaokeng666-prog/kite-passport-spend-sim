# Scenario files and golden tests

Day 6 adds scenario files for the documented Passport error cases and the
recovery flows that follow them. A scenario is offline: it replays paid calls
through the session ledger and records the recovery guidance attached to each
denial. It never signs, pays, or contacts a network.

## Run

```bash
npm run build
node dist/cli.js scenario scenarios/*.json --check-golden
node dist/cli.js scenario scenarios/session-rule-exceeded.json --json
```

| Option | Description |
| --- | --- |
| `--check-golden` | Compare each transcript with `golden/<name>.golden.json` beside the scenario file. |
| `--golden-dir <dir>` | Directory of golden files. Default: `golden/` next to the scenario. |
| `--json` | Print one JSON document with every transcript and golden result. |

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Every scenario met its expectations and, with `--check-golden`, matched its golden file. |
| 1 | An expectation failed, or a golden file was missing or different. |
| 2 | Usage or input error: no scenario file, unreadable file, invalid JSON, or invalid scenario/policy. |

## Scenario format

```json
{
  "name": "session_rule_exceeded",
  "description": "optional",
  "policy": { "maxAmountPerTx": "1", "maxTotalAmount": "10", "ttl": "1h", "createdAtMs": 1700000000000 },
  "steps": [
    { "call": { "url": "https://api.example.com/v1/weather", "challenge": { "x402Version": 1, "accepts": [] } }, "expect": { "decision": "deny", "code": "session_rule_exceeded" } },
    { "recovery": { "action": "retry_same_session", "call": { "url": "https://api.example.com/v1/weather", "challenge": {} } } }
  ]
}
```

A call uses the same fields as one CLI JSONL line (`challenge`, `url`, `method`, `redirected`, `caller`, timestamps, `idempotencyKey`, `recorded`).

A recovery step must follow a denial. Supported actions:

| Action | Behavior |
| --- | --- |
| `retry_same_session` | Replays the denied call on the same session. Documented guidance sets `retrySameSession: false`, so the retry is recorded and still denied. |
| `request_new_session` | Installs a replacement policy only when `userConfirmed` is `true`. Without confirmation the step is `blocked_unconfirmed` and the old session stays in force. |
| `wait_for_session_approval` | After confirmation, continues on the approved active policy. Allowed only when the denied session has spent nothing. |
| `resume_session` | After confirmation, continues on the resumed active policy. Allowed only when nothing was spent yet. |
| `use_owner_session` | After confirmation, switches to a session owned by the caller. |
| `fix_request` | Runs the corrected call on the same session. |
| `choose_other_payment_option` | Runs a call that uses another offered payment option on the same session. |

`expect` may check `decision`, `code`, `reason`, `outcome`, and `applied`.

## Golden files

`renderScenarioGolden` writes stable JSON: scenario name, each step's decision or recovery outcome, Passport error code, denial reason, recovery flags (`suggestedAction`, `retrySameSession`, `reauthenticate`, `requiresUserConfirmation`), and spend. `test/scenario.test.ts` compares every scenario under `scenarios/` with `scenarios/golden/`.

## Covered cases

| File | Documented code | Recovery |
| --- | --- | --- |
| `session-rule-exceeded.json` | `session_rule_exceeded` | retry stays denied; unconfirmed replacement is blocked; confirmed new session allows the payment |
| `session-total-exceeded.json` | `session_total_exceeded` | confirmed new session with a larger budget |
| `session-endpoint-forbidden.json` | `session_endpoint_forbidden` | confirmed new session whose host scope includes the endpoint |
| `session-asset-forbidden.json` | `session_asset_forbidden` | choose another offered payment option |
| `session-pending-approval.json` | `session_forbidden` (`session_pending`) | wait for approval |
| `session-paused-resume.json` | `session_forbidden` (`session_paused`) | resume the session |
| `session-revoked.json` | `session_forbidden` (`session_revoked`) | retry stays denied; confirmed new session |
| `session-expired.json` | `session_forbidden` (`session_expired`) | confirmed new session |
| `session-owner-forbidden.json` | `session_owner_forbidden` | use a session owned by the caller |
| `payment-target-forbidden.json` | `payment_target_forbidden` | confirmed new session that allows the payee |
| `payment-redirect-not-allowed.json` | `payment_redirect_not_allowed` | call the final URL directly |
| `session-request-forbidden.json` | `session_request_forbidden` | fix the malformed request |
