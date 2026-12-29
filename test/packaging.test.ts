import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("npm pack and bin", () => {
  test("packed tarball installs a runnable CLI and the public library entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "kite-passport-pack-"));
    try {
      const packOut = execFileSync(
        "npm",
        ["pack", "--json", "--pack-destination", dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      const packed = JSON.parse(packOut) as Array<{
        filename: string;
        files: Array<{ path: string }>;
      }>;
      assert.equal(packed.length, 1);
      const entry = packed[0]!;
      const paths = entry.files.map((file) => file.path);
      for (const required of [
        "package.json",
        "README.md",
        "LICENSE",
        "CHANGELOG.md",
        "dist/cli.js",
        "dist/index.js",
        "dist/index.d.ts",
      ]) {
        assert.ok(paths.includes(required), "tarball missing " + required);
      }
      assert.equal(
        paths.some((path) => path.startsWith("src/") || path.startsWith("test/")),
        false,
      );

      const listing = execFileSync("tar", ["-tzvf", join(dir, entry.filename)], {
        encoding: "utf8",
      });
      const cliLine = listing
        .split("\n")
        .find((line) => line.endsWith("package/dist/cli.js"));
      assert.ok(cliLine, "packed cli.js missing from tar listing");

      const installDir = join(dir, "install");
      execFileSync("mkdir", ["-p", installDir]);
      execFileSync("npm", ["init", "-y"], { cwd: installDir, encoding: "utf8" });
      execFileSync(
        "npm",
        ["install", join(dir, entry.filename), "--ignore-scripts"],
        { cwd: installDir, encoding: "utf8" },
      );

      const bin = join(installDir, "node_modules", ".bin", "kite-passport-spend-sim");
      const installedCli = join(
        installDir,
        "node_modules",
        "kite-passport-spend-sim",
        "dist",
        "cli.js",
      );
      assert.equal(statSync(installedCli).mode & 0o111, 0o111);
      const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
      const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        version: string;
      };
      assert.equal(version, pkg.version);
      assert.equal(pkg.version, "0.1.0");

      const help = execFileSync(bin, ["--help"], { encoding: "utf8" });
      assert.match(help, /simulate --policy/);

      const exported = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          "import { parseChallengeResponse } from 'kite-passport-spend-sim'; console.log(typeof parseChallengeResponse);",
        ],
        { cwd: installDir, encoding: "utf8" },
      ).trim();
      assert.equal(exported, "function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
