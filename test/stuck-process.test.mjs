import assert from "node:assert/strict";
import { test } from "node:test";
import { ask } from "../src/index.mjs";
import { isAlive, standInAdapter, testFolder } from "../test-support/stand-in.mjs";

// This test has a file of its own, because it changes process.kill for the whole
// test process. The agent then behaves like a program that the system cannot end.
test("a process that cannot be ended is reported in time", async (t) => {
  const { record, starts } = testFolder(t);
  const sent = [];
  const onStart = () => t.mock.method(process, "kill", (pid, name) => name && sent.push(name));

  const adapter = standInAdapter({ record, hang: true });
  const begin = Date.now();
  const result = await ask({ adapter, question: "Q", onStart, timeoutMs: 1_500 });
  assert.ok(Date.now() - begin < 1_500 + 10_000);

  const [{ pid }] = starts();
  t.mock.restoreAll();
  assert.ok(isAlive(pid));
  process.kill(pid, "SIGKILL");
  assert.equal(result.failure.code, "timed-out");
  assert.equal(result.failure.agentState, "stopped");
  assert.deepEqual(result.remainingProcesses, [pid]);
  assert.equal(sent[0], "SIGTERM");
  assert.ok(sent.includes("SIGKILL"));
});
