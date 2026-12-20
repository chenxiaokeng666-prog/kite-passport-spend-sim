import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeBase64Strict,
  isKiteRequirement,
  parseChallengeObject,
  parseChallengeResponse,
  resolveNetwork,
  type ChallengeIssueCode,
  type ChallengeResult,
} from "../src/index.ts";

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8"));

const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString("base64");

const codes = (r: ChallengeResult): ChallengeIssueCode[] => r.issues.map((i) => i.code);

function v1Entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...fixture("v1-body-base.json").accepts[0], ...overrides };
}
function v2Entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...fixture("v2-header-base-sepolia.json").accepts[0], ...overrides };
}
const v1 = (accepts: unknown[]) => ({ x402Version: 1, accepts });
const v2 = (accepts: unknown[]) => ({ x402Version: 2, resource: { url: "https://a.example/x" }, accepts });

describe("valid challenges", () => {
  test("parses a v1 JSON body (Kite seller guide shape)", () => {
    const body = fixture("v1-body-base.json");
    const r = parseChallengeResponse({ status: 402, body: JSON.stringify(body) });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.challenge.x402Version, 1);
    assert.equal(r.challenge.source, "json-body");
    assert.equal(r.challenge.error, "X-PAYMENT header is required");
    assert.equal(r.challenge.requirements.length, 1);
    const req = r.challenge.requirements[0]!;
    assert.equal(req.scheme, "exact");
    assert.equal(req.network, "base");
    assert.equal(req.networkId, "eip155:8453");
    assert.equal(req.amount, "1000000");
    assert.equal(req.amountAtomic, 1000000n);
    assert.equal(req.assetProfile?.symbol, "USDC");
    assert.equal(req.assetProfile?.decimals, 6);
    assert.equal(req.maxTimeoutSeconds, 300);
    assert.equal(req.resource, "https://your-service.com/api/endpoint");
    assert.deepEqual(r.issues, []);
  });

  test("parses a v2 PAYMENT-REQUIRED header and Headers object", () => {
    const challenge = fixture("v2-header-base-sepolia.json");
    const r = parseChallengeResponse({
      status: 402,
      headers: new Headers({ "PAYMENT-REQUIRED": b64(challenge) }),
      body: "{}",
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.challenge.x402Version, 2);
    assert.equal(r.challenge.source, "payment-required-header");
    assert.equal(r.challenge.resource, "https://api.example.com/premium-data");
    const req = r.challenge.requirements[0]!;
    assert.equal(req.networkId, "eip155:84532");
    assert.equal(req.amountAtomic, 10000n);
    assert.deepEqual(r.issues, []);
  });

  test("parses Kite testnet and mainnet alternatives with asset metadata", () => {
    const challenge = fixture("v2-header-kite.json");
    const r = parseChallengeResponse({ status: 402, headers: { "payment-required": b64(challenge) } });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const [testnet, mainnet] = r.challenge.requirements;
    assert.equal(testnet!.networkId, "eip155:2368");
    assert.equal(testnet!.assetProfile?.symbol, "pieUSD");
    assert.equal(testnet!.assetProfile?.decimals, 18);
    assert.equal(testnet!.amountAtomic, 10n ** 16n);
    assert.equal(mainnet!.networkId, "eip155:2366");
    assert.equal(mainnet!.assetProfile?.symbol, "USDC.e");
    assert.ok(isKiteRequirement(testnet!));
    assert.ok(isKiteRequirement(mainnet!));
  });

  test("accepts an already parsed body object and header arrays with one value", () => {
    const a = parseChallengeResponse({ status: 402, body: fixture("v1-body-base.json") });
    assert.equal(a.ok, true);
    const b = parseChallengeResponse({
      status: 402,
      headers: { "Payment-Required": [b64(fixture("v2-header-kite.json"))] },
    });
    assert.equal(b.ok, true);
  });

  test("identical header and body challenges are not a conflict", () => {
    const c = fixture("v2-header-kite.json");
    const r = parseChallengeResponse({ status: 402, headers: { "payment-required": b64(c) }, body: JSON.stringify(c) });
    assert.equal(r.ok, true);
  });

  test("parseChallengeObject validates decoded objects directly", () => {
    const r = parseChallengeObject(fixture("v2-header-kite.json"));
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.challenge.source, "object");
  });

  test("normalized requirements and extra are frozen copies", () => {
    const c = fixture("v2-header-kite.json");
    const r = parseChallengeObject(c);
    assert.ok(r.ok);
    if (!r.ok) return;
    const extra = r.challenge.requirements[0]!.extra!;
    assert.ok(Object.isFrozen(extra));
    c.accepts[0].extra.name = "changed";
    assert.equal(extra.name, "pieUSD");
  });
});

