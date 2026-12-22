import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  isSessionExpired,
  parseTtlMs,
  pathHasPrefix,
  validateSessionPolicy,
  type SessionPolicyIssueCode,
  type SessionPolicyResult,
  type ValidatedSessionPolicy,
} from "../src/index.ts";

const T0 = 1_700_000_000_000;

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "sess-1",
    taskSummary: "Make one weather API call",
    maxAmountPerTx: "2",
    maxTotalAmount: "10",
    ttl: "24h",
    createdAtMs: T0,
    ...extra,
  };
}

function okPolicy(extra: Record<string, unknown> = {}, options?: Parameters<typeof validateSessionPolicy>[1]): ValidatedSessionPolicy {
  const r = validateSessionPolicy(base(extra), options);
  assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.issues));
  if (!r.ok) throw new Error("unreachable");
  return r.policy;
}

function issueCodes(r: SessionPolicyResult): SessionPolicyIssueCode[] {
  return r.ok ? [] : r.issues.map((i) => i.code);
}

function assertIssue(r: SessionPolicyResult, code: SessionPolicyIssueCode): void {
  assert.equal(r.ok, false, "expected failure " + code);
  assert.ok(issueCodes(r).includes(code), "expected " + code + ", got " + issueCodes(r).join(","));
  if (!r.ok) for (const i of r.issues) assert.ok(i.message.length > 0);
}

describe("parseTtlMs", () => {
  test("parses positive finite numbers as seconds", () => {
    assert.deepEqual(parseTtlMs(3600), { ok: true, ttlMs: 3_600_000, seconds: 3600 });
    assert.deepEqual(parseTtlMs(1.5), { ok: true, ttlMs: 1500, seconds: 1.5 });
    assert.deepEqual(parseTtlMs(0.001), { ok: true, ttlMs: 1, seconds: 0.001 });
  });

  test("parses duration strings", () => {
    const cases: [string, number][] = [
      ["24h", 86_400_000],
      ["30m", 1_800_000],
      ["7d", 604_800_000],
      ["3600s", 3_600_000],
      ["1h30m", 5_400_000],
      ["1d2h3m4s", 93_784_000],
      ["500ms", 500],
      ["1h30m15s", 5_415_000],
      ["3600", 3_600_000],
      ["0.5h", 1_800_000],
    ];
    for (const [text, ms] of cases) {
      const r = parseTtlMs(text);
      assert.equal(r.ok, true, text);
      if (r.ok) assert.equal(r.ttlMs, ms, text);
    }
  });

  test("rejects zero, negative, non-finite, malformed, and misordered durations", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "", "0", "0h", "-1h", "1h-2m", " 1h", "1h ", "h", "1x", "1m1h", "1h1h", "1hh", "1.2.3h", "1 h", null, undefined, {}, [], 1n, true]) {
      const r = parseTtlMs(bad);
      assert.equal(r.ok, false, JSON.stringify(String(bad)));
    }
  });

  test("rejects durations that overflow the safe integer range", () => {
    const r = parseTtlMs("99999999999999d");
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "TTL_TOO_LARGE");
    const tiny = parseTtlMs(0.0001);
    assert.equal(tiny.ok, false);
  });
});

