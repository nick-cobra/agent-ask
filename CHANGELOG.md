# Changelog

All notable changes to this library are recorded here. Releases are tagged
`vMAJOR.MINOR.PATCH`, and each tag has a matching section below.

## [Unreleased]

- Add the package with the command `agent-ask` and the function `ask`. Both ask one question through an adapter, with a time limit, a clean environment, a checked answer and an end for every process that the agent started.
- Add the contract for adapters, with an example for a local program and one for an agent over HTTP. No adapter is built in yet.