describe("transport and envelope errors", () => {
  test("non-402 status", () => {
    const r = parseChallengeResponse({ status: 200, body: JSON.stringify(fixture("v1-body-base.json")) });
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ["NOT_PAYMENT_REQUIRED"]);
  });

  test("missing challenge", () => {
    assert.deepEqual(codes(parseChallengeResponse({ status: 402 })), ["CHALLENGE_MISSING"]);
    assert.deepEqual(codes(parseChallengeResponse({ status: 402, body: "", headers: { "payment-required": " " } })), ["CHALLENGE_MISSING"]);
  });

  test("body that is not JSON", () => {
    assert.deepEqual(codes(parseChallengeResponse({ status: 402, body: "<html>pay</html>" })), ["BODY_INVALID_JSON"]);
  });

  test("header that is not canonical base64 or not UTF-8 JSON", () => {
    for (const h of ["!!!!", "abc", "eyJhIjoxfQ=", b64("{}").slice(0, 2) + " " + b64("{}").slice(2), "_-_-", "e31="]) {
      const r = parseChallengeResponse({ status: 402, headers: { "payment-required": h } });
      assert.equal(r.ok, false, h);
      assert.deepEqual(codes(r), ["HEADER_INVALID_BASE64"], h);
    }
    // valid base64 of non-JSON text
    const r = parseChallengeResponse({ status: 402, headers: { "payment-required": b64("not json") } });
    assert.deepEqual(codes(r), ["BODY_INVALID_JSON"]);
    // valid base64 of invalid UTF-8
    const bad = Buffer.from([0xff, 0xfe, 0xfd]).toString("base64");
    assert.deepEqual(codes(parseChallengeResponse({ status: 402, headers: { "payment-required": bad } })), ["HEADER_INVALID_BASE64"]);
  });

  test("non-canonical trailing bits are rejected", () => {
    // "e30=" is "{}", "e31=" decodes permissively to the same bytes in some decoders
    assert.ok(decodeBase64Strict("e30="));
    assert.equal(decodeBase64Strict("e31="), undefined);
    assert.equal(decodeBase64Strict(""), undefined);
  });

  test("oversized header or body", () => {
    const big = { ...fixture("v2-header-kite.json"), pad: "x".repeat(70000) };
    assert.deepEqual(codes(parseChallengeResponse({ status: 402, headers: { "payment-required": b64(big) } })), ["CHALLENGE_TOO_LARGE"]);
    const body = JSON.stringify({ ...fixture("v1-body-base.json"), pad: "x".repeat(70000) });
    assert.deepEqual(codes(parseChallengeResponse({ status: 402, body })), ["CHALLENGE_TOO_LARGE"]);
    const small = parseChallengeResponse({ status: 402, body: JSON.stringify(fixture("v1-body-base.json")) }, { maxBytes: 10 });
    assert.deepEqual(codes(small), ["CHALLENGE_TOO_LARGE"]);
  });

  test("conflicting header and body", () => {
    const a = fixture("v2-header-kite.json");
    const b = fixture("v2-header-base-sepolia.json");
    const r = parseChallengeResponse({ status: 402, headers: { "payment-required": b64(a) }, body: JSON.stringify(b) });
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ["CHALLENGE_SOURCE_CONFLICT"]);
  });

  test("challenge must be an object with a supported version", () => {
    assert.deepEqual(codes(parseChallengeObject([])), ["CHALLENGE_NOT_OBJECT"]);
    assert.deepEqual(codes(parseChallengeObject(null)), ["CHALLENGE_NOT_OBJECT"]);
    assert.deepEqual(codes(parseChallengeObject("x")), ["CHALLENGE_NOT_OBJECT"]);
    assert.deepEqual(codes(parseChallengeObject({ accepts: [] })), ["VERSION_MISSING"]);
    for (const v of [0, 3, "1", 1.5, null]) {
      assert.deepEqual(codes(parseChallengeObject({ x402Version: v, accepts: [] })), ["VERSION_UNSUPPORTED"]);
    }
  });

  test("accepts array shape", () => {
    assert.deepEqual(codes(parseChallengeObject({ x402Version: 1 })), ["ACCEPTS_MISSING"]);
    assert.deepEqual(codes(parseChallengeObject({ x402Version: 1, accepts: {} })), ["ACCEPTS_MISSING"]);
    assert.deepEqual(codes(parseChallengeObject({ x402Version: 1, accepts: [] })), ["ACCEPTS_EMPTY"]);
    const many = Array.from({ length: 101 }, () => v1Entry());
    assert.deepEqual(codes(parseChallengeObject(v1(many))), ["ACCEPTS_TOO_MANY"]);
    assert.equal(parseChallengeObject(v1(many.slice(0, 100))).ok, true);
  });

  test("warns when version and transport disagree but still parses", () => {
    const r = parseChallengeResponse({ status: 402, body: JSON.stringify(fixture("v2-header-kite.json")) });
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), ["VERSION_TRANSPORT_MISMATCH"]);
    assert.equal(r.issues[0]!.severity, "warning");
  });

  test("warns on malformed v2 resource metadata", () => {
    const r = parseChallengeObject({ x402Version: 2, resource: "https://a.example", accepts: [v2Entry()] });
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), ["RESOURCE_INVALID"]);
  });
});

