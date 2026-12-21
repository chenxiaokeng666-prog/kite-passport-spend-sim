import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  formatAtomicAmount,
  KITE_MAINNET_CAIP2,
  KITE_TESTNET_CAIP2,
  MAX_TOKEN_DECIMALS,
  NETWORK_PROFILES,
  normalizeAsset,
  normalizeNetwork,
  normalizePaymentAmount,
  normalizePaymentTarget,
  parseAtomicAmount,
  parseDecimalAmount,
  resolveNetwork,
  UINT256_MAX,
  type NormalizeCode,
  type NormalizeResult,
} from "../src/index.ts";

const USDC_SOLANA = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ZERO = "0x" + "0".repeat(40);

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8"));

function codes<T>(result: NormalizeResult<T, NormalizeCode>): NormalizeCode[] {
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

function assertFail(
  result: NormalizeResult<unknown, NormalizeCode>,
  code: NormalizeCode,
): void {
  assert.equal(result.ok, false, code);
  if (result.ok) return;
  assert.equal(result.code, code);
  assert.equal(result.issues[0]?.code, code);
  assert.ok(result.message.length > 0);
  assert.ok(result.issues[0]?.field);
}

function evmUpper(asset: string): string {
  return "0x" + asset.slice(2).toUpperCase();
}

describe("network normalization", () => {
  test("maps Kite, Base, and Base Sepolia legacy names and CAIP-2 ids", () => {
    const cases: [string, string, string][] = [
      ["kite", KITE_MAINNET_CAIP2, "USDC.e"],
      ["KITE", KITE_MAINNET_CAIP2, "USDC.e"],
      ["kite-mainnet", KITE_MAINNET_CAIP2, "USDC.e"],
      ["KITE-MAINNET", KITE_MAINNET_CAIP2, "USDC.e"],
      ["eip155:2366", KITE_MAINNET_CAIP2, "USDC.e"],
      ["EIP155:2366", KITE_MAINNET_CAIP2, "USDC.e"],
      ["kite-testnet", KITE_TESTNET_CAIP2, "pieUSD"],
      ["Kite-Testnet", KITE_TESTNET_CAIP2, "pieUSD"],
      ["eip155:2368", KITE_TESTNET_CAIP2, "pieUSD"],
      ["base", "eip155:8453", "USDC"],
      ["BASE", "eip155:8453", "USDC"],
      ["eip155:8453", "eip155:8453", "USDC"],
      ["base-sepolia", "eip155:84532", "USDC"],
      ["Base-Sepolia", "eip155:84532", "USDC"],
      ["eip155:84532", "eip155:84532", "USDC"],
      ["EIP155:84532", "eip155:84532", "USDC"],
    ];
    for (const [input, id, symbol] of cases) {
      const result = normalizeNetwork(input);
      assert.equal(result.ok, true, input);
      if (!result.ok) continue;
      assert.equal(result.value.id, id, input);
      assert.equal(result.value.family, "eip155", input);
      assert.equal(result.value.known, true, input);
      assert.equal(result.value.input, input);
      assert.equal(result.value.profile?.assets[0]?.symbol, symbol, input);
      assert.equal(result.value.profile?.caip2, id, input);
      assert.equal(resolveNetwork(input)?.id, id, input);
    }
    const mainnet = normalizeNetwork("kite");
    const testnet = normalizeNetwork("kite-testnet");
    assert.ok(mainnet.ok && testnet.ok);
    if (mainnet.ok && testnet.ok) {
      assert.equal(mainnet.value.profile?.assets[0]?.decimals, 6);
      assert.equal(testnet.value.profile?.assets[0]?.decimals, 18);
      assert.notEqual(mainnet.value.id, testnet.value.id);
    }
    const base = normalizeNetwork("base");
    const sepolia = normalizeNetwork("base-sepolia");
    assert.ok(base.ok && sepolia.ok);
    if (base.ok && sepolia.ok) assert.notEqual(base.value.id, sepolia.value.id);
  });

  test("uses the same profile object as the registry", () => {
    for (const profile of NETWORK_PROFILES) {
      const byId = normalizeNetwork(profile.caip2);
      const byName = normalizeNetwork(profile.legacyNames[0]);
      assert.ok(byId.ok && byName.ok);
      if (!byId.ok || !byName.ok) continue;
      assert.equal(byId.value.profile, profile);
      assert.equal(byName.value.profile, profile);
      assert.equal(byName.value.id, profile.caip2);
    }
  });

  test("accepts unknown eip155 chain ids and preserves Solana reference case", () => {
    const mainnet = normalizeNetwork("eip155:1");
    assert.ok(mainnet.ok);
    if (mainnet.ok) {
      assert.equal(mainnet.value.id, "eip155:1");
      assert.equal(mainnet.value.family, "eip155");
      assert.equal(mainnet.value.known, false);
      assert.equal(mainnet.value.profile, undefined);
    }

    const wide = "9".repeat(32);
    const wideNet = normalizeNetwork("EIP155:" + wide);
    assert.ok(wideNet.ok);
    if (wideNet.ok) {
      assert.equal(wideNet.value.id, "eip155:" + wide);
      assert.equal(wideNet.value.family, "eip155");
      assert.equal(wideNet.value.known, false);
    }

    const solana = normalizeNetwork(SOLANA_MAINNET);
    assert.ok(solana.ok);
    if (solana.ok) {
      assert.equal(solana.value.id, SOLANA_MAINNET);
      assert.equal(solana.value.family, "solana");
      assert.equal(solana.value.known, false);
      assert.equal(resolveNetwork(SOLANA_MAINNET)?.id, SOLANA_MAINNET);
    }
    const mixed = normalizeNetwork("SOLANA:AbC" + "d".repeat(29));
    assert.ok(mixed.ok);
    if (mixed.ok) assert.equal(mixed.value.id, "solana:AbC" + "d".repeat(29));
    const otherCase = normalizeNetwork("solana:aBc" + "d".repeat(29));
    assert.ok(otherCase.ok);
    if (mixed.ok && otherCase.ok) assert.notEqual(mixed.value.id, otherCase.value.id);

    const short = normalizeNetwork("solana:Mainnet");
    assert.ok(short.ok);
    if (short.ok) {
      assert.equal(short.value.id, "solana:Mainnet");
      assert.equal(short.value.family, "solana");
    }

    const bitcoin = normalizeNetwork("bip122:000000000019d6689c085ae165831e93");
    assert.ok(bitcoin.ok);
    if (bitcoin.ok) {
      assert.equal(bitcoin.value.family, "unknown");
      assert.equal(bitcoin.value.id, "bip122:000000000019d6689c085ae165831e93");
      assert.equal(bitcoin.value.known, false);
    }
    const cosmos = normalizeNetwork("Cosmos:cosmoshub-4");
    assert.ok(cosmos.ok);
    if (cosmos.ok) {
      assert.equal(cosmos.value.id, "cosmos:cosmoshub-4");
      assert.equal(cosmos.value.family, "unknown");
    }

    const ns3 = normalizeNetwork("abc:Z");
    const ns8 = normalizeNetwork("abcdefgh:a" + "b".repeat(31));
    assert.ok(ns3.ok && ns8.ok);
    if (ns3.ok) assert.equal(ns3.value.id, "abc:Z");
    if (ns8.ok) assert.equal(ns8.value.id, "abcdefgh:" + "a" + "b".repeat(31));
  });

  const malformedNetworks: [string, unknown, NormalizeCode][] = [
    ["missing", undefined, "NETWORK_NOT_STRING"],
    ["null", null, "NETWORK_NOT_STRING"],
    ["number", 2366, "NETWORK_NOT_STRING"],
    ["bigint", 2366n, "NETWORK_NOT_STRING"],
    ["boolean", true, "NETWORK_NOT_STRING"],
    ["object", {}, "NETWORK_NOT_STRING"],
    ["array", ["kite"], "NETWORK_NOT_STRING"],
    ["NaN", NaN, "NETWORK_NOT_STRING"],
    ["empty", "", "NETWORK_EMPTY"],
    ["leading space", " kite", "NETWORK_WHITESPACE"],
    ["trailing space", "kite ", "NETWORK_WHITESPACE"],
    ["trailing newline", "eip155:1\n", "NETWORK_WHITESPACE"],
    ["leading tab", "\tbase", "NETWORK_WHITESPACE"],
    ["blank", "   ", "NETWORK_WHITESPACE"],
    ["internal space", "base sepolia", "NETWORK_WHITESPACE"],
    ["space in caip", "eip155: 2366", "NETWORK_WHITESPACE"],
    ["no colon", "dogecoin", "NETWORK_INVALID"],
    ["unknown kite name", "kite-devnet", "NETWORK_INVALID"],
    ["bare namespace", "eip155", "NETWORK_INVALID"],
    ["empty reference", "eip155:", "NETWORK_INVALID"],
    ["empty namespace", ":1", "NETWORK_INVALID"],
    ["second colon", "eip155:1:2", "NETWORK_INVALID"],
    ["short namespace", "ab:1", "NETWORK_INVALID"],
    ["long namespace", "abcdefghi:1", "NETWORK_INVALID"],
    ["bad reference char", "eip155:1.0", "NETWORK_INVALID"],
    ["plus chain id", "eip155:+1", "NETWORK_INVALID"],
    ["long solana reference", "solana:" + "a".repeat(33), "NETWORK_INVALID"],
    ["slash", "cosmos:hub/4", "NETWORK_INVALID"],
    ["chain id zero", "eip155:0", "NETWORK_CHAIN_ID_INVALID"],
    ["chain id double zero", "eip155:00", "NETWORK_CHAIN_ID_INVALID"],
    ["leading zero", "eip155:01", "NETWORK_CHAIN_ID_INVALID"],
    ["padded kite id", "eip155:02366", "NETWORK_CHAIN_ID_INVALID"],
    ["padded base id", "eip155:08453", "NETWORK_CHAIN_ID_INVALID"],
    ["negative chain id", "eip155:-1", "NETWORK_CHAIN_ID_INVALID"],
    ["exponent chain id", "eip155:1e2", "NETWORK_CHAIN_ID_INVALID"],
    ["underscore chain id", "eip155:1_0", "NETWORK_CHAIN_ID_INVALID"],
    ["alpha chain id", "eip155:mainnet", "NETWORK_CHAIN_ID_INVALID"],
    ["33 digit chain id", "eip155:" + "1".repeat(33), "NETWORK_CHAIN_ID_INVALID"],
    ["32 zeros", "eip155:" + "0".repeat(32), "NETWORK_CHAIN_ID_INVALID"],
  ];

  for (const [name, input, code] of malformedNetworks) {
    test("rejects network " + name, () => {
      assertFail(normalizeNetwork(input), code);
    });
  }
});

describe("asset normalization", () => {
  test("resolves known Kite and Base assets in canonical lowercase", () => {
    for (const profile of NETWORK_PROFILES) {
      const expected = profile.assets[0]!;
      for (const network of [profile.caip2, profile.legacyNames[0]!, profile.caip2.toUpperCase()]) {
        for (const spelling of [expected.asset, evmUpper(expected.asset), expected.asset.toLowerCase()]) {
          const result = normalizeAsset(spelling, network);
          assert.equal(result.ok, true, network + " " + spelling);
          if (!result.ok) continue;
          assert.equal(result.value.id, expected.asset.toLowerCase());
          assert.equal(result.value.family, "eip155");
          assert.equal(result.value.known, true);
          assert.equal(result.value.symbol, expected.symbol);
          assert.equal(result.value.decimals, expected.decimals);
          assert.equal(result.value.profile?.asset, expected.asset);
        }
      }
    }
    const mainnet = normalizeAsset(
      "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
      "kite",
    );
    const testnet = normalizeAsset(
      "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
      "eip155:2368",
    );
    assert.ok(mainnet.ok && testnet.ok);
    if (mainnet.ok && testnet.ok) {
      assert.equal(mainnet.value.symbol, "USDC.e");
      assert.equal(mainnet.value.decimals, 6);
      assert.equal(testnet.value.symbol, "pieUSD");
      assert.equal(testnet.value.decimals, 18);
      const again = normalizeAsset(evmUpper(mainnet.value.profile!.asset), KITE_MAINNET_CAIP2);
      assert.ok(again.ok);
      if (again.ok) assert.equal(again.value.id, mainnet.value.id);
    }
  });

  test("accepts an unknown EVM token and a case-sensitive Solana mint", () => {
    const token = "0x" + "ab".repeat(20);
    const evm = normalizeAsset("0x" + "AB".repeat(20), "eip155:1");
    assert.ok(evm.ok);
    if (evm.ok) {
      assert.equal(evm.value.id, token);
      assert.equal(evm.value.known, false);
      assert.equal(evm.value.symbol, undefined);
      assert.equal(evm.value.decimals, undefined);
      assert.equal(evm.value.family, "eip155");
    }

    assert.equal(USDC_SOLANA.length, 44);
    const mint = normalizeAsset(USDC_SOLANA, SOLANA_MAINNET);
    assert.ok(mint.ok);
    if (mint.ok) {
      assert.equal(mint.value.id, USDC_SOLANA);
      assert.equal(mint.value.family, "solana");
      assert.equal(mint.value.known, false);
    }
    const lowered = USDC_SOLANA.toLowerCase();
    const other = normalizeAsset(lowered, SOLANA_MAINNET);
    assert.ok(other.ok);
    if (mint.ok && other.ok) assert.notEqual(mint.value.id, other.value.id);

    const boundary = normalizeAsset("1".repeat(32), "solana:Mainnet");
    assert.equal(boundary.ok, true);
    const longMint = normalizeAsset("1".repeat(44), { id: SOLANA_MAINNET, family: "solana", known: false });
    assert.equal(longMint.ok, true);
  });

  test("re-normalizes a NormalizedNetwork and ignores a stale profile", () => {
    const asset = "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e";
    const net = normalizeNetwork("kite");
    assert.ok(net.ok);
    if (!net.ok) return;
    const viaValue = normalizeAsset(asset, net.value);
    const viaSpoof = normalizeAsset(asset, { id: "eip155:2366", family: "unknown", known: false });
    assert.ok(viaValue.ok && viaSpoof.ok);
    if (viaValue.ok && viaSpoof.ok) {
      assert.equal(viaValue.value.symbol, "USDC.e");
      assert.equal(viaSpoof.value.symbol, "USDC.e");
      assert.equal(viaSpoof.value.id, asset.toLowerCase());
    }
    assertFail(
      normalizeAsset(asset, { id: "eip155:2366", family: "eip155", known: "yes" }),
      "NETWORK_NOT_STRING",
    );
  });

  test("rejects the zero address, wrong family, and malformed asset ids", () => {
    const evm = "0x" + "1".repeat(40);
    assertFail(normalizeAsset(ZERO, "base"), "ASSET_ZERO_ADDRESS");
    assertFail(normalizeAsset(ZERO.toUpperCase().replace("0X", "0x"), "eip155:8453"), "ASSET_ZERO_ADDRESS");
    assertFail(normalizeAsset("0X" + "1".repeat(40), "base"), "ASSET_INVALID");
    assertFail(normalizeAsset("0x" + "1".repeat(39), "base"), "ASSET_INVALID");
    assertFail(normalizeAsset("0x" + "1".repeat(41), "base"), "ASSET_INVALID");
    assertFail(normalizeAsset("0x" + "g".repeat(40), "base"), "ASSET_INVALID");
    assertFail(normalizeAsset(evm.slice(2), "base"), "ASSET_INVALID");
    assertFail(normalizeAsset(USDC_SOLANA, "eip155:8453"), "ASSET_INVALID");
    assertFail(normalizeAsset(evm, SOLANA_MAINNET), "ASSET_INVALID");
    assertFail(normalizeAsset("1".repeat(31), SOLANA_MAINNET), "ASSET_INVALID");
    assertFail(normalizeAsset("1".repeat(45), SOLANA_MAINNET), "ASSET_INVALID");
    for (const bad of ["0", "O", "I", "l"]) {
      assertFail(normalizeAsset(bad.repeat(32), SOLANA_MAINNET), "ASSET_INVALID");
    }
    assertFail(normalizeAsset("", "base"), "ASSET_EMPTY");
    assertFail(normalizeAsset(" " + evm, "base"), "ASSET_WHITESPACE");
    assertFail(normalizeAsset(evm + "\n", "base"), "ASSET_WHITESPACE");
    assertFail(normalizeAsset(1, "base"), "ASSET_NOT_STRING");
    assertFail(normalizeAsset(undefined, "kite"), "ASSET_NOT_STRING");
    assertFail(normalizeAsset(null, "kite-testnet"), "ASSET_NOT_STRING");
    assertFail(normalizeAsset(evm, "eip155:0"), "NETWORK_CHAIN_ID_INVALID");
    assertFail(normalizeAsset(evm, "  base"), "NETWORK_WHITESPACE");
    assertFail(
      normalizeAsset("abc", "bip122:000000000019d6689c085ae165831e93"),
      "ASSET_UNSUPPORTED_FAMILY",
    );
    assertFail(normalizeAsset(1, "bip122:000000000019d6689c085ae165831e93"), "ASSET_NOT_STRING");
  });
});

describe("decimal and atomic amounts", () => {
  test("round-trips human decimals through atomic units", () => {
    const samples: [string, number, bigint, string][] = [
      ["1.25", 6, 1_250_000n, "1.25"],
      ["1.2500", 6, 1_250_000n, "1.25"],
      ["0.01", 6, 10_000n, "0.01"],
      ["0.0100", 6, 10_000n, "0.01"],
      ["1", 6, 1_000_000n, "1"],
      ["0", 6, 0n, "0"],
      ["0.0", 6, 0n, "0"],
      ["0.000000", 6, 0n, "0"],
      ["0.000001", 6, 1n, "0.000001"],
      ["0.01", 18, 10n ** 16n, "0.01"],
      ["1.25", 18, 1_250_000_000_000_000_000n, "1.25"],
      ["0.000000000000000001", 18, 1n, "0.000000000000000001"],
      ["10", 0, 10n, "10"],
      ["0", 0, 0n, "0"],
      ["2", 77, 2n * 10n ** 77n, ""],
    ];
    for (const [human, decimals, atomic, trimmed] of samples) {
      if (human === "2" && decimals === 77) {
        assertFail(parseDecimalAmount(human, decimals), "AMOUNT_EXCEEDS_UINT256");
        continue;
      }
      const parsed = parseDecimalAmount(human, decimals);
      assert.equal(parsed.ok, true, human + "/" + decimals);
      if (!parsed.ok) continue;
      assert.equal(parsed.value, atomic, human);
      const formatted = formatAtomicAmount(parsed.value, decimals);
      assert.ok(formatted.ok);
      if (!formatted.ok) continue;
      assert.equal(formatted.value, trimmed);
      const fixed = formatAtomicAmount(parsed.value, decimals, { fixed: true });
      assert.ok(fixed.ok);
      if (!fixed.ok) continue;
      if (decimals === 0) assert.equal(fixed.value, trimmed);
      else {
        assert.equal(fixed.value.split(".")[1]?.length, decimals);
        assert.equal(parseDecimalAmount(fixed.value, decimals).ok && parseDecimalAmount(fixed.value, decimals).ok
          ? (parseDecimalAmount(fixed.value, decimals) as { ok: true; value: bigint }).value
          : undefined, atomic);
      }
      const again = parseDecimalAmount(formatted.value, decimals);
      assert.ok(again.ok);
      if (again.ok) assert.equal(again.value, atomic);
    }
  });

  test("keeps values past the float safe integer exact", () => {
    const odd = 9007199254740993n;
    const formatted = formatAtomicAmount(odd, 0);
    assert.ok(formatted.ok);
    if (formatted.ok) assert.equal(formatted.value, "9007199254740993");
    const parsed = parseDecimalAmount("9007199254740993.000001", 6);
    assert.ok(parsed.ok);
    if (parsed.ok) assert.equal(parsed.value, odd * 1_000_000n + 1n);
    const tiny = parseDecimalAmount("0.000000000000000001", 18);
    assert.ok(tiny.ok);
    if (tiny.ok) assert.equal(tiny.value, 1n);
    assert.equal(formatAtomicAmount(1n, 18).ok && (formatAtomicAmount(1n, 18) as { ok: true; value: string }).value, "0.000000000000000001");
  });

  test("scales bigint whole tokens only in decimal mode", () => {
    const human = parseDecimalAmount(2n, 6);
    assert.ok(human.ok);
    if (human.ok) assert.equal(human.value, 2_000_000n);
    const atomic = parseAtomicAmount(2n);
    assert.ok(atomic.ok);
    if (atomic.ok) assert.equal(atomic.value, 2n);
    const asDecimal = normalizePaymentAmount(1n, { mode: "decimal", decimals: 6 });
    const asAtomic = normalizePaymentAmount(1n, { mode: "atomic", decimals: 6 });
    const auto = normalizePaymentAmount(1n, { decimals: 6 });
    assert.ok(asDecimal.ok && asAtomic.ok && auto.ok);
    if (asDecimal.ok && asAtomic.ok && auto.ok) {
      assert.equal(asDecimal.value.atomic, 1_000_000n);
      assert.equal(asDecimal.value.decimal, "1");
      assert.equal(asAtomic.value.atomic, 1n);
      assert.equal(asAtomic.value.decimal, "0.000001");
      assert.equal(auto.value.atomic, 1n);
      assert.equal(auto.value.atomicString, "1");
    }
  });

  test("formats trimmed and fixed precision without rounding", () => {
    assert.equal(formatAtomicAmount(1_500_000n, 6).ok && (formatAtomicAmount(1_500_000n, 6) as { ok: true; value: string }).value, "1.5");
    const fixed = formatAtomicAmount(1_500_000n, 6, { fixed: true });
    assert.ok(fixed.ok);
    if (fixed.ok) assert.equal(fixed.value, "1.500000");
    const digits = formatAtomicAmount(1_500_000n, 6, { fractionDigits: 2 });
    assert.ok(digits.ok);
    if (digits.ok) assert.equal(digits.value, "1.50");
    const one = formatAtomicAmount(1_500_000n, 6, { fractionDigits: 1 });
    assert.ok(one.ok);
    if (one.ok) assert.equal(one.value, "1.5");
    const whole = formatAtomicAmount(1_000_000n, 6, { fractionDigits: 0 });
    assert.ok(whole.ok);
    if (whole.ok) assert.equal(whole.value, "1");
    const padded = formatAtomicAmount(1_000_000n, 6, { fractionDigits: 6 });
    assert.ok(padded.ok);
    if (padded.ok) assert.equal(padded.value, "1.000000");
    const agree = formatAtomicAmount(1_500_000n, 6, { fixed: true, fractionDigits: 6 });
    assert.ok(agree.ok);
    if (agree.ok) assert.equal(agree.value, "1.500000");
    const loose = formatAtomicAmount(1_500_000n, 6, { fixed: false });
    assert.ok(loose.ok);
    if (loose.ok) assert.equal(loose.value, "1.5");
    assert.equal((formatAtomicAmount(10n, 2) as { ok: true; value: string }).value, "0.1");
    assert.equal((formatAtomicAmount(10n, 2, { fixed: true }) as { ok: true; value: string }).value, "0.10");
    assert.equal((formatAtomicAmount(0n, 6) as { ok: true; value: string }).value, "0");
    assert.equal((formatAtomicAmount(0n, 6, { fixed: true }) as { ok: true; value: string }).value, "0.000000");
    assert.equal((formatAtomicAmount(1n, 0, { fixed: true }) as { ok: true; value: string }).value, "1");
    assert.equal((formatAtomicAmount("1500000", 6) as { ok: true; value: string }).value, "1.5");
    assertFail(formatAtomicAmount(1_500_000n, 6, { fractionDigits: 0 }), "AMOUNT_EXCESS_FRACTION");
    assertFail(formatAtomicAmount(1_500_000n, 6, { fractionDigits: 7 }), "AMOUNT_OPTIONS_INVALID");
    assertFail(formatAtomicAmount(1_500_000n, 6, { fixed: true, fractionDigits: 2 }), "AMOUNT_OPTIONS_INVALID");
    assertFail(formatAtomicAmount(1_500_000n, 6, null), "AMOUNT_OPTIONS_INVALID");
    assertFail(formatAtomicAmount(1_500_000n, 6, { fixed: "yes" }), "AMOUNT_OPTIONS_INVALID");
    assertFail(formatAtomicAmount(1_500_000n, 6, []), "AMOUNT_OPTIONS_INVALID");
    assertFail(formatAtomicAmount("1.5", 6), "AMOUNT_EXCESS_FRACTION");
  });

  test("covers uint256 boundaries and 77 decimals", () => {
    assert.equal(MAX_TOKEN_DECIMALS, 77);
    assert.equal(UINT256_MAX, (1n << 256n) - 1n);
    assert.equal(UINT256_MAX.toString().length, 78);
    assert.ok(10n ** 77n <= UINT256_MAX);
    assert.ok(2n * 10n ** 77n > UINT256_MAX);

    const maxAtomic = parseAtomicAmount(UINT256_MAX);
    const maxString = parseAtomicAmount(UINT256_MAX.toString());
    const one = parseAtomicAmount(1n);
    const zero = parseAtomicAmount("0");
    assert.ok(maxAtomic.ok && maxString.ok && one.ok && zero.ok);
    if (maxAtomic.ok && maxString.ok && one.ok && zero.ok) {
      assert.equal(maxAtomic.value, UINT256_MAX);
      assert.equal(maxString.value, UINT256_MAX);
      assert.equal(one.value, 1n);
      assert.equal(zero.value, 0n);
    }
    assertFail(parseAtomicAmount(UINT256_MAX + 1n), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseAtomicAmount((UINT256_MAX + 1n).toString()), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseAtomicAmount("1" + "0".repeat(78)), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseAtomicAmount("9".repeat(78)), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseDecimalAmount((UINT256_MAX + 1n).toString(), 0), "AMOUNT_EXCEEDS_UINT256");

    const below = parseAtomicAmount("1" + "0".repeat(77));
    assert.ok(below.ok);
    if (below.ok) assert.equal(below.value, 10n ** 77n);

    const unit = parseDecimalAmount("1", 77);
    assert.ok(unit.ok);
    if (unit.ok) {
      assert.equal(unit.value, 10n ** 77n);
      const shown = formatAtomicAmount(unit.value, 77);
      assert.ok(shown.ok);
      if (shown.ok) assert.equal(shown.value, "1");
    }
    assertFail(parseDecimalAmount("2", 77), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseDecimalAmount(2n, 77), "AMOUNT_EXCEEDS_UINT256");
    assert.equal(parseDecimalAmount(1n, 77).ok && (parseDecimalAmount(1n, 77) as { ok: true; value: bigint }).value, 10n ** 77n);

    for (const decimals of [0, 6, 18, 77]) {
      const values = [0n, 1n, 10n ** BigInt(decimals), UINT256_MAX];
      if (decimals < 77) values.push(10n ** BigInt(decimals) + 1n);
      for (const atomic of values) {
        const trimmed = formatAtomicAmount(atomic, decimals);
        const fixed = formatAtomicAmount(atomic, decimals, { fixed: true });
        assert.ok(trimmed.ok && fixed.ok, decimals + " " + atomic);
        if (!trimmed.ok || !fixed.ok) continue;
        const back = parseDecimalAmount(trimmed.value, decimals);
        const backFixed = parseDecimalAmount(fixed.value, decimals);
        assert.ok(back.ok && backFixed.ok);
        if (back.ok) assert.equal(back.value, atomic);
        if (backFixed.ok) assert.equal(backFixed.value, atomic);
      }
    }

    const maxHuman = formatAtomicAmount(UINT256_MAX, 6);
    assert.ok(maxHuman.ok);
    if (maxHuman.ok) {
      const back = parseDecimalAmount(maxHuman.value, 6);
      assert.ok(back.ok);
      if (back.ok) assert.equal(back.value, UINT256_MAX);
    }
    assertFail(parseAtomicAmount("1" + "0".repeat(200)), "AMOUNT_EXCEEDS_UINT256");
    assertFail(parseDecimalAmount("0." + "1".repeat(200), 6), "AMOUNT_EXCESS_FRACTION");
    assertFail(parseDecimalAmount("0." + "0".repeat(200), 6), "AMOUNT_EXCESS_FRACTION");
  });

  const badAmounts: [string, unknown, number | undefined, NormalizeCode][] = [
    ["empty", "", 6, "AMOUNT_EMPTY"],
    ["blank", "   ", 6, "AMOUNT_WHITESPACE"],
    ["leading space", " 1", 6, "AMOUNT_WHITESPACE"],
    ["trailing space", "1 ", 6, "AMOUNT_WHITESPACE"],
    ["internal space", "1 0", 6, "AMOUNT_WHITESPACE"],
    ["space before sign", " -1", 6, "AMOUNT_WHITESPACE"],
    ["negative", "-1", 6, "AMOUNT_NEGATIVE"],
    ["negative zero", "-0", 6, "AMOUNT_NEGATIVE"],
    ["negative fraction", "-0.1", 6, "AMOUNT_NEGATIVE"],
    ["negative exponent", "-1e6", 6, "AMOUNT_NEGATIVE"],
    ["double sign", "--1", 6, "AMOUNT_NEGATIVE"],
    ["negative bigint", -1n, 6, "AMOUNT_NEGATIVE"],
    ["NaN string", "NaN", 6, "AMOUNT_NOT_FINITE"],
    ["Infinity", "Infinity", 6, "AMOUNT_NOT_FINITE"],
    ["negative Infinity", "-Infinity", 6, "AMOUNT_NOT_FINITE"],
    ["positive Infinity", "+Infinity", 6, "AMOUNT_NOT_FINITE"],
    ["number NaN", NaN, 6, "AMOUNT_NOT_FINITE"],
    ["number Infinity", Infinity, 6, "AMOUNT_NOT_FINITE"],
    ["number -Infinity", -Infinity, 6, "AMOUNT_NOT_FINITE"],
    ["scientific", "1e6", 6, "AMOUNT_SCIENTIFIC"],
    ["scientific upper", "1E6", 6, "AMOUNT_SCIENTIFIC"],
    ["scientific plus", "+1e6", 6, "AMOUNT_SCIENTIFIC"],
    ["scientific negative exp", "1e-6", 6, "AMOUNT_SCIENTIFIC"],
    ["scientific fraction", "1.5e2", 6, "AMOUNT_SCIENTIFIC"],
    ["long scientific", "1" + "0".repeat(50) + "e2", 6, "AMOUNT_SCIENTIFIC"],
    ["two dots", "1.2.3", 6, "AMOUNT_MULTIPLE_DECIMALS"],
    ["adjacent dots", "1..2", 6, "AMOUNT_MULTIPLE_DECIMALS"],
    ["only dots", "..", 6, "AMOUNT_MULTIPLE_DECIMALS"],
    ["plus", "+1", 6, "AMOUNT_INVALID"],
    ["leading zero", "01", 6, "AMOUNT_INVALID"],
    ["leading zeros", "00.1", 6, "AMOUNT_INVALID"],
    ["trailing dot", "1.", 6, "AMOUNT_INVALID"],
    ["leading dot", ".5", 6, "AMOUNT_INVALID"],
    ["lone dot", ".", 6, "AMOUNT_INVALID"],
    ["comma", "1,000", 6, "AMOUNT_INVALID"],
    ["underscore", "1_000", 6, "AMOUNT_INVALID"],
    ["hex", "0x10", 6, "AMOUNT_INVALID"],
    ["lowercase nan", "nan", 6, "AMOUNT_INVALID"],
    ["lowercase infinity", "infinity", 6, "AMOUNT_INVALID"],
    ["dangling exponent", "1e", 6, "AMOUNT_INVALID"],
    ["number", 1, 6, "AMOUNT_TYPE"],
    ["float number", 1.5, 6, "AMOUNT_TYPE"],
    ["numeric scientific", 1e6, 6, "AMOUNT_TYPE"],
    ["null", null, 6, "AMOUNT_TYPE"],
    ["undefined amount", undefined, 6, "AMOUNT_TYPE"],
    ["object", { amount: "1" }, 6, "AMOUNT_TYPE"],
    ["array", ["1"], 6, "AMOUNT_TYPE"],
    ["boolean", false, 6, "AMOUNT_TYPE"],
    ["excess fraction", "1.1234567", 6, "AMOUNT_EXCESS_FRACTION"],
    ["excess tiny", "0.0000001", 6, "AMOUNT_EXCESS_FRACTION"],
    ["excess zero digits", "1.2300", 3, "AMOUNT_EXCESS_FRACTION"],
    ["atomic decimal", "1.0", 0, "AMOUNT_EXCESS_FRACTION"],
    ["atomic zero decimal", "0.0", 0, "AMOUNT_EXCESS_FRACTION"],
  ];

  for (const [name, amount, decimals, code] of badAmounts) {
    test("rejects amount " + name, () => {
      assertFail(parseDecimalAmount(amount, decimals), code);
      if (decimals === 0 || code !== "AMOUNT_EXCESS_FRACTION") {
        assertFail(parseAtomicAmount(amount), code === "AMOUNT_EXCESS_FRACTION" ? "AMOUNT_EXCESS_FRACTION" : code);
      }
    });
  }

  test("rejects invalid decimals and distinguishes a missing decimal scale", () => {
    for (const decimals of [-1, 78, 77.5, NaN, Infinity, -Infinity, "6", 6n, null, 1e21, {}, [], true]) {
      assertFail(parseDecimalAmount("1", decimals), "DECIMALS_INVALID");
      assertFail(formatAtomicAmount(1n, decimals), "DECIMALS_INVALID");
    }
    assertFail(parseDecimalAmount("1", undefined), "DECIMALS_INVALID");
    assert.equal(parseDecimalAmount("1", 0).ok && (parseDecimalAmount("1", 0) as { ok: true; value: bigint }).value, 1n);
    assert.equal(parseDecimalAmount("1", 77).ok, true);
    assertFail(parseDecimalAmount("1.0", 0), "AMOUNT_EXCESS_FRACTION");
    assertFail(normalizePaymentAmount("1.5"), "DECIMALS_REQUIRED");
    assertFail(normalizePaymentAmount("1.5", { mode: "decimal" }), "DECIMALS_REQUIRED");
    assertFail(normalizePaymentAmount(1n, { mode: "decimal" }), "DECIMALS_REQUIRED");
    assertFail(normalizePaymentAmount("1.2.3", { mode: "decimal" }), "AMOUNT_MULTIPLE_DECIMALS");
    assertFail(normalizePaymentAmount("1.2.3", { decimals: 78 }), "DECIMALS_INVALID");
    assertFail(normalizePaymentAmount("1", null), "AMOUNT_OPTIONS_INVALID");
    assertFail(normalizePaymentAmount("1", []), "AMOUNT_OPTIONS_INVALID");
    assertFail(normalizePaymentAmount("1", { mode: "human" }), "AMOUNT_MODE_INVALID");
    assertFail(normalizePaymentAmount("1.0", { mode: "atomic", decimals: 6 }), "AMOUNT_EXCESS_FRACTION");
    const integer = normalizePaymentAmount("1000000", { decimals: 6 });
    assert.ok(integer.ok);
    if (integer.ok) {
      assert.equal(integer.value.atomic, 1_000_000n);
      assert.equal(integer.value.decimal, "1");
      assert.equal(integer.value.atomicString, "1000000");
    }
    const human = normalizePaymentAmount("1", { mode: "decimal", decimals: 6 });
    assert.ok(human.ok);
    if (human.ok) {
      assert.equal(human.value.atomic, 1_000_000n);
      assert.equal(human.value.decimal, "1");
    }
    const pointed = normalizePaymentAmount("1.5", { decimals: 6 });
    assert.ok(pointed.ok);
    if (pointed.ok) assert.equal(pointed.value.atomic, 1_500_000n);
  });
});

describe("payment targets", () => {
  test("normalizes Kite and Base targets from atomic or decimal input", () => {
    const kite = normalizePaymentTarget({
      network: "kite-testnet",
      asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
      amount: "0.01",
    });
    assert.ok(kite.ok);
    if (kite.ok) {
      assert.equal(kite.value.network.id, KITE_TESTNET_CAIP2);
      assert.equal(kite.value.asset.symbol, "pieUSD");
      assert.equal(kite.value.asset.decimals, 18);
      assert.equal(kite.value.amount.atomic, 10n ** 16n);
      assert.equal(kite.value.amount.decimal, "0.01");
      assert.equal(kite.value.amount.decimals, 18);
    }

    const mainnet = normalizePaymentTarget({
      network: "KITE",
      asset: evmUpper("0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e"),
      amount: "1.25",
      mode: "decimal",
    });
    assert.ok(mainnet.ok);
    if (mainnet.ok) {
      assert.equal(mainnet.value.network.id, KITE_MAINNET_CAIP2);
      assert.equal(mainnet.value.asset.symbol, "USDC.e");
      assert.equal(mainnet.value.asset.id, "0x7ab6f3ed87c42ef0adb67ed95090f8bf5240149e");
      assert.equal(mainnet.value.amount.atomic, 1_250_000n);
      assert.equal(mainnet.value.amount.decimal, "1.25");
    }

    const base = normalizePaymentTarget({
      network: "base",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "1",
      mode: "decimal",
    });
    assert.ok(base.ok);
    if (base.ok) {
      assert.equal(base.value.network.id, "eip155:8453");
      assert.equal(base.value.asset.symbol, "USDC");
      assert.equal(base.value.amount.atomic, 1_000_000n);
      assert.equal(base.value.amount.decimal, "1");
    }

    const atomicBase = normalizePaymentTarget({
      network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "1000000",
    });
    assert.ok(atomicBase.ok);
    if (atomicBase.ok) {
      assert.equal(atomicBase.value.amount.atomic, 1_000_000n);
      assert.equal(atomicBase.value.amount.decimal, "1");
    }

    const oneUnit = normalizePaymentTarget({
      network: "base",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "1",
      mode: "atomic",
    });
    assert.ok(oneUnit.ok);
    if (oneUnit.ok) {
      assert.equal(oneUnit.value.amount.atomic, 1n);
      assert.equal(oneUnit.value.amount.decimal, "0.000001");
    }

    const sepolia = normalizePaymentTarget({
      network: "base-sepolia",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      amount: 10_000n,
    });
    assert.ok(sepolia.ok);
    if (sepolia.ok) {
      assert.equal(sepolia.value.network.id, "eip155:84532");
      assert.equal(sepolia.value.asset.symbol, "USDC");
      assert.equal(sepolia.value.amount.atomic, 10_000n);
      assert.equal(sepolia.value.amount.decimal, "0.01");
    }
  });

  test("matches the Day 1 challenge fixtures", () => {
    const kite = fixture("v2-header-kite.json");
    for (const entry of kite.accepts) {
      const result = normalizePaymentTarget({
        network: entry.network,
        asset: entry.asset,
        amount: entry.amount,
      });
      assert.equal(result.ok, true, entry.network);
      if (!result.ok) continue;
      assert.equal(result.value.amount.atomicString, entry.amount);
      assert.equal(result.value.amount.decimal, "0.01");
      assert.equal(result.value.asset.known, true);
    }
    const base = fixture("v1-body-base.json").accepts[0];
    const baseResult = normalizePaymentTarget({
      network: base.network,
      asset: base.asset,
      amount: base.maxAmountRequired,
    });
    assert.ok(baseResult.ok);
    if (baseResult.ok) {
      assert.equal(baseResult.value.network.id, "eip155:8453");
      assert.equal(baseResult.value.amount.decimal, "1");
      assert.equal(baseResult.value.asset.symbol, "USDC");
    }
    const sepolia = fixture("v2-header-base-sepolia.json").accepts[0];
    const sepoliaResult = normalizePaymentTarget({
      network: sepolia.network,
      asset: sepolia.asset,
      amount: sepolia.amount,
    });
    assert.ok(sepoliaResult.ok);
    if (sepoliaResult.ok) {
      assert.equal(sepoliaResult.value.amount.atomic, 10_000n);
      assert.equal(sepoliaResult.value.amount.decimal, "0.01");
    }
  });

  test("accepts unknown CAIP-2 targets when decimals are supplied", () => {
    const evm = normalizePaymentTarget({
      network: "eip155:1",
      asset: "0x" + "ab".repeat(20),
      amount: "1.5",
      mode: "decimal",
      decimals: 18,
    });
    assert.ok(evm.ok);
    if (evm.ok) {
      assert.equal(evm.value.network.known, false);
      assert.equal(evm.value.network.family, "eip155");
      assert.equal(evm.value.asset.known, false);
      assert.equal(evm.value.asset.id, "0x" + "ab".repeat(20));
      assert.equal(evm.value.amount.atomic, 1_500_000_000_000_000_000n);
      assert.equal(evm.value.amount.decimal, "1.5");
    }

    const solana = normalizePaymentTarget({
      network: SOLANA_MAINNET,
      asset: USDC_SOLANA,
      amount: "1.25",
      decimals: 6,
    });
    assert.ok(solana.ok);
    if (solana.ok) {
      assert.equal(solana.value.network.family, "solana");
      assert.equal(solana.value.asset.id, USDC_SOLANA);
      assert.equal(solana.value.amount.atomic, 1_250_000n);
    }

    const atomicOnly = normalizePaymentTarget({
      network: "eip155:1",
      asset: "0x" + "1".repeat(40),
      amount: "5",
    });
    assert.ok(atomicOnly.ok);
    if (atomicOnly.ok) {
      assert.equal(atomicOnly.value.amount.atomic, 5n);
      assert.equal(atomicOnly.value.amount.decimal, undefined);
      assert.equal(atomicOnly.value.amount.decimals, undefined);
    }

    const zeroScale = normalizePaymentTarget({
      network: "eip155:10",
      asset: "0x" + "2".repeat(40),
      amount: "5",
      mode: "decimal",
      decimals: 0,
    });
    assert.ok(zeroScale.ok);
    if (zeroScale.ok) {
      assert.equal(zeroScale.value.amount.atomic, 5n);
      assert.equal(zeroScale.value.amount.decimal, "5");
    }
  });

  test("reports every malformed field", () => {
    const many = normalizePaymentTarget({
      network: " eip155:0",
      asset: "",
      amount: "-1",
      decimals: 99,
      mode: "nope",
    });
    assert.deepEqual(codes(many), [
      "NETWORK_WHITESPACE",
      "ASSET_EMPTY",
      "AMOUNT_MODE_INVALID",
      "DECIMALS_INVALID",
      "AMOUNT_NEGATIVE",
    ]);

    const assetAndAmount = normalizePaymentTarget({
      network: "base",
      asset: "0x1234",
      amount: "1e6",
    });
    assert.deepEqual(codes(assetAndAmount), ["ASSET_INVALID", "AMOUNT_SCIENTIFIC"]);

    const mismatch = normalizePaymentTarget({
      network: "base",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "1.5",
      decimals: 18,
    });
    assert.deepEqual(codes(mismatch), ["DECIMALS_MISMATCH"]);
    if (!mismatch.ok) assert.match(mismatch.message, /USDC/);

    const mismatchAndSign = normalizePaymentTarget({
      network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "-1",
      decimals: 18,
    });
    assert.deepEqual(codes(mismatchAndSign), ["DECIMALS_MISMATCH", "AMOUNT_NEGATIVE"]);

    const missingScale = normalizePaymentTarget({
      network: "eip155:1",
      asset: "0x" + "1".repeat(40),
      amount: "1.5",
    });
    assert.deepEqual(codes(missingScale), ["DECIMALS_REQUIRED"]);

    const explicitDecimal = normalizePaymentTarget({
      network: "eip155:1",
      asset: "0x" + "1".repeat(40),
      amount: "1.2.3",
      mode: "decimal",
    });
    assert.deepEqual(codes(explicitDecimal), ["DECIMALS_REQUIRED", "AMOUNT_MULTIPLE_DECIMALS"]);

    const badScale = normalizePaymentTarget({
      network: "eip155:1",
      asset: "0x" + "1".repeat(40),
      amount: "1.2.3",
      decimals: 78,
    });
    assert.deepEqual(codes(badScale), ["DECIMALS_INVALID", "AMOUNT_MULTIPLE_DECIMALS"]);

    const networkOnly = normalizePaymentTarget({
      network: "nope",
      asset: "0x" + "1".repeat(40),
      amount: "1.5",
      decimals: 6,
    });
    assert.deepEqual(codes(networkOnly), ["NETWORK_INVALID"]);

    for (const input of [null, [], "kite", 1]) {
      assertFail(normalizePaymentTarget(input), "TARGET_NOT_OBJECT");
    }

    const matching = normalizePaymentTarget({
      network: "base-sepolia",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      amount: "0.01",
      decimals: 6,
    });
    assert.equal(matching.ok, true);
    const zero = normalizePaymentTarget({
      network: "kite",
      asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
      amount: "0",
      mode: "decimal",
    });
    assert.ok(zero.ok);
    if (zero.ok) {
      assert.equal(zero.value.amount.atomic, 0n);
      assert.equal(zero.value.amount.decimal, "0");
    }
  });
});
