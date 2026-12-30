import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function run(folder, ...args) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(folder, "bin", "agent-ask.mjs"), ...args],
    { encoding: "utf8" },
  );
  return { status, stdout, stderr };
}

test("--version prints the version in package.json", () => {
  assert.deepEqual(run(root, "--version"), {
    status: 0,
    stdout: `${manifest.version}\n`,
    stderr: "",
  });
});

test("--help prints one line that says what the command is for", () => {
  const { status, stdout, stderr } = run(root, "--help");
  assert.equal(status, 0);
  assert.match(stdout, /^agent-ask: ask .+\n$/);
  assert.equal(stderr, "");
});

for (const args of [[], ["What is this?"], ["--version", "extra"]]) {
  test(`any other call is refused: ${JSON.stringify(args)}`, () => {
    const { status, stdout, stderr } = run(root, ...args);
    assert.equal(status, 2);
    assert.equal(stdout, "");
    assert.match(stderr, /not available/);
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
  assert.equal(run(copy, "--version").stdout, `${manifest.version}\n`);
});
