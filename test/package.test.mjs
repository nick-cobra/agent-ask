import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// Starts the file that package.json names for the command, as an installed package
// does. This also tests the first line of the file and its rights.
function run(folder, args, cwd = tmpdir()) {
  const { status, stdout, stderr } = spawnSync(join(folder, manifest.bin["agent-ask"]), args, {
    encoding: "utf8",
    cwd,
  });
  return { status, stdout, stderr };
}

test("--version prints the version in package.json", () => {
  assert.deepEqual(run(root, ["--version"]), {
    status: 0,
    stdout: `${manifest.version}\n`,
    stderr: "",
  });
});

test("--help prints one line that says what the command is for", () => {
  assert.deepEqual(run(root, ["--help"]), {
    status: 0,
    stdout:
      "agent-ask: ask an AI coding agent for an opinion, without letting it change anything.\n",
    stderr: "",
  });
});

for (const args of [[], ["What is this?"], ["--version", "extra"]]) {
  test(`any other call is refused: ${JSON.stringify(args)}`, () => {
    assert.deepEqual(run(root, args), {
      status: 2,
      stdout: "",
      stderr: "agent-ask: asking an agent is not available in this version yet.\n",
    });
  });
}

test("the package has no dependency of any kind", () => {
  const kinds = Object.keys(manifest).filter((key) => /dependencies/i.test(key));
  assert.deepEqual(kinds, []);
});

test("the command works from a plain copy of the published files", (t) => {
  const copy = mkdtempSync(join(tmpdir(), "agent-ask-copy-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const name of ["package.json", ...manifest.files]) {
    cpSync(join(root, name), join(copy, name), { recursive: true });
  }
  for (const cwd of [copy, tmpdir()]) {
    assert.deepEqual(run(copy, ["--version"], cwd), {
      status: 0,
      stdout: `${manifest.version}\n`,
      stderr: "",
    });
  }
});
