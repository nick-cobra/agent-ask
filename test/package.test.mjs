import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as api from "agent-ask";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const source = join(root, manifest.bin["agent-ask"]);

function run(command, args, options = {}) {
  const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", ...options });
  return { status, stdout, stderr };
}

function emptyFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), "agent-ask-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function printed(version) {
  return { status: 0, stdout: `${version}\n`, stderr: "" };
}

test("--version prints the version in package.json", () => {
  assert.deepEqual(run(source, ["--version"]), printed(manifest.version));
});

test("--help prints one line that says what the command is for", () => {
  assert.deepEqual(run(source, ["--help"]), {
    status: 0,
    stdout:
      "agent-ask: ask an AI coding agent for an opinion, without letting it change anything.\n",
    stderr: "",
  });
});

for (const args of [
  [],
  ["What is this?"],
  ["--unknown"],
  ["--version", "extra"],
  ["--help", "extra"],
  ["--version", "--version"],
  ["--help", "--help"],
]) {
  test(`any other call is refused: ${JSON.stringify(args)}`, () => {
    assert.deepEqual(run(source, args), {
      status: 2,
      stdout: "",
      stderr: "agent-ask: asking an agent is not available in this version yet.\n",
    });
  });
}

test("the package exports only its version", () => {
  assert.deepEqual({ ...api }, { version: manifest.version });
});

const dependencyKinds = (content) =>
  Object.keys(content).filter((key) => /dependencies/i.test(key));

test("the package has no dependency of any kind", () => {
  assert.deepEqual(dependencyKinds(manifest), []);
});

test("the dependency check knows every kind that npm has", () => {
  const kinds = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "optionalDependencies",
    "bundleDependencies",
    "bundledDependencies",
  ];
  for (const kind of kinds) assert.deepEqual(dependencyKinds({ ...manifest, [kind]: {} }), [kind]);
});

test("the command works from a copy of the listed files", (t) => {
  assert.deepEqual(manifest.files, ["bin/", "src/", "LICENSE", "README.md", "CHANGELOG.md"]);
  const copy = emptyFolder(t);
  for (const name of ["package.json", ...manifest.files]) {
    cpSync(join(root, name), join(copy, name), { recursive: true });
  }
  const command = join(copy, manifest.bin["agent-ask"]);
  for (const cwd of [copy, emptyFolder(t)]) {
    assert.deepEqual(run(command, ["--version"], { cwd }), printed(manifest.version));
  }
  // The copy reads its own package.json, not the one of this checkout.
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...manifest, version: "9.8.7" }));
  assert.deepEqual(run(command, ["--version"], { cwd: copy }), printed("9.8.7"));
});

test("npm can pack and install the package, and then finds the command by its name", (t) => {
  const folder = emptyFolder(t);
  const npm = (...args) => {
    const { status, stdout, stderr } = run("npm", args, { cwd: root });
    assert.equal(status, 0, stderr);
    return stdout;
  };
  const [{ filename }] = JSON.parse(npm("pack", "--json", "--pack-destination", folder));
  const prefix = join(folder, "installed");
  npm("install", "--global", "--offline", "--prefix", prefix, join(folder, filename));
  // Only Node.js and the new command can be found, not an agent-ask installed before.
  const tools = emptyFolder(t);
  symlinkSync(process.execPath, join(tools, "node"));
  const env = { ...process.env, PATH: `${join(prefix, "bin")}:${tools}` };
  assert.deepEqual(run("agent-ask", ["--version"], { cwd: folder, env }), printed(manifest.version));
});
