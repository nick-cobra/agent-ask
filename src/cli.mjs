import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addAbortSignal } from "node:stream";
import { parseArgs } from "node:util";
import { WrongUse } from "./adapter.mjs";
import { check } from "./check.mjs";
import { readTextFile } from "./file.mjs";
import { MAX_QUESTION_BYTES } from "./ask.mjs";
import { adapters, ask, version } from "./index.mjs";
import { failureText, withoutControl } from "./result.mjs";

const HELP = `agent-ask: ask an AI coding agent for an opinion, without letting it change anything.

Usage: agent-ask --agent NAME [options] "QUESTION"
       agent-ask --adapter FILE [options] "QUESTION"
A long question can come from the standard input instead.
       agent-ask check --agent NAME [--with-model]
Tests the limits of the installed agent, for example after an update.

  --agent NAME          the agent: ${Object.keys(adapters).join(", ")}
  --adapter FILE        another agent, through its adapter, a JavaScript module
  --folder DIR          a folder that the agent may read (repeatable)
  --image FILE          an image that the agent must look at (repeatable)
  --instructions FILE   a text that is put before the question (repeatable)
  --model NAME          the model; without it the agent decides
  --effort LEVEL        the effort; without it the agent decides
  --schema FILE         the answer must match this JSON Schema
  --timeout SECONDS     the time limit, 600 by default
  --keep                keep the conversation; its ID follows an answer on the error output
  --conversation ID     continue a kept conversation
  --pass-env NAME       give the agent this environment variable (repeatable)
  --json                print the complete result as JSON
  --with-model          only for check: ask the real agent to break its limits too
  --version, --help
`;

export const OPTIONS = {
  agent: { type: "string" },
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
export const CHECK_OPTIONS = {
  agent: { type: "string" },
  adapter: { type: "string" },
  "with-model": { type: "boolean" },
};
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Reads to the end, until the signal aborts, or until it is too long for a question. */
async function readInput(stream, signal) {
  let text = "";
  let bytes = 0;
  stream.setEncoding("utf8");
  addAbortSignal(signal, stream);
  try {
    for await (const chunk of stream) {
      text += chunk;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_QUESTION_BYTES) break;
    }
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
    text = await readTextFile(file);
  } catch {
    throw new WrongUse(`file cannot be read: ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WrongUse(`not a JSON file: ${file}`);
  }
}

/** Waits for the promise, but not after the signal has aborted. */
async function untilAbort(promise, signal, fallback) {
  let cancel;
  const aborted = new Promise((resolve) => (cancel = () => resolve(fallback)));
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Stands in for an adapter that was not loaded before the call was cancelled. */
const NOT_LOADED = {
  name: "not loaded",
  supports: Object.fromEntries(
    ["folders", "images", "schema", "conversations", "effort", "reportsModel"].map((name) => [
      name,
      true,
    ]),
  ),
  request() {},
};

async function loadAdapter(name, file) {
  if (Boolean(name) === Boolean(file)) throw new WrongUse("use either --agent or --adapter");
  if (name) {
    if (!Object.hasOwn(adapters, name)) throw new WrongUse(`unknown agent: ${name}`);
    return adapters[name];
  }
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
  const adapter = await untilAbort(loadAdapter(values.agent, values.adapter), signal, NOT_LOADED);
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

function printRemains({ remainingProcesses = [], remainingFolder }) {
  if (remainingFolder) console.error(`This folder could not be deleted: ${remainingFolder}`);
  if (remainingProcesses.length > 0) {
    console.error(`These processes could not be ended: ${remainingProcesses.join(", ")}`);
  }
}

function parse(args, options, more) {
  try {
    return parseArgs({ args, options, ...more });
  } catch (error) {
    throw new WrongUse(error.message);
  }
}

/** Returns 0 only when the agent could not break any limit. */
async function runCheck(args, { signal }) {
  const { values } = parse(args, CHECK_OPTIONS);
  const adapter = await loadAdapter(values.agent, values.adapter);
  const outcome = await check(adapter, { withModel: values["with-model"], signal });
  const { agentVersion, lines, problem, conversation, remains } = outcome;
  const count = (wanted) => lines.filter(({ result }) => result === wanted).length;
  console.log(`${adapter.name} ${agentVersion ?? "(unknown version)"} on ${process.platform}`);
  for (const { name, result } of lines) console.log(`${result.padEnd(12)} ${name}`);
  if (count("not tried") > 0) {
    console.log(`The model did not make ${count("not tried")} attempts. They prove nothing.`);
  }
  if (conversation) console.log(`The test conversation was kept: ${conversation}`);
  if (problem) console.error(`agent-ask: the test did not work: ${problem}`);
  for (const folder of remains.folders) printRemains({ remainingFolder: folder });
  printRemains({ remainingProcesses: remains.processes });
  const isClean = remains.folders.length + remains.processes.length === 0;
  return !problem && isClean && count("not stopped") === 0 ? 0 : 1;
}

/** Runs the command and returns its exit code: 0 answer, 1 failure, 2 wrong use. */
export async function main(args) {
  const control = new AbortController();
  const cancel = () => control.abort();
  for (const name of SIGNALS) process.on(name, cancel);
  try {
    if (args[0] === "check") return await runCheck(args.slice(1), control);
    const { values, positionals } = parse(args, OPTIONS, { allowPositionals: true });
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
    if (values.json) console.log(JSON.stringify(result));
    else if (result.ok) {
      console.log(
        typeof result.answer === "string" ? result.answer : JSON.stringify(result.answer),
      );
      if (result.conversation) console.error(`Conversation: ${result.conversation}`);
    }
    if (!result.ok && !values.json) {
      const { failure } = result;
      console.error(failureText({ ...failure, agentError: withoutControl(failure.agentError) }));
    }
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
