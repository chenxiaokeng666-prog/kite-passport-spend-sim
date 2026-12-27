import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseScenario,
  renderScenarioGolden,
  runScenario,
  ScenarioError,
  PASSPORT_ERROR_CODES,
} from "../src/index.ts";
import { runCli } from "../src/cli.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scenarioDir = join(root, "scenarios");

function scenarioFiles(): string[] {
  return readdirSync(scenarioDir).filter((f) => f.endsWith(".json")).sort();
}

describe("scenario files and golden transcripts", () => {
  test("every documented Passport error code has a scenario and a matching golden file", () => {
    const files = scenarioFiles();
    assert.ok(files.length >= 9, "expected scenario files");
    const codes = new Set<string>();
    for (const file of files) {
      const doc = parseScenario(readFileSync(join(scenarioDir, file), "utf8"), file);
      const result = runScenario(doc);
      assert.equal(result.ok, true, file + " " + JSON.stringify(result.steps.filter((s) => s.expectationFailures)));
      for (const code of result.summary.codes) codes.add(code);
      const golden = readFileSync(join(scenarioDir, "golden", file.replace(/\.json$/, ".golden.json")), "utf8");
      assert.equal(renderScenarioGolden(result), golden, "golden mismatch for " + file);
      assert.ok(result.steps.some((s) => s.kind === "recovery"), file + " should include a recovery flow");
    }
    for (const code of PASSPORT_ERROR_CODES) {
      assert.ok(codes.has(code), "missing documented error code " + code);
    }
  });

  test("retrying the same session after session_rule_exceeded stays denied", () => {
    const doc = parseScenario(readFileSync(join(scenarioDir, "session-rule-exceeded.json"), "utf8"));
    const result = runScenario(doc);
    const retry = result.steps.find((s) => s.action === "retry_same_session");
    assert.ok(retry);
    assert.equal(retry.decision, "deny");
    assert.equal(retry.code, "session_rule_exceeded");
    assert.equal(retry.retrySameSession, false);
    const blocked = result.steps.find((s) => s.outcome === "blocked_unconfirmed");
    assert.ok(blocked);
    assert.equal(blocked.applied, false);
    assert.equal(result.steps.at(-1)?.decision, "allow");
  });

  test("rejects malformed scenario documents", () => {
    assert.throws(() => parseScenario("{}"), ScenarioError);
    assert.throws(() => parseScenario("not json"), ScenarioError);
    const doc = parseScenario(
      JSON.stringify({
        name: "x",
        policy: { maxAmountPerTx: "1", maxTotalAmount: "2", ttl: "1h", createdAtMs: 1700000000000 },
        steps: [{ recovery: { action: "fix_request" } }],
      }),
    );
    assert.throws(() => runScenario(doc), /recovery requires a preceding denial/);
  });

  test("CLI scenario --check-golden exits 0 when goldens match", async () => {
    let out = "";
    const files = scenarioFiles().map((f) => join(scenarioDir, f));
    const code = await runCli(["scenario", ...files, "--check-golden"], {
      stdout: (t) => {
        out += t;
      },
      stderr: (t) => {
        out += t;
      },
    });
    assert.equal(code, 0, out);
    assert.match(out, /golden match/);
  });

  test("CLI scenario without files is a usage error", async () => {
    let err = "";
    const code = await runCli(["scenario"], {
      stdout: () => {},
      stderr: (t) => {
        err += t;
      },
    });
    assert.equal(code, 2);
    assert.match(err, /at least one scenario file/);
  });
});
