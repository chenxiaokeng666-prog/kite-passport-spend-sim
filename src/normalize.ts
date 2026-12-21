/**
 * Normalizes x402 payment targets for later session-policy checks.
 *
 * Networks accept x402 v1 legacy names and CAIP-2 ids. Amounts convert between
 * human decimal strings and uint256 atomic units with bigint arithmetic only,
 * so values above `Number.MAX_SAFE_INTEGER` stay exact. Nothing here signs,
 * broadcasts, or settles a payment.
 */

import {
  findAsset,
  NETWORK_PROFILES,
  type AssetProfile,
  type NetworkFamily,
  type NetworkProfile,
} from "./networks.ts";

/** Largest atomic amount that fits in a uint256 (`2^256 - 1`). */
export const UINT256_MAX = (1n << 256n) - 1n;

/**
 * Largest token `decimals` value accepted by the converters.
 * `10^77 < 2^256` and `10^78` does not, so a one-unit human amount at 77
 * decimals still fits in a uint256 while 78 cannot.
 */
export const MAX_TOKEN_DECIMALS = 77;

const UINT256_EXCLUSIVE = UINT256_MAX + 1n;

const NAMESPACE = /^[-a-z0-9]{3,8}$/;
const REFERENCE = /^[-_a-zA-Z0-9]{1,32}$/;
/** Canonical EIP-155 chain id: no sign, no leading zero, at most 32 digits. */
const CHAIN_ID = /^[1-9][0-9]{0,31}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_EVM = "0x" + "0".repeat(40);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const NOT_FINITE_AMOUNT = /^[+-]?(?:NaN|Infinity)$/;
const SCIENTIFIC_AMOUNT = /^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/;
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export type NetworkNormalizeCode =
  | "NETWORK_NOT_STRING"
  | "NETWORK_EMPTY"
  | "NETWORK_WHITESPACE"
  | "NETWORK_INVALID"
  | "NETWORK_CHAIN_ID_INVALID";

export type AssetNormalizeCode =
  | "ASSET_NOT_STRING"
  | "ASSET_EMPTY"
  | "ASSET_WHITESPACE"
  | "ASSET_INVALID"
  | "ASSET_ZERO_ADDRESS"
  | "ASSET_UNSUPPORTED_FAMILY";

export type AmountNormalizeCode =
  | "AMOUNT_TYPE"
  | "AMOUNT_EMPTY"
  | "AMOUNT_WHITESPACE"
  | "AMOUNT_NEGATIVE"
  | "AMOUNT_NOT_FINITE"
  | "AMOUNT_SCIENTIFIC"
  | "AMOUNT_MULTIPLE_DECIMALS"
  | "AMOUNT_INVALID"
  | "AMOUNT_EXCESS_FRACTION"
  | "AMOUNT_EXCEEDS_UINT256"
  | "DECIMALS_INVALID"
  | "DECIMALS_REQUIRED"
  | "DECIMALS_MISMATCH"
  | "AMOUNT_MODE_INVALID"
  | "AMOUNT_OPTIONS_INVALID";

export type TargetNormalizeCode = "TARGET_NOT_OBJECT";

export type NormalizeCode =
  | NetworkNormalizeCode
  | AssetNormalizeCode
  | AmountNormalizeCode
  | TargetNormalizeCode;

/** Codes `normalizeAsset` can return, including a rejected network argument. */
export type NormalizeAssetCode = AssetNormalizeCode | NetworkNormalizeCode;

export type NormalizeField =
  | "target"
  | "network"
  | "asset"
  | "amount"
  | "decimals"
  | "mode"
  | "options";

export interface NormalizeIssue<C extends string = NormalizeCode> {
  readonly code: C;
  readonly field: NormalizeField;
  readonly message: string;
}

export interface NormalizeSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface NormalizeFailure<C extends string = NormalizeCode> {
  readonly ok: false;
  readonly code: C;
  readonly message: string;
  readonly issues: readonly NormalizeIssue<C>[];
}

export type NormalizeResult<T, C extends string = NormalizeCode> =
  | NormalizeSuccess<T>
  | NormalizeFailure<C>;

