import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.ts";
import * as api from "../src/index.ts";
import { PASSPORT_ERROR_CODES } from "../src/evaluator.ts";
import {
  defaultKiteRpcUrl,
  KITE_MAINNET_CAIP2,
  KITE_TESTNET_CAIP2,
} from "../src/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

async function cliHelp(): Promise<string> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["--help"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  assert.equal(code, 0, stderr);
  return stdout;
}

function commandsFromHelp(help: string): string[] {
  const commands = new Set<string>();
  for (const line of help.split("\n")) {
    const match = line.match(/kite-passport-spend-sim\s+([a-z][a-z0-9-]*)/);
    if (match?.[1]) commands.add(match[1]);
  }
  return [...commands].sort();
}

describe("documentation consistency", () => {
  test("CLI help commands are documented in the README, architecture, and CLI docs", async () => {
    const help = await cliHelp();
    const commands = commandsFromHelp(help);
    assert.deepEqual(commands, [
      "check-settlement",
      "export-report",
      "scenario",
      "simulate",
      "verify-receipt",
    ]);
    const readme = read("README.md");
    const architecture = read("docs/ARCHITECTURE.md");
    const cliDoc = read("docs/CLI.md");
    for (const command of commands) {
      assert.match(help, new RegExp(command));
      assert.ok(readme.includes(command), `README.md does not mention CLI command ${command}`);
      assert.ok(
        architecture.includes(command),
        `docs/ARCHITECTURE.md does not mention CLI command ${command}`,
      );
      assert.ok(cliDoc.includes(command), `docs/CLI.md does not mention CLI command ${command}`);
    }
  });

  test("public runtime exports are named in the architecture doc", () => {
    const architecture = read("docs/ARCHITECTURE.md");
    const readme = read("README.md");
    const names = Object.keys(api).sort();
    assert.ok(names.includes("parseChallengeResponse"));
    assert.ok(names.includes("SessionLedger"));
    assert.ok(names.includes("checkSettlementOnChain"));
    for (const name of names) {
      assert.equal(typeof (api as Record<string, unknown>)[name] !== "undefined", true);
      const mentioned = architecture.includes(name) || readme.includes(name);
      assert.ok(mentioned, `public export ${name} is not mentioned in docs/ARCHITECTURE.md or README.md`);
    }
  });

  test("documented Passport error codes match the evaluator and the scenario files", () => {
    const readme = read("README.md");
    const scenarios = read("docs/SCENARIOS.md");
    assert.equal(PASSPORT_ERROR_CODES.length, 9);
    const files = readdirSync(join(ROOT, "scenarios")).filter((name) => name.endsWith(".json"));
    const scenarioText = files.map((name) => read(join("scenarios", name))).join("\n");
    for (const code of PASSPORT_ERROR_CODES) {
      assert.ok(readme.includes(code), `README.md does not mention Passport error code ${code}`);
      assert.ok(scenarios.includes(code), `docs/SCENARIOS.md does not mention Passport error code ${code}`);
      assert.ok(scenarioText.includes(code), `no scenario file mentions Passport error code ${code}`);
    }
  });

  test("env example states that no environment variables are read and documents RPC flags from help", async () => {
    const help = await cliHelp();
    const envExample = read(".env.example");
    assert.match(envExample, /does not read environment variables/);
    assert.ok(help.includes("--rpc-url"));
    assert.ok(help.includes("--rpc-response"));
    assert.ok(envExample.includes("--rpc-url"));
    assert.ok(envExample.includes("--rpc-response"));
    assert.ok(envExample.includes("https://rpc.gokite.ai/"));
    assert.ok(envExample.includes("https://rpc-testnet.gokite.ai/"));
    assert.equal(defaultKiteRpcUrl(KITE_MAINNET_CAIP2), "https://rpc.gokite.ai/");
    assert.equal(defaultKiteRpcUrl(KITE_TESTNET_CAIP2), "https://rpc-testnet.gokite.ai/");
    assert.equal(defaultKiteRpcUrl("kite-testnet"), undefined);
    const architecture = read("docs/ARCHITECTURE.md");
    assert.ok(architecture.includes("--rpc-url"));
    assert.ok(architecture.includes("do not read environment variables"));
  });

  test("testing doc names each test file and the check command", () => {
    const testing = read("docs/TESTING.md");
    const files = readdirSync(join(ROOT, "test")).filter((name) => name.endsWith(".test.ts"));
    assert.ok(files.includes("docs-consistency.test.ts"));
    for (const file of files) {
      assert.ok(testing.includes(file), `docs/TESTING.md does not mention ${file}`);
    }
    assert.ok(testing.includes("npm run check"));
    assert.ok(testing.includes("no lint script"));
    const changelog = read("CHANGELOG.md");
    for (const day of ["Day 1", "Day 2", "Day 3", "Day 4", "Day 5", "Day 6", "Day 7", "Day 8", "Day 9"]) {
      assert.ok(changelog.includes(day), `CHANGELOG.md does not mention ${day}`);
    }
  });
});
