import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  parseChallengeObject,
  parseSettlementReceipt,
  verifySettlementReceipt,
  type ReceiptIssueCode,
  type ReceiptVerification,
} from "../src/index.ts";

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8"));

const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString("base64");

const codes = (r: { issues: readonly { code: ReceiptIssueCode }[] }): ReceiptIssueCode[] =>
  r.issues.map((i) => i.code);
const errors = (r: ReceiptVerification): ReceiptIssueCode[] =>
  r.issues.filter((i) => i.severity === "error").map((i) => i.code);

const kiteChallenge = fixture("v2-header-kite.json");
const kiteTestnet = parseChallengeObject(kiteChallenge);
if (!kiteTestnet.ok) throw new Error("fixture");
const testnetReq = kiteTestnet.challenge.requirements[0]!;
const mainnetReq = kiteTestnet.challenge.requirements[1]!;
const v1Challenge = fixture("v1-body-base.json");

const TX = "0x" + "ab".repeat(32);
const PAYER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";

function receipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    transaction: TX,
    network: "eip155:2368",
    payer: PAYER,
    amount: testnetReq.amount,
    payTo: testnetReq.payTo,
    ...overrides,
  };
}

describe("parseSettlementReceipt", () => {
  test("decodes a v2 PAYMENT-RESPONSE header", () => {
    const r = parseSettlementReceipt({ headers: { "PAYMENT-RESPONSE": b64(receipt()) } });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.receipt.source, "payment-response-header");
    assert.equal(r.receipt.success, true);
    assert.equal(r.receipt.networkId, "eip155:2368");
    assert.equal(r.receipt.amountAtomic, testnetReq.amountAtomic);
    assert.equal(r.receipt.payTo, testnetReq.payTo.toLowerCase());
    assert.equal(r.receipt.transaction, TX);
  });

  test("decodes a v1 X-PAYMENT-RESPONSE header from a Headers object and maps legacy networks", () => {
    const r = parseSettlementReceipt({
      headers: new Headers({
        "X-PAYMENT-RESPONSE": b64({ success: true, transaction: TX, network: "base", payer: PAYER }),
      }),
      body: JSON.stringify({ data: "resource" }),
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.receipt.source, "x-payment-response-header");
    assert.equal(r.receipt.network, "base");
    assert.equal(r.receipt.networkId, "eip155:8453");
    assert.equal(r.receipt.amount, undefined);
    assert.equal(r.receipt.payTo, undefined);
  });

  test("accepts base64 text, JSON text, a decoded object, and a JSON receipt body", () => {
    const sources = [
      [b64(receipt()), "base64-text"],
      [JSON.stringify(receipt()), "json-text"],
      [receipt(), "object"],
      [{ body: JSON.stringify(receipt()) }, "json-body"],
      [{ body: receipt() }, "json-body"],
    ] as const;
    for (const [input, source] of sources) {
      const r = parseSettlementReceipt(input);
      assert.equal(r.ok, true, source);
      if (r.ok) assert.equal(r.receipt.source, source);
    }
  });

  test("reads amount, payTo and asset echoed inside extra", () => {
    const { amount, payTo, ...rest } = receipt();
    const r = parseSettlementReceipt({ ...rest, extra: { amount, payTo, asset: testnetReq.asset } });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.receipt.amountAtomic, testnetReq.amountAtomic);
    assert.equal(r.receipt.payTo, testnetReq.payTo.toLowerCase());
    assert.equal(r.receipt.asset, testnetReq.asset.toLowerCase());
  });

  test("identical copies in both headers and body are accepted; key order does not matter", () => {
    const a = receipt();
    const reordered = Object.fromEntries(Object.entries(a).reverse());
    const r = parseSettlementReceipt({
      headers: { "payment-response": b64(a), "x-payment-response": b64(reordered) },
      body: reordered,
    });
    assert.equal(r.ok, true);
  });

  test("conflicting copies are rejected", () => {
    const r = parseSettlementReceipt({
      headers: { "payment-response": b64(receipt()) },
      body: receipt({ amount: "1" }),
    });
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ["RECEIPT_SOURCE_CONFLICT"]);
  });

  test("rejects malformed encodings", () => {
    const cases: [unknown, ReceiptIssueCode][] = [
      ["not base64!!", "RECEIPT_INVALID_BASE64"],
      [b64("{not json"), "RECEIPT_INVALID_JSON"],
      ["{not json", "RECEIPT_INVALID_JSON"],
      [b64("[1,2]"), "RECEIPT_NOT_OBJECT"],
      ["[1]", "RECEIPT_NOT_OBJECT"],
      [42, "RECEIPT_NOT_OBJECT"],
      ["", "RECEIPT_MISSING"],
      [null, "RECEIPT_MISSING"],
      [{}, "RECEIPT_SUCCESS_MISSING"],
      [{ headers: { "payment-response": b64(receipt()) + "=" } }, "RECEIPT_INVALID_BASE64"],
      [{ body: "plain text" }, "RECEIPT_INVALID_JSON"],
      [{ body: JSON.stringify({ data: 1 }) }, "RECEIPT_MISSING"],
    ];
    for (const [input, code] of cases) {
      const r = parseSettlementReceipt(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.ok(codes(r).includes(code), JSON.stringify(input) + " -> " + codes(r).join(","));
    }
  });

  test("enforces the size limit", () => {
    const big = receipt({ errorMessage: "x".repeat(200) });
    const r = parseSettlementReceipt(b64(big), { maxBytes: 100 });
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ["RECEIPT_TOO_LARGE"]);
  });

  test("rejects missing or invalid required fields", () => {
    const cases: [Record<string, unknown>, ReceiptIssueCode][] = [
      [{ transaction: TX, network: "eip155:2368" }, "RECEIPT_SUCCESS_MISSING"],
      [receipt({ success: "true" }), "RECEIPT_SUCCESS_INVALID"],
      [{ success: true, transaction: TX }, "RECEIPT_NETWORK_MISSING"],
      [receipt({ network: "not a network" }), "RECEIPT_NETWORK_INVALID"],
      [receipt({ network: 2368 }), "RECEIPT_NETWORK_INVALID"],
      [{ success: true, network: "eip155:2368" }, "RECEIPT_TRANSACTION_MISSING"],
      [receipt({ transaction: "" }), "RECEIPT_TRANSACTION_INVALID"],
      [receipt({ transaction: "0x1234" }), "RECEIPT_TRANSACTION_INVALID"],
      [receipt({ transaction: 5 }), "RECEIPT_TRANSACTION_INVALID"],
      [receipt({ payer: "0x123" }), "RECEIPT_PAYER_INVALID"],
      [receipt({ errorReason: 7 }), "RECEIPT_ERROR_REASON_INVALID"],
      [receipt({ extra: "x" }), "RECEIPT_EXTRA_INVALID"],
    ];
    for (const [input, code] of cases) {
      const r = parseSettlementReceipt(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.ok(codes(r).includes(code), JSON.stringify(input) + " -> " + codes(r).join(","));
    }
  });

  test("rejects malformed or conflicting echoed amount and payTo", () => {
    const cases: [Record<string, unknown>, ReceiptIssueCode][] = [
      [receipt({ amount: "01" }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ amount: 100 }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ amount: "1.5" }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ amount: "-1" }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ amount: "0" }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ amount: (1n << 256n).toString() }), "RECEIPT_AMOUNT_INVALID"],
      [receipt({ maxAmountRequired: "1" }), "RECEIPT_AMOUNT_FIELDS_CONFLICT"],
      [receipt({ extra: { amount: "1" } }), "RECEIPT_AMOUNT_FIELDS_CONFLICT"],
      [receipt({ payTo: "0x123" }), "RECEIPT_PAYTO_INVALID"],
      [receipt({ payTo: "0x" + "0".repeat(40) }), "RECEIPT_PAYTO_INVALID"],
      [receipt({ extra: { payTo: PAYER } }), "RECEIPT_PAYTO_FIELDS_CONFLICT"],
      [receipt({ asset: "USDC" }), "RECEIPT_ASSET_INVALID"],
    ];
    for (const [input, code] of cases) {
      const r = parseSettlementReceipt(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.ok(codes(r).includes(code), JSON.stringify(input) + " -> " + codes(r).join(","));
    }
  });

  test("a failed settlement may carry an empty transaction", () => {
    const r = parseSettlementReceipt(receipt({ success: false, transaction: "", errorReason: "insufficient_funds" }));
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.receipt.errorReason, "insufficient_funds");
    const pending = parseSettlementReceipt(receipt({ success: false, transaction: "", errorReason: "settlement_pending" }));
    assert.equal(pending.ok, false);
    assert.ok(codes(pending).includes("RECEIPT_TRANSACTION_INVALID"));
  });
});

