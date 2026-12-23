import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  SessionLedger,
  validateSessionPolicy,
  type LedgerRejected,
  type NormalizedRequirement,
  type PaymentCall,
  type ValidatedSessionPolicy,
} from "../src/index.ts";

const T0 = 1_700_000_000_000;
const NOW = T0 + 1000;
const HOUR = 3_600_000;
const PAYEE = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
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

function req(amount = "1000000", extra: Record<string, unknown> = {}): NormalizedRequirement {
  return {
    index: 0,
    scheme: "exact",
    network: "base",
    networkId: "eip155:8453",
    networkFamily: "eip155",
    networkKnown: true,
    asset: BASE_USDC,
    amount,
    amountAtomic: BigInt(amount),
    payTo: PAYEE,
    maxTimeoutSeconds: 300,
    ...extra,
  } as NormalizedRequirement;
}

function call(amount = "1000000", extra: Partial<PaymentCall> = {}): PaymentCall {
  return { url: URL_OK, method: "GET", requirement: req(amount), ...extra };
}

function rejected(o: ReturnType<SessionLedger["pay"]>, reason: string): LedgerRejected {
  assert.equal(o.outcome, "rejected", JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  const r = o as LedgerRejected;
  assert.equal(r.rejection, reason);
  assert.equal(r.charged, false);
  return r;
}

describe("SessionLedger construction and reads", () => {
  test("starts empty with the full budget available", () => {
    const l = new SessionLedger(policy());
    assert.equal(l.spentAtomic, 0n);
    assert.equal(l.remainingBudgetAtomic, 10_000_000n);
    assert.equal(l.paymentCount, 0);
    assert.equal(l.deniedCount, 0);
    assert.deepEqual(l.entries(), []);
    assert.deepEqual(l.assetTotals(), []);
    const s = l.snapshot();
    assert.equal(s.sessionId, "sess-1");
    assert.equal(s.expiresAtMs, T0 + HOUR);
    assert.equal(s.maxTotalAmountAtomic, 10_000_000n);
  });

  test("rejects a policy that is not a ValidatedSessionPolicy", () => {
    assert.throws(() => new SessionLedger({} as ValidatedSessionPolicy), TypeError);
    assert.throws(() => new SessionLedger(null as unknown as ValidatedSessionPolicy), TypeError);
  });
});

describe("SessionLedger spend tracking and cumulative totals", () => {
  test("charges allowed payments and accumulates exact bigint totals", () => {
    const l = new SessionLedger(policy());
    const a = l.pay(call("1500000"), { nowMs: NOW });
    assert.equal(a.outcome, "recorded");
    assert.equal(a.charged, true);
    assert.equal(a.result.decision, "allow");
    assert.equal(a.spentAtomic, 1_500_000n);
    assert.equal(a.remainingBudgetAtomic, 8_500_000n);
    assert.equal(a.receipt?.amountAtomic, 1_500_000n);
    assert.equal(a.receipt?.seq, 1);
    const b = l.pay(call("1"), { nowMs: NOW + 1 });
    assert.equal(b.spentAtomic, 1_500_001n);
    assert.equal(l.paymentCount, 2);
    assert.equal(l.entries().length, 2);
    assert.equal(l.entries()[1]?.spentAfterAtomic, 1_500_001n);
  });

  test("allows a payment that reaches max_total_amount exactly", () => {
    const l = new SessionLedger(policy());
    for (let i = 0; i < 5; i++) assert.equal(l.pay(call("2000000"), { nowMs: NOW }).charged, true);
    assert.equal(l.spentAtomic, 10_000_000n);
    assert.equal(l.remainingBudgetAtomic, 0n);
  });

  test("denies the payment that exceeds max_total_amount by one atomic unit", () => {
    const l = new SessionLedger(policy());
    for (let i = 0; i < 4; i++) l.pay(call("2000000"), { nowMs: NOW });
    l.pay(call("1999999"), { nowMs: NOW });
    assert.equal(l.spentAtomic, 9_999_999n);
    const over = l.pay(call("2"), { nowMs: NOW });
    assert.equal(over.result.decision, "deny");
    if (over.result.decision === "deny") {
      assert.equal(over.result.code, "session_total_exceeded");
      assert.equal(over.result.details.spentAtomic, "9999999");
    }
    assert.equal(over.charged, false);
    assert.equal(l.spentAtomic, 9_999_999n);
    const exact = l.pay(call("1"), { nowMs: NOW });
    assert.equal(exact.charged, true);
    assert.equal(l.spentAtomic, 10_000_000n);
  });

  test("uses the ledger's own spend, ignoring nothing from earlier payments", () => {
    const l = new SessionLedger(policy({ maxAmountPerTx: "10" }));
    l.pay(call("6000000"), { nowMs: NOW });
    const d = l.pay(call("4000001"), { nowMs: NOW });
    assert.equal(d.result.decision, "deny");
    if (d.result.decision === "deny") assert.equal(d.result.code, "session_total_exceeded");
  });

  test("denied calls are recorded but do not change spend, counts, or asset totals", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1000000"), { nowMs: NOW });
    const before = l.snapshot();
    const d = l.pay(call("2000001"), { nowMs: NOW });
    assert.equal(d.outcome, "recorded");
    assert.equal(d.charged, false);
    assert.equal(d.receipt, undefined);
    if (d.result.decision === "deny") assert.equal(d.result.code, "session_rule_exceeded");
    assert.equal(l.spentAtomic, before.spentAtomic);
    assert.equal(l.paymentCount, before.paymentCount);
    assert.equal(l.deniedCount, 1);
    assert.deepEqual(l.assetTotals(), before.assetTotals);
    const e = l.entries()[1];
    assert.equal(e?.decision, "deny");
    assert.equal(e?.amountAtomic, 0n);
    assert.equal(e?.reason, "per_tx_limit_exceeded");
  });

  test("tracks per-asset totals separately from budget totals", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1000000"), { nowMs: NOW });
    l.pay(call("250000"), { nowMs: NOW });
    l.pay(call("3", { requirement: req("3", { asset: BASE_USDC.toLowerCase() }) }), { nowMs: NOW });
    const totals = l.assetTotals();
    assert.equal(totals.length, 1);
    assert.equal(totals[0]?.networkId, "eip155:8453");
    assert.equal(totals[0]?.spentAtomic, 1_250_003n);
    assert.equal(totals[0]?.paymentCount, 3);
  });

  test("records url and uppercased method on entries", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1", { method: "get" }), { nowMs: NOW });
    l.pay({ url: URL_OK, requirement: req("1") }, { nowMs: NOW });
    assert.equal(l.entries()[0]?.url, URL_OK);
    assert.equal(l.entries()[0]?.method, "GET");
    assert.equal(l.entries()[1]?.method, "GET");
  });
});

