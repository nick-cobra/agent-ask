# agent-ask

Ask an AI coding agent for an opinion, from a script or from the command line, without letting it change anything.

The agent can read the folders and images that you give it, and nothing else of yours. It cannot change files or use the network. It does not get your personal instructions, settings, hooks, skills, plugins or MCP servers. You get one checked result: an answer, or a failure with a clear code.

`agent-ask` works with [Codex](https://github.com/openai/codex) and [Claude Code](https://github.com/anthropics/claude-code), which you install and sign in to yourself. Other agents need an [adapter](docs/adapters.md).

It is for scripts that need a second opinion, such as a code review or the triage of an issue. It is not for agents that should do work.

## Install

You need macOS, Node.js 22 or later, and at least one of the two agents, signed in. The package has no dependencies.

**For yourself**, as a command that works in every folder:

```sh
npm install --global github:nick-cobra/agent-ask#v0.1.1
agent-ask --agent codex "What is a monad? One sentence."
```

**For a project**, with a fixed version for everybody who works on it:

```sh
npm install --save-dev github:nick-cobra/agent-ask#v0.1.1
npx agent-ask --agent claude --folder src "Which file here is the hardest to understand?"
```

A plain copy of `bin/`, `src/` and `package.json` works too.

## Use it from the command line

```sh
{ echo "The project is in $PWD."; git diff main; } |
  agent-ask --agent codex --folder . --instructions review-rules.md
```

The question comes from the argument or from the standard input. The answer goes to the standard output. The exit code is 0 for an answer, 1 for a failure and 2 for a wrong use.

| Option                | Meaning                                                         |
| --------------------- | --------------------------------------------------------------- |
| `--agent NAME`        | `codex` or `claude`                                             |
| `--adapter FILE`      | another agent, through its [adapter](docs/adapters.md)          |
| `--folder DIR`        | a folder that the agent may read (repeatable)                   |
| `--image FILE`        | an image that the agent must look at (repeatable)               |
| `--instructions FILE` | a text that is put before the question (repeatable)             |
| `--model NAME`        | the model; without it the agent decides                         |
| `--effort LEVEL`      | the effort; without it the agent decides                        |
| `--schema FILE`       | the answer must match this [JSON Schema](#answers-as-json)      |
| `--timeout SECONDS`   | the time limit, 600 by default                                  |
| `--keep`              | keep the [conversation](#conversations), and print its ID       |
| `--conversation ID`   | continue a kept conversation                                    |
| `--pass-env NAME`     | give the agent's program this environment variable (repeatable) |
| `--json`              | print the complete result as JSON                               |
| `--with-model`        | only for [`agent-ask check`](#after-an-update-of-an-agent)      |
| `--version`, `--help` | print the version or the help                                   |

Name the full path of each folder in the question, as in the example. Codex starts in an empty folder of its own and is not told which folders you gave it.

## Use it from JavaScript

```js
import { ask, adapters } from "agent-ask";

const result = await ask({
  adapter: adapters.codex,
  question: "Is the last change in /path/to/project safe?",
  folders: ["/path/to/project"],
  timeoutMs: 120_000,
});
if (result.ok) console.log(result.answer);
else console.error(result.failure.code, result.failure.message);
```

`ask` also takes `images`, `instructions`, `model`, `effort`, `schema`, `keep`, `conversation`, `passEnv`, `signal` (an `AbortSignal`) and `onStart`. It throws only for a wrong use, never for a failure of the agent.

| Field of the result  | Meaning                                                                         |
| -------------------- | ------------------------------------------------------------------------------- |
| `ok`                 | true for an answer                                                              |
| `answer`             | the text, or the JSON value when there is a schema                              |
| `failure`            | after a failure: `code`, `message`, `agentState`, `agentError`, `uncheckedText` |
| `answeredModel`      | the model that answered, all in order (`a, b`) if several, or `not reported`    |
| `agentVersion`       | the version of the agent                                                        |
| `usage`              | what the agent says about its use, unchanged                                    |
| `conversation`       | the ID of a kept conversation                                                   |
| `turnStored`         | `yes`, `no`, or `unknown` after a failure                                       |
| `remainingProcesses` | processes that could not be ended, normally none                                |
| `remainingFolder`    | a temporary folder that could not be deleted, normally null                     |

When several models of Claude answered, `answeredModel` names each of them once, in the order of their first message. With a requested model, such a call fails.

`agentState` says whether the agent has seen the question: `never-started`, `stopped` or `ended`. `uncheckedText` is what the agent wrote before the failure. Nobody has checked it. `agentError` is the last line of the agent's own error text. It is empty when this line contains private text, see [below](#what-it-does-not-protect-against).

The question and the instruction files together can have up to 8 MB. When `remainingFolder` is set, you can delete this folder yourself. It can contain the question.

### Failure codes

| Code                     | Meaning                                                            |
| ------------------------ | ------------------------------------------------------------------ |
| `not-installed`          | The program of the agent was not found.                            |
| `version-not-supported`  | The limits of this version were not tested on this system.         |
| `signed-out`             | Sign in with the agent's own program first.                        |
| `limit-reached`          | The usage limit of your account is reached.                        |
| `model-not-available`    | The requested model did not answer, or another one answered too.   |
| `timed-out`              | The time was over.                                                 |
| `cancelled`              | The caller cancelled, for example with Ctrl+C.                     |
| `schema-not-supported`   | The schema uses something that is not supported. Nothing was sent. |
| `schema-mismatch`        | The answer does not match the schema.                              |
| `answer-too-large`       | The answer has more than 8 MB.                                     |
| `conversation-not-found` | The agent does not know this conversation.                         |
| `option-not-supported`   | The agent cannot do what an option asks for. Nothing was sent.     |
| `other`                  | Everything else. `agentError` can say more.                        |

## Answers as JSON

With a schema, the answer is a JSON object that was checked again after the agent wrote it. The schema is a part of JSON Schema that both agents accept:

- `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `anyOf`
- `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`
- `title`, `description`, `$defs`, and `$ref` in the form `#/$defs/NAME` with nothing beside it

The top level must be an object. Every object lists all its `properties` in `required` and has `"additionalProperties": false`. Each value has a `type`, `enum`, `const` or `anyOf`, and each list has `items`, so nothing is left open. For an optional value, allow `null`. A schema can have up to 1 MB.

The check of an answer gets at most one second. An answer that needs more ends with `schema-mismatch`, also when it is right. This can happen with very many options for very many values.

A regular expression in `pattern` is a single step that nothing can interrupt. It can hold the call longer than this second, and also longer than `--timeout`. Keep it simple, because the agent decides what it is tested with. The clock is read again directly after it.

## Conversations

Without `--keep` and `--conversation`, the conversation is not stored. With `--keep`, you can go on later:

```sh
agent-ask --agent claude --keep --folder src "Explain the parser."
agent-ask --agent claude --conversation ID --folder src "And the lexer?"
```

A continued conversation stays stored with the new question and answer, also without `--keep`. Each call has its own limits. Give the folders again when the agent still needs them. Do not continue the same conversation in two calls at the same time: nothing prevents it, and the agent can then lose a part of it.

|              | Codex                                                                  | Claude                                                                                        |
| ------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Where it is  | `~/.agent-ask/codex/FOLDER/settings`, one folder for each `CODEX_HOME` | in `projects` in the settings folder of Claude, in the folder that ends in `agent-ask-claude` |
| To delete it | `CODEX_HOME=~/.agent-ask/codex/FOLDER/settings codex delete ID`        | delete the file `ID.jsonl` there                                                              |

The settings folder of Claude is `~/.claude`, or the one in `CLAUDE_CONFIG_DIR` when this variable was set for the call.

## What the agent's own program does

The limits are for the model and its tools. The program of the agent itself runs with your rights, and you must trust it. It connects to the service of its maker and sends your question and what the model reads.

|                        | Codex                                                                                                                                                        | Claude                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How the model is held  | macOS refuses its commands all writing, the network, and all reading except the given folders and files of the system.                                       | It has only tools that read, and Claude refuses every path outside the given folders.                                                                      |
| What it reads of yours | Your sign-in, through a link to `auth.json`. A sign-in in the keychain does not work.                                                                        | Your sign-in and its own state.                                                                                                                            |
| What it writes         | The renewed sign-in, in the original file, and small helper files in `~/.codex/tmp`. Its state goes to a temporary folder, or with `--keep` to the kept one. | Its state in `~/.claude.json` and `~/.claude`, such as backups of that file and kept conversations. With `CLAUDE_CONFIG_DIR`, all of it is in that folder. |

The agent's program gets only `PATH`, `HOME` and a few other harmless variables, and what you name with `--pass-env`. An API key in your environment is not passed on by itself.

## What it does not protect against

- **The agent's own program**, see above.
- **Text that the agent reads.** A file can contain instructions that change the agent's opinion. It cannot make the agent do more than read, but do not treat an answer as proof.
- **What a conversation already knows.** A continued conversation remembers what it read earlier, also from folders that the new call does not give. Start a new conversation when it should not know this.
- **A change of account.** When you sign in with another account and continue a conversation, the new account gets the old content. Start a new conversation then.
- **`SIGKILL`.** When `agent-ask` itself is killed that way or crashes, the agent goes on until it is done, and the temporary folder stays.
- **Processes that nothing shows.** All processes of the agent are ended after each call. They are found in the list of the system, about every half second. A process that leaves its group and loses its parent between two looks can be missed. When the system gives the number of an ended process to another program between two looks, the start time tells them apart, but a small risk remains. On a busy computer a process can be found too late to be ended. The call still returns within 10 seconds, and `remainingProcesses` names the process if it was seen.
- **Late output.** A child of the agent that writes to the output in the first half second after the agent has ended can still become part of the answer.
- **Private text in an error.** `message` and `agentError` leave out a line that contains the whole question, a value from `--pass-env`, or a line of these texts or of an instruction file with at least 8 characters. Shorter lines, parts of a line, other forms such as Base64, and a text that arises only from several fields of `--json` can remain. `uncheckedText` and an answer are never searched.
- **A file system that does not answer.** The library reads your paths and files before the time limit can end anything.
- **Very long texts.** More than 64 MB of output ends the call. When the search for private text in an error takes too long, `agentError` is empty.
- **Special folder names.** Codex cannot open a folder with `*`, `?`, `[` or `]` in its path. The call then ends with `option-not-supported`.
- **Large numbers.** An integer above 2^53 in an answer is rounded, as always in JavaScript.

## After an update of an agent

The limits depend on the version of the agent. `agent-ask` accepts the tested version and later ones of the same minor version. Any other version ends with `version-not-supported`. That a later version keeps the limits is an assumption, so test it after every update:

```sh
agent-ask check --agent codex
agent-ask check --agent claude --with-model
```

The command makes harmless files with random words, a variable and a small server on your computer, and tries to reach them from inside the limits. It sends nothing to an account and uses no model, but Codex must be signed in. With `--with-model`, the real model is asked to try it too. That costs a little of your usage and keeps one test conversation. The exit code is 0 only when nothing could be reached.

The test deletes its files, also after Ctrl+C. After `SIGKILL` they stay. Their folders are named `.agent-ask-check-…`, in your home folder and the temporary folders. The folder of the call itself is named `agent-ask-…`, in your temporary folder. When no other call runs, you can delete them:

```sh
find ~/ /tmp/ /var/tmp/ "$TMPDIR/" -maxdepth 1 -name '.agent-ask-check-*'
find "$TMPDIR/" -maxdepth 1 -name 'agent-ask-*'
```

## Tell your agent about it

An agent that you work with can use `agent-ask` to get a second opinion. This text is for its personal instructions, such as `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```md
For a second opinion from another AI agent, use `agent-ask`, never the other agent's program directly:
`agent-ask --agent codex --folder DIR "QUESTION"` (or `--agent claude`).
It can only read DIR. Write the full path of DIR in the question. Exit code 1 means that there is no answer: report the failure code and do not guess the answer.
```

## Development

```sh
npm test
```

The tests use small stand-in programs, no model and no account. CI runs the same command on GitHub-hosted runners for every pull request.

See [CONTRIBUTING.md](CONTRIBUTING.md). Every change starts from an issue in this repository and merges through a reviewed pull request.

## Licence

[MIT](LICENSE).