describe("verifySettlementReceipt", () => {
  test("verifies a matching receipt against a normalized requirement", () => {
    const r = verifySettlementReceipt({ headers: { "payment-response": b64(receipt()) } }, testnetReq);
    assert.equal(r.verified, true);
    assert.deepEqual(r.checks, { network: "match", amount: "match", payTo: "match", asset: "absent" });
    assert.deepEqual(r.issues, []);
    assert.equal(r.expected?.index, 0);
    assert.equal(r.expected?.amountAtomic, testnetReq.amountAtomic);
  });

  test("accepts raw challenge objects, parsed challenges and parse results", () => {
    for (const challenge of [kiteChallenge, kiteTestnet.challenge, kiteTestnet]) {
      const r = verifySettlementReceipt(receipt(), challenge);
      assert.equal(r.verified, true);
      assert.equal(r.expected?.networkId, "eip155:2368");
    }
  });

  test("matches a v1 legacy network name in the receipt to the v1 challenge", () => {
    const parsed = parseChallengeObject(v1Challenge);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const req = parsed.challenge.requirements[0]!;
    const r = verifySettlementReceipt(
      { headers: { "X-PAYMENT-RESPONSE": b64({ success: true, transaction: TX, network: "base", payer: PAYER, amount: req.amount, payTo: req.payTo.toUpperCase().replace("0X", "0x") }) } },
      v1Challenge,
    );
    assert.equal(r.verified, true, JSON.stringify(r.issues));
    assert.equal(r.checks.payTo, "match");
  });

  test("selects the requirement by network, or by explicit index", () => {
    const mainnet = receipt({ network: "kite", amount: mainnetReq.amount });
    const auto = verifySettlementReceipt(mainnet, kiteChallenge);
    assert.equal(auto.verified, true, JSON.stringify(auto.issues));
    assert.equal(auto.expected?.index, 1);

    const wrongIndex = verifySettlementReceipt(mainnet, kiteChallenge, { requirementIndex: 0 });
    assert.equal(wrongIndex.verified, false);
    assert.ok(errors(wrongIndex).includes("NETWORK_MISMATCH"));

    const bad = verifySettlementReceipt(receipt(), kiteChallenge, { requirementIndex: 9 });
    assert.deepEqual(errors(bad), ["REQUIREMENT_INDEX_INVALID"]);
    const negative = verifySettlementReceipt(receipt(), kiteChallenge, { requirementIndex: -1 });
    assert.deepEqual(errors(negative), ["REQUIREMENT_INDEX_INVALID"]);
  });

  test("reports an ambiguous requirement when two options share the network", () => {
    const dup = { ...kiteChallenge, accepts: [kiteChallenge.accepts[0], { ...kiteChallenge.accepts[0], amount: "5" }] };
    const r = verifySettlementReceipt(receipt(), dup);
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r), ["REQUIREMENT_AMBIGUOUS"]);
    const chosen = verifySettlementReceipt(receipt(), dup, { requirementIndex: 0 });
    assert.equal(chosen.verified, true);
  });

  test("a network on none of the requirements is a mismatch", () => {
    const r = verifySettlementReceipt(receipt({ network: "base" }), kiteChallenge);
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r), ["NETWORK_MISMATCH"]);
    assert.equal(r.checks.network, "mismatch");
  });

  test("standard receipts without amount or payTo verify with warnings, unless required", () => {
    const { amount, payTo, ...standard } = receipt();
    const relaxed = verifySettlementReceipt(standard, testnetReq);
    assert.equal(relaxed.verified, true);
    assert.deepEqual(relaxed.checks, { network: "match", amount: "absent", payTo: "absent", asset: "absent" });
    assert.deepEqual(codes(relaxed), ["AMOUNT_ABSENT", "PAYTO_ABSENT"]);
    assert.ok(relaxed.issues.every((i) => i.severity === "warning"));

    const strictAmount = verifySettlementReceipt(standard, testnetReq, { requireAmount: true });
    assert.equal(strictAmount.verified, false);
    assert.deepEqual(errors(strictAmount), ["AMOUNT_ABSENT"]);

    const strictPayTo = verifySettlementReceipt(standard, testnetReq, { requirePayTo: true });
    assert.equal(strictPayTo.verified, false);
    assert.deepEqual(errors(strictPayTo), ["PAYTO_ABSENT"]);
  });

  test("failed and pending settlements are not verified", () => {
    const failed = verifySettlementReceipt(receipt({ success: false, transaction: "", errorReason: "insufficient_funds" }), testnetReq);
    assert.equal(failed.verified, false);
    assert.deepEqual(errors(failed), ["RECEIPT_SETTLEMENT_FAILED"]);

    const pending = verifySettlementReceipt(receipt({ success: false, errorReason: "settlement_pending" }), testnetReq);
    assert.equal(pending.verified, false);
    assert.deepEqual(errors(pending), ["RECEIPT_SETTLEMENT_PENDING"]);
  });

  test("an invalid challenge is reported", () => {
    const r = verifySettlementReceipt(receipt(), { x402Version: 2, accepts: [] });
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r), ["CHALLENGE_INVALID"]);
    const bad = verifySettlementReceipt("???", testnetReq);
    assert.equal(bad.verified, false);
    assert.ok(errors(bad).includes("RECEIPT_INVALID_BASE64"));
  });

  test("compares an echoed asset", () => {
    const ok = verifySettlementReceipt(receipt({ asset: testnetReq.asset.toLowerCase() }), testnetReq);
    assert.equal(ok.verified, true);
    assert.equal(ok.checks.asset, "match");
    const bad = verifySettlementReceipt(receipt({ asset: mainnetReq.asset }), testnetReq);
    assert.equal(bad.verified, false);
    assert.equal(bad.checks.asset, "mismatch");
    assert.deepEqual(errors(bad), ["ASSET_MISMATCH"]);
  });
});