describe("requirement field validation", () => {
  const cases: [string, Record<string, unknown>, ChallengeIssueCode][] = [
    ["missing scheme", { scheme: undefined }, "SCHEME_MISSING"],
    ["unsupported scheme", { scheme: "upto" }, "SCHEME_UNSUPPORTED"],
    ["uppercase scheme", { scheme: "Exact" }, "SCHEME_UNSUPPORTED"],
    ["non-string scheme", { scheme: 1 }, "SCHEME_UNSUPPORTED"],
    ["missing network", { network: undefined }, "NETWORK_MISSING"],
    ["unknown network name", { network: "dogecoin" }, "NETWORK_INVALID"],
    ["malformed CAIP-2", { network: "eip155:" }, "NETWORK_INVALID"],
    ["network with spaces", { network: " base" }, "NETWORK_INVALID"],
    ["non-string network", { network: 8453 }, "NETWORK_INVALID"],
    ["missing asset", { asset: undefined }, "ASSET_MISSING"],
    ["short asset", { asset: "0x1234" }, "ASSET_INVALID"],
    ["non-string asset", { asset: 5 }, "ASSET_INVALID"],
    ["zero asset", { asset: "0x" + "0".repeat(40) }, "ASSET_ZERO_ADDRESS"],
    ["missing payTo", { payTo: undefined }, "PAYTO_MISSING"],
    ["invalid payTo", { payTo: "0xYourServiceWalletAddress" }, "PAYTO_INVALID"],
    ["non-string payTo", { payTo: ["0x" + "1".repeat(40)] }, "PAYTO_INVALID"],
    ["zero payTo", { payTo: "0x" + "0".repeat(40) }, "PAYTO_ZERO_ADDRESS"],
    ["missing timeout", { maxTimeoutSeconds: undefined }, "TIMEOUT_MISSING"],
    ["zero timeout", { maxTimeoutSeconds: 0 }, "TIMEOUT_INVALID"],
    ["negative timeout", { maxTimeoutSeconds: -5 }, "TIMEOUT_INVALID"],
    ["fractional timeout", { maxTimeoutSeconds: 1.5 }, "TIMEOUT_INVALID"],
    ["string timeout", { maxTimeoutSeconds: "300" }, "TIMEOUT_INVALID"],
    ["NaN timeout", { maxTimeoutSeconds: NaN }, "TIMEOUT_INVALID"],
    ["huge timeout", { maxTimeoutSeconds: 86401 }, "TIMEOUT_TOO_LARGE"],
    ["extra not object", { extra: "name" }, "EXTRA_INVALID"],
  ];

  for (const [name, override, code] of cases) {
    test("v1 rejects " + name, () => {
      const r = parseChallengeObject(v1([v1Entry(override)]));
      assert.equal(r.ok, false, name);
      assert.ok(codes(r).includes(code), name + ": " + codes(r).join(","));
      assert.ok(codes(r).includes("NO_VALID_REQUIREMENT"));
      const found = r.issues.find((i) => i.code === code)!;
      assert.equal(found.index, 0);
      assert.match(found.path, /^accepts\[0\]\./);
    });
  }

  test("supportedSchemes can allow other schemes explicitly", () => {
    const r = parseChallengeObject(v1([v1Entry({ scheme: "upto" })]), { supportedSchemes: ["exact", "upto"] });
    assert.equal(r.ok, true);
  });

  test("custom timeout limit", () => {
    assert.equal(parseChallengeObject(v1([v1Entry({ maxTimeoutSeconds: 600 })]), { maxTimeoutSecondsLimit: 300 }).ok, false);
    assert.equal(parseChallengeObject(v1([v1Entry({ maxTimeoutSeconds: 300 })]), { maxTimeoutSecondsLimit: 300 }).ok, true);
  });

  test("v2 legacy network names are rejected unless relaxed", () => {
    const strict = parseChallengeObject(v2([v2Entry({ network: "base-sepolia" })]));
    assert.equal(strict.ok, false);
    assert.ok(codes(strict).includes("NETWORK_FORMAT_MISMATCH"));
    const relaxed = parseChallengeObject(v2([v2Entry({ network: "base-sepolia" })]), { strictV2NetworkFormat: false });
    assert.equal(relaxed.ok, true);
    if (relaxed.ok) assert.equal(relaxed.challenge.requirements[0]!.networkId, "eip155:84532");
  });

  test("v1 accepts CAIP-2 network ids and legacy Kite names", () => {
    const r = parseChallengeObject(v1([
      v1Entry({ network: "eip155:2368", asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A" }),
      v1Entry({ network: "kite-testnet", asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A" }),
    ]));
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(r.challenge.requirements.map((q) => q.networkId), ["eip155:2368", "eip155:2368"]);
  });

  test("non-object requirement entries are rejected individually", () => {
    const r = parseChallengeObject(v1([null, "x", [], v1Entry()]));
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.challenge.rejectedIndexes, [0, 1, 2]);
    assert.equal(r.issues.filter((i) => i.code === "REQUIREMENT_NOT_OBJECT").length, 3);
    assert.equal(r.challenge.requirements[0]!.index, 3);
  });
});

describe("amount validation", () => {
  const invalid: [unknown, ChallengeIssueCode][] = [
    [undefined, "AMOUNT_MISSING"],
    ["", "AMOUNT_INVALID"],
    ["01", "AMOUNT_INVALID"],
    ["1.5", "AMOUNT_INVALID"],
    ["1e6", "AMOUNT_INVALID"],
    [" 1", "AMOUNT_INVALID"],
    ["+1", "AMOUNT_INVALID"],
    ["-1", "AMOUNT_INVALID"],
    ["0x10", "AMOUNT_INVALID"],
    ["1_000", "AMOUNT_INVALID"],
    ["9".repeat(79), "AMOUNT_INVALID"],
    [1000000, "AMOUNT_INVALID"],
    [10n, "AMOUNT_INVALID"],
    ["0", "AMOUNT_ZERO"],
    [(1n << 256n).toString(), "AMOUNT_EXCEEDS_UINT256"],
    ["9".repeat(78), "AMOUNT_EXCEEDS_UINT256"],
  ];
  for (const [amount, code] of invalid) {
    test("rejects amount " + String(typeof amount === "bigint" ? amount : JSON.stringify(amount)), () => {
      const r1 = parseChallengeObject(v1([v1Entry({ maxAmountRequired: amount })]));
      assert.equal(r1.ok, false);
      assert.ok(codes(r1).includes(code), codes(r1).join(","));
      const r2 = parseChallengeObject(v2([v2Entry({ amount })]));
      assert.equal(r2.ok, false);
      assert.ok(codes(r2).includes(code), codes(r2).join(","));
    });
  }

  test("accepts boundary amounts 1 and 2^256-1 exactly", () => {
    const max = ((1n << 256n) - 1n).toString();
    const r = parseChallengeObject(v2([v2Entry({ amount: "1" }), v2Entry({ amount: max })]));
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.challenge.requirements[0]!.amountAtomic, 1n);
      assert.equal(r.challenge.requirements[1]!.amountAtomic, (1n << 256n) - 1n);
      assert.equal(r.challenge.requirements[1]!.amount, max);
    }
  });

  test("falls back to the other version's amount field but rejects conflicts", () => {
    const fallback = parseChallengeObject(v2([v2Entry({ amount: undefined, maxAmountRequired: "42" })]));
    assert.equal(fallback.ok, true);
    if (fallback.ok) assert.equal(fallback.challenge.requirements[0]!.amount, "42");
    const same = parseChallengeObject(v1([v1Entry({ amount: "1000000" })]));
    assert.equal(same.ok, true);
    const conflict = parseChallengeObject(v1([v1Entry({ amount: "5" })]));
    assert.equal(conflict.ok, false);
    assert.ok(codes(conflict).includes("AMOUNT_FIELDS_CONFLICT"));
  });
});

describe("multiple alternatives", () => {
  test("keeps valid alternatives and reports rejected ones by index", () => {
    const r = parseChallengeObject(v2([
      v2Entry({ payTo: "0x0" }),
      v2Entry({ network: "eip155:2368", asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", amount: "5" }),
      v2Entry({ scheme: "upto" }),
    ]));
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.challenge.requirements.map((q) => q.index), [1]);
    assert.deepEqual(r.challenge.rejectedIndexes, [0, 2]);
    assert.deepEqual(codes(r), ["PAYTO_INVALID", "SCHEME_UNSUPPORTED"]);
  });

  test("fails when every alternative is invalid, but still returns the parsed envelope", () => {
    const r = parseChallengeObject(v1([v1Entry({ scheme: "upto" }), v1Entry({ maxAmountRequired: "0" })]));
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes("NO_VALID_REQUIREMENT"));
    assert.deepEqual(r.challenge?.rejectedIndexes, [0, 1]);
  });

  test("collects several issues for one entry", () => {
    const r = parseChallengeObject(v1([v1Entry({ scheme: "upto", payTo: "bad", maxTimeoutSeconds: 0 })]));
    assert.equal(r.ok, false);
    for (const c of ["SCHEME_UNSUPPORTED", "PAYTO_INVALID", "TIMEOUT_INVALID"]) assert.ok(codes(r).includes(c as ChallengeIssueCode), c);
  });

  test("reads accessor-backed fields once", () => {
    let reads = 0;
    const entry = v2Entry();
    Object.defineProperty(entry, "amount", {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? "10000" : "999999999";
      },
    });
    const r = parseChallengeObject(v2([entry]));
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.challenge.requirements[0]!.amount, "10000");
    assert.equal(reads, 1);
  });
});