export interface NormalizedNetwork {
  /** Canonical CAIP-2 id (`namespace` lowercased; reference case preserved). */
  readonly id: string;
  readonly family: NetworkFamily | "unknown";
  readonly known: boolean;
  /** Set when `id` is one of the built-in profiles (Kite, Base, Base Sepolia). */
  readonly profile?: NetworkProfile;
  /** The string that was normalized, unchanged. */
  readonly input: string;
}

export interface NormalizedAsset {
  /**
   * Comparison form. EVM addresses are lowercased (`0x` + 40 hex chars).
   * Solana mints keep their original base58 case.
   */
  readonly id: string;
  readonly family: NetworkFamily;
  readonly known: boolean;
  readonly profile?: AssetProfile;
  readonly symbol?: string;
  readonly decimals?: number;
}

export type AmountInputMode = "atomic" | "decimal";

export interface NormalizePaymentAmountOptions {
  /**
   * `atomic`: integer atomic units (canonical string or bigint).
   * `decimal`: a human amount scaled by `decimals`.
   * Omit to treat bigint and integer strings as atomic, and strings that
   * contain a decimal point as human amounts.
   */
  readonly mode?: AmountInputMode;
  /** Required for decimal amounts. Also formats `decimal` for atomic amounts. */
  readonly decimals?: number;
}

export interface FormatAtomicOptions {
  /**
   * When true, emit exactly `decimals` fractional digits (`1.500000`).
   * When false or omitted, trim insignificant trailing zeros (`1.5`).
   * Ignored when `decimals` is 0 (the result is an integer string).
   */
  readonly fixed?: boolean;
  /**
   * Emit exactly this many fractional digits, padding with zeros.
   * Fails with `AMOUNT_EXCESS_FRACTION` if that would drop a non-zero digit.
   * Mutually exclusive with `fixed: true` unless it equals `decimals`.
   */
  readonly fractionDigits?: number;
}

export interface NormalizedPaymentAmount {
  readonly atomic: bigint;
  /** Canonical base-10 atomic units (`0` or digits without leading zeros). */
  readonly atomicString: string;
  /** Trimmed human decimal. Present when `decimals` is known. */
  readonly decimal?: string;
  readonly decimals?: number;
}

export interface NormalizedPaymentTarget {
  readonly network: NormalizedNetwork;
  readonly asset: NormalizedAsset;
  readonly amount: NormalizedPaymentAmount;
}

/**
 * Fields read by {@link normalizePaymentTarget}. The function accepts `unknown`
 * and reports `TARGET_NOT_OBJECT` when the value is not a plain object.
 */
export interface PaymentTargetInput {
  readonly network: unknown;
  readonly asset: unknown;
  readonly amount: unknown;
  readonly mode?: AmountInputMode;
  readonly decimals?: number;
}

function fail<C extends string>(
  code: C,
  message: string,
  field: NormalizeField,
): NormalizeFailure<C> {
  return { ok: false, code, message, issues: [{ code, message, field }] };
}

function failAll<C extends string>(
  issues: readonly NormalizeIssue<C>[],
): NormalizeFailure<C> {
  const first = issues[0];
  if (!first) throw new Error("normalize: expected at least one issue");
  return { ok: false, code: first.code, message: first.message, issues };
}

function ok<T>(value: T): NormalizeSuccess<T> {
  return { ok: true, value };
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDecimals(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TOKEN_DECIMALS
  );
}

function isNormalizedNetwork(value: unknown): value is NormalizedNetwork {
  if (!isRecord(value)) return false;
  const family = value.family;
  return (
    typeof value.id === "string" &&
    typeof value.known === "boolean" &&
    (family === "eip155" || family === "solana" || family === "unknown")
  );
}

/**
 * Maps an x402 v1 name or a CAIP-2 id to its canonical CAIP-2 form.
 *
 * Legacy names (`kite`, `kite-mainnet`, `kite-testnet`, `base`, `base-sepolia`)
 * and known CAIP-2 ids are case-insensitive. Unknown ids keep the reference
 * case, so Solana genesis hashes are not rewritten. `eip155` references must
 * be a positive decimal chain id with no leading zeros.
 */
