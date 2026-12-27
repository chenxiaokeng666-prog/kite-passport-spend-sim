#!/usr/bin/env node
/**
 * Command-line simulator: `simulate --policy p.json --calls calls.jsonl`.
 *
 * Reads a session policy and a JSONL file of paid calls (x402 challenges),
 * runs every call in order through a {@link SessionLedger}, and prints each
 * decision either as human-readable text (default) or as one JSON document
 * (`--json`). Offline only: nothing is signed, paid, or sent over the network.
 *
 * See docs/CLI.md for the input formats, output formats and exit codes.
 */

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { parseChallengeObject, parseChallengeResponse } from "./challenge.ts";
import { evaluatePaymentCall, type PaymentCall } from "./evaluator.ts";
import { dirname, join, basename } from "node:path";
import { SessionLedger, type LedgerOutcome } from "./ledger.ts";
import {
  parseScenario,
  renderScenarioGolden,
  runScenario,
  ScenarioError,
} from "./scenario.ts";
import { formatAtomicAmount } from "./normalize.ts";
import { parseSettlementReceipt, verifySettlementReceipt, type ReceiptVerification } from "./receipt.ts";
import { checkSettlementOnChain, type OnchainCheckResult } from "./onchain.ts";
import { exportReport, type ReportFormat } from "./report-export.ts";
import { validateSessionPolicy, type ValidatedSessionPolicy } from "./policy.ts";

export const VERSION = "0.1.0";

/** Exit codes returned by {@link runCli}. */
export const EXIT_OK = 0;
export const EXIT_DENIED = 1;
export const EXIT_USAGE = 2;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = [
  "Usage: kite-passport-spend-sim simulate --policy <policy.json> --calls <calls.jsonl> [options]",
  "       kite-passport-spend-sim scenario <scenario.json>... [--check-golden] [--json]",
  "       kite-passport-spend-sim verify-receipt --challenge <file> --receipt <file> [options]",
  "       kite-passport-spend-sim check-settlement --receipt <file> [--rpc-url <url>|--rpc-response <file>] [options]",
  "       kite-passport-spend-sim export-report --input <file> --format csv|markdown [--output <file>]",
  "",
  "Simulate a Kite Agent Passport spending session offline: each JSONL line is a",
  "paid call (an x402 challenge) decided in order by the session ledger.",
  "",
  "Options:",
  "  -p, --policy <file>    Session policy JSON file (required)",
  "  -c, --calls <file>     JSONL file of calls, one JSON object per line (required)",
  "      --json             Print one JSON document instead of human-readable text",
  "      --now <time>       Default evaluation time for lines without a timestamp",
  "                         (epoch ms or ISO 8601). Default: the policy createdAt",
  "      --decimals <n>     Decimals used to scale human policy limits (default 6)",
  "      --amount-mode <m>  How integer policy limits are read: decimal | atomic",
  "  -h, --help             Show this help and exit",
  "  -V, --version          Show the version and exit",
  "",
  "verify-receipt options:",
  "      --challenge <file> Challenge JSON, JSON text, or base64 PAYMENT-REQUIRED value",
  "      --receipt <file>   Receipt JSON, base64 PAYMENT-RESPONSE value, or",
  "                         { headers, body } response JSON",
  "      --requirement <n>  accepts[] index of the requirement that was paid",
  "      --require-amount   Fail when the receipt does not state the settled amount",
  "      --require-pay-to   Fail when the receipt does not echo payTo",
  "      --json             Print one JSON document",
  "  verify-receipt exit codes: 0 verified, 1 not verified, 2 usage or input error",
  "",
  "check-settlement options (optional, read-only Kite RPC; never signs or sends):",
  "      --receipt <file>       Settlement receipt used for the transaction and network",
  "      --challenge <file>     Optional challenge; expected asset, payTo and amount come from it",
  "      --tx <hash>            Transaction hash when no receipt file is given",
  "      --network <id>         Kite network when no receipt file is given",
  "      --rpc-url <url>        JSON-RPC URL for a live read-only lookup",
  "      --rpc-response <file>  Mock JSON-RPC responses keyed by method (no network)",
  "      --json                 Print one JSON document",
  "  Without --rpc-url or --rpc-response the check is skipped.",
  "  check-settlement exit codes: 0 confirmed or skipped, 1 mismatch/not found/failed/malformed, 2 usage or input error",
  "",
  "export-report options:",
  "      --input <file>         JSON from simulate, verify-receipt, or check-settlement",
  "      --format <fmt>         csv or markdown",
  "      --output <file>        Write the export to a file instead of stdout",
  "",
  "Exit codes:",
  "  0  every call was allowed (recorded dry runs count as allowed)",
  "  1  at least one call was denied or rejected",
  "  2  usage or input error (missing args, unreadable file, malformed JSON, ...)",
  "",
].join("\n");