describe("tamper tests", () => {
  test("changing the settled amount is detected", () => {
    for (const amount of [
      (testnetReq.amountAtomic + 1n).toString(),
      (testnetReq.amountAtomic - 1n).toString(),
      (testnetReq.amountAtomic * 10n).toString(),
      "1",
    ]) {
      const r = verifySettlementReceipt(receipt({ amount }), testnetReq);
      assert.equal(r.verified, false, amount);
      assert.equal(r.checks.amount, "mismatch");
      assert.deepEqual(errors(r), ["AMOUNT_MISMATCH"]);
    }
  });

  test("changing payTo is detected, including a swap with the payer", () => {
    for (const payTo of [PAYER, "0x" + "1".repeat(40), mainnetReq.asset]) {
      const r = verifySettlementReceipt(receipt({ payTo }), testnetReq);
      assert.equal(r.verified, false, payTo);
      assert.equal(r.checks.payTo, "mismatch");
      assert.deepEqual(errors(r), ["PAYTO_MISMATCH"]);
    }
  });

  test("changing the network is detected, including Kite testnet vs mainnet", () => {
    for (const network of ["eip155:2366", "kite-mainnet", "eip155:8453", "base-sepolia"]) {
      const r = verifySettlementReceipt(receipt({ network }), testnetReq);
      assert.equal(r.verified, false, network);
      assert.equal(r.checks.network, "mismatch");
      assert.ok(errors(r).includes("NETWORK_MISMATCH"), network);
    }
  });

  test("tampering inside a base64 header is detected after decoding", () => {
    const original = receipt();
    const tamperedHeader = b64({ ...original, payTo: PAYER, amount: "1" });
    const r = verifySettlementReceipt({ headers: { "PAYMENT-RESPONSE": tamperedHeader } }, kiteChallenge);
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r).sort(), ["AMOUNT_MISMATCH", "PAYTO_MISMATCH"]);
  });

  test("removing a field to hide a mismatch is reported as absent, and fails when required", () => {
    const { amount, ...noAmount } = receipt({ amount: "1" });
    const lenient = verifySettlementReceipt(noAmount, testnetReq);
    assert.equal(lenient.checks.amount, "absent");
    assert.equal(lenient.verified, true);
    const strict = verifySettlementReceipt(noAmount, testnetReq, { requireAmount: true, requirePayTo: true });
    assert.equal(strict.verified, false);
  });

  test("flipping success or corrupting the transaction is detected", () => {
    const flipped = verifySettlementReceipt(receipt({ success: false }), testnetReq);
    assert.equal(flipped.verified, false);
    const corrupted = verifySettlementReceipt(receipt({ transaction: TX.slice(0, -1) }), testnetReq);
    assert.equal(corrupted.verified, false);
    assert.deepEqual(errors(corrupted), ["RECEIPT_TRANSACTION_INVALID"]);
    const truncated = b64(receipt()).slice(0, -4);
    const broken = verifySettlementReceipt(truncated, testnetReq);
    assert.equal(broken.verified, false);
  });

  test("a tampered challenge amount no longer matches an honest receipt", () => {
    const tamperedChallenge = {
      ...kiteChallenge,
      accepts: [{ ...kiteChallenge.accepts[0], amount: (testnetReq.amountAtomic * 2n).toString() }],
    };
    const r = verifySettlementReceipt(receipt(), tamperedChallenge);
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r), ["AMOUNT_MISMATCH"]);
  });

  test("several tampered fields are all reported", () => {
    const r = verifySettlementReceipt(receipt({ amount: "7", payTo: PAYER, network: "eip155:2366" }), testnetReq);
    assert.equal(r.verified, false);
    assert.deepEqual(errors(r).sort(), ["AMOUNT_MISMATCH", "NETWORK_MISMATCH", "PAYTO_MISMATCH"]);
    assert.deepEqual(r.checks, { network: "mismatch", amount: "mismatch", payTo: "mismatch", asset: "absent" });
  });
});