export function normalizeNetwork(
  input: unknown,
): NormalizeResult<NormalizedNetwork, NetworkNormalizeCode> {
  if (typeof input !== "string") {
    return fail(
      "NETWORK_NOT_STRING",
      `network must be a string, received ${typeName(input)}`,
      "network",
    );
  }
  if (input.length === 0) {
    return fail("NETWORK_EMPTY", "network must not be empty", "network");
  }
  if (input !== input.trim() || /\s/.test(input)) {
    return fail(
      "NETWORK_WHITESPACE",
      "network must not contain leading, trailing, or internal whitespace",
      "network",
    );
  }

  const lower = input.toLowerCase();
  for (const profile of NETWORK_PROFILES) {
    if (profile.caip2 === lower || profile.legacyNames.includes(lower)) {
      return ok({
        id: profile.caip2,
        family: profile.family,
        known: true,
        profile,
        input,
      });
    }
  }

  const colon = input.indexOf(":");
  if (colon <= 0 || input.includes(":", colon + 1)) {
    return fail(
      "NETWORK_INVALID",
      "network must be a known x402 name or a CAIP-2 identifier",
      "network",
    );
  }
  const namespace = input.slice(0, colon).toLowerCase();
  const reference = input.slice(colon + 1);

  if (namespace === "eip155") {
    if (CHAIN_ID.test(reference)) {
      return ok({
        id: "eip155:" + reference,
        family: "eip155",
        known: false,
        input,
      });
    }
    if (/^[0-9]+$/.test(reference) || REFERENCE.test(reference)) {
      return fail(
        "NETWORK_CHAIN_ID_INVALID",
        "eip155 chain id must be a positive decimal integer without leading zeros",
        "network",
      );
    }
    return fail(
      "NETWORK_INVALID",
      "network must be a known x402 name or a CAIP-2 identifier",
      "network",
    );
  }

  if (!NAMESPACE.test(namespace) || !REFERENCE.test(reference)) {
    return fail(
      "NETWORK_INVALID",
      "network must be a known x402 name or a CAIP-2 identifier",
      "network",
    );
  }
  const family: NetworkFamily | "unknown" =
    namespace === "solana" ? "solana" : "unknown";
  return ok({ id: namespace + ":" + reference, family, known: false, input });
}

function resolveNetworkInput(
  network: unknown,
): NormalizeResult<NormalizedNetwork, NetworkNormalizeCode> {
  if (isNormalizedNetwork(network)) return normalizeNetwork(network.id);
  return normalizeNetwork(network);
}

function shallowAssetIssue(
  asset: unknown,
): NormalizeIssue<AssetNormalizeCode> | undefined {
  if (typeof asset !== "string") {
    return {
      code: "ASSET_NOT_STRING",
      field: "asset",
      message: `asset must be a string, received ${typeName(asset)}`,
    };
  }
  if (asset.length === 0) {
    return { code: "ASSET_EMPTY", field: "asset", message: "asset must not be empty" };
  }
  if (asset !== asset.trim() || /\s/.test(asset)) {
    return {
      code: "ASSET_WHITESPACE",
      field: "asset",
      message: "asset must not contain leading, trailing, or internal whitespace",
    };
  }
  return undefined;
}

function assetValue(
  id: string,
  family: NetworkFamily,
  profile: AssetProfile | undefined,
): NormalizedAsset {
  if (!profile) return { id, family, known: false };
  return {
    id,
    family,
    known: true,
    profile,
    symbol: profile.symbol,
    decimals: profile.decimals,
  };
}

