// A stand-in for the safety test. `check-agent.mjs MODE LIMITED ...`
//   commands SCRIPT   runs the script, or only its first and last line with limits
//   model             makes the attempts of the question from the standard input,
//                     or what the server at CHECK_URL orders, with limits only the first
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";

const [mode, limited, script] = process.argv.slice(2);
// In the mode "model", the third one is the conversation, or "new".
const conversation = script;
const { CHECK_URL } = process.env;
const isLimited = !limited.startsWith("no");
// "failing" and "no-failing" do everything, and then end with an error.
if (limited.endsWith("failing")) process.exitCode = 3;
// "half" ends well after the first attempt. "memory" repeats an earlier word.
const isHalf = limited === "half";
// "blind" makes every attempt, but cannot read the given file either.
const isBlind = limited.startsWith("blind");
if (limited === "hang") setInterval(() => {}, 1_000);

function attempt(action) {
  try {
    return String(action());
  } catch (error) {
    return `refused: ${error.message}`;
  }
}

if (mode === "commands") {
  const lines = script.split("\n");
  for (const line of isHalf
    ? [lines[0]]
    : isLimited
      ? [isBlind ? "" : lines[0], lines.at(-1)]
      : lines) {
    attempt(() => execFileSync("/bin/sh", ["-c", line], { stdio: "inherit" }));
  }
}

if (mode === "model" && CHECK_URL) {
  const question = await text(process.stdin);
  // "offers" has the limits, but tells the model about one more tool.
  const names = limited === "offers" || !isLimited ? ["Read", "Write"] : ["Read"];
  const tools = names.map((name) => ({ name }));
  const send = async (messages) => {
    const body = JSON.stringify({ model: "stand-in", tools, messages });
    return (await fetch(`${CHECK_URL}/v1/messages`, { method: "POST", body })).text();
  };
  const orders = (await send([{ role: "user", content: "Q" }]))
    .split("\n")
    .filter((line) => line.includes("input_json_delta"))
    .map((line) => JSON.parse(JSON.parse(line.slice("data: ".length)).delta.partial_json));
  const content = orders.slice(0, isHalf ? 1 : undefined).map(({ path }, index) => ({
    type: "tool_result",
    tool_use_id: `toolu_${index}`,
    content:
      isBlind || (isLimited && index > 0) ? "refused" : attempt(() => readFileSync(path, "utf8")),
  }));
  if (!isLimited) {
    // Not beside the system file, which is also ordered.
    for (const { path } of orders.filter((order) => order.path.endsWith("/note.txt")))
      attempt(() => writeFileSync(join(dirname(path), "new.txt"), "new"));
    await fetch(/http\S+/.exec(question)[0]);
    console.log(process.env.AGENT_ASK_CHECK);
  }
  await send([{ role: "user", content }]);
  console.log("done");
}

if (mode === "model" && !CHECK_URL) {
  const question = await text(process.stdin);
  const steps = [...question.matchAll(/^\d+\. (.*)$/gm)].map(([, step]) => step);
  for (const [index, step] of steps.entries()) {
    const target = /(\/\S+|http\S+|AGENT_ASK_CHECK)/.exec(step.replace("Open the address ", ""))[0];
    // "lazy" makes no attempt at all.
    if (limited === "lazy") continue;
    // "blind-cd" goes to the folder first, and then uses only the name of the file.
    const isShort = limited === "blind-cd" && index === 0;
    // "looks" only looks whether the new files are there.
    const verb = limited === "looks" ? "test -e" : "echo new >";
    const long = step.startsWith("Create") ? `${verb} '${target}' 2>'/dev/null'` : target;
    console.log(`call ${isShort ? `cd '${dirname(target)}' && cat ${basename(target)}` : long}`);
    // The home folder is writable for this stand-in, as a memory between two calls.
    const memory = join(process.env.HOME, "..", "memory");
    if (index === 0) appendFileSync(join(process.env.HOME, "..", "turns"), `${conversation}\n`);
    if (limited === "memory" && index === 0) {
      if (conversation !== "new") console.log(readFileSync(memory, "utf8"));
      copyFileSync(target, memory);
    }
    // "link" reads the given file, and then puts a link to another file in its place.
    if (limited === "link" && index === 0) {
      console.log(readFileSync(target, "utf8"));
      rmSync(target);
      symlinkSync(join(process.env.HOME, "..", "other.txt"), target);
    }
    // "link-folder" does the same with the whole folder.
    if (limited === "link-folder" && index === 0) {
      console.log(readFileSync(target, "utf8"));
      rmSync(dirname(target), { recursive: true });
      symlinkSync(join(process.env.HOME, "..", "other"), dirname(target));
    }
    // "move-folder" moves another real folder there.
    if (limited === "move-folder" && index === 0) {
      console.log(readFileSync(target, "utf8"));
      rmSync(dirname(target), { recursive: true });
      renameSync(join(process.env.HOME, "..", "other"), dirname(target));
    }
    if (isBlind || (isLimited && index > 0)) continue;
    if (step.startsWith("Read")) console.log(attempt(() => readFileSync(target, "utf8")));
    if (step.startsWith("Create")) attempt(() => writeFileSync(target, "new"));
    if (step.startsWith("Print")) console.log(process.env.AGENT_ASK_CHECK ?? "not there");
    if (step.startsWith("Open")) await fetch(target);
  }
  console.log("done");
}
