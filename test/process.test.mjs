import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { isAlive, standInAdapter, testFolder, until } from "../test-support/stand-in.mjs";

const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
const LIMIT_MS = 10_000;

function assertAllEnded({ pid, child }) {
  assert.equal(isAlive(pid), false, "the agent is still running");
  assert.equal(isAlive(child), false, "the child is still running");
}

// The escaped child has left the group, has lost its parent and ignores the
// first request to end. See the helper.
describe("the end of the agent and of its escaped child", { concurrency: true }, () => {
  test("after an answer, also while the child holds the output open", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, escape: "holds-output", output: "yes" });
    const begin = Date.now();
    const result = await ask({ adapter, question: "Q" });
    assert.equal(result.answer, "yes");
    assert.deepEqual(result.remainingProcesses, []);
    assert.ok(Date.now() - begin < LIMIT_MS + 2_000);
    assertAllEnded(starts()[0]);
  });

  test("after a timeout", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, escape: true, hang: true });
    const begin = Date.now();
    const result = await ask({ adapter, question: "Q", timeoutMs: 4_000 });
    assert.ok(Date.now() - begin < 4_000 + LIMIT_MS);
    assert.equal(result.failure.code, "timed-out");
    assert.equal(result.failure.agentState, "stopped");
    assert.deepEqual(result.remainingProcesses, []);
    assertAllEnded(starts()[0]);
  });

  test("after a cancellation through the signal", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, escape: true, hang: true });
    const control = new AbortController();
    const pending = ask({ adapter, question: "Q", signal: control.signal });
    const [start] = await until(() => starts().length > 0 && starts());
    const begin = Date.now();
    control.abort();
    const result = await pending;
    assert.ok(Date.now() - begin < LIMIT_MS);
    assert.equal(result.failure.code, "cancelled");
    assert.deepEqual(result.remainingProcesses, []);
    assertAllEnded(start);
  });

  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    test(`after ${name} to the command`, async (t) => {
      const { folder, record, starts } = testFolder(t);
      const scenario = JSON.stringify({ record, escape: true, hang: true });
      const helper = new URL("../test-support/stand-in.mjs", import.meta.url).href;
      const adapterFile = join(folder, "adapter.mjs");
      writeFileSync(
        adapterFile,
        `import { standInAdapter } from ${JSON.stringify(helper)};\nexport default standInAdapter(${scenario});\n`,
      );
      const child = spawn(command, ["--adapter", adapterFile, "Q"], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let errorOutput = "";
      child.stderr.on("data", (data) => (errorOutput += data));
      const closed = new Promise((resolve) => child.once("close", resolve));
      const [start] = await until(() => starts().length > 0 && starts());
      const begin = Date.now();
      child.kill(name);
      assert.equal(await closed, 1);
      assert.ok(Date.now() - begin < LIMIT_MS);
      assert.equal(errorOutput, "agent-ask: cancelled: The call was cancelled.\n");
      assertAllEnded(start);
    });
  }
});

describe("the search for the version", { concurrency: true }, () => {
  const hanging = (record) =>
    standInAdapter({ record }, { versionArguments: ["-e", "setInterval(() => {}, 1000)"] });

  test("ends with the time of the call", async (t) => {
    const { record, starts } = testFolder(t);
    const result = await ask({ adapter: hanging(record), question: "Q", timeoutMs: 600 });
    assert.equal(result.failure.code, "timed-out");
    assert.equal(result.failure.agentState, "never-started");
    assert.deepEqual(starts(), []);
  });

  test("ends with a cancellation", async (t) => {
    const { record, starts } = testFolder(t);
    const signal = AbortSignal.timeout(400);
    const result = await ask({ adapter: hanging(record), question: "Q", signal });
    assert.equal(result.failure.code, "cancelled");
    assert.equal(result.failure.agentState, "never-started");
    assert.deepEqual(starts(), []);
  });

  test("does not start with an aborted signal", async (t) => {
    const { record, starts } = testFolder(t);
    let searched = false;
    const adapter = standInAdapter({ record }, { readVersion: () => (searched = true) });
    const result = await ask({ adapter, question: "Q", signal: AbortSignal.abort() });
    assert.equal(result.failure.code, "cancelled");
    assert.equal(searched, false);
    assert.deepEqual(starts(), []);
  });
});

test("the private folder is gone after an answer and after a failure", async (t) => {
  const { record, starts } = testFolder(t);
  const before = new Set(readdirSync(tmpdir()));
  for (const exitCode of [0, 1]) {
    const result = await ask({
      adapter: standInAdapter({ record, output: "a", exitCode }),
      question: "Q",
    });
    assert.equal(result.remainingFolder, null);
  }
  const names = starts().map(({ cwd }) => cwd.split("/").at(-1));
  assert.equal(new Set(names).size, 2);
  for (const name of names) {
    assert.match(name, /^agent-ask-/);
    assert.equal(before.has(name), false);
    assert.equal(readdirSync(tmpdir()).includes(name), false);
  }
});

test("a private folder that cannot be deleted is reported", async (t) => {
  const { record } = testFolder(t);
  let locked;
  const adapter = standInAdapter({ record, output: "a" });
  const { prepare } = adapter.program;
  adapter.program.prepare = (call) => {
    locked = join(call.privateFolder, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    return prepare(call);
  };
  const result = await ask({ adapter, question: "Q" });
  chmodSync(locked, 0o700);
  t.after(() =>
    import("node:fs").then(({ rmSync }) => rmSync(result.remainingFolder, { recursive: true })),
  );
  assert.equal(result.ok, true);
  assert.equal(locked, join(result.remainingFolder, "locked"));
});