class InputError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readTextFile(path: string, label: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new InputError("cannot read " + label + " file " + JSON.stringify(path) + (code ? " (" + code + ")" : ""));
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Epoch milliseconds from a non-negative safe integer or an ISO 8601 string. */
function parseTime(value: unknown, where: string): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    throw new InputError(where + ": timestamp must be a non-negative integer of epoch milliseconds");
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      if (Number.isSafeInteger(n)) return n;
    } else {
      const t = Date.parse(value);
      if (Number.isFinite(t) && t >= 0 && /^\d{4}-\d{2}-\d{2}/.test(value)) return t;
    }
  }
  throw new InputError(where + ": invalid timestamp " + JSON.stringify(value));
}

function loadPolicy(
  path: string,
  options: { decimals?: number; amountMode?: "decimal" | "atomic"; nowMs?: number },
): ValidatedSessionPolicy {
  const text = readTextFile(path, "policy");
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(text));
  } catch (err) {
    throw new InputError("policy file " + JSON.stringify(path) + " is not valid JSON: " + (err as Error).message);
  }
  const result = validateSessionPolicy(raw, {
    ...(options.decimals !== undefined ? { decimals: options.decimals } : {}),
    ...(options.amountMode !== undefined ? { amountMode: options.amountMode } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  if (!result.ok) {
    const lines = result.issues.map((i) => "  - " + i.code + (i.path ? " at " + i.path : "") + ": " + i.message);
    throw new InputError("invalid session policy in " + JSON.stringify(path) + ":\n" + lines.join("\n"));
  }
  return result.policy;
}

interface SimCall {
  readonly line: number;
  readonly call: PaymentCall;
  readonly nowMs?: number;
  readonly caller?: string;
  readonly idempotencyKey?: string;
  /** False for a dry run: evaluated against current spend but not recorded. */
  readonly recorded: boolean;
  readonly challengeIssues: readonly string[];
}

const CALL_FIELDS = new Set([
  "url",
  "method",
  "redirected",
  "caller",
  "challenge",
  "response",
  "paymentRequired",
  "timestamp",
  "timestampMs",
  "nowMs",
  "idempotencyKey",
  "recorded",
]);

/**
 * Turns the challenge part of one line into a PaymentCall challenge.
 * A challenge that fails validation is still passed on as a raw object so the
 * evaluator records the matching denial; only structural input errors throw.
 */
function challengeOf(rec: Record<string, unknown>, where: string): { challenge: unknown; issues: string[] } {
  const sources = ["challenge", "response", "paymentRequired"].filter((k) => rec[k] !== undefined);
  if (sources.length > 1) {
    throw new InputError(where + ": give only one of challenge, response, paymentRequired");
  }
  const issues: string[] = [];
  const collect = (list: readonly { code: string; path: string; severity?: string }[]) => {
    for (const i of list) issues.push(i.code + (i.path ? " at " + i.path : ""));
  };

  if (rec["paymentRequired"] !== undefined) {
    const header = rec["paymentRequired"];
    if (typeof header !== "string") throw new InputError(where + ": paymentRequired must be a base64 string");
    const parsed = parseChallengeResponse({ status: 402, headers: { "payment-required": header } });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }

  if (rec["response"] !== undefined) {
    const resp = rec["response"];
    if (!isRecord(resp)) throw new InputError(where + ": response must be an object with status, headers and/or body");
    for (const k of Object.keys(resp)) {
      if (!["status", "headers", "body"].includes(k)) throw new InputError(where + ": unknown response field " + JSON.stringify(k));
    }
    if (typeof resp["status"] !== "number") throw new InputError(where + ": response.status must be a number");
    const parsed = parseChallengeResponse({
      status: resp["status"],
      ...(isRecord(resp["headers"]) ? { headers: resp["headers"] as Record<string, string> } : {}),
      ...(resp["body"] !== undefined ? { body: resp["body"] } : {}),
    });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }

  const ch = rec["challenge"];
  if (ch === undefined) return { challenge: undefined, issues };
  if (typeof ch === "string") {
    // A JSON text body (v1) or a base64 PAYMENT-REQUIRED value (v2).
    const trimmed = ch.trim();
    const parsed = trimmed.startsWith("{")
      ? parseChallengeResponse({ status: 402, body: ch })
      : parseChallengeResponse({ status: 402, headers: { "payment-required": ch } });
    collect(parsed.issues);
    return { challenge: parsed.challenge ?? { accepts: [] }, issues };
  }
  if (!isRecord(ch)) throw new InputError(where + ": challenge must be an object or a string");
  if (Array.isArray(ch["requirements"]) && ch["x402Version"] === undefined) {
    // Already a ParsedChallenge.
    return { challenge: ch, issues };
  }
  const parsed = parseChallengeObject(ch);
  collect(parsed.issues);
  return { challenge: parsed.challenge ?? ch, issues };
}

function parseCallLine(text: string, line: number, defaultNowMs: number): SimCall {
  const where = "calls line " + line;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new InputError(where + ": malformed JSON: " + (err as Error).message);
  }
  if (!isRecord(value)) throw new InputError(where + ": each line must be a JSON object");
  for (const k of Object.keys(value)) {
    if (!CALL_FIELDS.has(k)) throw new InputError(where + ": unknown field " + JSON.stringify(k));
  }

  const call: Record<string, unknown> = {};
  for (const k of ["url", "method"] as const) {
    if (value[k] !== undefined) {
      if (typeof value[k] !== "string") throw new InputError(where + ": " + k + " must be a string");
      call[k] = value[k];
    }
  }
  if (value["redirected"] !== undefined) {
    if (typeof value["redirected"] !== "boolean") throw new InputError(where + ": redirected must be a boolean");
    call["redirected"] = value["redirected"];
  }
  let caller: string | undefined;
  if (value["caller"] !== undefined) {
    if (typeof value["caller"] !== "string") throw new InputError(where + ": caller must be a string");
    caller = value["caller"];
  }
  let idempotencyKey: string | undefined;
  if (value["idempotencyKey"] !== undefined) {
    if (typeof value["idempotencyKey"] !== "string") throw new InputError(where + ": idempotencyKey must be a string");
    idempotencyKey = value["idempotencyKey"];
  }
  let recorded = true;
  if (value["recorded"] !== undefined) {
    if (typeof value["recorded"] !== "boolean") throw new InputError(where + ": recorded must be a boolean");
    recorded = value["recorded"];
  }

  const times = ["timestamp", "timestampMs", "nowMs"].filter((k) => value[k] !== undefined);
  if (times.length > 1) throw new InputError(where + ": give only one of timestamp, timestampMs, nowMs");
  const nowMs = times.length === 1 ? parseTime(value[times[0]!], where) : defaultNowMs;

  const { challenge, issues } = challengeOf(value, where);
  if (challenge !== undefined) call["challenge"] = challenge;

  return {
    line,
    call: call as PaymentCall,
    nowMs,
    ...(caller !== undefined ? { caller } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    recorded,
    challengeIssues: issues,
  };
}

function loadCalls(path: string, defaultNowMs: number): SimCall[] {
  const text = stripBom(readTextFile(path, "calls"));
  const out: SimCall[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.trim() === "") continue;
    out.push(parseCallLine(raw, i + 1, defaultNowMs));
  }
  return out;
}

interface StepReport {
  readonly index: number;
  readonly line: number;
  readonly outcome: "recorded" | "replayed" | "rejected" | "dry_run";
  readonly decision: "allow" | "deny";
  readonly charged: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly hint?: string;
  readonly rejection?: string;
  readonly url?: string;
  readonly method?: string;
  readonly idempotencyKey?: string;
  readonly nowMs: number;
  readonly amountAtomic: bigint;
  readonly spentAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
  readonly networkId?: string;
  readonly asset?: string;
  readonly payTo?: string;
  readonly seq?: number;
  readonly challengeIssues: readonly string[];
}

interface Simulation {
  readonly steps: StepReport[];
  readonly assetTotals: ReturnType<SessionLedger["assetTotals"]>;
}

function simulate(policy: ValidatedSessionPolicy, calls: readonly SimCall[]): Simulation {
  const ledger = new SessionLedger(policy);
  const steps: StepReport[] = [];
  calls.forEach((c, i) => {
    const nowMs = c.nowMs ?? policy.createdAtMs;
    let outcomeName: StepReport["outcome"];
    let outcome: LedgerOutcome | undefined;
    let result;
    let charged = false;
    let entry;
    if (c.recorded) {
      outcome = ledger.pay(c.call, {
        nowMs,
        ...(c.caller !== undefined ? { caller: c.caller } : {}),
        ...(c.idempotencyKey !== undefined ? { idempotencyKey: c.idempotencyKey } : {}),
      });
      outcomeName = outcome.outcome;
      result = outcome.result;
      charged = outcome.charged;
      entry = outcome.entry;
    } else {
      outcomeName = "dry_run";
      result = evaluatePaymentCall(policy, c.call, {
        nowMs,
        spentAtomic: ledger.spentAtomic,
        ...(c.caller !== undefined ? { caller: c.caller } : {}),
      });
    }
    const ch = c.call.challenge as unknown;
    const resource = isRecord(ch) && typeof ch["resource"] === "string" ? (ch["resource"] as string) : undefined;
    const url = typeof c.call.url === "string" ? c.call.url : (entry?.url ?? resource);
    const base = {
      index: i + 1,
      line: c.line,
      outcome: outcomeName,
      charged,
      ...(url !== undefined ? { url } : {}),
      method: (typeof c.call.method === "string" ? c.call.method : "GET").toUpperCase(),
      ...(c.idempotencyKey !== undefined ? { idempotencyKey: c.idempotencyKey } : {}),
      nowMs,
      spentAtomic: ledger.spentAtomic,
      remainingBudgetAtomic: ledger.remainingBudgetAtomic,
      ...(entry !== undefined && outcomeName !== "rejected" ? { seq: entry.seq } : {}),
      challengeIssues: c.challengeIssues,
    };
    if (result.decision === "allow") {
      const req = result.selectedRequirement;
      steps.push({
        ...base,
        decision: "allow",
        amountAtomic: result.amountAtomic,
        networkId: req.networkId ?? req.network,
        asset: req.asset,
        payTo: req.payTo,
      });
    } else {
      steps.push({
        ...base,
        decision: "deny",
        amountAtomic: 0n,
        code: result.code,
        reason: result.details.reason,
        message: result.message,
        hint: result.hint,
        ...(outcome?.outcome === "rejected" ? { rejection: outcome.rejection } : {}),
      });
    }
  });
  return { steps, assetTotals: ledger.assetTotals() };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
}

function humanAmount(atomic: bigint, decimals: number): string {
  const f = formatAtomicAmount(atomic, decimals);
  return (f.ok ? f.value : atomic.toString()) + " (" + atomic.toString() + " atomic)";
}

function renderHuman(
  policy: ValidatedSessionPolicy,
  steps: readonly StepReport[],
  summary: Summary,
): string {
  const d = policy.decimals;
  const out: string[] = [];
  out.push(
    "Session " + (policy.sessionId ?? "(no id)") + ": status " + policy.status +
      ", budget " + humanAmount(policy.maxTotalAmountAtomic, d) +
      ", per-tx limit " + humanAmount(policy.maxAmountPerTxAtomic, d),
  );
  out.push(
    "  created " + new Date(policy.createdAtMs).toISOString() + ", expires " + new Date(policy.expiresAtMs).toISOString(),
  );
  for (const s of steps) {
    const verdict = s.decision === "allow" ? "ALLOW" : "DENY ";
    const tag = s.outcome === "recorded" ? "" : " [" + s.outcome + "]";
    let line = "#" + s.index + " " + verdict + tag + " " + s.method + " " + (s.url ?? "(no url)");
    if (s.decision === "allow") {
      line += "  amount " + humanAmount(s.amountAtomic, d) + " on " + s.networkId;
    } else {
      line += "  " + (s.rejection ?? s.code) + (s.reason ? " (" + s.reason + ")" : "");
    }
    line += "  spent " + s.spentAtomic.toString() + ", remaining " + s.remainingBudgetAtomic.toString();
    out.push(line);
    if (s.decision === "deny" && s.message) out.push("    " + s.message + (s.hint ? " Hint: " + s.hint : ""));
    if (s.challengeIssues.length > 0) out.push("    challenge issues: " + s.challengeIssues.join(", "));
  }
  out.push(
    "Summary: " + summary.calls + " calls, " + summary.allowed + " allowed, " + summary.denied + " denied" +
      (summary.rejected ? ", " + summary.rejected + " rejected" : "") +
      (summary.replayed ? ", " + summary.replayed + " replayed" : "") +
      (summary.dryRuns ? ", " + summary.dryRuns + " dry runs" : ""),
  );
  out.push(
    "Spent " + humanAmount(summary.spentAtomic, d) + " of " + humanAmount(policy.maxTotalAmountAtomic, d) +
      ", remaining " + humanAmount(summary.remainingBudgetAtomic, d) + "; exit code " + summary.exitCode,
  );
  return out.join("\n") + "\n";
}

interface Summary {
  readonly calls: number;
  readonly allowed: number;
  readonly denied: number;
  readonly rejected: number;
  readonly replayed: number;
  readonly dryRuns: number;
  readonly charged: number;
  readonly spentAtomic: bigint;
  readonly remainingBudgetAtomic: bigint;
  readonly exitCode: number;
}

function summarize(steps: readonly StepReport[], policy: ValidatedSessionPolicy): Summary {
  const allowed = steps.filter((s) => s.decision === "allow").length;
  const denied = steps.length - allowed;
  const exitCode = denied > 0 ? EXIT_DENIED : EXIT_OK;
  const last = steps.at(-1);
  return {
    calls: steps.length,
    allowed,
    denied,
    rejected: steps.filter((s) => s.outcome === "rejected").length,
    replayed: steps.filter((s) => s.outcome === "replayed").length,
    dryRuns: steps.filter((s) => s.outcome === "dry_run").length,
    charged: steps.filter((s) => s.charged).length,
    spentAtomic: last ? last.spentAtomic : 0n,
    remainingBudgetAtomic: last ? last.remainingBudgetAtomic : policy.maxTotalAmountAtomic,
    exitCode,
  };
}

function goldenPathFor(scenarioPath: string, goldenDir: string | undefined): string {
  const base = basename(scenarioPath).replace(/\.json$/i, "");
  const dir = goldenDir ?? join(dirname(scenarioPath), "golden");
  return join(dir, base + ".golden.json");
}

function runScenarioCommand(
  files: readonly string[],
  values: { "check-golden"?: boolean; "golden-dir"?: string; json?: boolean },
  wantsJson: boolean,
  io: CliIo,
  fail: (message: string, json: boolean) => number,
): number {
  if (files.length === 0) return fail("scenario requires at least one scenario file", wantsJson);
  const reports: unknown[] = [];
  let mismatched = false;
  try {
    for (const file of files) {
      const doc = parseScenario(readTextFile(file, "scenario"), file);
      const result = runScenario(doc);
      const rendered = renderScenarioGolden(result);
      let golden: "skipped" | "match" | "mismatch" | "missing" = "skipped";
      let goldenFile: string | undefined;
      if (values["check-golden"]) {
        goldenFile = goldenPathFor(file, values["golden-dir"]);
        try {
          const expected = readFileSync(goldenFile, "utf8");
          golden = expected === rendered ? "match" : "mismatch";
        } catch {
          golden = "missing";
        }
        if (golden !== "match") mismatched = true;
      }
      if (!result.ok) mismatched = true;
      reports.push({
        file,
        ok: result.ok && golden !== "mismatch" && golden !== "missing",
        golden,
        ...(goldenFile !== undefined ? { goldenFile } : {}),
        result,
      });
      if (!wantsJson) {
        io.stdout(
          result.scenario +
            ": " +
            (result.ok ? "expectations met" : "expectation failures " + result.summary.expectationFailures) +
            (golden === "skipped" ? "" : ", golden " + golden) +
            "\n",
        );
        for (const step of result.steps) {
          const verdict = step.decision ? step.decision.toUpperCase() : (step.outcome ?? "");
          io.stdout(
            "  #" +
              step.index +
              " " +
              step.kind +
              (step.action ? " " + step.action : "") +
              " " +
              verdict +
              (step.code ? " " + step.code : "") +
              (step.reason ? " (" + step.reason + ")" : "") +
              "\n",
          );
        }
      }
    }
  } catch (err) {
    if (err instanceof ScenarioError || err instanceof InputError) return fail(err.message, wantsJson);
    throw err;
  }
  const exitCode = mismatched ? EXIT_DENIED : EXIT_OK;
  if (wantsJson) io.stdout(jsonText({ ok: exitCode === EXIT_OK, exitCode, scenarios: reports }));
  return exitCode;
}

/** Reads a challenge file: JSON object, JSON text, or a base64 PAYMENT-REQUIRED value. */
function loadChallengeFile(path: string): unknown {
  const text = stripBom(readTextFile(path, "challenge")).trim();
  if (text === "") throw new InputError("challenge file " + JSON.stringify(path) + " is empty");
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      throw new InputError("challenge file " + JSON.stringify(path) + " is not valid JSON");
    }
  }
  const parsed = parseChallengeResponse({ status: 402, headers: { "payment-required": text } });
  if (!parsed.challenge) {
    throw new InputError("challenge file " + JSON.stringify(path) + " is not a challenge: " + parsed.issues.map((i) => i.code).join(", "));
  }
  return parsed.challenge;
}

