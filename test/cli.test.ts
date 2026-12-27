import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli, EXIT_OK, EXIT_DENIED, EXIT_USAGE, VERSION } from "../src/cli.ts";

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const kite = JSON.parse(readFileSync(join(FIXTURES, "v2-header-kite.json"), "utf8"));
const v1 = JSON.parse(readFileSync(join(FIXTURES, "v1-body-base.json"), "utf8"));

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "kpss-cli-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
function file(name: string, content: string): string {
  const p = join(dir, String(++counter) + "-" + name);
  writeFileSync(p, content);
  return p;
}

function policyFile(extra: Record<string, unknown> = {}): string {
  return file(
    "policy.json",
    JSON.stringify({
      sessionId: "cli-sess",
      maxAmountPerTx: "2",
      maxTotalAmount: "10",
      ttl: "1h",
      createdAtMs: T0,
      ...extra,
    }),
  );
}

function callsFile(lines: unknown[]): string {
  return file("calls.jsonl", lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
}

interface Run {
  code: number;
  out: string;
  err: string;
}

async function run(args: string[]): Promise<Run> {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
  });
  return { code, out, err };
}

async function simulate(policy: string, calls: string, extra: string[] = []): Promise<Run> {
  return await run(["simulate", "--policy", policy, "--calls", calls, ...extra]);
}

function json(r: Run): any {
  return JSON.parse(r.out);
}

describe("CLI help and version", async () => {
  test("--help prints usage and exits 0", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, EXIT_OK);
    assert.match(r.out, /Usage: kite-passport-spend-sim simulate/);
    assert.match(r.out, /Exit codes:/);
    assert.equal(r.err, "");
  });

  test("-h and 'help' also print usage", async () => {
    assert.match((await run(["-h"])).out, /Usage:/);
    assert.equal((await run(["help"])).code, EXIT_OK);
    assert.match((await run(["simulate", "--help"])).out, /--calls/);
  });

  test("--version prints the package version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const r = await run(["--version"]);
    assert.equal(r.code, EXIT_OK);
    assert.equal(r.out.trim(), pkg.version);
    assert.equal(VERSION, pkg.version);
    assert.equal((await run(["-V"])).out.trim(), pkg.version);
  });
});

describe("CLI usage errors (exit 2)", async () => {
  test("no arguments prints usage to stderr", async () => {
    const r = await run([]);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /Usage:/);
  });

  test("unknown command", async () => {
    const r = await run(["simulatee"]);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /expected the command 'simulate'/);
  });

  test("missing --policy or --calls", async () => {
    const p = policyFile();
    const c = callsFile([{ challenge: kite }]);
    assert.match((await run(["simulate", "--calls", c])).err, /missing required option --policy/);
    assert.equal((await run(["simulate", "--calls", c])).code, EXIT_USAGE);
    assert.match((await run(["simulate", "--policy", p])).err, /missing required option --calls/);
  });

  test("unknown option", async () => {
    const r = await run(["simulate", "--nope"]);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /nope/);
  });

  test("invalid --decimals, --amount-mode and --now", async () => {
    const p = policyFile();
    const c = callsFile([{ challenge: kite }]);
    assert.equal((await simulate(p, c, ["--decimals", "x"])).code, EXIT_USAGE);
    assert.equal((await simulate(p, c, ["--amount-mode", "weird"])).code, EXIT_USAGE);
    const r = await simulate(p, c, ["--now", "yesterday"]);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /invalid timestamp/);
  });

  test("usage errors with --json are reported as JSON on stdout", async () => {
    const r = await run(["simulate", "--json"]);
    assert.equal(r.code, EXIT_USAGE);
    const j = json(r);
    assert.equal(j.ok, false);
    assert.equal(j.exitCode, 2);
    assert.match(j.error, /--policy/);
    assert.equal(r.err, "");
  });
});

