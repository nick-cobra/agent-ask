# Changelog

All notable changes to this library are recorded here. Releases are tagged
`vMAJOR.MINOR.PATCH`, and each tag has a matching section below.

## [Unreleased]

## [0.1.2] - 2027-01-02

- Take the answer of Claude only from its result. Before, a result without an answer let the last message before it count as the answer.

The limits of the agents did not change since 0.1.1, which passed `agent-ask check` on macOS: Codex 0.180.0-alpha.5.1 and Claude Code 2.1.337.

## [0.1.1] - 2026-12-31

- Refuse a call to Codex when its working folder is not empty. Codex could read a file that another program left there. The folder is now read-only too.
- Name every model of Claude that wrote a message of the call in `answeredModel`. A call with a requested model fails when another one wrote a part of it.

These versions passed `agent-ask check` on macOS: Codex 0.180.0-alpha.5.1 and Claude Code 2.1.337.

## [0.1.0] - 2026-12-31

- Add `agent-ask check --agent NAME`. It tests the limits of an installed agent on this computer, and with `--with-model` also with its real model.
- Add the package with the command `agent-ask` and the function `ask`. Both ask one question through an adapter, with a time limit, a clean environment, a checked answer and an end for every process that the agent started.
- Add the contract for adapters, with an example for a local program and one for an agent over HTTP.
- Add `--agent claude`. Claude can only read, and only what the call gives it. It gets no personal instructions, settings, hooks, skills or MCP servers. It works on macOS with Claude Code 2.1, from 2.1.337 on.
- Add `--agent codex`. The commands of Codex can read only what the call gives it and files of the system. They cannot change anything and have no network. Codex gets no personal instructions. The program itself talks to its model, renews the sign-in of the user, and stores a conversation that is kept. It works on macOS with Codex 0.180, from 0.180.0-alpha.5.1 on.
