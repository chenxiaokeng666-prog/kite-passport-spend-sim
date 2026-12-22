import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  evaluatePaymentCall,
  evaluateRequirement,
  parseChallengeObject,
  PASSPORT_ERROR_CODES,
  recoveryGuidance,
  validateSessionPolicy,
  type DenyDecision,
  type EvaluationResult,
  type NormalizedRequirement,
  type ParsedChallenge,
  type PassportErrorCode,
  type ValidatedSessionPolicy,
} from "../src/index.ts";

const T0 = 1_700_000_000_000;
const NOW = T0 + 1000;
const PAYEE = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const KITE_USDCE = "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e";
const KITE_PIEUSD = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
const SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_PAYEE = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const URL_OK = "https://api.example.com/v1/weather";

function policy(extra: Record<string, unknown> = {}): ValidatedSessionPolicy {
  const r = validateSessionPolicy({
    sessionId: "sess-1",
    maxAmountPerTx: "2",
    maxTotalAmount: "10",
    ttl: "1h",
    createdAtMs: T0,
    ...extra,
  });
  assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.issues));
  if (!r.ok) throw new Error("unreachable");
  return r.policy;
}

function req(extra: Partial<NormalizedRequirement> & Record<string, unknown> = {}): NormalizedRequirement {
  const amount = (extra.amount as string | undefined) ?? "1000000";
  return {
    index: 0,
    scheme: "exact",
    network: "base",
    networkId: "eip155:8453",
    networkFamily: "eip155",
    networkKnown: true,
    asset: BASE_USDC,
    amount,
    amountAtomic: /^\d+$/.test(amount) ? BigInt(amount) : 0n,
    payTo: PAYEE,
    maxTimeoutSeconds: 300,
    ...extra,
  } as NormalizedRequirement;
}

