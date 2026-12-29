import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  decodeBase64Strict,
  formatAtomicAmount,
  parseChallengeObject,
  parseChallengeResponse,
  parseDecimalAmount,
  parseScenario,
  ScenarioError,
} from "../src/index.ts";

/** Deterministic 32-bit generator so a failure is reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomAtomic(rand: () => number, decimals: number): bigint {
  const digits = 1 + Math.floor(rand() * 18);
  let text = String(1 + Math.floor(rand() * 9));
  for (let i = 1; i < digits; i++) text += String(Math.floor(rand() * 10));
  const value = BigInt(text);
  // Keep the value inside uint256 after scaling is irrelevant here: format
  // accepts atomic units directly, and decimal parsing scales by 10^decimals.
  void decimals;
  return value;
}

const junk: unknown[] = [
  null,
  undefined,
  0,
  1,
  -1,
  true,
  false,
  "",
  " ",
  "{",
  "[]",
  "null",
  [],
  [null],
  {},
  { accepts: null },
  { accepts: [null] },
  { status: 402 },
  Symbol("x"),
  1n,
];

describe("property and malformed-input edges", () => {
  test("decimal formatting round-trips through decimal parsing", () => {
    const rand = mulberry32(0xdec29);
    for (let i = 0; i < 250; i++) {
      const decimals = Math.floor(rand() * 19);
      const atomic = randomAtomic(rand, decimals);
      const formatted = formatAtomicAmount(atomic, decimals);
      assert.equal(formatted.ok, true, "format " + atomic + " at " + decimals);
      if (!formatted.ok) continue;
      const parsed = parseDecimalAmount(formatted.value, decimals);
      assert.equal(parsed.ok, true, formatted.value);
      if (!parsed.ok) continue;
      assert.equal(parsed.value, atomic);
    }
  });

  test("fixed-width formatting preserves the atomic value when it fits", () => {
    const rand = mulberry32(0x51a7);
    for (let i = 0; i < 120; i++) {
      const decimals = 1 + Math.floor(rand() * 12);
      const atomic = randomAtomic(rand, decimals);
      const formatted = formatAtomicAmount(atomic, decimals, { fixed: true });
      assert.equal(formatted.ok, true);
      if (!formatted.ok) continue;
      const parsed = parseDecimalAmount(formatted.value, decimals);
      assert.equal(parsed.ok, true, formatted.value);
      if (!parsed.ok) continue;
      assert.equal(parsed.value, atomic);
    }
  });

  test("challenge parsers return a result instead of throwing on junk input", () => {
    const rand = mulberry32(0xc0ffee);
    const alphabet = "abcXYZ019{}[],:\"\\/ +=-_";
    const generated: unknown[] = [...junk];
    for (let i = 0; i < 200; i++) {
      const len = Math.floor(rand() * 24);
      let text = "";
      for (let j = 0; j < len; j++) {
        text += alphabet[Math.floor(rand() * alphabet.length)];
      }
      generated.push(text);
      generated.push({ status: Math.floor(rand() * 600), body: text });
      generated.push({
        status: 402,
        headers: { "payment-required": text },
        body: text,
      });
    }

    for (const value of generated) {
      assert.doesNotThrow(() => parseChallengeObject(value));
      const objectResult = parseChallengeObject(value);
      assert.equal(typeof objectResult.ok, "boolean");

      assert.doesNotThrow(() => parseChallengeResponse(value as never));
      const responseResult = parseChallengeResponse(value as never);
      assert.equal(typeof responseResult.ok, "boolean");

      assert.doesNotThrow(() =>
        parseChallengeResponse({ status: 402, body: "{}" }, value as never),
      );
    }
  });

  test("null response and null options are structured failures or defaults", () => {
    const missing = parseChallengeResponse(null as never);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.issues[0]?.code, "CHALLENGE_NOT_OBJECT");
    }

    const withNullOptions = parseChallengeResponse(
      { status: 402, body: "{" },
      null as never,
    );
    assert.equal(withNullOptions.ok, false);
  });

  test("strict base64 decoding rejects non-strings without throwing", () => {
    for (const value of junk) {
      assert.doesNotThrow(() => decodeBase64Strict(value as never));
      if (typeof value !== "string") {
        assert.equal(decodeBase64Strict(value as never), undefined);
      }
    }
    const decoded = decodeBase64Strict("YQ==");
    assert.ok(decoded);
    assert.equal(Buffer.from(decoded!).toString("utf8"), "a");
    assert.equal(decodeBase64Strict("YR=="), undefined);
  });

  test("scenario parsing reports a ScenarioError for non-string input", () => {
    for (const value of [null, undefined, 1, {}, []]) {
      assert.throws(
        () => parseScenario(value as never),
        (err: unknown) =>
          err instanceof ScenarioError &&
          String((err as Error).message).includes("must be a JSON string"),
      );
    }
  });
});