describe("SessionLedger expiry", () => {
  test("allows a payment 1 ms before expiresAt", () => {
    const p = policy();
    const l = new SessionLedger(p);
    assert.equal(l.pay(call(), { nowMs: p.expiresAtMs - 1 }).charged, true);
    assert.equal(l.isExpired(p.expiresAtMs - 1), false);
    assert.equal(l.sessionState(p.expiresAtMs - 1), "active");
  });

  test("expires exactly at now === expiresAt", () => {
    const p = policy();
    const l = new SessionLedger(p);
    const d = l.pay(call(), { nowMs: p.expiresAtMs });
    assert.equal(d.result.decision, "deny");
    if (d.result.decision === "deny") {
      assert.equal(d.result.code, "session_forbidden");
      assert.equal(d.result.details.reason, "session_expired");
    }
    assert.equal(l.spentAtomic, 0n);
    assert.equal(l.isExpired(p.expiresAtMs), true);
    assert.equal(l.sessionState(p.expiresAtMs), "expired");
    assert.equal(l.sessionState(p.expiresAtMs + 1), "expired");
  });

  test("keeps earlier spend after expiry and reports non-active status", () => {
    const p = policy();
    const l = new SessionLedger(p);
    l.pay(call("1000000"), { nowMs: NOW });
    l.pay(call("1000000"), { nowMs: p.expiresAtMs + 5 });
    assert.equal(l.spentAtomic, 1_000_000n);
    const paused = new SessionLedger(policy({ status: "paused" }));
    assert.equal(paused.sessionState(NOW), "paused");
    assert.equal(paused.pay(call(), { nowMs: NOW }).charged, false);
  });
});

