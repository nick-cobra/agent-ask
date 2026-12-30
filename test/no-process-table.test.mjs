import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { isAlive, standInAdapter, testFolder } from "../test-support/stand-in.mjs";

// This test has a file of its own, because it takes `ps` away from the whole
// test process.
test("without the process table, the agent and its process group are still ended", async (t) => {
  t.mock.method(childProcess, "execFile", (file, args, options, done) => done(new Error("no ps")));
  syncBuiltinESMExports();
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);

  const answer = await ask({
    adapter: standInAdapter({ record, output: "a", groupChild: true }),
    question: "Q",
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.remainingProcesses, []);
  const adapter = standInAdapter({ record, hang: true, groupChild: true });
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 1_500 });
  assert.equal(failure.code, "timed-out");
  for (const { pid, child } of starts()) {
    assert.equal(isAlive(pid), false);
    assert.equal(isAlive(child), false);
  }
});
