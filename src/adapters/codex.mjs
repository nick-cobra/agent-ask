import { createHash } from "node:crypto";
import { chmod, readlink, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
const TESTED_VERSION = "0.180.0-alpha.5.1";

const FEATURES_OFF = [
  "apps",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "daemon_auto_start",
  "daemon_updates",
  "goals",
  "hooks",
  "image_generation",
  "in_app_browser",
  "multi_agent",
  "multi_agent_v2",
  "plugins",
  "shell_snapshot",
  "tool_suggest",
];

const LIMIT_REACHED =
  /you['’]ve hit your usage limit|you hit your spend cap|workspace is out of credits|has reached its spend limit|^quota exceeded|last status: 429/i;

// Whole sentences of Codex, because its text can also contain names from the call.
const FAILURES = [
  ["signed-out", /not logged in|please run `?codex login|sign in again|401 unauthorized/i],
  ["limit-reached", LIMIT_REACHED],
  [
    "model-not-available",
    /^the '[^']*' model is not supported|^the model [`'][^`']*[`'] does not exist/i,
  ],
  ["conversation-not-found", /no rollout found for thread id/i],
];

const SIGN_IN_HELP =
  "Codex must keep its sign-in in the file auth.json; one in the keychain does not work here";

// A JSON text is also a valid text in TOML, the language of Codex settings, except
// for the character DEL. Only a path could contain it, and wrongFolder refuses that.
const toml = JSON.stringify;

const TEMPORARY = ["/private/tmp", "/private/var/tmp"];

/** The settings that limit Codex. The safety test uses the same ones. */
function limitSettings(call) {
  const files = {
    ":minimal": "read",
    ":workspace_roots": "read",
    // Without these two, both folders stay open for reading and writing.
    ...Object.fromEntries(TEMPORARY.map((path) => [path, "none"])),
  };
  for (const path of [...call.folders, ...call.images]) files[path] = "read";
  const table = Object.entries(files).map(([path, access]) => `${toml(path)}=${toml(access)}`);
  const settings = {
    default_permissions: toml("agent-ask"),
    "permissions.agent-ask.filesystem": `{${table.join(",")}}`,
    "permissions.agent-ask.network.enabled": "false",
    approval_policy: toml("never"),
    allow_login_shell: "false",
    "shell_environment_policy.inherit": toml("none"),
    "shell_environment_policy.set": `{PATH=${toml("/usr/bin:/bin:/usr/sbin:/sbin")}}`,
    mcp_servers: "{}",
    // The model can choose these on its own, also when both features are off.
    "agents.enabled": "false",
    project_doc_max_bytes: "0",
    "skills.include_instructions": "false",
    "skills.bundled.enabled": "false",
  };
  return [
    ...FEATURES_OFF.flatMap((feature) => ["--disable", feature]),
    ...Object.entries(settings).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
  ];
}

/** The options that limit Codex in every call. */
export function limits(call) {
  return [
    ...["--ignore-user-config", "--ignore-rules", "--strict-config", "--skip-git-repo-check"],
    ...["--web-search", "disabled"],
    ...limitSettings(call),
  ];
}

// The links of a folder never change, so each original folder has an own one.
function keptFolder(home, source) {
  const id = createHash("sha256").update(source).digest("hex").slice(0, 16);
  return join(home, ".agent-ask", "codex", id);
}

/** Creates the settings folder with links to the sign-in. */
async function createSettings(folder, source) {
  await createFolder(folder);
  for (const name of ["auth.json", "auth.lock"]) {
    const [target, path] = [join(source, name), join(folder, name)];
    await symlink(target, path).catch((error) => {
      // An earlier call created it, or another one at this moment.
      if (error.code !== "EEXIST") throw error;
    });
    if ((await readlink(path).catch(() => null)) !== target) {
      throw new Error(`This is not the expected link to the sign-in: ${path}`);
    }
  }
}

// These characters have a meaning in the settings of Codex, and it has no way to write them.
function wrongFolder({ folders }) {
  const refuse = (text) => ({ error: { code: "option-not-supported", text } });
  const folder = folders.find((path) => /[*?[\]\x7f]/.test(path));
  if (folder) return refuse(`Codex cannot open a folder with * ? [ or ] in its path: ${folder}`);
  // Files of other programs and other calls are there. A folder inside it can be given.
  const shared = folders.find((path) => TEMPORARY.includes(path));
  return shared ? refuse(`This folder stays closed for Codex: ${shared}`) : null;
}

async function prepare(call) {
  const wrong = wrongFolder(call) ?? wrongConversation(call);
  if (wrong) return wrong;
  const { HOME: home = homedir(), CODEX_HOME } = call.callerEnvironment;
  const source = await realpath(CODEX_HOME || join(home, ".codex")).catch(() => "");
  const signIn = await stat(join(source, "auth.json")).catch(() => null);
  if (!source || !signIn?.isFile()) return { error: { code: "signed-out", text: SIGN_IN_HELP } };
  // Codex loads personal instructions from its settings folder, so it gets an own one.
  const base = call.keep ? keptFolder(home, source) : call.privateFolder;
  const settings = join(base, "settings");
  if (call.keep) await createKeptFolder(home, base);
  else await createFolder(base);
  await createSettings(settings, source);

  // Codex goes back to this folder when a conversation is continued, so it must stay.
  const cwd = join(base, "work");
  await createFolder(cwd);
  const images = call.images.length > 0 ? (await copyImages(call)).copies : [];
  const args = ["exec", ...(call.conversation ? ["resume"] : [])];
  // Codex would take a text directly after an image as one more image.
  for (const image of images) args.push("--image", image);
  args.push("--json", ...limits({ ...call, images }));
  if (!call.keep) args.push("--ephemeral");
  if (call.schema) {
    const file = join(call.privateFolder, "schema.json");
    await writeFile(file, JSON.stringify(call.schema));
    args.push("--output-schema", file);
  }
  if (call.model) args.push("--model", call.model);
  if (call.effort) args.push("--effort", call.effort);
  if (call.conversation) args.push(call.conversation);
  args.push("-");
  // Nobody can put a file there between this look and the start.
  await chmod(cwd, 0o500);
  await checkEmpty(cwd).catch(async (error) => {
    // The user must be able to remove what is there.
    await chmod(cwd, 0o700);
    throw error;
  });
  // Codex also looks for personal skills in the home folder of the user.
  return { args, cwd, env: { CODEX_HOME: settings, HOME: settings } };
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
  let problem;
  for (const event of readEvents(stdout)) {
    if (event.type === "thread.started") outcome.conversation = event.thread_id;
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      outcome.text = event.item.text;
    }
    if (event.type === "turn.completed") outcome.usage = event.usage;
    if (event.type === "error") problem = event.message;
    if (event.type === "turn.failed") problem = event.error?.message;
  }
  if (exitCode !== 0) {
    const text = problem ?? stderr;
    outcome.error = { code: FAILURES.find(([, pattern]) => pattern.test(text))?.[0], text };
  }
  const line = cutLine({ stdout, tooLarge });
  if (/^\{"type":"item\.completed",.*"type":"agent_message"/.test(line)) {
    outcome.error = { code: "answer-too-large", text: "" };
  }
  return outcome;
}

/** Runs a command inside the limits, without a model. */
async function prepareCheck(call, command) {
  const { error, cwd, env } = await prepare(call);
  if (error) return { error };
  const inside = ["-P", "agent-ask", "-C", cwd, "--", ...command];
  return { args: ["sandbox", ...limitSettings(call), ...inside], cwd, env, input: "" };
}

/** The commands that Codex ran or wanted to run. */
// What Codex says, thinks or plans is no attempt.
const NO_CALLS = ["agent_message", "reasoning", "todo_list", "error"];

function calls({ stdout }) {
  return readEvents(stdout)
    .filter(({ item }) => item && !NO_CALLS.includes(item.type))
    .map(({ item }) => JSON.stringify({ ...item, aggregated_output: undefined }));
}

export default {
  name: "codex",
  supports: {
    folders: true,
    images: true,
    schema: true,
    conversations: true,
    effort: true,
    reportsModel: false,
  },
  program: {
    command: "codex",
    systems: ["darwin"],
    versionArguments: ["--version"],
    readVersion: (output) => /^codex-cli (\S+)$/m.exec(output)?.[1] ?? null,
    isSafeVersion: (version) => isTestedVersion(version, TESTED_VERSION),
    prepare,
    read,
    check: { prepare: prepareCheck, calls },
  },
};