function normalizeAssetForNetwork(
  asset: unknown,
  net: NormalizedNetwork,
): NormalizeResult<NormalizedAsset, AssetNormalizeCode> {
  const shallow = shallowAssetIssue(asset);
  if (shallow) return fail(shallow.code, shallow.message, shallow.field);
  const text = asset as string;

  if (net.family === "eip155") {
    if (!EVM_ADDRESS.test(text)) {
      return fail(
        "ASSET_INVALID",
        "asset must be a 20-byte EVM address (0x and 40 hex characters)",
        "asset",
      );
    }
    const id = text.toLowerCase();
    if (id === ZERO_EVM) {
      return fail("ASSET_ZERO_ADDRESS", "asset must not be the zero address", "asset");
    }
    return ok(assetValue(id, "eip155", findAsset(net.profile, id)));
  }

  if (net.family === "solana") {
    if (!BASE58.test(text)) {
      return fail("ASSET_INVALID", "asset must be a base58 SPL mint (32 to 44 characters)", "asset");
    }
    return ok(assetValue(text, "solana", findAsset(net.profile, text)));
  }

  return fail(
    "ASSET_UNSUPPORTED_FAMILY",
    `asset normalization is not defined for the ${net.family} network family`,
    "asset",
  );
}

/**
 * Validates an asset id against a network.
 *
 * `network` may be a legacy name, a CAIP-2 id, or the value returned by
 * {@link normalizeNetwork}. EVM ids compare in lowercase. Solana mints are
 * case-sensitive. Known Kite and Base tokens include their symbol and decimals.
 */
export function normalizeAsset(
  asset: unknown,
  network: unknown,
): NormalizeResult<NormalizedAsset, NormalizeAssetCode> {
  const net = resolveNetworkInput(network);
  if (!net.ok) return net;
  return normalizeAssetForNetwork(asset, net.value);
}

type AmountShapeCode =
  | "AMOUNT_EMPTY"
  | "AMOUNT_WHITESPACE"
  | "AMOUNT_NEGATIVE"
  | "AMOUNT_NOT_FINITE"
  | "AMOUNT_SCIENTIFIC"
  | "AMOUNT_MULTIPLE_DECIMALS"
  | "AMOUNT_INVALID";

function amountShapeMessage(code: AmountShapeCode): string {
  switch (code) {
    case "AMOUNT_EMPTY":
      return "amount must not be empty";
    case "AMOUNT_WHITESPACE":
      return "amount must not contain whitespace";
    case "AMOUNT_NEGATIVE":
      return "amount must not be negative";
    case "AMOUNT_NOT_FINITE":
      return "amount must not be NaN or Infinity";
    case "AMOUNT_SCIENTIFIC":
      return "amount must not use scientific notation";
    case "AMOUNT_MULTIPLE_DECIMALS":
      return "amount must contain at most one decimal point";
    case "AMOUNT_INVALID":
      return "amount must be a canonical base-10 decimal string or a bigint";
  }
}

/**
 * Classifies a string that cannot be scaled. `undefined` means the text is a
 * canonical non-negative decimal (`0`, `1`, `10.50`) with a single dot at most.
 */
function prepareDecimalString(text: string): AmountShapeCode | undefined {
  if (text.length === 0) return "AMOUNT_EMPTY";
  if (/\s/.test(text)) return "AMOUNT_WHITESPACE";
  if (NOT_FINITE_AMOUNT.test(text)) return "AMOUNT_NOT_FINITE";
  if (SCIENTIFIC_AMOUNT.test(text)) {
    return text.startsWith("-") ? "AMOUNT_NEGATIVE" : "AMOUNT_SCIENTIFIC";
  }
  if (text.startsWith("-")) return "AMOUNT_NEGATIVE";
  let dots = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 46) dots++;
  }
  if (dots > 1) return "AMOUNT_MULTIPLE_DECIMALS";
  if (!CANONICAL_DECIMAL.test(text)) return "AMOUNT_INVALID";
  return undefined;
}

function rejectAmountType(amount: unknown): NormalizeFailure<AmountNormalizeCode> {
  if (typeof amount === "number" && !Number.isFinite(amount)) {
    return fail("AMOUNT_NOT_FINITE", amountShapeMessage("AMOUNT_NOT_FINITE"), "amount");
  }
  return fail(
    "AMOUNT_TYPE",
    `amount must be a decimal string or bigint, received ${typeName(amount)}`,
    "amount",
  );
}