/** Reads a receipt file: JSON object (a receipt or a { headers, body } response), or a base64 header value. */
function loadReceiptFile(path: string): unknown {
  const text = stripBom(readTextFile(path, "receipt")).trim();
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      throw new InputError("receipt file " + JSON.stringify(path) + " is not valid JSON");
    }
  }
  return text;
}

function renderReceiptHuman(v: ReceiptVerification): string {
  const lines: string[] = [];
  lines.push((v.verified ? "VERIFIED" : "NOT VERIFIED") + " settlement receipt");
  if (v.receipt) {
    lines.push(
      "  receipt: success=" + v.receipt.success +
        " network=" + v.receipt.networkId +
        " transaction=" + (v.receipt.transaction || "(none)") +
        " (" + v.receipt.source + ")",
    );
  }
  if (v.expected) {
    lines.push(
      "  expected: accepts[" + v.expected.index + "] scheme=" + v.expected.scheme +
        " network=" + v.expected.networkId +
        " amount=" + v.expected.amountAtomic + " payTo=" + v.expected.payTo,
    );
  }
  lines.push(
    "  checks: network=" + v.checks.network + " amount=" + v.checks.amount +
      " payTo=" + v.checks.payTo + " asset=" + v.checks.asset,
  );
  for (const i of v.issues) {
    lines.push("  " + i.severity + " " + i.code + " at " + i.path + ": " + i.message);
  }
  return lines.join("\n") + "\n";
}

