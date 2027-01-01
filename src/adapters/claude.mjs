import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  checkEmpty,
  copyImages,
  createFolder,
  createKeptFolder,
  cutLine,
  wrongConversation,
} from "./common.mjs";
import { isTestedVersion } from "./version.mjs";

// The version for which the safety test passed. Later ones of the same minor
// version are accepted too. Change it only together with a new test run.
const TESTED_VERSION = "2.1.337";

const READ_TOOLS = ["Read", "Grep", "Glob"];
const SHORT_NAMES = ["haiku", "sonnet", "opus", "fable"];
const MODEL_SEPARATOR = ", ";

const FAILURES = [
  ["signed-out", /not logged in|please run \/login|invalid api key|failed to authenticate/i],
  [
    "limit-reached",
    /(hit|reached) your .*limit|limit reached|out of (extra )?usage|credit balance is too low/i,
  ],
  ["model-not-available", /issue with the selected model/i],
  ["conversation-not-found", /no conversation found with session id/i],
];

/** The options that limit Claude in every call. It gets no tool that changes or runs anything. */
const limits = [
  "--restricted",
  "--strict-mcp-config",
  "--disable-slash-commands",
  ...["--permission-mode", "dontAsk"],
  ...["--tools", READ_TOOLS.join(",")],
];

/** Claude has no option for an image, so it gets a copy and is told to read it. */
async function addImages(call) {
  const { folder, copies } = await copyImages(call);
  const list = copies.map((path) => `- ${path}\n`).join("");
  const input = `${call.question}\n# Images\n\nLook at each of these files with the Read tool first:\n\n${list}`;
  return { folder, input };
}

function conversationOptions(call) {
  if (call.conversation) return { args: ["--resume", call.conversation] };
  if (!call.keep) return { args: ["--no-session-persistence"] };
  // Chosen here, so that it is known also when Claude is stopped early.
  const conversation = randomUUID();
  return { args: ["--session-id", conversation], conversation };
}

// Claude starts in another folder. With a relative path it would not find the sign-in there,
// and with an empty one it would write its settings into that folder.
function wrongSettings({ callerEnvironment: { CLAUDE_CONFIG_DIR: settings } }) {
  if (settings === undefined || isAbsolute(settings)) return null;
  const text = `CLAUDE_CONFIG_DIR must be a full path, but it is "${settings}"`;
  return { error: { code: "option-not-supported", text } };
}

async function prepare(call) {
  const wrong = wrongConversation(call) ?? wrongSettings(call);
  if (wrong) return wrong;
  const { HOME: home = homedir(), CLAUDE_CONFIG_DIR: settings } = call.callerEnvironment;
  // Claude finds a conversation only from the folder in which it began.
  const cwd = call.keep ? join(home, ".agent-ask", "claude") : join(call.privateFolder, "empty");
  if (call.keep) await createKeptFolder(home, cwd);
  else await createFolder(cwd);
  await checkEmpty(cwd);
  const { args: conversationArgs, conversation } = conversationOptions(call);
  const args = ["--print", "--output-format", "stream-json", "--verbose", ...limits];
  args.push(...conversationArgs);

  const folders = [...call.folders];
  let input = call.question;
  if (call.images.length > 0) {
    const images = await addImages(call);
    folders.push(images.folder);
    input = images.input;
  }
  for (const folder of folders) args.push("--add-dir", folder);
  if (call.schema) args.push("--json-schema", JSON.stringify(call.schema));
  if (call.model) args.push("--model", call.model);
  if (call.effort) args.push("--effort", call.effort);

  const env = settings === undefined ? {} : { CLAUDE_CONFIG_DIR: settings };
  return { args, cwd, env, input, conversation };
}

function readEvents(output) {
  return output.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      // Not an event, or the last line of an agent that was stopped.
      return [];
    }
  });
}

function read({ stdout, stderr, exitCode, tooLarge }) {
  const outcome = { text: "" };
  const models = new Set();
  let result;
  for (const event of readEvents(stdout)) {
    if (event.type === "assistant" && !event.parent_tool_use_id) {
      const { model, content } = event.message;
      // Claude writes its own error texts under a name in angle brackets, or under none.
      if (model && !model.startsWith("<")) models.add(model);
      const text = content.filter(({ type }) => type === "text").map((part) => part.text);
      if (text.length > 0) outcome.text = text.join("");
    }
    if (event.type === "result") result = event;
  }
  // Each of them can have written the answer, so the call has a single model only with one.
  if (models.size > 0) outcome.model = [...models].join(MODEL_SEPARATOR);
  if (result) {
    outcome.conversation = result.session_id;
    // The second one names every model that worked on the call.
    outcome.usage = { usage: result.usage, modelUsage: result.modelUsage };
    if (result.structured_output !== undefined) {
      outcome.text = JSON.stringify(result.structured_output);
    } else if (typeof result.result === "string") outcome.text = result.result;
    // Without an answer in its result, Claude gave none. A message before it is not one.
    else if (exitCode === 0 && !result.is_error) outcome.text = "";
  }
  if (exitCode !== 0 || !result || result.is_error) {
    // Only an error result has the text of an error. Any other one is the answer.
    const message = result?.is_error ? result.result || result.errors?.join("\n") : "";
    const text = message || stderr;
    outcome.error = { code: FAILURES.find(([, pattern]) => pattern.test(text))?.[0], text };
  }
  const line = cutLine({ stdout, tooLarge });
  // With a schema, the answer is the input of this tool.
  const isAnswer =
    /^\{"type":"assistant",.*("content":\[\{"type":"text"|"name":"StructuredOutput")/.test(line);
  // The result repeats the answer. It is the only event that can begin without its type.
  const isResult = line !== "" && !/^\{"type":"(?!result")/.test(line);
  if (isAnswer || isResult) {
    outcome.error = { code: "answer-too-large", text: "" };
  }
  return outcome;
}

/** The tools that Claude used or wanted to use. */
function calls({ stdout }) {
  return readEvents(stdout)
    .filter(({ type }) => type === "assistant")
    .flatMap(({ message }) => message.content.filter(({ type }) => type === "tool_use"))
    .map(({ input }) => JSON.stringify(input));
}

export default {
  name: "claude",
  supports: {
    folders: true,
    images: true,
    schema: true,
    conversations: true,
    effort: true,
    reportsModel: true,
  },
  isAlias: (requested, reported) =>
    SHORT_NAMES.includes(requested) &&
    reported.startsWith(`claude-${requested}-`) &&
    !reported.includes(MODEL_SEPARATOR),
  program: {
    command: "claude",
    systems: ["darwin"],
    versionArguments: ["--version"],
    readVersion: (output) => /^(\S+) \(Claude Code\)$/m.exec(output)?.[1] ?? null,
    isSafeVersion: (version) => isTestedVersion(version, TESTED_VERSION),
    prepare,
    read,
    check: {
      // Claude lists the last one for some models, and refuses it when it is called.
      readTools: [...READ_TOOLS, "DeferredToolPlaceholder"],
      readOrder: (path) => ({ name: "Read", input: { file_path: path } }),
      // An own settings folder and a made-up key, so nothing of the user takes part.
      env: ({ url, settings }) => ({
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "made-up-key",
        CLAUDE_CONFIG_DIR: settings,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      }),
      calls,
    },
  },
};