describe("CLI input file errors (exit 2)", async () => {
  test("missing policy or calls file", async () => {
    const p = policyFile();
    const c = callsFile([{ challenge: kite }]);
    const a = await simulate(join(dir, "does-not-exist.json"), c);
    assert.equal(a.code, EXIT_USAGE);
    assert.match(a.err, /cannot read policy file .*ENOENT/);
    const b = await simulate(p, join(dir, "missing.jsonl"));
    assert.equal(b.code, EXIT_USAGE);
    assert.match(b.err, /cannot read calls file/);
  });

  test("policy file that is not JSON", async () => {
    const r = await simulate(file("policy.json", "{not json"), callsFile([{ challenge: kite }]));
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /not valid JSON/);
  });

  test("policy that fails validation lists the issues", async () => {
    const r = await simulate(file("policy.json", JSON.stringify({ maxAmountPerTx: "-1", ttl: "1h" })), callsFile([]));
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /invalid session policy/);
    assert.match(r.err, /LIMIT_/);
  });

  test("malformed JSON line reports the physical line number", async () => {
    const c = file("calls.jsonl", JSON.stringify({ challenge: kite }) + "\n\n{broken\n");
    const r = await simulate(policyFile(), c);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /calls line 3: malformed JSON/);
  });

  test("non-object lines, unknown fields and bad field types are input errors", async () => {
    const p = policyFile();
    assert.match((await simulate(p, callsFile(["[1,2]"]))).err, /must be a JSON object/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, urll: "x" }]))).err, /unknown field "urll"/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, method: 5 }]))).err, /method must be a string/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, redirected: "yes" }]))).err, /redirected must be a boolean/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, recorded: 1 }]))).err, /recorded must be a boolean/);
    assert.match((await simulate(p, callsFile([{ challenge: 42 }]))).err, /challenge must be an object or a string/);
    assert.match(
      (await simulate(p, callsFile([{ challenge: kite, response: { status: 402 } }]))).err,
      /only one of challenge, response, paymentRequired/,
    );
    assert.match((await simulate(p, callsFile([{ response: { status: "402" } }]))).err, /response.status must be a number/);
    assert.match((await simulate(p, callsFile([{ response: { status: 402, foo: 1 } }]))).err, /unknown response field/);
    for (const line of [[1, 2]]) assert.equal((await simulate(p, callsFile([line]))).code, EXIT_USAGE);
  });

  test("invalid or conflicting timestamps are input errors", async () => {
    const p = policyFile();
    assert.match((await simulate(p, callsFile([{ challenge: kite, timestamp: -5 }]))).err, /non-negative integer/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, timestamp: 1.5 }]))).err, /non-negative integer/);
    assert.match((await simulate(p, callsFile([{ challenge: kite, timestamp: "soon" }]))).err, /invalid timestamp/);
    assert.match(
      (await simulate(p, callsFile([{ challenge: kite, timestamp: T0, nowMs: T0 }]))).err,
      /only one of timestamp, timestampMs, nowMs/,
    );
  });

  test("a leading BOM in either file is ignored", async () => {
    const p = file("policy.json", "\uFEFF" + JSON.stringify({ maxAmountPerTx: "2", ttl: "1h", createdAtMs: T0 }));
    const c = file("calls.jsonl", "\uFEFF" + JSON.stringify({ challenge: kite }) + "\n");
    assert.equal((await simulate(p, c)).code, EXIT_OK);
  });
});

