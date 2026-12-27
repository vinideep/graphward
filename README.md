# GraphWard

**Gives your coding agent a map of your code, and runs the right tests when it finishes.**

- **With your request**, the agent gets a short note: the files, lines and tests it is about.
- **After an edit** that changes a function, it is told which callers still use the old form.
- **At the end of a turn**, the tests affected by the change run, and a failure goes back to the agent.
- **At any time**, it can ask where something is defined, who calls it and what a change would break.

GraphWard runs on your machine and never asks you to approve an edit. It does not guarantee correct code.

## Install

You need Node.js 20.11 or newer. In your project:

```bash
npx graphward@latest
```

It finds your coding agents and sets up in seconds. Then open your agent there and just ask.

**Or as a Claude Code plugin** (2.1.275 or newer), with fewer files in your project:

```
/plugin install graphward --marketplace vinideep/graphward
```

Then run `/graphward:setup` in the project, and `/reload-plugins`. Each teammate installs the plugin; with `npx`, GraphWard comes with a clone.

## Languages and test runners

| Language | Files for your request | Import links | Who calls it, callers left behind | Tests at the end of a turn |
|---|---|---|---|---|
| JavaScript, TypeScript | yes | yes | yes | the affected ones |
| Python | yes | yes | yes | the affected ones |
| Go, Rust, Ruby | yes | yes | – | – (`graphward verify` runs all) |
| Java, Kotlin, C#, PHP, C, C++, Swift, Scala, Vue, Svelte | yes | – | – | – |

Affected tests need **`node --test`, Vitest, Jest or pytest**. For another runner that takes file names, set `hooks.affectedTestCommand` in `.graphward/gw.config.json`, for example `"npx mocha {files}"`. A [SCIP index](https://github.com/vinideep/graphward/blob/develop/docs/reference.md#language-coverage) adds callers for Go, Rust and Java. In a monorepo each package's own test command is used. `graphward status` tells you what your project gets.

## Coding agents

Claude Code, Codex, Cursor, Antigravity, GitHub Copilot, Gemini CLI and Command Code get all of the above. Cline gets instructions and, after one manual step, the tools. [What each one gets, and what was tested live](https://github.com/vinideep/graphward/blob/develop/docs/reference.md#what-each-host-gets).

## Commands

| Command | What it does |
|---|---|
| `graphward` | Set up this project, or update it |
| `graphward status` | Check that it works, and see what it did in the last week |
| `graphward update` | Refresh the integration and the code graph |
| `graphward verify` | Run the affected tests (`--full` runs everything) |
| `graphward uninstall` | Remove GraphWard from this project |

In scripts, `graphward --yes` sets up without questions. `graphward --full` adds an optional search by meaning. Everything else is in the [reference](https://github.com/vinideep/graphward/blob/develop/docs/reference.md); changes are in the [changelog](https://github.com/vinideep/graphward/blob/develop/CHANGELOG.md).

**Current source candidate — December 26, 2026:** this checkout declares package version `1.10.0`. It names this source code, not a published release.
