# Fixtures

- `v1-body-base.json`: x402 v1 JSON body shape from the Kite Passport seller guide (docs.gokite.ai/passport/seller), Base USDC.
- `v2-header-base-sepolia.json`: x402 v2 `PaymentRequired` object from the x402 HTTP transport spec, normally carried base64-encoded in `PAYMENT-REQUIRED`.
- `v2-header-kite.json`: synthetic v2 challenge advertising Kite testnet (pieUSD, 18 decimals) and Kite mainnet (USDC.e, 6 decimals), using the Kite network constants published by BrKDDD/kite-x402-hono.

All addresses other than token contracts are documentation examples. No fixture represents a real payment.