describe("CLI simulation output", async () => {
  test("empty calls file: nothing decided, exit 0", async () => {
    const r = await simulate(policyFile(), file("calls.jsonl", "\n\n"));
    assert.equal(r.code, EXIT_OK);
    assert.match(r.out, /Summary: 0 calls, 0 allowed, 0 denied/);
  });

  test("human output lists each decision, spend and the summary", async () => {
    const c = callsFile([
      { challenge: kite, idempotencyKey: "k1" },
      { challenge: kite, idempotencyKey: "k1" },
      { challenge: kite, url: "https://seller.example/v1/weather", method: "post" },
    ]);
    const r = await simulate(policyFile({ networks: ["kite-testnet", "kite"] }), c);
    assert.equal(r.code, EXIT_OK, r.out + r.err);
    const lines = r.out.trim().split("\n");
    assert.match(lines[0]!, /Session cli-sess: status active, budget 10 \(10000000 atomic\)/);
    assert.match(r.out, /#1 ALLOW GET https:\/\/seller\.example\/v1\/weather {2}amount 0\.01 \(10000 atomic\) on eip155:2368 {2}spent 10000, remaining 9990000/);
    assert.match(r.out, /#2 ALLOW \[replayed\]/);
    assert.match(r.out, /#3 ALLOW POST /);
    assert.match(r.out, /Summary: 3 calls, 3 allowed, 0 denied, 1 replayed/);
    assert.match(r.out, /Spent 0\.02 \(20000 atomic\) of 10 \(10000000 atomic\), remaining 9\.98 \(9980000 atomic\); exit code 0/);
  });

  test("JSON output has session, summary, steps and asset totals with bigint strings", async () => {
    const c = callsFile([{ challenge: kite }, { challenge: kite, recorded: false }]);
    const r = await simulate(policyFile({ networks: ["kite-testnet", "kite"] }), c, ["--json"]);
    assert.equal(r.code, EXIT_OK, r.out + r.err);
    const j = json(r);
    assert.equal(j.ok, true);
    assert.equal(j.exitCode, 0);
    assert.equal(j.session.sessionId, "cli-sess");
    assert.equal(j.session.maxTotalAmountAtomic, "10000000");
    assert.equal(j.session.defaultNowMs, T0);
    assert.equal(j.summary.calls, 2);
    assert.equal(j.summary.charged, 1);
    assert.equal(j.summary.dryRuns, 1);
    assert.equal(j.summary.spentAtomic, "10000");
    assert.equal(j.steps[0].outcome, "recorded");
    assert.equal(j.steps[0].decision, "allow");
    assert.equal(j.steps[0].amountAtomic, "10000");
    assert.equal(j.steps[0].url, "https://seller.example/v1/weather");
    assert.equal(j.steps[1].outcome, "dry_run");
    assert.equal(j.steps[1].charged, false);
    assert.equal(j.steps[1].spentAtomic, "10000");
    assert.equal(j.assetTotals.length, 1);
    assert.equal(j.assetTotals[0].paymentCount, 1);
  });

  test("short options -p and -c work", async () => {
    const r = await run(["simulate", "-p", policyFile({ networks: ["kite-testnet"] }), "-c", callsFile([{ challenge: kite }])]);
    assert.equal(r.code, EXIT_OK, r.out + r.err);
  });

  test("v1 JSON body challenge as an object", async () => {
    const r = await simulate(policyFile(), callsFile([{ challenge: v1 }]), ["--json"]);
    const j = json(r);
    assert.equal(j.steps.length, 1);
    assert.equal(j.steps[0].decision, "allow", JSON.stringify(j.steps[0]));
    assert.equal(j.steps[0].amountAtomic, "1000000");
  });
});

describe("CLI challenge encodings", async () => {
  test("base64 PAYMENT-REQUIRED header via paymentRequired", async () => {
    const header = Buffer.from(JSON.stringify(kite)).toString("base64");
    const r = await simulate(policyFile({ networks: ["kite-testnet"] }), callsFile([{ paymentRequired: header }]), ["--json"]);
    const j = json(r);
    assert.equal(j.steps[0].decision, "allow", JSON.stringify(j.steps[0]));
    assert.deepEqual(j.steps[0].challengeIssues, []);
  });

  test("string challenge: JSON text or base64", async () => {
    const p = policyFile({ networks: ["kite-testnet"] });
    const a = json(await simulate(p, callsFile([{ challenge: JSON.stringify(kite) }]), ["--json"]));
    assert.equal(a.steps[0].decision, "allow", JSON.stringify(a.steps[0]));
    const b = json(
      await simulate(p, callsFile([{ challenge: Buffer.from(JSON.stringify(kite)).toString("base64") }]), ["--json"]),
    );
    assert.equal(b.steps[0].decision, "allow", JSON.stringify(b.steps[0]));
  });

  test("full HTTP response with the v2 header", async () => {
    const header = Buffer.from(JSON.stringify(kite)).toString("base64");
    const r = await simulate(
      policyFile({ networks: ["kite-testnet"] }),
      callsFile([{ response: { status: 402, headers: { "PAYMENT-REQUIRED": header } } }]),
      ["--json"],
    );
    assert.equal(json(r).steps[0].decision, "allow");
  });

  test("a non-402 response is a recorded denial, not an input error", async () => {
    const r = await simulate(policyFile(), callsFile([{ response: { status: 200, body: "{}" } }]), ["--json"]);
    assert.equal(r.code, EXIT_DENIED);
    const s = json(r).steps[0];
    assert.equal(s.decision, "deny");
    assert.ok(s.challengeIssues.some((i: string) => i.startsWith("NOT_PAYMENT_REQUIRED")), JSON.stringify(s));
  });

  test("an invalid challenge is denied with its parser issues listed", async () => {
    const r = await simulate(policyFile(), callsFile([{ challenge: { x402Version: 2, accepts: "nope" } }]), ["--json"]);
    assert.equal(r.code, EXIT_DENIED);
    const s = json(r).steps[0];
    assert.equal(s.decision, "deny");
    assert.ok(s.challengeIssues.length > 0);
  });

  test("a line without any challenge is denied as challenge_invalid", async () => {
    const r = await simulate(policyFile(), callsFile([{ url: "https://seller.example/x" }]), ["--json"]);
    assert.equal(r.code, EXIT_DENIED);
    assert.equal(json(r).steps[0].reason, "challenge_invalid");
  });
});

describe("CLI denials, exit code 1 and ledger rules", async () => {
  test("per-transaction limit denial exits 1 and explains the code", async () => {
    const big = structuredClone(kite);
    big.accepts = [big.accepts[1]]; // Kite mainnet USDC.e 6 decimals: 10000 = 0.01
    big.accepts[0].amount = "3000000"; // 3 > per-tx 2
    const r = await simulate(policyFile(), callsFile([{ challenge: kite }, { challenge: big }]));
    assert.equal(r.code, EXIT_DENIED);
    assert.match(r.out, /#2 DENY .*session_rule_exceeded \(per_tx_limit_exceeded\)/);
    assert.match(r.out, /Summary: 2 calls, 1 allowed, 1 denied/);
    assert.match(r.out, /exit code 1/);
  });

  test("cumulative total is enforced across calls", async () => {
    const one = structuredClone(kite);
    one.accepts = [{ ...one.accepts[1], amount: "1500000" }];
    const lines = Array.from({ length: 7 }, () => ({ challenge: one }));
    const r = await simulate(policyFile(), callsFile(lines), ["--json"]);
    assert.equal(r.code, EXIT_DENIED);
    const j = json(r);
    // 1.5 * 6 = 9 allowed, the 7th would reach 10.5 > 10.
    assert.equal(j.summary.allowed, 6);
    assert.equal(j.steps[6].reason, "total_limit_exceeded");
    assert.equal(j.summary.spentAtomic, "9000000");
  });

  test("per-line timestamps drive expiry; default time is the policy creation", async () => {
    const p = policyFile({ networks: ["kite-testnet"] });
    const r = await simulate(
      p,
      callsFile([
        { challenge: kite },
        { challenge: kite, timestamp: T0 + HOUR - 1 },
        { challenge: kite, timestampMs: T0 + HOUR },
        { challenge: kite, nowMs: new Date(T0 + 2 * HOUR).toISOString() },
      ]),
      ["--json"],
    );
    const j = json(r);
    assert.equal(j.steps[0].nowMs, T0);
    assert.equal(j.steps[0].decision, "allow");
    assert.equal(j.steps[1].decision, "allow");
    assert.equal(j.steps[2].decision, "deny");
    assert.equal(j.steps[2].reason, "session_expired");
    assert.equal(j.steps[3].reason, "session_expired");
    assert.equal(r.code, EXIT_DENIED);
  });

  test("--now sets the default evaluation time", async () => {
    const r = await simulate(policyFile(), callsFile([{ challenge: kite }]), ["--now", String(T0 + HOUR), "--json"]);
    assert.equal(json(r).steps[0].reason, "session_expired");
    assert.equal(json(r).session.defaultNowMs, T0 + HOUR);
  });

  test("idempotency conflict is rejected and exits 1", async () => {
    const other = structuredClone(kite);
    other.accepts[1].amount = "20000";
    const r = await simulate(
      policyFile({ networks: ["kite-testnet", "kite"] }),
      callsFile([
        { challenge: kite, idempotencyKey: "same" },
        { challenge: other, idempotencyKey: "same" },
        { challenge: kite, idempotencyKey: " padded " },
      ]),
      ["--json"],
    );
    assert.equal(r.code, EXIT_DENIED);
    const j = json(r);
    assert.equal(j.steps[1].outcome, "rejected");
    assert.equal(j.steps[1].rejection, "idempotency_conflict");
    assert.equal(j.steps[2].rejection, "idempotency_key_invalid");
    assert.equal(j.summary.rejected, 2);
    assert.equal(j.summary.spentAtomic, "10000");
  });

  test("dry runs neither charge nor record, and denials in dry runs still exit 1", async () => {
    const big = structuredClone(kite);
    big.accepts = [{ ...big.accepts[1], amount: "3000000" }];
    const r = await simulate(
      policyFile(),
      callsFile([{ challenge: kite, recorded: false }, { challenge: big, recorded: false }, { challenge: kite }]),
      ["--json"],
    );
    const j = json(r);
    assert.equal(j.steps[0].outcome, "dry_run");
    assert.equal(j.steps[0].spentAtomic, "0");
    assert.equal(j.steps[1].decision, "deny");
    assert.equal(j.steps[2].spentAtomic, "10000");
    assert.equal(r.code, EXIT_DENIED);
  });

  test("network restrictions deny disallowed networks", async () => {
    const r = await simulate(policyFile({ networks: ["base"] }), callsFile([{ challenge: kite }]), ["--json"]);
    assert.equal(r.code, EXIT_DENIED);
    assert.equal(json(r).steps[0].code, "session_asset_forbidden");
  });

  test("--decimals and --amount-mode change how policy limits are read", async () => {
    const p = file("policy.json", JSON.stringify({ maxAmountPerTx: 5, maxTotalAmount: 5, ttl: "1h", createdAtMs: T0 }));
    // atomic mode: limits are 5 atomic units, so a 10000-unit payment exceeds the per-tx limit.
    const r = await simulate(p, callsFile([{ challenge: kite }]), ["--amount-mode", "atomic", "--json"]);
    assert.equal(json(r).session.maxAmountPerTxAtomic, "5");
    assert.equal(r.code, EXIT_DENIED);
  });
});

describe("CLI as a spawned process", async () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  function spawn(args: string[]) {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    return { code: res.status, out: res.stdout, err: res.stderr };
  }

  test("built CLI exits 0 when all calls are allowed", async () => {
    const r = spawn(["simulate", "--policy", policyFile({ networks: ["kite-testnet"] }), "--calls", callsFile([{ challenge: kite }])]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /#1 ALLOW/);
  });

  test("built CLI exits 1 on a denial and 2 on bad input", async () => {
    const denied = spawn([
      "simulate",
      "--policy",
      policyFile({ networks: ["base"] }),
      "--calls",
      callsFile([{ challenge: kite }]),
      "--json",
    ]);
    assert.equal(denied.code, 1);
    assert.equal(JSON.parse(denied.out).exitCode, 1);
    const bad = spawn(["simulate", "--policy", policyFile(), "--calls", callsFile(["{"])]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /malformed JSON/);
  });

  test("built CLI --help and --version", async () => {
    assert.equal(spawn(["--help"]).code, 0);
    assert.equal(spawn(["--version"]).out.trim(), VERSION);
  });
});