function runVerifyReceiptCommand(
  positionals: readonly string[],
  values: {
    challenge?: string;
    receipt?: string;
    requirement?: string;
    "require-amount"?: boolean;
    "require-pay-to"?: boolean;
    json?: boolean;
  },
  wantsJson: boolean,
  io: CliIo,
  fail: (message: string, json: boolean) => number,
): number {
  if (positionals.length !== 1) return fail("verify-receipt takes no positional arguments", wantsJson);
  if (values.challenge === undefined) return fail("missing required option --challenge <file>", wantsJson);
  if (values.receipt === undefined) return fail("missing required option --receipt <file>", wantsJson);
  let requirementIndex: number | undefined;
  if (values.requirement !== undefined) {
    if (!/^\d+$/.test(values.requirement)) return fail("--requirement must be a non-negative integer", wantsJson);
    requirementIndex = Number(values.requirement);
  }
  try {
    const challenge = loadChallengeFile(values.challenge);
    const receipt = loadReceiptFile(values.receipt);
    const result = verifySettlementReceipt(receipt, challenge, {
      ...(requirementIndex !== undefined ? { requirementIndex } : {}),
      ...(values["require-amount"] ? { requireAmount: true } : {}),
      ...(values["require-pay-to"] ? { requirePayTo: true } : {}),
    });
    const exitCode = result.verified ? EXIT_OK : EXIT_DENIED;
    if (values.json) io.stdout(jsonText({ ok: result.verified, exitCode, ...result }));
    else io.stdout(renderReceiptHuman(result));
    return exitCode;
  } catch (err) {
    if (err instanceof InputError) return fail(err.message, wantsJson);
    throw err;
  }
}