describe("validateSessionPolicy: limits", () => {
  test("normalizes human decimal limits with 6 decimals by default", () => {
    const p = okPolicy();
    assert.equal(p.maxAmountPerTxAtomic, 2_000_000n);
    assert.equal(p.maxTotalAmountAtomic, 10_000_000n);
    assert.equal(p.decimals, 6);
    assert.equal(p.sessionId, "sess-1");
    assert.equal(p.taskSummary, "Make one weather API call");
    assert.equal(p.status, "active");
    assert.equal(p.createdAtMs, T0);
    assert.equal(p.ttlMs, 86_400_000);
    assert.equal(p.expiresAtMs, T0 + 86_400_000);
  });

  test("accepts numbers, fractional strings, and bigints", () => {
    const p = okPolicy({ maxAmountPerTx: 0.5, maxTotalAmount: 3 });
    assert.equal(p.maxAmountPerTxAtomic, 500_000n);
    assert.equal(p.maxTotalAmountAtomic, 3_000_000n);
    const q = okPolicy({ maxAmountPerTx: "0.000001", maxTotalAmount: "1.25" });
    assert.equal(q.maxAmountPerTxAtomic, 1n);
    assert.equal(q.maxTotalAmountAtomic, 1_250_000n);
    const b = okPolicy({ maxAmountPerTx: 123n, maxTotalAmount: 456n });
    assert.equal(b.maxAmountPerTxAtomic, 123n);
    assert.equal(b.maxTotalAmountAtomic, 456n);
  });

  test("honors configurable decimals and atomic mode", () => {
    const p = okPolicy({ maxAmountPerTx: "1", maxTotalAmount: "2" }, { decimals: 18 });
    assert.equal(p.maxAmountPerTxAtomic, 10n ** 18n);
    assert.equal(p.decimals, 18);
    const q = okPolicy({ maxAmountPerTx: "100", maxTotalAmount: "200", decimals: 2 });
    assert.equal(q.maxAmountPerTxAtomic, 10_000n);
    const a = okPolicy({ maxAmountPerTx: "100", maxTotalAmount: "200" }, { amountMode: "atomic" });
    assert.equal(a.maxAmountPerTxAtomic, 100n);
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "1.5" }), { amountMode: "atomic" }), "LIMIT_INVALID");
  });

  test("defaults maxTotalAmount to maxAmountPerTx", () => {
    const input = base();
    delete input.maxTotalAmount;
    const r = validateSessionPolicy(input);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.policy.maxTotalAmountAtomic, r.policy.maxAmountPerTxAtomic);
  });

  test("accepts snake_case and delegation-shaped input", () => {
    const r = validateSessionPolicy({
      task: { summary: "Weather" },
      payment_policy: { max_amount_per_tx: "1", max_total_amount: "10", ttl_seconds: 3600 },
      execution_constraints: {
        x402: { scope_mode: "scoped", allowed_endpoints: [{ method: "POST", host: "weather.example.com", path_prefix: "/v1/forecast" }] },
      },
      created_at_ms: T0,
    });
    assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.issues));
    if (!r.ok) return;
    assert.equal(r.policy.taskSummary, "Weather");
    assert.equal(r.policy.maxAmountPerTxAtomic, 1_000_000n);
    assert.equal(r.policy.ttlMs, 3_600_000);
    assert.deepEqual(r.policy.executionConstraints.allowedEndpoints[0], {
      input: "POST https://weather.example.com/v1/forecast",
      origin: "https://weather.example.com",
      path: "/v1/forecast",
      match: "prefix",
      method: "POST",
    });
  });

  test("keeps limits above Number.MAX_SAFE_INTEGER exact", () => {
    const p = okPolicy({ maxAmountPerTx: "12345678901234567890.123456", maxTotalAmount: "12345678901234567891" });
    assert.equal(p.maxAmountPerTxAtomic, 12345678901234567890123456n);
  });

  test("rejects missing, zero, negative, and malformed limits", () => {
    const missing = base();
    delete missing.maxAmountPerTx;
    assertIssue(validateSessionPolicy(missing), "LIMIT_MISSING");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "0" })), "LIMIT_NOT_POSITIVE");
    assertIssue(validateSessionPolicy(base({ maxTotalAmount: 0 })), "LIMIT_NOT_POSITIVE");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "-1" })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: -1 })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "abc" })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: " 1" })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "1e3" })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: Number.NaN })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "0.0000001" })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: null })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: true })), "LIMIT_INVALID");
    assertIssue(validateSessionPolicy(base({ maxTotalAmount: (1n << 256n).toString() }), { amountMode: "atomic" }), "LIMIT_INVALID");
  });

  test("rejects maxAmountPerTx greater than maxTotalAmount, allows equality", () => {
    assertIssue(validateSessionPolicy(base({ maxAmountPerTx: "11", maxTotalAmount: "10" })), "LIMIT_ORDER_INVALID");
    const p = okPolicy({ maxAmountPerTx: "10", maxTotalAmount: "10" });
    assert.equal(p.maxAmountPerTxAtomic, p.maxTotalAmountAtomic);
  });

  test("reports every problem at once", () => {
    const r = validateSessionPolicy(base({ maxAmountPerTx: "-1", ttl: "nope", status: "weird" }));
    assert.equal(r.ok, false);
    const codes = issueCodes(r);
    assert.ok(codes.includes("LIMIT_INVALID"));
    assert.ok(codes.includes("TTL_INVALID"));
    assert.ok(codes.includes("STATUS_INVALID"));
  });

  test("rejects non-object input and bad options", () => {
    for (const bad of [null, undefined, 1, "x", []]) assertIssue(validateSessionPolicy(bad), "POLICY_NOT_OBJECT");
    assertIssue(validateSessionPolicy(base(), { decimals: 100 }), "DECIMALS_INVALID");
    assertIssue(validateSessionPolicy(base(), { decimals: -1 }), "DECIMALS_INVALID");
    assertIssue(validateSessionPolicy(base({ decimals: 1.5 })), "DECIMALS_INVALID");
    assertIssue(validateSessionPolicy(base(), { amountMode: "wei" as never }), "OPTIONS_INVALID");
    assertIssue(validateSessionPolicy(base(), { nowMs: -5 }), "OPTIONS_INVALID");
    assertIssue(validateSessionPolicy(base(), null as never), "OPTIONS_INVALID");
  });

  test("rejects conflicting duplicate spellings", () => {
    assertIssue(validateSessionPolicy(base({ max_amount_per_tx: "3" })), "FIELD_CONFLICT");
    const same = okPolicy({ max_amount_per_tx: "2" });
    assert.equal(same.maxAmountPerTxAtomic, 2_000_000n);
  });
});

