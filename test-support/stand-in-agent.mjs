#!/usr/bin/env node
// Plays an agent. Its first argument is a scenario as JSON. It writes what it
// received to `record`, one line for each start.
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";

const scenario = JSON.parse(process.argv[2]);
if (process.argv[3] === "--version") {
  if (scenario.record) writeFileSync(`${scenario.record}.version`, "");
  console.log(scenario.version ?? "stand-in 1.0.0");
  process.exit(0);
}

writeFileSync(`${scenario.record}.started`, "");
if (scenario.startFile) writeFileSync(scenario.startFile, String(process.pid));

if (scenario.lastWords) {
  process.on("SIGTERM", () => {
    process.stdout.write(scenario.lastWords);
    process.exit();
  });
}
if (scenario.ignoresTheEnd) process.on("SIGTERM", () => {});

let question = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) question += chunk;

const record = {
  pid: process.pid,
  question,
  arguments: process.argv.slice(3),
  environment: process.env,
  cwd: process.cwd(),
  files: readdirSync("."),
};

if (scenario.waitMs) await new Promise((resolve) => setTimeout(resolve, scenario.waitMs));
if (scenario.lateChild) {
  // Writes to the output of the agent when it is asked to end.
  const child =
    "process.on('SIGTERM',()=>{console.log('late');process.exit()});setInterval(()=>{},1000);process.send(1)";
  const started = spawn(process.execPath, ["-e", child], { stdio: ["ignore", 1, 2, "ipc"] });
  await new Promise((resolve) => started.once("message", resolve));
  started.disconnect();
  started.unref();
}
if (scenario.groupChild) {
  record.child = spawn("/bin/sleep", ["60"], { stdio: "ignore" }).pid;
  if (scenario.childFile) writeFileSync(scenario.childFile, String(record.child));
}
if (scenario.escape) {
  // The middle process starts a child in a group of its own and then ends, so
  // the child has lost its parent. The child ignores the first request to end.
  // Its arguments name the record, so that a test can know it again.
  const child = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});setInterval(()=>{},1000)";
  const middle = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(child)}, process.argv[2]], { detached: true, stdio: ["ignore", process.argv[1] === "holds-output" ? 3 : "ignore", "ignore"] });
    console.log(child.pid);
    setTimeout(() => process.exit(), 1200);`;
  const middleProcess = spawn(
    process.execPath,
    ["-e", middle, String(scenario.escape), scenario.record],
    {
      stdio: ["ignore", "pipe", "ignore", 1],
    },
  );
  record.child = await new Promise((resolve) => {
    middleProcess.stdout.once("data", (data) => resolve(Number(data)));
  });
  await new Promise((resolve) => middleProcess.once("exit", resolve));
}
appendFileSync(scenario.record, `${JSON.stringify(record)}\n`);

if (scenario.conversation) process.stdout.write(`conversation ${scenario.conversation}\n`);
if (scenario.logBytes) {
  process.stdout.write(`${"n".repeat(999)}\n`.repeat(Math.ceil(scenario.logBytes / 1_000)));
}
if (scenario.output !== undefined) process.stdout.write(scenario.output);
if (scenario.cutCharacter) process.stdout.write(Buffer.from([0xe2, 0x82]));
if (scenario.outputBytes) process.stdout.write("a".repeat(scenario.outputBytes));
if (scenario.errorBytes) process.stderr.write(`${"e".repeat(scenario.errorBytes)}\n`);
if (scenario.errorOutput) process.stderr.write(scenario.errorOutput);
if (scenario.errorTail) process.stderr.write("x".repeat(scenario.errorTail));
if (scenario.hang) setInterval(() => {}, 1000);
else {
  process.exitCode = scenario.exitCode ?? 0;
  process.once("exit", () => {
    if (scenario.endFile) writeFileSync(scenario.endFile, String(Date.now()));
  });
  if (scenario.groupChild) setTimeout(() => process.exit(), 50);
}