function renderOnchainHuman(result: OnchainCheckResult): string {
  const lines = [
    "OPTIONAL READ-ONLY Kite RPC settlement check: " + result.status,
    "  readOnly=true optional=true",
  ];
  if (result.networkId) lines.push("  network=" + result.networkId);
  if (result.transaction) lines.push("  transaction=" + result.transaction);
  if (result.rpcUrl) lines.push("  rpcUrl=" + result.rpcUrl);
  if (result.chainId) lines.push("  chainId=" + result.chainId);
  if (result.receiptStatus) lines.push("  receiptStatus=" + result.receiptStatus);
  if (result.transferMatched !== undefined) lines.push("  transferMatched=" + String(result.transferMatched));
  for (const item of result.issues) lines.push("  " + item.code + ": " + item.message);
  return lines.join("\n") + "\n";
}

async function runCheckSettlementCommand(
  positionals: readonly string[],
  values: {
    challenge?: string;
    receipt?: string;
    tx?: string;
    network?: string;
    "rpc-url"?: string;
    "rpc-response"?: string;
    json?: boolean;
  },
  wantsJson: boolean,
  io: CliIo,
  fail: (message: string, json: boolean) => number,
): Promise<number> {
  if (positionals.length !== 1) return fail("check-settlement takes no positional arguments", wantsJson);
  if (values.receipt === undefined && (values.tx === undefined || values.network === undefined)) {
    return fail("check-settlement requires --receipt <file>, or both --tx <hash> and --network <id>", wantsJson);
  }
  if (values["rpc-url"] !== undefined && values["rpc-response"] !== undefined) {
    return fail("use only one of --rpc-url and --rpc-response", wantsJson);
  }
  try {
    let transaction = values.tx;
    let network = values.network;
    let asset: string | undefined;
    let payTo: string | undefined;
    let amountAtomic: string | undefined;

    if (values.receipt !== undefined) {
      const parsed = parseSettlementReceipt(loadReceiptFile(values.receipt));
      if (!parsed.ok) {
        const result: OnchainCheckResult = {
          readOnly: true,
          optional: true,
          status: "malformed",
          confirmed: false,
          issues: parsed.issues.map((item) => ({ code: item.code, message: item.message })),
        };
        if (values.json) io.stdout(jsonText({ ok: false, exitCode: EXIT_DENIED, ...result }));
        else io.stdout(renderOnchainHuman(result));
        return EXIT_DENIED;
      }
      transaction = parsed.receipt.transaction;
      network = parsed.receipt.networkId || parsed.receipt.network;
      asset = parsed.receipt.asset;
      payTo = parsed.receipt.payTo;
      amountAtomic = parsed.receipt.amountAtomic !== undefined ? parsed.receipt.amountAtomic.toString() : parsed.receipt.amount;
    }

    if (values.challenge !== undefined) {
      if (values.receipt === undefined) return fail("--challenge requires --receipt", wantsJson);
      const verification = verifySettlementReceipt(loadReceiptFile(values.receipt), loadChallengeFile(values.challenge));
      if (verification.expected) {
        network = verification.expected.networkId;
        asset = verification.expected.asset;
        payTo = verification.expected.payTo;
        amountAtomic = verification.expected.amountAtomic.toString();
      }
      if (!verification.verified) {
        const result: OnchainCheckResult = {
          readOnly: true,
          optional: true,
          status: "mismatch",
          confirmed: false,
          ...(network ? { networkId: network } : {}),
          ...(transaction ? { transaction } : {}),
          issues: [
            { code: "RECEIPT_NOT_VERIFIED", message: "receipt does not match the challenge; on-chain check was not started" },
            ...verification.issues.map((item) => ({ code: item.code, message: item.message })),
          ],
        };
        if (values.json) io.stdout(jsonText({ ok: false, exitCode: EXIT_DENIED, ...result }));
        else io.stdout(renderOnchainHuman(result));
        return EXIT_DENIED;
      }
    }

    if (!transaction || !network) return fail("settlement transaction or network is missing", wantsJson);

    let rpcResponses: Record<string, unknown> | undefined;
    if (values["rpc-response"] !== undefined) {
      const text = stripBom(readTextFile(values["rpc-response"], "rpc-response")).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new InputError("rpc-response file " + JSON.stringify(values["rpc-response"]) + " is not valid JSON");
      }
      if (!isRecord(parsed)) throw new InputError("rpc-response file must be a JSON object keyed by RPC method");
      rpcResponses = parsed;
    }

    const result = await checkSettlementOnChain(
      {
        transaction,
        network,
        ...(asset !== undefined ? { asset } : {}),
        ...(payTo !== undefined ? { payTo } : {}),
        ...(amountAtomic !== undefined ? { amountAtomic } : {}),
      },
      {
        ...(values["rpc-url"] !== undefined ? { rpcUrl: values["rpc-url"] } : {}),
        ...(rpcResponses !== undefined ? { rpcResponses } : {}),
      },
    );
    const exitCode = result.status === "confirmed" || result.status === "skipped" ? EXIT_OK : EXIT_DENIED;
    if (values.json) io.stdout(jsonText({ ok: exitCode === EXIT_OK, exitCode, ...result }));
    else io.stdout(renderOnchainHuman(result));
    return exitCode;
  } catch (err) {
    if (err instanceof InputError) return fail(err.message, wantsJson);
    throw err;
  }
}