describe("SessionLedger idempotent replay", () => {
  test("replaying the same payment returns the original receipt without double counting", () => {
    const l = new SessionLedger(policy());
    const first = l.pay(call("1500000"), { nowMs: NOW, idempotencyKey: "pay-1" });
    assert.equal(first.outcome, "recorded");
    l.pay(call("1000000"), { nowMs: NOW + 1 });
    const again = l.pay(call("1500000"), { nowMs: NOW + 2, idempotencyKey: "pay-1" });
    assert.equal(again.outcome, "replayed");
    assert.equal(again.replayed, true);
    assert.equal(again.charged, false);
    assert.deepEqual(again.receipt, first.receipt);
    assert.deepEqual(again.result, first.result);
    assert.equal(again.receipt?.spentAfterAtomic, 1_500_000n);
    assert.equal(l.spentAtomic, 2_500_000n);
    assert.equal(l.paymentCount, 2);
    assert.equal(l.entries().length, 2);
  });

  test("replay ignores JSON key order and method case but not the amount", () => {
    const l = new SessionLedger(policy());
    l.pay({ requirement: req("1000000"), url: URL_OK, method: "GET" }, { nowMs: NOW, idempotencyKey: "k" });
    const same = l.pay({ method: "get", url: URL_OK, requirement: req("1000000") }, { nowMs: NOW, idempotencyKey: "k" });
    assert.equal(same.outcome, "replayed");
    rejected(l.pay(call("1000001"), { nowMs: NOW, idempotencyKey: "k" }), "idempotency_conflict");
    assert.equal(l.spentAtomic, 1_000_000n);
  });

  test("a conflicting request with the same key is rejected and changes nothing", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1000000"), { nowMs: NOW, idempotencyKey: "k" });
    const before = l.snapshot();
    const c = rejected(
      l.pay(call("1000000", { url: "https://api.example.com/v1/other" }), { nowMs: NOW, idempotencyKey: "k" }),
      "idempotency_conflict",
    );
    assert.equal(c.result.code, "session_request_forbidden");
    assert.match(c.message, /different payment request/);
    rejected(l.pay(call("1000000", { method: "POST" }), { nowMs: NOW, idempotencyKey: "k" }), "idempotency_conflict");
    assert.deepEqual(l.snapshot(), before);
  });

  test("a denied keyed payment replays its original denial", () => {
    const l = new SessionLedger(policy());
    const d = l.pay(call("2000001"), { nowMs: NOW, idempotencyKey: "big" });
    assert.equal(d.result.decision, "deny");
    const r = l.pay(call("2000001"), { nowMs: NOW + 10, idempotencyKey: "big" });
    assert.equal(r.outcome, "replayed");
    assert.deepEqual(r.result, d.result);
    assert.equal(r.receipt, undefined);
    assert.equal(l.deniedCount, 1);
    assert.equal(l.spentAtomic, 0n);
  });

  test("replay of a recorded payment still returns it after the session expires", () => {
    const p = policy();
    const l = new SessionLedger(p);
    const first = l.pay(call("1000000"), { nowMs: NOW, idempotencyKey: "k" });
    const later = l.pay(call("1000000"), { nowMs: p.expiresAtMs, idempotencyKey: "k" });
    assert.equal(later.outcome, "replayed");
    assert.deepEqual(later.receipt, first.receipt);
    const fresh = l.pay(call("1000000"), { nowMs: p.expiresAtMs, idempotencyKey: "new" });
    assert.equal(fresh.result.decision, "deny");
    assert.equal(l.spentAtomic, 1_000_000n);
  });

  test("different keys are different payments even for identical requests", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1000000"), { nowMs: NOW, idempotencyKey: "a" });
    l.pay(call("1000000"), { nowMs: NOW, idempotencyKey: "b" });
    l.pay(call("1000000"), { nowMs: NOW });
    assert.equal(l.spentAtomic, 3_000_000n);
    assert.equal(l.paymentCount, 3);
  });

  test("rejects malformed idempotency keys without recording", () => {
    const l = new SessionLedger(policy());
    for (const bad of ["", " k", "k ", 5, null, {}]) {
      rejected(
        l.pay(call(), { nowMs: NOW, idempotencyKey: bad as unknown as string }),
        "idempotency_key_invalid",
      );
    }
    rejected(l.pay(call(), null as unknown as { nowMs: number }), "options_invalid");
    assert.equal(l.entries().length, 0);
    assert.equal(l.spentAtomic, 0n);
  });

  test("an invalid clock is rejected without binding the idempotency key", () => {
    const l = new SessionLedger(policy());
    const bad = rejected(l.pay(call(), { nowMs: Number.NaN, idempotencyKey: "k" }), "context_invalid");
    assert.equal(bad.result.details.reason, "context_invalid");
    assert.equal(l.entries().length, 0);
    const ok = l.pay(call(), { nowMs: NOW, idempotencyKey: "k" });
    assert.equal(ok.outcome, "recorded");
    assert.equal(ok.charged, true);
  });

  test("multi-call sequence mixes new, replayed, conflicting, and denied payments", () => {
    const l = new SessionLedger(policy());
    const steps: Array<[string, string | undefined, bigint]> = [
      ["2000000", "a", 2_000_000n],
      ["2000000", "a", 2_000_000n],
      ["1500000", "b", 3_500_000n],
      ["2000001", "c", 3_500_000n],
      ["2000000", undefined, 5_500_000n],
      ["1500000", "b", 5_500_000n],
      ["2000000", "d", 7_500_000n],
      ["2000000", "e", 9_500_000n],
      ["500000", "f", 10_000_000n],
      ["1", "g", 10_000_000n],
    ];
    for (const [amount, key, spent] of steps) {
      l.pay(call(amount), { nowMs: NOW, ...(key !== undefined ? { idempotencyKey: key } : {}) });
      assert.equal(l.spentAtomic, spent, amount + " " + key);
    }
    assert.equal(l.paymentCount, 6);
    assert.equal(l.deniedCount, 2);
    assert.equal(l.remainingBudgetAtomic, 0n);
  });
});

