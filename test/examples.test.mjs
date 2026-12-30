import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { ask } from "../src/index.mjs";
import { httpAgent } from "../examples/http-agent.mjs";
import parrot from "../examples/local-agent.mjs";
import { testFolder, until } from "../test-support/stand-in.mjs";

/** Counts every program that this test process starts. */
function countPrograms(t) {
  let count = 0;
  const add = () => count++;
  subscribe("child_process", add);
  t.after(() => unsubscribe("child_process", add));
  return () => count;
}

test("the example with a local program works", async (t) => {
  const programs = countPrograms(t);
  const { folder } = testFolder(t);
  const program = join(folder, "parrot");
  writeFileSync(
    program,
    `#!${process.execPath}
const { readFileSync } = require("node:fs");
if (process.argv[2] === "--version") console.log("parrot 1.4.0");
else if (process.argv.includes("signed-out")) { console.error("You are not signed in"); process.exitCode = 1; }
else console.log(JSON.stringify({ answer: readFileSync(0, "utf8").trim().split("\\n").at(-1), model: "parrot-small-7" }));
`,
  );
  chmodSync(program, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${folder}${delimiter}${path}`;
  t.after(() => (process.env.PATH = path));

  const answer = await ask({
    adapter: parrot,
    question: "Hello?",
    folders: [folder],
    model: "small",
  });
  assert.equal(answer.answer, "Hello?");
  assert.equal(answer.agentVersion, "1.4.0");
  assert.equal(answer.answeredModel, "parrot-small-7");
  const { failure } = await ask({ adapter: parrot, question: "Hello?", model: "signed-out" });
  assert.equal(failure.code, "signed-out");
  assert.ok(programs() >= 4);
});

test("the example over HTTP works and starts no program", async (t) => {
  const programs = countPrograms(t);
  const received = [];
  const open = new Set();
  const server = createServer((request, response) => {
    open.add(response);
    response.on("close", () => open.delete(response));
    let body = "";
    request.on("data", (data) => (body += data));
    request.on("end", () => {
      const { question, model } = JSON.parse(body);
      received.push(question);
      if (model === "slow") return response.write("Partial answer");
      if (model === "broken") {
        return response.write("Partial answer", () => setTimeout(() => response.destroy(), 100));
      }
      if (model === "cut") return response.end(Buffer.from([0x4f, 0x4b, 0xe2, 0x82]));
      // Neither of these two ends by itself.
      if (model === "limited") return response.writeHead(429).write("Too many");
      if (model === "long") return response.write("界".repeat(3 * 1024 * 1024));
      response.setHeader("x-model", "m-1").end("From the server");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  const adapter = httpAgent({ url: `http://127.0.0.1:${server.address().port}/` });

  const answer = await ask({ adapter, question: "Hello?" });
  assert.equal(answer.answer, "From the server");
  assert.equal(answer.agentVersion, null);
  assert.deepEqual(received, ["# Question\n\nHello?\n"]);
  const limited = await ask({ adapter, question: "Q", model: "limited" });
  assert.equal(limited.failure.code, "limit-reached");
  const long = await ask({ adapter, question: "Q", model: "long" });
  assert.equal(long.failure.code, "answer-too-large");
  assert.equal(long.failure.uncheckedText, "界".repeat(Math.floor((8 * 1024 * 1024) / 3)));
  assert.equal(long.failure.uncheckedTextCut, true);
  assert.equal((await ask({ adapter, question: "Q", model: "cut" })).answer, "OK\ufffd");
  const broken = await ask({ adapter, question: "Q", model: "broken" });
  assert.deepEqual([broken.failure.code, broken.failure.agentState], ["other", "ended"]);
  assert.equal(broken.failure.uncheckedText, "Partial answer");
  // The adapter has closed the responses that did not end.
  await until(() => open.size === 0);
  const slow = await ask({ adapter, question: "Q", model: "slow", timeoutMs: 200 });
  assert.equal(slow.failure.code, "timed-out");
  assert.equal(slow.failure.agentState, "stopped");
  assert.equal(slow.failure.uncheckedText, "Partial answer");
  const signal = AbortSignal.timeout(200);
  const cancelled = await ask({ adapter, question: "Q", model: "slow", signal });
  assert.equal(cancelled.failure.code, "cancelled");
  assert.equal(cancelled.failure.uncheckedText, "Partial answer");
  const folder = await ask({ adapter, question: "Q", folders: ["."] });
  assert.equal(folder.failure.code, "option-not-supported");
  assert.equal(programs(), 0);
});

test("over HTTP, the reason stays the same when the response cannot be closed", async () => {
  const codes = { 200: "answer-too-large", 401: "signed-out", 429: "limit-reached" };
  for (const [status, code] of Object.entries(codes)) {
    const body = new ReadableStream({
      pull: (control) => control.enqueue(new Uint8Array(1024 * 1024).fill(97)),
      cancel: () => Promise.reject(new Error("no")),
    });
    const fetch = async () => new Response(body, { status: Number(status) });
    const adapter = httpAgent({ url: "http://example.test", fetch });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.equal(failure.code, code);
  }
});

test("the core does not know any agent", () => {
  const core = new URL("../src/", import.meta.url);
  for (const file of readdirSync(core, { withFileTypes: true })) {
    if (!file.isFile()) continue;
    const text = readFileSync(new URL(file.name, core), "utf8");
    assert.doesNotMatch(text, /codex|claude|gemini|openai|anthropic|parrot/i, file.name);
  }
});