function runExportReportCommand(
  positionals: readonly string[],
  values: { input?: string; format?: string; output?: string; json?: boolean },
  wantsJson: boolean,
  fail: (message: string, json: boolean) => number,
  io: CliIo,
): number {
  if (positionals.length !== 1) return fail("export-report takes no positional arguments", wantsJson);
  if (values.input === undefined) return fail("missing required option --input <file>", wantsJson);
  if (values.format !== "csv" && values.format !== "markdown") {
    return fail("--format must be csv or markdown", wantsJson);
  }
  try {
    const text = stripBom(readTextFile(values.input, "input")).trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new InputError("input file " + JSON.stringify(values.input) + " is not valid JSON");
    }
    let rendered: string;
    try {
      rendered = exportReport(parsed, values.format as ReportFormat);
    } catch (err) {
      throw new InputError((err as Error).message);
    }
    if (values.output !== undefined) {
      try {
        writeFileSync(values.output, rendered);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        throw new InputError("cannot write output file " + JSON.stringify(values.output) + (code ? " (" + code + ")" : ""));
      }
    } else {
      io.stdout(rendered);
    }
    return EXIT_OK;
  } catch (err) {
    if (err instanceof InputError) return fail(err.message, wantsJson);
    throw err;
  }
}

/**
 * Runs the CLI with `argv` (without node and script path) and returns the
 * exit code. Output goes to `io`, so tests can call it in-process.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const fail = (message: string, json: boolean): number => {
    if (json) io.stdout(jsonText({ ok: false, error: message, exitCode: EXIT_USAGE }));
    else io.stderr("error: " + message + "\n");
    return EXIT_USAGE;
  };
  const wantsJson = argv.includes("--json");

  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        policy: { type: "string", short: "p" },
        calls: { type: "string", short: "c" },
        json: { type: "boolean" },
        now: { type: "string" },
        decimals: { type: "string" },
        "amount-mode": { type: "string" },
        "check-golden": { type: "boolean" },
        "golden-dir": { type: "string" },
        challenge: { type: "string" },
        receipt: { type: "string" },
        requirement: { type: "string" },
        "require-amount": { type: "boolean" },
        "require-pay-to": { type: "boolean" },
        tx: { type: "string" },
        network: { type: "string" },
        "rpc-url": { type: "string" },
        "rpc-response": { type: "string" },
        input: { type: "string" },
        format: { type: "string" },
        output: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
      },
    });
  } catch (err) {
    return fail((err as Error).message, wantsJson);
  }
  const { values, positionals } = parsed;

  if (values.help || (positionals.length === 1 && positionals[0] === "help")) {
    io.stdout(USAGE);
    return EXIT_OK;
  }
  if (values.version) {
    io.stdout(VERSION + "\n");
    return EXIT_OK;
  }
  if (argv.length === 0) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }
  if (positionals[0] === "verify-receipt") {
    return runVerifyReceiptCommand(positionals, values, wantsJson, io, fail);
  }
  if (positionals[0] === "check-settlement") {
    return runCheckSettlementCommand(positionals, values, wantsJson, io, fail);
  }
  if (positionals[0] === "export-report") {
    return runExportReportCommand(positionals, values, wantsJson, fail, io);
  }
  if (positionals[0] === "scenario") {
    return runScenarioCommand(positionals.slice(1), values, wantsJson, io, fail);
  }
  if (positionals.length !== 1 || positionals[0] !== "simulate") {
    return fail(
      "expected the command 'simulate', 'scenario', 'verify-receipt', 'check-settlement' or 'export-report'" + (positionals.length ? ", got " + JSON.stringify(positionals.join(" ")) : ""),
      wantsJson,
    );
  }
  if (values.policy === undefined) return fail("missing required option --policy <file>", wantsJson);
  if (values.calls === undefined) return fail("missing required option --calls <file>", wantsJson);

  let decimals: number | undefined;
  if (values.decimals !== undefined) {
    if (!/^\d+$/.test(values.decimals)) return fail("--decimals must be a non-negative integer", wantsJson);
    decimals = Number(values.decimals);
  }
  let amountMode: "decimal" | "atomic" | undefined;
  if (values["amount-mode"] !== undefined) {
    if (values["amount-mode"] !== "decimal" && values["amount-mode"] !== "atomic") {
      return fail("--amount-mode must be 'decimal' or 'atomic'", wantsJson);
    }
    amountMode = values["amount-mode"];
  }

  try {
    const nowOverride = values.now !== undefined ? parseTime(values.now, "--now") : undefined;
    const policy = loadPolicy(values.policy, {
      ...(decimals !== undefined ? { decimals } : {}),
      ...(amountMode !== undefined ? { amountMode } : {}),
      ...(nowOverride !== undefined ? { nowMs: nowOverride } : {}),
    });
    const defaultNowMs = nowOverride ?? policy.createdAtMs;
    const calls = loadCalls(values.calls, defaultNowMs);
    const { steps, assetTotals } = simulate(policy, calls);
    const summary = summarize(steps, policy);
    if (values.json) {
      io.stdout(
        jsonText({
          ok: true,
          exitCode: summary.exitCode,
          session: {
            ...(policy.sessionId !== undefined ? { sessionId: policy.sessionId } : {}),
            status: policy.status,
            decimals: policy.decimals,
            createdAtMs: policy.createdAtMs,
            expiresAtMs: policy.expiresAtMs,
            maxAmountPerTxAtomic: policy.maxAmountPerTxAtomic,
            maxTotalAmountAtomic: policy.maxTotalAmountAtomic,
            defaultNowMs,
          },
          summary,
          steps,
          assetTotals,
        }),
      );
    } else {
      io.stdout(renderHuman(policy, steps, summary));
    }
    return summary.exitCode;
  } catch (err) {
    if (err instanceof InputError) return fail(err.message, wantsJson);
    throw err;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  void runCli(process.argv.slice(2), {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  }).then((code) => {
    process.exitCode = code;
  });
}