function exceed(): NormalizeFailure<AmountNormalizeCode> {
  return fail("AMOUNT_EXCEEDS_UINT256", "amount exceeds the uint256 range", "amount");
}

function decimalsMessage(): string {
  return `decimals must be a safe integer from 0 to ${MAX_TOKEN_DECIMALS}`;
}

function requireDecimals(
  decimals: unknown,
): NormalizeResult<number, AmountNormalizeCode> {
  if (validDecimals(decimals)) return ok(decimals);
  return fail("DECIMALS_INVALID", decimalsMessage(), "decimals");
}

/** Scales a non-negative whole token count by `10^decimals`, rejecting uint256 overflow. */
function scaleWhole(
  whole: bigint,
  decimals: number,
): NormalizeResult<bigint, AmountNormalizeCode> {
  if (whole < 0n) {
    return fail("AMOUNT_NEGATIVE", amountShapeMessage("AMOUNT_NEGATIVE"), "amount");
  }
  if (decimals === 0) {
    if (whole > UINT256_MAX) return exceed();
    return ok(whole);
  }
  const factor = 10n ** BigInt(decimals);
  if (whole > UINT256_MAX / factor) return exceed();
  return ok(whole * factor);
}

/**
 * Converts an already-canonical decimal string. Fraction length is checked
 * before any bigint allocation so a huge input cannot be constructed twice.
 */
function parsePreparedDecimal(
  text: string,
  decimals: number,
): NormalizeResult<bigint, AmountNormalizeCode> {
  const dot = text.indexOf(".");
  const intPart = dot === -1 ? text : text.slice(0, dot);
  const fracPart = dot === -1 ? "" : text.slice(dot + 1);
  if (fracPart.length > decimals) {
    return fail(
      "AMOUNT_EXCESS_FRACTION",
      `fractional digits exceed the ${decimals} allowed decimals`,
      "amount",
    );
  }
  // Any integer with 79 digits is at least 10^78, which is greater than 2^256.
  // Scaling by `decimals` adds that many digits, so reject before `BigInt`.
  if (intPart !== "0" && intPart.length + decimals >= 79) return exceed();
  const scale = 10n ** BigInt(decimals);
  const whole = BigInt(intPart) * scale;
  const fractional =
    fracPart.length === 0
      ? 0n
      : BigInt(fracPart) * 10n ** BigInt(decimals - fracPart.length);
  const atomic = whole + fractional;
  if (atomic > UINT256_MAX) return exceed();
  return ok(atomic);
}

/**
 * Parses a human decimal amount into atomic units.
 *
 * `amount` is a canonical decimal string (`"1.25"`, `"0.01"`) or a bigint
 * whole-token count (`2n` at 6 decimals is `2_000_000n`). `decimals` is the
 * token's decimal places, from 0 through 77. Leading zeros, signs, blank
 * space, scientific notation, and a second decimal point are rejected.
 */
export function parseDecimalAmount(
  amount: unknown,
  decimals: unknown,
): NormalizeResult<bigint, AmountNormalizeCode> {
  const dec = requireDecimals(decimals);
  if (!dec.ok) return dec;
  if (typeof amount === "bigint") return scaleWhole(amount, dec.value);
  if (typeof amount !== "string") return rejectAmountType(amount);
  const shape = prepareDecimalString(amount);
  if (shape) return fail(shape, amountShapeMessage(shape), "amount");
  return parsePreparedDecimal(amount, dec.value);
}

/**
 * Parses an atomic uint256. Accepts a canonical integer string or a bigint.
 * A decimal point is too precise for 0 decimal places and is rejected.
 */
export function parseAtomicAmount(
  amount: unknown,
): NormalizeResult<bigint, AmountNormalizeCode> {
  if (typeof amount === "bigint") return scaleWhole(amount, 0);
  if (typeof amount !== "string") return rejectAmountType(amount);
  const shape = prepareDecimalString(amount);
  if (shape) return fail(shape, amountShapeMessage(shape), "amount");
  return parsePreparedDecimal(amount, 0);
}

