# Settlement receipt verification

After an agent pays an x402 challenge, the server reports the settlement result
in a response header:

| Header | Version | Content |
| --- | --- | --- |
| `PAYMENT-RESPONSE` | x402 v2 | base64 JSON `SettleResponse` |
| `X-PAYMENT-RESPONSE` | x402 v1 | base64 JSON `SettlementResponse` |

A settlement receipt looks like this:

```json
{
  "success": true,
  "transaction": "0x…32-byte hash…",
  "network": "eip155:2368",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "amount": "10000000000000000"
}
```

`success`, `transaction` and `network` are required by the x402 schemas.
`amount` (atomic units) is optional in v2. The standard receipt does **not**
carry `payTo`. Some servers and facilitators echo `payTo` or `asset`, either at
the top level or inside `extra`; the verifier reads both places and rejects a
receipt whose two copies disagree.

Verification is offline. A verified receipt means the receipt is well formed,
reports success, and agrees with the challenge. It is not a signature check and
not proof that the transaction exists on chain (a read-only chain lookup is
planned for day 8).

## Library

```js
import { verifySettlementReceipt } from "./dist/index.js";

const result = verifySettlementReceipt(
  { headers: response.headers },        // or base64 text, JSON text, or a receipt object
  challenge,                            // raw challenge, ParsedChallenge, ChallengeResult, or one NormalizedRequirement
  { requireAmount: true, requirePayTo: true },
);
console.log(result.verified, result.checks, result.issues);
```

`parseSettlementReceipt(input)` only decodes and validates the receipt.

### Inputs

- A string: JSON text when it starts with `{` or `[`, otherwise a canonical
  base64 header value (standard alphabet, correct padding, valid UTF-8).
- A decoded receipt object.
- A response `{ headers, body }`. `headers` may be a `Headers` object or a
  plain object with case-insensitive names. Both header names are read. A body
  is used only when it is a JSON object with `success` or `transaction`, so an
  ordinary resource body is ignored. When more than one copy is present, the
  copies must be identical (key order ignored), otherwise
  `RECEIPT_SOURCE_CONFLICT`.

The challenge can be a raw challenge object (validated with the day 1 parser),
a `ParsedChallenge`, a `ChallengeResult`, or a single `NormalizedRequirement`.
With several requirements, the one on the receipt's network is used when it is
unique. Otherwise pass `requirementIndex` (the `accepts[]` index), or the result
is `REQUIREMENT_AMBIGUOUS`. If no requirement uses the receipt's network, the
result is `NETWORK_MISMATCH`.

### Checks

| Field | Rule |
| --- | --- |
| `success` | Must be `true`. `false` gives `RECEIPT_SETTLEMENT_FAILED`; `success: false` with `errorReason: "settlement_pending"` gives `RECEIPT_SETTLEMENT_PENDING`. |
| `transaction` | Non-empty on success; 32-byte `0x` hash on EVM networks, base58 signature on Solana. May be empty when settlement failed. |
| network | Compared after normalization, so `kite-testnet` and `eip155:2368` match. |
| amount | For `exact`, the settled amount must equal the required amount. For other schemes it must not exceed it (`AMOUNT_EXCEEDS_REQUIRED`). |
| `payTo` | Compared when echoed. EVM addresses compare case-insensitively; Solana addresses are case-sensitive. |
| asset | Compared when echoed. |

Each field gets a status in `checks`: `match`, `mismatch`, `absent`, or
`invalid`.

Because a standard receipt omits `amount` and `payTo`, an absent field is
`absent` with a warning (`AMOUNT_ABSENT`, `PAYTO_ABSENT`) and does not fail
verification by default. Pass `requireAmount: true` and/or `requirePayTo: true`
to make an absent field an error. Use those options when you need the receipt
itself to prove the amount and recipient; without them, a receipt that simply
leaves the fields out is not evidence of a mismatch, but it is also not
evidence of a match.

### Issue codes

Receipt parsing: `RECEIPT_MISSING`, `RECEIPT_TOO_LARGE`,
`RECEIPT_INVALID_BASE64`, `RECEIPT_INVALID_JSON`, `RECEIPT_NOT_OBJECT`,
`RECEIPT_SOURCE_CONFLICT`, `RECEIPT_SUCCESS_MISSING`,
`RECEIPT_SUCCESS_INVALID`, `RECEIPT_ERROR_REASON_INVALID`,
`RECEIPT_ERROR_ON_SUCCESS` (warning), `RECEIPT_TRANSACTION_MISSING`,
`RECEIPT_TRANSACTION_INVALID`, `RECEIPT_NETWORK_MISSING`,
`RECEIPT_NETWORK_INVALID`, `RECEIPT_PAYER_INVALID`, `RECEIPT_AMOUNT_INVALID`,
`RECEIPT_AMOUNT_FIELDS_CONFLICT`, `RECEIPT_PAYTO_INVALID`,
`RECEIPT_PAYTO_FIELDS_CONFLICT`, `RECEIPT_ASSET_INVALID`,
`RECEIPT_EXTRA_INVALID`.

Matching: `RECEIPT_SETTLEMENT_FAILED`, `RECEIPT_SETTLEMENT_PENDING`,
`CHALLENGE_INVALID`, `REQUIREMENT_INDEX_INVALID`, `REQUIREMENT_AMBIGUOUS`,
`NETWORK_MISMATCH`, `AMOUNT_MISMATCH`, `AMOUNT_EXCEEDS_REQUIRED`,
`AMOUNT_ABSENT`, `PAYTO_MISMATCH`, `PAYTO_ABSENT`, `ASSET_MISMATCH`.

## CLI

```bash
npm run build
node dist/cli.js verify-receipt --challenge challenge.json --receipt receipt.txt
node dist/cli.js verify-receipt --challenge challenge.json --receipt response.json --json \
  --require-amount --require-pay-to
```

- `--challenge` is a challenge JSON file, JSON text, or a base64
  `PAYMENT-REQUIRED` value.
- `--receipt` is a receipt JSON file, a base64 `PAYMENT-RESPONSE` /
  `X-PAYMENT-RESPONSE` value, or a `{ "headers": ..., "body": ... }` JSON file.
- `--requirement <n>` picks the `accepts[]` entry that was paid.
- Exit codes: `0` verified, `1` not verified (including malformed receipts),
  `2` usage or input error (missing option, unreadable file, invalid JSON file).

Human-readable output:

```text
VERIFIED settlement receipt
  receipt: success=true network=eip155:2368 transaction=0x… (base64-text)
  expected: accepts[0] scheme=exact network=eip155:2368 amount=10000000000000000 payTo=0x209693Bc6afc0C5328bA36FaF03C514EF312287C
  checks: network=match amount=match payTo=match asset=absent
```

`--json` prints `{ ok, exitCode, verified, receipt, expected, checks, issues }`.