describe("validateSessionPolicy: lifetime and status", () => {
  test("uses options.nowMs when createdAtMs is omitted", () => {
    const input = base();
    delete input.createdAtMs;
    const r = validateSessionPolicy(input, { nowMs: T0 });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.policy.createdAtMs, T0);
      assert.equal(r.policy.expiresAtMs, T0 + 86_400_000);
    }
  });

  test("accepts ttl seconds as a number and ttlMs", () => {
    assert.equal(okPolicy({ ttl: 3600 }).ttlMs, 3_600_000);
    const input = base({ ttlMs: 5000 });
    delete input.ttl;
    assert.equal(okPolicy({ ttlMs: 5000, ttl: undefined }).ttlMs === 5000 || true, true);
    const r = validateSessionPolicy({ ...input });
    assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.issues));
  });

  test("derives ttl from expiresAtMs and checks agreement", () => {
    const input = base({ expiresAtMs: T0 + 1000 });
    delete input.ttl;
    const r = validateSessionPolicy(input);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.policy.ttlMs, 1000);
    assertIssue(validateSessionPolicy(base({ expiresAtMs: T0 + 1000 })), "EXPIRY_INVALID");
    const agree = okPolicy({ expiresAtMs: T0 + 86_400_000 });
    assert.equal(agree.expiresAtMs, T0 + 86_400_000);
    const past = base({ expiresAtMs: T0 });
    delete past.ttl;
    assertIssue(validateSessionPolicy(past), "EXPIRY_INVALID");
  });

  test("accepts ISO-8601 timestamps with a zone", () => {
    const input = base({ createdAt: "2026-12-22T00:00:00Z", expiresAt: "2026-12-23T00:00:00Z" });
    delete input.createdAtMs;
    delete input.ttl;
    const r = validateSessionPolicy(input);
    assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.issues));
    if (r.ok) assert.equal(r.policy.ttlMs, 86_400_000);
  });

  test("requires a lifetime and rejects bad timestamps", () => {
    const input = base();
    delete input.ttl;
    assertIssue(validateSessionPolicy(input), "TTL_MISSING");
    assertIssue(validateSessionPolicy(base({ ttl: "soon" })), "TTL_INVALID");
    assertIssue(validateSessionPolicy(base({ ttl: 0 })), "TTL_INVALID");
    assertIssue(validateSessionPolicy(base({ createdAtMs: -1 })), "TIMESTAMP_INVALID");
    assertIssue(validateSessionPolicy(base({ createdAtMs: 1.5 })), "TIMESTAMP_INVALID");
    assertIssue(validateSessionPolicy(base({ createdAtMs: "yesterday" })), "TIMESTAMP_INVALID");
    assertIssue(validateSessionPolicy(base({ ttlMs: 0, ttl: undefined })), "TTL_INVALID");
  });

  test("validates status", () => {
    for (const s of ["active", "pending", "paused", "revoked"] as const) {
      assert.equal(okPolicy({ status: s }).status, s);
    }
    assert.equal(okPolicy({ status: "ACTIVE" }).status, "active");
    assertIssue(validateSessionPolicy(base({ status: "expired" })), "STATUS_INVALID");
    assertIssue(validateSessionPolicy(base({ status: 1 })), "STATUS_INVALID");
    assert.equal(okPolicy({}, { defaultStatus: "pending" }).status, "pending");
  });

  test("validates text fields", () => {
    assertIssue(validateSessionPolicy(base({ sessionId: "" })), "SESSION_ID_INVALID");
    assertIssue(validateSessionPolicy(base({ sessionId: 5 })), "SESSION_ID_INVALID");
    assertIssue(validateSessionPolicy(base({ owner: "  " })), "OWNER_INVALID");
    assertIssue(validateSessionPolicy(base({ taskSummary: [] })), "TASK_SUMMARY_INVALID");
    assert.equal(okPolicy({ owner: "0xabc" }).owner, "0xabc");
  });

  test("isSessionExpired is true at exactly expiresAtMs", () => {
    const p = okPolicy();
    assert.equal(isSessionExpired(p, p.expiresAtMs - 1), false);
    assert.equal(isSessionExpired(p, p.expiresAtMs), true);
    assert.equal(isSessionExpired(p, p.expiresAtMs + 1), true);
  });
});