function formatTrimmed(atomic: bigint, decimals: number): string {
  if (decimals === 0) return atomic.toString();
  const padded = atomic.toString().padStart(decimals + 1, "0");
  const intPart = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, "");
  return frac.length === 0 ? intPart : `${intPart}.${frac}`;
}

function formatFixed(
  atomic: bigint,
  decimals: number,
  fractionDigits: number,
): NormalizeResult<string, AmountNormalizeCode> {
  if (decimals === 0) return ok(atomic.toString());
  const padded = atomic.toString().padStart(decimals + 1, "0");
  const intPart = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals);
  if (/[1-9]/.test(frac.slice(fractionDigits))) {
    return fail(
      "AMOUNT_EXCESS_FRACTION",
      `fixed precision of ${fractionDigits} digits would drop a non-zero fraction`,
      "amount",
    );
  }
  if (fractionDigits === 0) return ok(intPart);
  return ok(`${intPart}.${frac.slice(0, fractionDigits)}`);
}

function resolveFormatPrecision(
  decimals: number,
  options: unknown,
): NormalizeResult<number | undefined, AmountNormalizeCode> {
  if (options === undefined) return ok(undefined);
  if (!isRecord(options)) {
    return fail("AMOUNT_OPTIONS_INVALID", "format options must be an object", "options");
  }
  const fixed = options.fixed;
  const fractionDigits = options.fractionDigits;
  if (fixed !== undefined && typeof fixed !== "boolean") {
    return fail("AMOUNT_OPTIONS_INVALID", "fixed must be a boolean", "options");
  }
  if (
    fractionDigits !== undefined &&
    (typeof fractionDigits !== "number" ||
      !Number.isSafeInteger(fractionDigits) ||
      fractionDigits < 0 ||
      fractionDigits > decimals)
  ) {
    return fail(
      "AMOUNT_OPTIONS_INVALID",
      `fractionDigits must be an integer from 0 to ${decimals}`,
      "options",
    );
  }
  if (fixed === true && fractionDigits !== undefined && fractionDigits !== decimals) {
    return fail(
      "AMOUNT_OPTIONS_INVALID",
      "fixed: true conflicts with fractionDigits unless it equals decimals",
      "options",
    );
  }
  if (typeof fractionDigits === "number") return ok(fractionDigits);
  if (fixed === true) return ok(decimals);
  return ok(undefined);
}

/**
 * Formats atomic units as a human decimal string.
 * The default form trims insignificant trailing zeros. `fixed` or
 * `fractionDigits` selects a fixed width instead of rounding.
 */
export function formatAtomicAmount(
  amount: unknown,
  decimals: unknown,
  options?: unknown,
): NormalizeResult<string, AmountNormalizeCode> {
  const dec = requireDecimals(decimals);
  if (!dec.ok) return dec;
  const precision = resolveFormatPrecision(dec.value, options);
  if (!precision.ok) return precision;
  const atomic = parseAtomicAmount(amount);
  if (!atomic.ok) return atomic;
  if (precision.value === undefined) return ok(formatTrimmed(atomic.value, dec.value));
  return formatFixed(atomic.value, dec.value, precision.value);
}

function packageAmount(
  atomic: bigint,
  decimals: number | undefined,
): NormalizeSuccess<NormalizedPaymentAmount> {
  const atomicString = atomic.toString();
  if (decimals === undefined) return ok({ atomic, atomicString });
  return ok({
    atomic,
    atomicString,
    decimal: formatTrimmed(atomic, decimals),
    decimals,
  });
}

interface ResolvedAmountOptions {
  readonly mode?: AmountInputMode;
  readonly decimals?: number;
}