describe("network resolution", () => {
  test("resolves Kite names and ids", () => {
    assert.equal(resolveNetwork("kite-testnet")?.id, "eip155:2368");
    assert.equal(resolveNetwork("KITE")?.id, "eip155:2366");
    assert.equal(resolveNetwork("eip155:2366")?.known, true);
  });
  test("keeps unknown CAIP-2 networks and classifies families", () => {
    const sol = resolveNetwork("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")!;
    assert.equal(sol.family, "solana");
    assert.equal(sol.known, false);
    assert.equal(resolveNetwork("eip155:1")?.family, "eip155");
    assert.equal(resolveNetwork("bip122:000000000019d6689c085ae165831e93")?.family, "unknown");
    assert.equal(resolveNetwork("base sepolia"), undefined);
    assert.equal(resolveNetwork(""), undefined);
  });
  test("validates Solana-family mints and recipients as base58", () => {
    const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const ok = parseChallengeObject(v2([v2Entry({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: mint, payTo: mint })]));
    assert.equal(ok.ok, true);
    const bad = parseChallengeObject(v2([v2Entry({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "0x" + "1".repeat(40), payTo: mint })]));
    assert.equal(bad.ok, false);
    assert.ok(codes(bad).includes("ASSET_INVALID"));
  });
});
