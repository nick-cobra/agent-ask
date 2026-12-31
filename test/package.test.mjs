import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as api from "agent-ask";
import { OPTIONS } from "../src/ask.mjs";
import { CHECK_OPTIONS, OPTIONS as COMMAND_OPTIONS } from "../src/cli.mjs";
import { KEYWORDS } from "../src/schema.mjs";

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

test("the package exports only its public parts", () => {
  assert.deepEqual(Object.keys(api).sort(), ["adapters", "ask", "failureCodes", "version"]);
  assert.equal(api.version, manifest.version);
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

/** Packs the package and gives npm an own home folder. */
function pack(t) {
  const folder = emptyFolder(t);
  const home = join(folder, "home");
  mkdirSync(home);
  // Only Node.js, npm, Git and the new command can be found, not an agent-ask of before.
  const tools = join(folder, "tools");
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, "node"));
  // The program of the example adapter.
  const parrot = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "parrot 1.4.0"; else echo '{"answer":"Hello","model":"parrot-small-7"}'; fi
`;
  writeFileSync(join(tools, "parrot"), parrot, { mode: 0o755 });
  const PATH = `${tools}:/usr/bin:/bin`;
  const npm = (args, cwd) => {
    const env = { ...process.env, HOME: home, npm_config_cache: join(folder, "cache") };
    const { status, stdout, stderr } = run("npm", args, { cwd, env });
    assert.equal(status, 0, stderr);
    return stdout;
  };
  const [{ filename }] = JSON.parse(npm(["pack", "--json", "--pack-destination", folder], root));
  return { folder, home, PATH, npm, archive: join(folder, filename) };
}

/** A Git repository that knows nothing about the package. */
function repository(folder, env) {
  const other = join(folder, "other");
  mkdirSync(other);
  const git = (...args) => run("git", args, { cwd: other, env });
  assert.equal(git("init", "--quiet").status, 0);
  writeFileSync(join(other, "file.txt"), "text\n");
  return {
    other,
    state: () => {
      const { status, stdout } = git("status", "--porcelain");
      assert.equal(status, 0);
      return stdout;
    },
  };
}

const USED = ["--adapter", join(root, "examples", "local-agent.mjs"), "--folder", ".", "Q"];

test("installed for one person, the command works in another repository", (t) => {
  const { folder, home, PATH, npm, archive } = pack(t);
  const prefix = join(folder, "installed");
  npm(["install", "--global", "--offline", "--prefix", prefix, archive], folder);
  const env = { ...process.env, HOME: home, PATH: `${join(prefix, "bin")}:${PATH}` };
  // No other installation answers here.
  const { stdout: found } = run("/bin/sh", ["-c", "command -v agent-ask"], { env });
  assert.equal(found.trim(), join(prefix, "bin", "agent-ask"));
  const { other, state } = repository(folder, env);
  const before = state();
  assert.deepEqual(run("agent-ask", ["--version"], { cwd: other, env }), printed(manifest.version));
  const { status, stderr } = run("agent-ask", USED, { cwd: other, env });
  assert.equal(status, 0, stderr);
  assert.equal(state(), before);
});

test("installed in a project, the command works there and in another repository", (t) => {
  const { folder, home, PATH, npm, archive } = pack(t);
  const project = join(folder, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), '{ "name": "project", "private": true }');
  npm(["install", "--save-dev", "--offline", archive], project);
  const { devDependencies } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(devDependencies), ["agent-ask"]);
  const env = { ...process.env, HOME: home, PATH };
  const { other, state } = repository(folder, env);
  const before = state();
  const command = join(project, "node_modules", ".bin", "agent-ask");
  for (const cwd of [project, other]) {
    assert.deepEqual(run(command, ["--version"], { cwd, env }), printed(manifest.version));
  }
  const { status, stderr } = run(command, USED, { cwd: other, env });
  assert.equal(status, 0, stderr);
  assert.equal(state(), before);
  const code = 'import("agent-ask").then(({ version }) => console.log(version))';
  assert.deepEqual(run("node", ["-e", code], { cwd: project, env }), printed(manifest.version));
});

const readme = readFileSync(join(root, "README.md"), "utf8");
/** The part of the README from a heading to the next one of the same or a higher level. */
function section(heading) {
  const level = heading.indexOf(" ");
  const rest = readme.slice(readme.indexOf(`\n${heading}\n`) + heading.length + 2);
  return rest.split(new RegExp(`\\n#{1,${level}} `))[0];
}

test("the README names every option, failure code and schema keyword, and no other", () => {
  const names = (text, pattern) => [...new Set(text.match(pattern))].sort();
  const table = (text) => text.split("\n").filter((line) => line.startsWith("| `"));
  const firstCells = (text) => table(text).map((line) => line.split("|")[1]);
  const { stdout } = run(source, ["--help"]);
  const described = names(
    firstCells(section("## Use it from the command line")).join(),
    /--[a-z-]+/g,
  );
  const accepted = Object.keys({ ...COMMAND_OPTIONS, ...CHECK_OPTIONS }).map((name) => `--${name}`);
  assert.deepEqual(described, accepted.sort());
  assert.deepEqual(
    described,
    names(stdout.replace(/^Usage[^]*?\n\n/m, ""), /(?<=^ .*)--[a-z-]+/gm),
  );
  const codes = firstCells(section("### Failure codes")).map((cell) => cell.trim().slice(1, -1));
  assert.deepEqual(codes.sort(), [...api.failureCodes].sort());
  const list = section("## Answers as JSON")
    .split("\n")
    .filter((line) => line.startsWith("- "));
  const keywords = names(list.join(), /(?<=`)[$a-zA-Z]+(?=`)/g);
  assert.deepEqual(keywords, [...KEYWORDS].sort());
});

test("the README describes every option and result field of the function", () => {
  const text = section("## Use it from JavaScript");
  for (const name of OPTIONS) assert.match(text, new RegExp(`\\b${name}\\b`));
  for (const name of ["ok", "answer", "failure", "answeredModel", "agentVersion", "usage"]) {
    assert.ok(text.includes(`| \`${name}\``), name);
  }
});
