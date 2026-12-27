# Optional read-only settlement check and report export (day 8)

Day 7 verifies that a settlement receipt is consistent with the challenge.
That check is offline and is not proof that the transaction exists on chain.
Day 8 adds an **optional, read-only** lookup of the settlement transaction
through a Kite JSON-RPC endpoint, plus CSV and Markdown export of simulation
and verification reports.

The lookup never signs, broadcasts, or sends a transaction, and it never asks
for a private key. The only JSON-RPC methods it calls are `eth_chainId` and
`eth_getTransactionReceipt`.

## Kite RPC

Network details below are from the Kite developer docs,
[Network Information](https://docs.gokite.ai/kite-chain/1-getting-started/network-information):

| Network | CAIP-2 | Chain ID | Documented RPC URL |
| --- | --- | --- | --- |
| KiteAI testnet | `eip155:2368` | 2368 (`0x940`) | `https://rpc-testnet.gokite.ai/` |
| KiteAI mainnet | `eip155:2366` | 2366 (`0x93e`) | `https://rpc.gokite.ai/` |

The RPC URL is always supplied by the caller with `--rpc-url`. The library
exports the documented URLs as `KITE_TESTNET_RPC_URL` and
`KITE_MAINNET_RPC_URL`, and `defaultKiteRpcUrl(networkId)` returns the
matching one, but the CLI does not contact either endpoint unless
`--rpc-url` is passed. Tests use `--rpc-response` or an injected transport
and do not depend on the live network.

## `check-settlement`

```bash
# Optional check is skipped when no RPC source is given (exit 0).
node dist/cli.js check-settlement --receipt receipt.json

# Mocked read-only check. The mock file is a JSON object keyed by RPC method.
node dist/cli.js check-settlement --receipt receipt.json --challenge challenge.json --rpc-response mock-rpc.json

# Live read-only lookup. Only eth_chainId and eth_getTransactionReceipt are sent.
node dist/cli.js check-settlement --receipt receipt.json --rpc-url https://rpc-testnet.gokite.ai/
```

The transaction and network come from `--receipt`, or from both `--tx` and
`--network` when no receipt file is given. `--challenge` first runs the day 7
receipt verification. If that receipt is not verified, the command reports
`mismatch` and does not start the on-chain check. When the challenge (or the
receipt) states the asset, `payTo`, or amount, the transaction receipt logs
are matched against an ERC-20 `Transfer` event for that asset, recipient, and
amount.

`--rpc-url` and `--rpc-response` cannot be used together.

Statuses:

| Status | Meaning | Exit |
| --- | --- | --- |
| `skipped` | No RPC URL or mock was supplied. The check is optional. | 0 |
| `confirmed` | Chain id matches the Kite network, the receipt is present, the hash matches, and status is success. A required transfer log matched. | 0 |
| `mismatch` | Chain id, transaction hash, or transfer log does not match, or the receipt failed day 7 verification. | 1 |
| `not_found` | `eth_getTransactionReceipt` returned null. | 1 |
| `failed` | The transaction receipt status is not success. | 1 |
| `malformed` | The RPC response or receipt is not a usable JSON-RPC result. | 1 |
| `unsupported_network` | The network is not Kite mainnet or testnet. | 1 |
| `rpc_error` | The RPC returned an error object, an HTTP error, or the transport failed. | 1 |

Usage and input errors exit 2. Every result includes `readOnly: true` and
`optional: true`.

Mock file shape:

```json
{
  "eth_chainId": { "jsonrpc": "2.0", "id": 1, "result": "0x940" },
  "eth_getTransactionReceipt": {
    "jsonrpc": "2.0",
    "id": 1,
    "result": {
      "transactionHash": "0x...",
      "status": "0x1",
      "blockNumber": "0x2a",
      "logs": []
    }
  }
}
```

## `export-report`

```bash
node dist/cli.js simulate --policy policy.json --calls calls.jsonl --json > sim.json
node dist/cli.js export-report --input sim.json --format csv
node dist/cli.js export-report --input verify.json --format markdown --output report.md
```

`--input` accepts JSON written by `simulate --json`, `verify-receipt --json`,
`check-settlement --json`, or `scenario --json`, and an array of those
reports. `--format` is `csv` or `markdown`. Without `--output`, the export
is written to stdout.

Columns: `kind`, `index`, `status`, `network`, `transaction`, `amount`,
`payTo`, `detail`.

- CSV quotes a field that contains a comma, a double quote, CR, or LF, and
  doubles embedded quotes.
- Markdown escapes `|` as `\|` and turns line breaks into `<br>`.

Export is offline. It only formats an existing report.