function fixture(name: string): ParsedChallenge {
  const r = parseChallengeObject(JSON.parse(readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8")));
  assert.ok(r.challenge, name);
  return r.challenge!;
}

function denied(result: EvaluationResult, code: PassportErrorCode): DenyDecision {
  assert.equal(result.decision, "deny", JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  const d = result as DenyDecision;
  assert.equal(d.code, code, d.message);
  assert.equal(d.recovery.code, code);
  assert.equal(d.hint, d.recovery.hint);
  assert.ok(d.hint.length > 20);
  assert.equal(d.recovery.requiresUserConfirmation, true);
  assert.equal(d.recovery.retrySameSession, false);
  assert.equal(d.recovery.reauthenticate, false);
  assert.ok(d.recovery.suggestedAction);
  assert.ok(d.message.length > 0);
  assert.ok(d.details.reason);
  return d;
}

const call = (extra: Record<string, unknown> = {}) => ({ url: URL_OK, method: "GET", ...extra });

describe("recovery guidance", () => {
  test("lists all nine documented Passport error codes with structured guidance", () => {
    assert.deepEqual([...PASSPORT_ERROR_CODES].sort(), [
      "payment_redirect_not_allowed",
      "payment_target_forbidden",
      "session_asset_forbidden",
      "session_endpoint_forbidden",
      "session_forbidden",
      "session_owner_forbidden",
      "session_request_forbidden",
      "session_rule_exceeded",
      "session_total_exceeded",
    ]);
    for (const code of PASSPORT_ERROR_CODES) {
      const g = recoveryGuidance(code);
      assert.equal(g.code, code);
      assert.equal(g.requiresUserConfirmation, true);
      assert.equal(g.retrySameSession, false);
      assert.equal(g.reauthenticate, false);
      assert.match(g.hint, /explicit confirmation|fix the request/);
    }
    assert.match(recoveryGuidance("session_rule_exceeded").hint, /max_amount_per_tx/);
    assert.match(recoveryGuidance("session_total_exceeded").hint, /max_total_amount/);
    assert.match(recoveryGuidance("session_endpoint_forbidden").hint, /execution_constraints/);
  });
});

describe("evaluateRequirement: allow", () => {
  test("allows a payment within all limits and reports budget arithmetic", () => {
    const p = policy();
    const r = evaluateRequirement(p, call(), req(), { nowMs: NOW });
    assert.equal(r.decision, "allow");
    if (r.decision !== "allow") return;
    assert.equal(r.amountAtomic, 1_000_000n);
    assert.equal(r.previousSpentAtomic, 0n);
    assert.equal(r.projectedSpentAtomic, 1_000_000n);
    assert.equal(r.remainingBudgetAtomic, 9_000_000n);
    assert.equal(r.evaluatedAtMs, NOW);
    assert.equal(r.selectedRequirement.payTo, PAYEE);
  });

  test("allows amount exactly equal to maxAmountPerTx", () => {
    const r = evaluateRequirement(policy(), call(), req({ amount: "2000000" }), { nowMs: NOW });
    assert.equal(r.decision, "allow");
  });

  test("allows spent + amount exactly equal to maxTotalAmount", () => {
    const r = evaluateRequirement(policy(), call(), req({ amount: "2000000" }), { nowMs: NOW, spentAtomic: 8_000_000n });
    assert.equal(r.decision, "allow");
    if (r.decision === "allow") {
      assert.equal(r.previousSpentAtomic, 8_000_000n);
      assert.equal(r.projectedSpentAtomic, 10_000_000n);
      assert.equal(r.remainingBudgetAtomic, 0n);
    }
    const s = evaluateRequirement(policy(), call(), req({ amount: "2000000" }), { nowMs: NOW, spentAtomic: "8000000" });
    assert.equal(s.decision, "allow");
  });

  test("allows evaluation one millisecond before expiry, denies at expiry", () => {
    const p = policy();
    assert.equal(evaluateRequirement(p, call(), req(), { nowMs: p.expiresAtMs - 1 }).decision, "allow");
    const d = denied(evaluateRequirement(p, call(), req(), { nowMs: p.expiresAtMs }), "session_forbidden");
    assert.equal(d.details.reason, "session_expired");
    denied(evaluateRequirement(p, call(), req(), { nowMs: p.expiresAtMs + 1 }), "session_forbidden");
  });

  test("uses the challenge resource URL when the call has none", () => {
    const ch = fixture("v2-header-base-sepolia.json");
    const p = policy({ executionConstraints: { allowedHosts: ["api.example.com"] } });
    const r = evaluatePaymentCall(p, { challenge: ch }, { nowMs: NOW });
    assert.equal(r.decision, "allow");
    const q = policy({ executionConstraints: { allowedHosts: ["other.example"] } });
    denied(evaluatePaymentCall(q, { challenge: ch }, { nowMs: NOW }), "session_endpoint_forbidden");
  });
});

describe("evaluateRequirement: the nine Passport error codes", () => {
  test("session_forbidden for revoked, paused, and pending sessions", () => {
    for (const status of ["revoked", "paused", "pending"]) {
      const d = denied(evaluateRequirement(policy({ status }), call(), req(), { nowMs: NOW }), "session_forbidden");
      assert.equal(d.details.reason, "session_" + status);
      assert.equal(d.details.status, status);
    }
    assert.equal(
      denied(evaluateRequirement(policy({ status: "pending" }), call(), req(), { nowMs: NOW }), "session_forbidden").recovery.suggestedAction,
      "wait_for_session_approval",
    );
  });

  test("session_owner_forbidden when the caller is not the owner", () => {
    const p = policy({ owner: "0xAAaAAaaAAaAaaAaaAaAaAaaAAAAAaaAaaaAaAaAa" });
    denied(evaluateRequirement(p, call(), req(), { nowMs: NOW, caller: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }), "session_owner_forbidden");
    denied(evaluateRequirement(p, call(), req(), { nowMs: NOW }), "session_owner_forbidden");
    assert.equal(
      evaluateRequirement(p, call(), req(), { nowMs: NOW, caller: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }).decision,
      "allow",
    );
    assert.equal(evaluateRequirement(p, call({ caller: p.owner }), req(), { nowMs: NOW }).decision, "allow");
    const s = policy({ owner: "AgentABC" });
    denied(evaluateRequirement(s, call(), req(), { nowMs: NOW, owner: "agentabc" }), "session_owner_forbidden");
    assert.equal(evaluateRequirement(s, call(), req(), { nowMs: NOW, owner: "AgentABC" }).decision, "allow");
  });

  test("payment_redirect_not_allowed unless allowRedirects is true", () => {
    const d = denied(evaluateRequirement(policy(), call({ redirected: true }), req(), { nowMs: NOW }), "payment_redirect_not_allowed");
    assert.deepEqual(d.recovery.suggestedParams, { allow_redirects: true });
    assert.equal(
      evaluateRequirement(policy({ executionConstraints: { allowRedirects: true } }), call({ redirected: true }), req(), { nowMs: NOW }).decision,
      "allow",
    );
    assert.equal(evaluateRequirement(policy(), call({ redirected: false }), req(), { nowMs: NOW }).decision, "allow");
  });

  test("session_request_forbidden for unparseable or non-http URLs", () => {
    const p = policy();
    for (const url of ["not a url", "/relative/path", "ftp://example.com/x", "https://user:pw@example.com/x", ""]) {
      const d = denied(evaluateRequirement(p, { url }, req(), { nowMs: NOW }), "session_request_forbidden");
      assert.equal(d.details.reason, "url_invalid", url);
    }
    denied(evaluateRequirement(p, call({ method: "G ET" }), req(), { nowMs: NOW }), "session_request_forbidden");
  });

  test("session_request_forbidden when endpoints are constrained but no URL is known", () => {
    const p = policy({ executionConstraints: { allowedHosts: ["api.example.com"] } });
    const d = denied(evaluateRequirement(p, {}, req(), { nowMs: NOW }), "session_request_forbidden");
    assert.equal(d.details.reason, "url_missing");
    assert.equal(evaluateRequirement(policy(), {}, req(), { nowMs: NOW }).decision, "allow");
  });

  test("session_endpoint_forbidden for host, path, endpoint, and method mismatches", () => {
    const hosts = policy({ executionConstraints: { allowedHosts: ["api.example.com", "*.trusted.dev"] } });
    denied(evaluateRequirement(hosts, { url: "https://evil.example.com/v1" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    assert.equal(evaluateRequirement(hosts, { url: "https://API.EXAMPLE.COM/v1" }, req(), { nowMs: NOW }).decision, "allow");
    assert.equal(evaluateRequirement(hosts, { url: "https://a.trusted.dev/v1" }, req(), { nowMs: NOW }).decision, "allow");
    assert.equal(evaluateRequirement(hosts, { url: "https://a.b.trusted.dev/v1" }, req(), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(hosts, { url: "https://trusted.dev/v1" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    denied(evaluateRequirement(hosts, { url: "https://eviltrusted.dev/v1" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    denied(evaluateRequirement(hosts, { url: "https://api.example.com.evil.io/v1" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");

    const paths = policy({ executionConstraints: { allowedPaths: ["/api/weather", "/exact$"] } });
    assert.equal(evaluateRequirement(paths, { url: "https://x.io/api/weather" }, req(), { nowMs: NOW }).decision, "allow");
    assert.equal(evaluateRequirement(paths, { url: "https://x.io/api/weather/today?x=1" }, req(), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(paths, { url: "https://x.io/api/weathering" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    assert.equal(evaluateRequirement(paths, { url: "https://x.io/exact" }, req(), { nowMs: NOW }).decision, "allow");
    const pd = denied(evaluateRequirement(paths, { url: "https://x.io/exact/more" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    assert.equal(pd.details.reason, "path_not_allowed");

    const eps = policy({
      executionConstraints: { allowedEndpoints: ["https://api.example.com/v1/weather", "https://api.example.com/v1/data/", "https://pay.example.com"] },
    });
    assert.equal(evaluateRequirement(eps, { url: "https://api.example.com/v1/weather?city=sf" }, req(), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(eps, { url: "https://api.example.com/v1/weather/x" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");
    assert.equal(evaluateRequirement(eps, { url: "https://api.example.com/v1/data/42" }, req(), { nowMs: NOW }).decision, "allow");
    assert.equal(evaluateRequirement(eps, { url: "http://api.example.com/v1/data/42" }, req(), { nowMs: NOW }).decision, "deny");
    assert.equal(evaluateRequirement(eps, { url: "https://pay.example.com/anything/here" }, req(), { nowMs: NOW }).decision, "allow");

    const scoped = policy({
      executionConstraints: { x402: { allowed_endpoints: [{ method: "POST", host: "weather.example.com", path_prefix: "/v1/forecast" }] } },
    });
    assert.equal(evaluateRequirement(scoped, { url: "https://weather.example.com/v1/forecast/daily", method: "post" }, req(), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(scoped, { url: "https://weather.example.com/v1/forecast/daily", method: "GET" }, req(), { nowMs: NOW }), "session_endpoint_forbidden");

    const methods = policy({ executionConstraints: { allowedMethods: ["GET"] } });
    assert.equal(evaluateRequirement(methods, call({ method: "get" }), req(), { nowMs: NOW }).decision, "allow");
    const md = denied(evaluateRequirement(methods, call({ method: "POST" }), req(), { nowMs: NOW }), "session_endpoint_forbidden");
    assert.equal(md.details.reason, "method_not_allowed");
    assert.deepEqual(md.recovery.suggestedParams, { allowed_methods: ["POST"] });
  });

  test("session_request_forbidden for invalid requirement amounts", () => {
    const p = policy();
    denied(evaluateRequirement(p, call(), req({ amountAtomic: 0n, amount: "0" }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ amountAtomic: -5n }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ amountAtomic: "1000000" as never }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ amount: "999", amountAtomic: 1000n }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ amountAtomic: 1n << 256n }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), null as never, { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ network: "??", networkId: "??" }), { nowMs: NOW }), "session_request_forbidden");
    denied(evaluateRequirement(p, call(), req({ asset: "0x1234" }), { nowMs: NOW }), "session_request_forbidden");
  });

  test("session_asset_forbidden for network and asset allowlist mismatches", () => {
    const nets = policy({ networks: ["kite-testnet"] });
    const nd = denied(evaluateRequirement(nets, call(), req(), { nowMs: NOW }), "session_asset_forbidden");
    assert.equal(nd.details.reason, "network_not_allowed");
    assert.equal(
      evaluateRequirement(nets, call(), req({ network: "kite-testnet", networkId: "eip155:2368", asset: KITE_PIEUSD }), { nowMs: NOW }).decision,
      "allow",
    );

    const assets = policy({ assets: ["USDC"] });
    assert.equal(evaluateRequirement(assets, call(), req(), { nowMs: NOW }).decision, "allow");
    // Legacy v1 network names are resolved before comparison.
    assert.equal(evaluateRequirement(assets, call(), req({ network: "base", networkId: "base" }), { nowMs: NOW }).decision, "allow");
    const ad = denied(
      evaluateRequirement(assets, call(), req({ network: "kite", networkId: "eip155:2366", asset: KITE_USDCE }), { nowMs: NOW }),
      "session_asset_forbidden",
    );
    assert.equal(ad.details.reason, "asset_not_allowed");
    assert.equal(
      evaluateRequirement(policy({ assets: ["USDC.e"] }), call(), req({ network: "kite", networkId: "eip155:2366", asset: KITE_USDCE }), { nowMs: NOW }).decision,
      "allow",
    );
    // Address entries match case-insensitively on EVM.
    const byAddress = policy({ assets: [BASE_USDC.toLowerCase()] });
    assert.equal(evaluateRequirement(byAddress, call(), req(), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(byAddress, call(), req({ asset: KITE_USDCE, network: "kite", networkId: "eip155:2366" }), { nowMs: NOW }), "session_asset_forbidden");
  });

  test("payment_target_forbidden for payees outside allowedPayTo", () => {
    const p = policy({ executionConstraints: { allowedPayTo: [PAYEE.toLowerCase()] } });
    assert.equal(evaluateRequirement(p, call(), req({ payTo: PAYEE.toUpperCase().replace("0X", "0x") }), { nowMs: NOW }).decision, "allow");
    const d = denied(evaluateRequirement(p, call(), req({ payTo: "0x" + "11".repeat(20) }), { nowMs: NOW }), "payment_target_forbidden");
    assert.equal(d.details.payTo, "0x" + "11".repeat(20));

    const sol = policy({
      networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],
      executionConstraints: { allowedPayTo: [SOL_PAYEE] },
    });
    const solReq = (payTo: string) =>
      req({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", networkId: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", networkFamily: "solana", asset: SOL_MINT, payTo });
    assert.equal(evaluateRequirement(sol, call(), solReq(SOL_PAYEE), { nowMs: NOW }).decision, "allow");
    denied(evaluateRequirement(sol, call(), solReq(SOL_PAYEE.toLowerCase()), { nowMs: NOW }), "payment_target_forbidden");
  });

  test("session_rule_exceeded above maxAmountPerTx, with a suggested higher limit", () => {
    const d = denied(evaluateRequirement(policy(), call(), req({ amount: "2000001" }), { nowMs: NOW }), "session_rule_exceeded");
    assert.equal(d.details.amountAtomic, "2000001");
    assert.equal(d.details.limitAtomic, "2000000");
    assert.deepEqual(d.recovery.suggestedParams, { max_amount_per_tx: "2.000001" });
  });

  test("session_total_exceeded when spent + amount exceeds maxTotalAmount", () => {
    const d = denied(
      evaluateRequirement(policy(), call(), req({ amount: "2000000" }), { nowMs: NOW, spentAtomic: 8_000_001n }),
      "session_total_exceeded",
    );
    assert.equal(d.details.projectedSpentAtomic, "10000001");
    assert.equal(d.details.remainingBudgetAtomic, "1999999");
    assert.deepEqual(d.recovery.suggestedParams, { max_total_amount: "10.000001" });
    denied(evaluateRequirement(policy(), call(), req({ amount: "1" }), { nowMs: NOW, spentAtomic: 10_000_000n }), "session_total_exceeded");
  });
});

describe("evaluateRequirement: check order", () => {
  test("session state beats owner, redirect, endpoint, asset, and limits", () => {
    const p = policy({ status: "revoked", owner: "alice", assets: ["pieUSD"], executionConstraints: { allowedHosts: ["nope.io"] } });
    denied(evaluateRequirement(p, call({ redirected: true }), req({ amount: "9000000" }), { nowMs: NOW, caller: "bob" }), "session_forbidden");
  });

  test("owner beats redirect and endpoint", () => {
    const p = policy({ owner: "alice", executionConstraints: { allowedHosts: ["nope.io"] } });
    denied(evaluateRequirement(p, call({ redirected: true }), req(), { nowMs: NOW, caller: "bob" }), "session_owner_forbidden");
  });

  test("redirect beats endpoint, endpoint beats asset, asset beats payTo, payTo beats limits", () => {
    const p = policy({
      assets: ["pieUSD"],
      executionConstraints: { allowedHosts: ["nope.io"], allowedPayTo: ["0x" + "22".repeat(20)] },
    });
    denied(evaluateRequirement(p, call({ redirected: true }), req({ amount: "9000000" }), { nowMs: NOW }), "payment_redirect_not_allowed");
    denied(evaluateRequirement(p, call(), req({ amount: "9000000" }), { nowMs: NOW }), "session_endpoint_forbidden");
    const q = policy({ assets: ["pieUSD"], executionConstraints: { allowedPayTo: ["0x" + "22".repeat(20)] } });
    denied(evaluateRequirement(q, call(), req({ amount: "9000000" }), { nowMs: NOW }), "session_asset_forbidden");
    denied(evaluateRequirement(policy({ executionConstraints: { allowedPayTo: ["0x" + "22".repeat(20)] } }), call(), req({ amount: "9000000" }), { nowMs: NOW }), "payment_target_forbidden");
    // Per-tx limit is checked before the cumulative limit.
    denied(evaluateRequirement(policy(), call(), req({ amount: "3000000" }), { nowMs: NOW, spentAtomic: 9_000_000n }), "session_rule_exceeded");
  });

  test("invalid context and unvalidated policies are refused", () => {
    denied(evaluateRequirement(policy(), call(), req(), { nowMs: -1 }), "session_request_forbidden");
    denied(evaluateRequirement(policy(), call(), req(), { nowMs: NOW, spentAtomic: -1 }), "session_request_forbidden");
    denied(evaluateRequirement(policy(), call(), req(), { nowMs: NOW, spentAtomic: "abc" }), "session_request_forbidden");
    const raw = { maxAmountPerTx: "2" } as unknown as ValidatedSessionPolicy;
    const d = denied(evaluateRequirement(raw, call(), req(), { nowMs: NOW }), "session_request_forbidden");
    assert.equal(d.details.reason, "policy_invalid");
    denied(evaluatePaymentCall(raw, call(), { nowMs: NOW }), "session_request_forbidden");
  });
});

describe("evaluatePaymentCall: challenges with several options", () => {
  test("selects the first allowed option from a parsed v2 challenge", () => {
    const ch = fixture("v2-header-kite.json");
    const r = evaluatePaymentCall(policy({ assets: ["USDC.e"] }), { url: URL_OK, challenge: ch }, { nowMs: NOW });
    assert.equal(r.decision, "allow");
    if (r.decision !== "allow") return;
    assert.equal(r.selectedRequirement.index, 1);
    assert.equal(r.selectedRequirement.networkId, "eip155:2366");
    assert.equal(r.amountAtomic, 10000n);
    assert.deepEqual(r.optionRejections?.map((o) => [o.index, o.code]), [[0, "session_asset_forbidden"]]);
  });

  test("selects the first option when it is allowed", () => {
    const ch = fixture("v2-header-kite.json");
    const r = evaluatePaymentCall(policy(), { url: URL_OK, challenge: ch }, { nowMs: NOW });
    assert.equal(r.decision, "allow");
    if (r.decision === "allow") {
      assert.equal(r.selectedRequirement.index, 0);
      assert.equal(r.optionRejections, undefined);
    }
  });

  test("falls back past options that exceed the per-tx limit", () => {
    const r = evaluatePaymentCall(
      policy(),
      { url: URL_OK, requirements: [req({ amount: "2500000" }), req({ amount: "1500000", index: 1 })] },
      { nowMs: NOW },
    );
    assert.equal(r.decision, "allow");
    if (r.decision !== "allow") return;
    assert.equal(r.selectedRequirement.index, 1);
    assert.deepEqual(r.optionRejections?.map((o) => [o.index, o.code]), [[0, "session_rule_exceeded"]]);
  });

  test("rescales known assets with different decimals into budget units", () => {
    const pie = (amount: string) =>
      req({ network: "kite-testnet", networkId: "eip155:2368", asset: KITE_PIEUSD, amount });
    // 0.01 pieUSD (18 decimals) is within a 2-token per-tx limit.
    const ok = evaluateRequirement(policy(), call(), pie("10000000000000000"), { nowMs: NOW });
    assert.equal(ok.decision, "allow");
    if (ok.decision === "allow") assert.equal(ok.amountAtomic, 10000n);
    // 2.5 pieUSD exceeds it.
    const d = denied(evaluateRequirement(policy(), call(), pie("2500000000000000000"), { nowMs: NOW }), "session_rule_exceeded");
    assert.deepEqual(d.recovery.suggestedParams, { max_amount_per_tx: "2.5" });
    // A remainder smaller than one budget unit rounds up.
    denied(evaluateRequirement(policy(), call(), pie("2000000000000000001"), { nowMs: NOW }), "session_rule_exceeded");
  });

  test("accepts raw accepts[] entries from a challenge object", () => {
    const raw = JSON.parse(readFileSync(new URL("./fixtures/v1-body-base.json", import.meta.url), "utf8"));
    const r = evaluatePaymentCall(policy(), { challenge: { accepts: raw.accepts } }, { nowMs: NOW });
    assert.equal(r.decision, "allow");
    const bad = evaluatePaymentCall(policy(), { url: URL_OK, challenge: { accepts: [{ scheme: "exact" }] } }, { nowMs: NOW });
    denied(bad, "session_request_forbidden");
  });

  test("returns the most relevant error when no option is allowed", () => {
    const ch = fixture("v2-header-kite.json");
    const all = denied(evaluatePaymentCall(policy({ assets: ["USDC"] }), { url: URL_OK, challenge: ch }, { nowMs: NOW }), "session_asset_forbidden");
    assert.equal(all.optionRejections?.length, 2);

    // Option 0 is on a forbidden asset, option 1 is allowed by asset but over the per-tx limit:
    // the per-tx denial progressed further, so it is reported.
    const mixed = policy({ networks: ["kite"], maxAmountPerTx: "0.001", maxTotalAmount: "10" });
    const m = denied(evaluatePaymentCall(mixed, { url: URL_OK, challenge: ch }, { nowMs: NOW }), "session_rule_exceeded");
    assert.deepEqual(m.optionRejections?.map((o) => o.code), ["session_asset_forbidden", "session_rule_exceeded"]);

    const total = denied(
      evaluatePaymentCall(policy({ networks: ["kite"] }), { url: URL_OK, challenge: ch }, { nowMs: NOW, spentAtomic: 9_995_000n }),
      "session_total_exceeded",
    );
    assert.equal(total.optionRejections?.length, 2);
  });

  test("evaluates v1 body fixtures and requirements lists", () => {
    const ch = fixture("v1-body-base.json");
    const r = evaluatePaymentCall(policy(), { challenge: ch }, { nowMs: NOW });
    assert.equal(r.decision, "allow", JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    const list = evaluatePaymentCall(policy(), { url: URL_OK, requirements: [req({ amount: "5000000" }), req({ amount: "1000000", index: 1 })] }, { nowMs: NOW });
    assert.equal(list.decision, "allow");
    if (list.decision === "allow") assert.equal(list.selectedRequirement.index, 1);
    const single = evaluatePaymentCall(policy(), { url: URL_OK, requirement: req() }, { nowMs: NOW });
    assert.equal(single.decision, "allow");
  });

  test("session_request_forbidden for empty or missing challenges", () => {
    const p = policy();
    const empty = denied(evaluatePaymentCall(p, { url: URL_OK, challenge: { accepts: [] } }, { nowMs: NOW }), "session_request_forbidden");
    assert.equal(empty.details.reason, "accepts_empty");
    assert.deepEqual(empty.optionRejections, []);
    denied(evaluatePaymentCall(p, { url: URL_OK, requirements: [] }, { nowMs: NOW }), "session_request_forbidden");
    const missing = denied(evaluatePaymentCall(p, { url: URL_OK }, { nowMs: NOW }), "session_request_forbidden");
    assert.equal(missing.details.reason, "challenge_invalid");
    denied(evaluatePaymentCall(p, { url: URL_OK, challenge: "bad" as never }, { nowMs: NOW }), "session_request_forbidden");
    const junk = denied(evaluatePaymentCall(p, { url: URL_OK, challenge: { accepts: [null, 3] } }, { nowMs: NOW }), "session_request_forbidden");
    assert.equal(junk.optionRejections?.length, 2);
  });

  test("session-level denials apply before options are inspected", () => {
    const ch = fixture("v2-header-kite.json");
    denied(evaluatePaymentCall(policy({ status: "paused" }), { url: URL_OK, challenge: ch }, { nowMs: NOW }), "session_forbidden");
    denied(evaluatePaymentCall(policy(), { url: URL_OK, challenge: ch, redirected: true }, { nowMs: NOW }), "payment_redirect_not_allowed");
    denied(
      evaluatePaymentCall(policy({ executionConstraints: { allowedHosts: ["other.io"] } }), { url: URL_OK, challenge: ch }, { nowMs: NOW }),
      "session_endpoint_forbidden",
    );
  });
});