describe("SessionLedger snapshots", () => {
  test("snapshots and entries are deep-frozen copies isolated from later payments", () => {
    const l = new SessionLedger(policy());
    l.pay(call("1000000"), { nowMs: NOW, idempotencyKey: "k" });
    const snap = l.snapshot();
    const entries = l.entries();
    assert.ok(Object.isFrozen(snap));
    assert.ok(Object.isFrozen(snap.entries));
    assert.ok(Object.isFrozen(snap.entries[0]));
    assert.ok(Object.isFrozen(snap.entries[0]?.result));
    assert.ok(Object.isFrozen(entries[0]?.result));
    assert.throws(() => {
      (snap.entries as unknown as unknown[]).push({});
    }, TypeError);
    l.pay(call("1000000"), { nowMs: NOW });
    assert.equal(snap.entries.length, 1);
    assert.equal(snap.spentAtomic, 1_000_000n);
    assert.equal(entries.length, 1);
    assert.equal(l.snapshot().entries.length, 2);
  });

  test("mutating the caller's requirement after recording does not change the ledger", () => {
    const l = new SessionLedger(policy());
    const r = req("1000000") as { amountAtomic: bigint };
    const o = l.pay({ url: URL_OK, requirement: r as unknown as NormalizedRequirement }, { nowMs: NOW });
    assert.equal(o.charged, true);
    (r as unknown as { payTo: string }).payTo = "0x0000000000000000000000000000000000000001";
    const stored = l.entries()[0];
    assert.equal(stored?.payTo, PAYEE);
    if (stored?.result.decision === "allow") assert.equal(stored.result.selectedRequirement.payTo, PAYEE);
    assert.equal(stored?.assetAmountAtomic, 1_000_000n);
  });
});