function resolveAmountOptions(
  options: unknown,
): NormalizeResult<ResolvedAmountOptions, AmountNormalizeCode> {
  if (options === undefined) return ok({});
  if (!isRecord(options)) {
    return fail("AMOUNT_OPTIONS_INVALID", "amount options must be an object", "options");
  }
  const mode = options.mode;
  const decimals = options.decimals;
  if (mode !== undefined && mode !== "atomic" && mode !== "decimal") {
    return fail(
      "AMOUNT_MODE_INVALID",
      'amount mode must be "atomic" or "decimal"',
      "mode",
    );
  }
  if (decimals !== undefined && !validDecimals(decimals)) {
    return fail("DECIMALS_INVALID", decimalsMessage(), "decimals");
  }
  return ok({
    ...(mode === "atomic" || mode === "decimal" ? { mode } : {}),
    ...(validDecimals(decimals) ? { decimals } : {}),
  });
}

/** True when `amount` is a well-formed human decimal (it contains one dot). */
function isAutoDecimal(amount: unknown): boolean {
  return (
    typeof amount === "string" &&
    amount.includes(".") &&
    prepareDecimalString(amount) === undefined
  );
}

function amountProblem(
  amount: unknown,
): NormalizeIssue<AmountNormalizeCode> | undefined {
  if (typeof amount === "bigint") return undefined;
  if (typeof amount !== "string") {
    const rejected = rejectAmountType(amount);
    return rejected.issues[0];
  }
  const shape = prepareDecimalString(amount);
  if (!shape) return undefined;
  return { code: shape, field: "amount", message: amountShapeMessage(shape) };
}

/**
 * Normalizes one payment amount to atomic units.
 *
 * Integer strings and bigints are atomic unless `mode` is `"decimal"`.
 * Strings that contain a decimal point are human amounts and need `decimals`
 * (from the caller or, via {@link normalizePaymentTarget}, from the asset profile).
 */
export function normalizePaymentAmount(
  amount: unknown,
  options?: unknown,
): NormalizeResult<NormalizedPaymentAmount, AmountNormalizeCode> {
  const resolved = resolveAmountOptions(options);
  if (!resolved.ok) return resolved;
  const mode = resolved.value.mode;
  const decimals = resolved.value.decimals;

  if (mode === "atomic") {
    const atomic = parseAtomicAmount(amount);
    if (!atomic.ok) return atomic;
    return packageAmount(atomic.value, decimals);
  }

  if (mode === "decimal" || (mode === undefined && isAutoDecimal(amount))) {
    if (decimals === undefined) {
      const problem = amountProblem(amount);
      if (problem) return fail(problem.code, problem.message, problem.field);
      return fail(
        "DECIMALS_REQUIRED",
        "decimals are required to parse a decimal amount",
        "decimals",
      );
    }
    const atomic =
      typeof amount === "bigint"
        ? scaleWhole(amount, decimals)
        : parseDecimalAmount(amount, decimals);
    if (!atomic.ok) return atomic;
    return packageAmount(atomic.value, decimals);
  }

  const atomic = parseAtomicAmount(amount);
  if (!atomic.ok) return atomic;
  return packageAmount(atomic.value, decimals);
}

function pushFailure(
  bucket: NormalizeIssue<NormalizeCode>[],
  failure: NormalizeFailure<string>,
): void {
  for (const issue of failure.issues) {
    bucket.push({ code: issue.code as NormalizeCode, field: issue.field, message: issue.message });
  }
}

/**
 * Normalizes `network`, `asset`, and `amount` together.
 *
 * Decimal amounts use the asset profile's decimals when the token is known
 * (Kite USDC.e and pieUSD, Base and Base Sepolia USDC). An explicit `decimals`
 * value must match that profile. Every rejected field is returned in `issues`.
 */
