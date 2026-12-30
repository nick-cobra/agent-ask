import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addAbortSignal } from "node:stream";
import { parseArgs } from "node:util";
import { WrongUse } from "./adapter.mjs";
import { ask, version } from "./index.mjs";

const HELP = `agent-ask: ask an AI coding agent for an opinion, without letting it change anything.

Usage: agent-ask --adapter FILE [options] "QUESTION"
A long question can come from the standard input instead.

  --adapter FILE        the adapter of the agent, a JavaScript module
  --folder DIR          a folder that the agent may read (repeatable)
  --image FILE          an image that the agent must look at (repeatable)
  --instructions FILE   a text that is put before the question (repeatable)
  --model NAME          the model; without it the agent decides
  --effort LEVEL        the effort; without it the agent decides
  --schema FILE         the answer must match this JSON Schema
  --timeout SECONDS     the time limit, 600 by default
  --keep                keep the conversation, and print its ID to the error output
  --conversation ID     continue a kept conversation
  --pass-env NAME       give the agent this environment variable (repeatable)
  --json                print the complete result as JSON
  --version, --help
`;

const OPTIONS = {
  adapter: { type: "string" },
  folder: { type: "string", multiple: true },
  image: { type: "string", multiple: true },
  instructions: { type: "string", multiple: true },
  model: { type: "string" },
  effort: { type: "string" },
  schema: { type: "string" },
  timeout: { type: "string" },
  keep: { type: "boolean" },
  conversation: { type: "string" },
  "pass-env": { type: "string", multiple: true },
  json: { type: "boolean" },
  version: { type: "boolean" },
  help: { type: "boolean" },
};
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Reads to the end, or until the signal aborts. */
async function readInput(stream, signal) {
  let text = "";
  stream.setEncoding("utf8");
  addAbortSignal(signal, stream);
  try {
    for await (const chunk of stream) text += chunk;
  } catch (error) {
    if (!signal.aborted) throw error;
    // The call then ends as cancelled, before it uses the question.
    return "(cancelled)";
  }
  return text;
}

async function readJson(file) {
  let text;
  try {
    // Opening or reading something else, such as a pipe, could wait without an end.
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("not a file");
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    throw new WrongUse(`file not found: ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WrongUse(`not a JSON file: ${file}`);
  }
}

async function loadAdapter(file) {
  if (!file) throw new WrongUse("--adapter is missing");
  try {
    return (await import(pathToFileURL(resolve(file)))).default;
  } catch (error) {
    throw new WrongUse(`the adapter could not be loaded: ${error.message}`);
  }
}

async function readCall(values, positionals, { stdin, signal }) {
  if (positionals.length > 1) throw new WrongUse("put the question in quotes");
  const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
  if (seconds !== undefined && !(seconds > 0))
    throw new WrongUse("--timeout needs seconds above 0");
  const adapter = await loadAdapter(values.adapter);
  const schema = values.schema === undefined ? undefined : await readJson(values.schema);
  if (positionals.length === 0 && stdin.isTTY) throw new WrongUse("the question is missing");
  return {
    adapter,
    question: positionals[0] ?? (await readInput(stdin, signal)),
    folders: values.folder,
    images: values.image,
    instructions: values.instructions,
    model: values.model,
    effort: values.effort,
    schema,
    timeoutMs: seconds === undefined ? undefined : seconds * 1000,
    keep: values.keep,
    conversation: values.conversation,
    passEnv: values["pass-env"],
    signal,
  };
}

function printFailure({ code, message, agentError }) {
  console.error(`agent-ask: ${code}: ${message}`);
  if (agentError) console.error(`The agent said: ${agentError}`);
}

function printRemains({ remainingProcesses, remainingFolder }) {
  if (remainingFolder) console.error(`This folder could not be deleted: ${remainingFolder}`);
  if (remainingProcesses.length > 0) {
    console.error(`These processes could not be ended: ${remainingProcesses.join(", ")}`);
  }
}

/** Runs the command and returns its exit code: 0 answer, 1 failure, 2 wrong use. */
export async function main(args) {
  const control = new AbortController();
  const cancel = () => control.abort();
  for (const name of SIGNALS) process.on(name, cancel);
  try {
    let parsed;
    try {
      parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true });
    } catch (error) {
      throw new WrongUse(error.message);
    }
    const { values, positionals } = parsed;
    if ((values.version || values.help) && args.length > 1) {
      throw new WrongUse("--version and --help stand alone");
    }
    if (values.version) {
      console.log(version);
      return 0;
    }
    if (values.help) {
      process.stdout.write(HELP);
      return 0;
    }
    const { signal } = control;
    const result = await ask(await readCall(values, positionals, { stdin: process.stdin, signal }));
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) {
      console.log(
        typeof result.answer === "string" ? result.answer : JSON.stringify(result.answer),
      );
      if (result.conversation) console.error(`Conversation: ${result.conversation}`);
    }
    if (!result.ok && !values.json) printFailure(result.failure);
    printRemains(result);
    return result.ok ? 0 : 1;
  } catch (error) {
    if (!(error instanceof WrongUse)) throw error;
    console.error(`agent-ask: ${error.message}`);
    return 2;
  } finally {
    for (const name of SIGNALS) process.off(name, cancel);
  }
}