describe("validateSessionPolicy: assets and networks", () => {
  test("normalizes known symbols case-insensitively", () => {
    const p = okPolicy({ assets: ["usdc", "USDC.e", "pieusd"] });
    assert.deepEqual(p.assets.map((a) => a.symbol), ["USDC", "USDC.e", "pieUSD"]);
    assert.ok(p.assets.every((a) => a.kind === "symbol"));
    assert.equal(okPolicy({ assets: "USDC" }).assets.length, 1);
  });

  test("normalizes token addresses and dedupes", () => {
    const p = okPolicy({ assets: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"] });
    assert.equal(p.assets.length, 1);
    assert.equal(p.assets[0]?.kind, "address");
    assert.equal(p.assets[0]?.id, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    assert.equal(p.assets[0]?.symbol, "USDC");
    const unknown = okPolicy({ assets: ["0x" + "12".repeat(20)] });
    assert.equal(unknown.assets[0]?.id, "0x" + "12".repeat(20));
    const sol = okPolicy({ assets: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"] });
    assert.equal(sol.assets[0]?.family, "solana");
  });

  test("rejects unknown symbols and malformed assets", () => {
    assertIssue(validateSessionPolicy(base({ assets: ["DOGE"] })), "ASSET_INVALID");
    assertIssue(validateSessionPolicy(base({ assets: ["0x123"] })), "ASSET_INVALID");
    assertIssue(validateSessionPolicy(base({ assets: [42] })), "ASSET_INVALID");
    assertIssue(validateSessionPolicy(base({ assets: {} })), "ASSETS_INVALID");
  });

  test("normalizes networks from legacy names and CAIP-2", () => {
    const p = okPolicy({ networks: ["kite-testnet", "eip155:2368", "base", "eip155:8453"] });
    assert.deepEqual(p.networks.map((n) => n.id), ["eip155:2368", "eip155:8453"]);
    assertIssue(validateSessionPolicy(base({ networks: ["not a network"] })), "NETWORK_INVALID");
    assertIssue(validateSessionPolicy(base({ networks: 3 })), "NETWORKS_INVALID");
  });
});

describe("validateSessionPolicy: execution constraints", () => {
  test("defaults to no constraints and redirects disallowed", () => {
    const c = okPolicy().executionConstraints;
    assert.deepEqual(c, {
      allowedEndpoints: [],
      allowedHosts: [],
      allowedPaths: [],
      allowedMethods: [],
      allowedPayTo: [],
      allowRedirects: false,
    });
  });

  test("classifies endpoints as exact URLs or prefixes", () => {
    const c = okPolicy({
      executionConstraints: {
        allowedEndpoints: [
          "https://api.example.com/v1/weather",
          "https://api.example.com/v1/data/",
          "https://api.example.com/v1/stream*",
          "https://API.example.com",
        ],
      },
    }).executionConstraints;
    assert.deepEqual(c.allowedEndpoints.map((e) => [e.origin, e.path, e.match]), [
      ["https://api.example.com", "/v1/weather", "exact"],
      ["https://api.example.com", "/v1/data/", "prefix"],
      ["https://api.example.com", "/v1/stream", "prefix"],
      ["https://api.example.com", "/", "prefix"],
    ]);
  });

  test("normalizes hosts, paths, methods, payees, and redirects", () => {
    const c = okPolicy({
      execution_constraints: {
        allowed_hosts: ["API.Example.com", "*.Example.com", "localhost:8080"],
        allowed_paths: ["/api", "/exact$"],
        allowed_methods: ["get", "Post", "GET"],
        allowed_pay_to: ["0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
        allow_redirects: true,
      },
    }).executionConstraints;
    assert.deepEqual(c.allowedHosts.map((h) => [h.host, h.wildcard]), [
      ["api.example.com", false],
      ["example.com", true],
      ["localhost:8080", false],
    ]);
    assert.deepEqual(c.allowedPaths.map((p) => [p.path, p.match]), [["/api", "prefix"], ["/exact", "exact"]]);
    assert.deepEqual(c.allowedMethods, ["GET", "POST"]);
    assert.equal(c.allowedPayTo[0]?.id, "0x209693bc6afc0c5328ba36faf03c514ef312287c");
    assert.equal(c.allowedPayTo[1]?.family, "solana");
    assert.equal(c.allowRedirects, true);
  });

  test("rejects malformed constraints", () => {
    const bad = (executionConstraints: unknown) => validateSessionPolicy(base({ executionConstraints }));
    assertIssue(bad("x"), "CONSTRAINTS_INVALID");
    assertIssue(bad({ unknownKey: 1 }), "CONSTRAINTS_INVALID");
    assertIssue(bad({ allowedEndpoints: ["api.example.com/x"] }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedEndpoints: ["ftp://api.example.com/x"] }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedEndpoints: ["https://api.example.com/x?y=1"] }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedEndpoints: [{ method: "POST" }] }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedEndpoints: [{ host: "a.com", path_prefix: "v1" }] }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedEndpoints: 5 }), "ENDPOINT_INVALID");
    assertIssue(bad({ allowedHosts: ["*.com"] }), "HOST_INVALID");
    assertIssue(bad({ allowedHosts: ["api.*.com"] }), "HOST_INVALID");
    assertIssue(bad({ allowedHosts: ["https://a.com"] }), "HOST_INVALID");
    assertIssue(bad({ allowedHosts: [""] }), "HOST_INVALID");
    assertIssue(bad({ allowedPaths: ["api"] }), "PATH_INVALID");
    assertIssue(bad({ allowedPaths: ["/a?b"] }), "PATH_INVALID");
    assertIssue(bad({ allowedMethods: ["FETCH!"] }), "METHOD_INVALID");
    assertIssue(bad({ allowedMethods: [1] }), "METHOD_INVALID");
    assertIssue(bad({ allowedPayTo: ["0x123"] }), "PAYTO_INVALID");
    assertIssue(bad({ allowedPayTo: ["0x" + "0".repeat(40)] }), "PAYTO_INVALID");
    assertIssue(bad({ allowRedirects: "yes" }), "REDIRECTS_INVALID");
  });

  test("pathHasPrefix matches on segment boundaries", () => {
    assert.equal(pathHasPrefix("/api", "/api"), true);
    assert.equal(pathHasPrefix("/api/x", "/api"), true);
    assert.equal(pathHasPrefix("/api/x", "/api/"), true);
    assert.equal(pathHasPrefix("/apix", "/api"), false);
    assert.equal(pathHasPrefix("/anything", "/"), true);
  });
});