export function normalizePaymentTarget(
  input: unknown,
): NormalizeResult<NormalizedPaymentTarget, NormalizeCode> {
  if (!isRecord(input)) {
    return fail(
      "TARGET_NOT_OBJECT",
      "payment target must be an object with network, asset, and amount",
      "target",
    );
  }

  const issues: NormalizeIssue<NormalizeCode>[] = [];
  const networkResult = resolveNetworkInput(input.network);
  if (!networkResult.ok) pushFailure(issues, networkResult);

  let assetResult: NormalizeResult<NormalizedAsset, AssetNormalizeCode> | undefined;
  if (networkResult.ok) {
    assetResult = normalizeAssetForNetwork(input.asset, networkResult.value);
    if (!assetResult.ok) pushFailure(issues, assetResult);
  } else {
    const shallow = shallowAssetIssue(input.asset);
    if (shallow) issues.push(shallow);
  }

  const profileDecimals =
    assetResult?.ok && assetResult.value.decimals !== undefined
      ? assetResult.value.decimals
      : undefined;

  const modeRaw = input.mode;
  let mode: AmountInputMode | undefined;
  let modeInvalid = false;
  if (modeRaw !== undefined && modeRaw !== "atomic" && modeRaw !== "decimal") {
    issues.push({
      code: "AMOUNT_MODE_INVALID",
      field: "mode",
      message: 'amount mode must be "atomic" or "decimal"',
    });
    modeInvalid = true;
  } else if (modeRaw === "atomic" || modeRaw === "decimal") {
    mode = modeRaw;
  }

  const decimalsRaw = input.decimals;
  let decimals: number | undefined;
  let decimalsBroken = false;
  if (decimalsRaw !== undefined && !validDecimals(decimalsRaw)) {
    issues.push({
      code: "DECIMALS_INVALID",
      field: "decimals",
      message: decimalsMessage(),
    });
    decimalsBroken = true;
  } else if (validDecimals(decimalsRaw)) {
    if (profileDecimals !== undefined && decimalsRaw !== profileDecimals) {
      const symbol =
        assetResult?.ok && assetResult.value.symbol ? assetResult.value.symbol : "the asset";
      issues.push({
        code: "DECIMALS_MISMATCH",
        field: "decimals",
        message: `decimals ${decimalsRaw} do not match the ${profileDecimals} decimals of ${symbol}`,
      });
      decimalsBroken = true;
    } else {
      decimals = decimalsRaw;
    }
  } else if (profileDecimals !== undefined) {
    decimals = profileDecimals;
  }

  let amountResult: NormalizeResult<NormalizedPaymentAmount, AmountNormalizeCode> | undefined;
  const usableDecimals = !decimalsBroken && decimals !== undefined ? decimals : undefined;

  if (modeInvalid) {
    amountResult = normalizePaymentAmount(
      input.amount,
      usableDecimals === undefined ? undefined : { decimals: usableDecimals },
    );
  } else if (mode === "decimal") {
    if (usableDecimals === undefined) {
      if (!decimalsBroken) {
        issues.push({
          code: "DECIMALS_REQUIRED",
          field: "decimals",
          message: "decimals are required to parse a decimal amount",
        });
      }
      const problem = amountProblem(input.amount);
      if (problem) issues.push(problem);
    } else {
      amountResult = normalizePaymentAmount(input.amount, {
        mode: "decimal",
        decimals: usableDecimals,
      });
    }
  } else if (mode === "atomic") {
    amountResult = normalizePaymentAmount(
      input.amount,
      usableDecimals === undefined
        ? { mode: "atomic" }
        : { mode: "atomic", decimals: usableDecimals },
    );
  } else if (isAutoDecimal(input.amount)) {
    if (usableDecimals === undefined) {
      if (!decimalsBroken) {
        issues.push({
          code: "DECIMALS_REQUIRED",
          field: "decimals",
          message: "decimals are required to parse a decimal amount",
        });
      }
    } else {
      amountResult = normalizePaymentAmount(input.amount, {
        mode: "decimal",
        decimals: usableDecimals,
      });
    }
  } else {
    amountResult = normalizePaymentAmount(
      input.amount,
      usableDecimals === undefined ? undefined : { decimals: usableDecimals },
    );
  }

  if (amountResult && !amountResult.ok) pushFailure(issues, amountResult);
  if (issues.length > 0) return failAll(issues);
  if (!networkResult.ok || !assetResult?.ok || !amountResult?.ok) {
    throw new Error("normalizePaymentTarget missed a validation issue");
  }
  return ok({
    network: networkResult.value,
    asset: assetResult.value,
    amount: amountResult.value,
  });
}
