# Changelog

## Unreleased

- **Monorepos get the affected tests.** An edit to a shared package got none: test commands were looked for in the project's root only, and `turbo run test` cannot run single files. Now each package's own test command runs its affected tests, in its folder, the edited package first. This works for npm, pnpm and Yarn workspaces, Turborepo, Nx and Lerna, and for a folder of services without a root test command, such as a Python API beside a web app.
- **No results from an old build.** When other packages load the edited one from its built files, it is built before their tests run.
- **Imports between packages are followed.** A package's name leads to its source, installed or not. `paths` in a package's own `tsconfig.json`, the usual `@/` alias and Python packages of the same repository resolve too, so files, callers and tests in other packages are found. The first `graphward update` rebuilds the code graph once.
- A test script that only says "no test specified" no longer counts as a check.

## 1.10.0 - 2026-12-26

- **C#, PHP, C, C++, Swift, Scala, Vue and Svelte files are found.** The note with your request and the built-in search left them out, so those projects got no files at all.
- **Setup and `graphward status` say what your languages do not get.** A Java or Go project was "All good", though GraphWard lists no callers there and runs no tests at the end of a turn. `status` also says when it finds no test command. In a project whose code graph is empty, it no longer reports errors that no command can repair.
- **A file saved during `graphward update` no longer throws the new index away.** One Markdown note saved by another session was enough to discard minutes of work by both search tools and report them as failed. The finished index is kept, the changed files are named and left out of it, and the next update adds them.
- **"142 knowledge notes no longer match" says what it counts:** references to code in the knowledge documents, and the file most of them point to. References to the module map and the repository brief, which GraphWard rewrites itself, no longer count.
- **Copies of the sources left by a killed Graphify run are removed** once they are a day old.
- **The README fits on one screen**, with a table of languages and test runners. The details moved to `docs/reference.md`.

## 1.9.0 - 2026-12-25

- **Setup takes seconds.** The built-in search is now the default for new projects, and nothing is downloaded. The semantic search is an option: `graphward --full` adds it, also where GraphWard is set up already, and `graphward --lightweight` removes it again. Projects that use the semantic search keep it on `graphward update`. In our test on 180 files, setup went from almost 7 minutes to 2 seconds. Both searches put the right file first equally often; the semantic search has it in the first ten more often (116 against 102 of 120 questions).
- **Far fewer files in your project.** A new project gets 12 files with Claude Code instead of 116, 18 with Cursor instead of 68 and 25 with Codex instead of 75. The internal guides stay in the package: `graphward skill <name>` prints one and `graphward skill` lists them. `graphward update` removes the old copies, except files you edited. To keep them as files, set `"instructions": "full"` in `.graphward/gw.config.json`.
- **GraphWard is a Claude Code plugin.** `/plugin install graphward --marketplace vinideep/graphward`, then `/graphward:setup` in a project. The hooks, workflows and MCP server stay in the plugin, so the project gets 4 files instead of 12. In a project that is not set up it does nothing, and it stands back where the project has its own GraphWard hooks. `graphward --plugin` moves a project over. To move back, remove `"claudeCode": "plugin"` from `.graphward/gw.config.json` and run `graphward update`.
- **Fixed:** your own `git add` or `git commit` could fail with "index.lock: File exists" while GraphWard ran a check in the background.
- **Fixed:** when indexing for the semantic search ran into its time limit, the message was "unknown error". It now says that it was stopped, after how long, and why that happens.
- **Fixed:** `find_symbol` and `who_calls` missed many JavaScript and TypeScript functions: arrow functions without braces (`const price = n => n * 2`), function expressions, arrow functions in classes, components in `memo` or `forwardRef`, `exports.name = …`, and everything in `.jsx`, `.mts` and `.cts` files. The calls those functions make were missing too. Calls are no longer linked to a function of the same name that another file keeps to itself. The code graph of an existing project is rebuilt once.

## 1.8.0 - 2026-12-25

- **Edits made through the shell are seen.** Agents make many edits with `sed`, scripts and heredocs. These now get the caller note, the edit audit and the early test run, like any other edit. This works in a folder that holds several repositories too. A file another session wrote in the meantime is not taken for this one's, and what a command wrote before it failed is found with the next step.
- **One config file or untested file no longer stops the end-of-turn tests.** The tests that can be found run, a failure goes back to the agent, and what they do not cover is said once per session. A command-line tool that a test starts as a program counts as tested by it. Such a run is never recorded or passed on as a full pass, not by `graphward verify` and not in a handoff.
- **The note about callers left behind lists real callers only.** It ignores comments and strings, follows imports to the edited module (aliases, `baseUrl`, packages of the same repository, namespaces, default exports, `index` files, Python modules), says nothing while an edit is half done, and leaves functions of the same name elsewhere alone.
- **Quiet in the middle of a conversation.** After its first note GraphWard says nothing more, unless a request really is a new feature ("Great. Now let users archive a project"), you call `/graphward feature`, or the optional approval gate will hold the edit.
- **Questions that fit the project.** A new feature on a screen is asked about its states and who sees it, an endpoint about its response, errors and access. Exit codes and `--json` come up in command-line tools only.
- **`graphward status` shows what GraphWard did lately**: requests and notes, edited files, caller notes, edits held back, end-of-turn tests and hook errors. Counts only, kept on your machine.
- **Fixed at the end of a turn:** an earlier test failure was repeated after only a configuration file had been corrected, or after a missing package had been installed and the tests had passed. A renamed or deleted test file kept all others from running. In a project that is a subfolder of its repository, no tests ran at all.
- **Fixed:** edits reported at the same moment could lose each other. A hook that was stopped while it took its lock slowed down every later one.
- **Fixed:** `graphward update` and `graphward uninstall` left empty folders behind, for example 24 when a project from before 1.6.0 was updated; the next update clears those too. `WORKFLOW-ROUTING.md` listed nine workflows that are not installed by default.
- **Fixed on Windows:** a file that another program had open for a moment, such as a virus scanner or a second hook, could not be replaced. The result of a test run was then lost, or a finished run still counted as running. GraphWard now tries again for up to two seconds.
- CI installs the packed package into an empty home folder and works through a new project, a clone on another machine, a worktree and a Python project with its own `.venv`.

## 1.7.2 - 2026-12-25

Run `graphward update` in every existing project, in your own terminal. The first two fixes below only arrive that way.

### Fixed
- **A moved Node or GraphWard no longer blocks your agent.** The Claude Code hooks hold absolute paths and were set to refuse the action when they could not start. After a Node upgrade, a cleared npx cache or on another machine, Claude Code would then refuse every edit and shell command, including the repair.
- **The approval gate from older versions is switched off.** `graphward update` kept the `auto-low-risk` gate that setup wrote in 1.3.6 to 1.4.3, so edits were still refused. The update turns it off once and says so. A gate you set yourself (`confirm` or `auto`) stays.
- **Messages nobody typed get no note.** A finished background task, a scheduled run or the output of a `!` command got files, tests and orders such as "make the change directly". They were also stored as your own words, and could count as your answer to a question.
- **Clones and worktrees get a code graph.** The graph is not committed, and `graphward update` mapped only the changed files there while it reported that everything was up to date. It now maps all files, and the first session in a clone builds the graph in the background.
- **A missing test program is not a failed test.** When pytest or another runner was not installed, the agent was sent back to fix code that was not broken. You are now told once per session, and the tests run as soon as it is there. pytest is taken from the project's own `.venv` or `venv` when there is a working one. In a project without `node_modules`, vitest and jest are no longer downloaded unasked.
- **The model for semantic search can be downloaded again.** Since 1.3.0, a new machine never got it, and setup still said "ready". Setup and `graphward update` now name each search tool that does not work, and why, and `graphward status` no longer says "All good" then. With `--offline`, nothing is downloaded.
- **A fresh setup no longer calls its own notes outdated.** When tests import built files that do not exist yet (`../dist/app.js`), setup named those files in the notes it had just written.
- **Two index builds no longer run at once.** `graphward update` during the first background index started a second one in the same folder.
- **Tests run with the environment of the session that asked.** With several sessions open, the end-of-turn tests could use the PATH of the first one.
- **Background work no longer locks the project folder on Windows.**

## 1.7.1 - 2026-12-24

Run `graphward update` in existing projects to get the changes for Codex, Cursor, Copilot, Gemini CLI, Command Code and Cline. Codex asks you to review its hooks again, because their definition changed.

### Added
- **The affected tests run at the end of a turn in Codex, Cursor, GitHub Copilot, Gemini CLI and Command Code too.** A failure goes back to the agent once. Codex and Cursor were only told to run `verify`; the other three had no hooks.
- **The context note reaches every IDE with hooks.** The relevant files, tests and importers, and the questions an unclear request leaves open, came with the request only in Claude Code and Codex. Now Antigravity, Cursor and Gemini CLI get them with the request too. Copilot gets them with the first tool result and Command Code with the second, because neither lets a hook add text to the request.
- **The note about callers an edit has not updated** now also comes in Codex, Antigravity, Cursor, Copilot, Gemini CLI and Command Code.
- **The opt-in concise mode covers Copilot and Command Code:** a session that changed nothing is not sent back for changes that were already there.
- **GraphWard's tools are connected in GitHub Copilot, Gemini CLI and Command Code.** Their instructions already named the tools, but nothing connected them. Your own settings in the same files are kept. For Cline, which has only a global file, the install prints the one step to do.

### Changed
- **Every IDE gets the short instructions.** Codex, Cursor, Antigravity, Cline, Roo Code and Command Code loaded 4,300 to 13,300 characters in every session; now it is about 620 to 1,620. The long text named an agent and workflows that are not installed by default and asked for approval of each feature. Each text now names only what that IDE has. `"instructions": "full"` keeps the long rules.
- **Claude Code's hooks stay silent in Cursor and Copilot** when those have their own GraphWard hooks. Both also run `.claude/settings.json`, so tests and notes could come twice.
- **Setup no longer offers Roo Code**, which was shut down in May 2026, unless the project already uses it. `--ide roo-code` still works.

### Fixed
- **Antigravity's current edit tools are recognised.** It renamed them to `write_file` and `edit_file`; edits made with them were not recorded as edits after the fact.
- **GraphWard works on Windows.** The first complete test run there found these; all tests that apply to Windows pass now.
  - The tests run at the end of each turn always "failed": file names were quoted in a way `cmd.exe` does not understand.
  - Every `graphward update` added a second copy of the hooks to `.claude/settings.json`, and uninstall left them. The next update removes the extra copies.
  - Edited files could look as if they were outside the project when its path has a short name (`RUNNER~1`).
  - Files were never matched to their `tsconfig.json`, so imports through path aliases were missing from the graph. Freshness, graph and provider paths with backslashes matched nothing.
  - Parallel writers to the audit log could fail, and SCIP indexers installed with npm could not be started.
  - A timed-out check ran 3 seconds longer, and background work opened a console window.
- **A handoff's checks still count when git writes other line endings in the other clone.** The same goes for the files an isolated experiment measures.
- **A spec session saved right after the request is no longer taken for an older one.** On Linux, files are stamped with a slightly slower clock.

## 1.7.0 - 2026-12-23

### Added
- **A handoff can leave the checkout.** `graphward handoff create --out work.json` packs the starting commit, the uncommitted changes as a git patch, the request and answers of the session, and the recorded checks. `graphward handoff load work.json` applies it in another clone, and the next agent session there is told about it until the work is committed. A check is shown as recorded only when the files are the ones it ran on, and as stale otherwise. Files that look like secrets are left out and named, and nothing is applied over local changes. `--markdown` prints the same for a pull request, without the user's messages.
- **`npm publish` checks the version lines.** (For maintainers.) It stops when README.md, package-lock.json or CHANGELOG.md does not match package.json; `npm run release:fix` repairs the first two.

### Changed
- **GraphWard asks for the rules a short ticket leaves out, before it builds.** "Let `refund` take `lines`, `reason` and `restock`" names a lot and says little about how it should behave. Such requests now open a spec session, recognised by how much they name against how many rules they state, not by their wording. The first questions are about the rules of the request itself (edges, ties, order, rounding, missing values). Small requests that state their result still go straight to work. On six short tickets written by independent model sessions, Haiku with GraphWard passed 95% of the hidden checks (70% alone) and Sonnet 93% (82% alone); Opus at low effort passed 87% alone. A model told "ask me whatever you need" does as well without GraphWard (96–97%): the gain is that nobody has to say it. Small samples and a simulated user; details in `benchmark/hard-2026-12/REPORT.md`.
- **Fewer questions that tell the agent nothing.** That existing behaviour stays and that tests come with the change are stated as defaults, not asked; all invalid input is one question; an area with no real choice is skipped. On four tickets with Haiku: 12.5 questions down to 7.5, useful ones up from 53% to 80%.
- **The note for a change to every caller answers the next questions too.** It now has the whole definition instead of its first line, says that every source file was searched when the message was sent, and gives the command that builds and runs the tests that use the symbol. The first edit no longer brings a second note about the same files. Medians of 3 runs on this repository: a rename on Haiku takes 190k tokens instead of 621k, and on Sonnet 67k instead of 102k; a signature change takes 217k instead of 258k and 66k instead of 98k. Haiku still searches once itself before it edits.

### Fixed
- **A feature request that opens with a complaint is no longer taken for a bug report.** "Our jobs die on the first hiccup, … let a job take `retries` and `backoffMs`" was routed as a fix, so nothing was asked. Bug reports that name inputs are still fixes.
- **One answer that cannot be matched no longer throws away the others** in a spec session, and the user's own typed words count even when the agent reworded the question.
- **The session handoff reported the oldest check as the last one.** Records are stored newest first.
- **The session handoff listed only source files as changed.** Configuration, documents and other files are listed too, and `--files` is no longer ignored.
- **`.graphward/flight/` is git-ignored in projects set up by GraphWard.** Its records hold copies of source files and could be committed by accident. `graphward update` adds the line.
- **A name found in more than 60 other files is no longer called "only in comments" without a look.** Up to 300 are checked now, and past that nothing is said about them.
- **An unknown `graphward handoff` action is an error.** A typo used to create a packet.
- **`hono` 4.13.28 in the lockfile** (4.13.24 had a low-severity advisory about its AWS Lambda adapters, which GraphWard does not use).

## 1.6.1 - 2026-12-22

### Changed
- **Stop runs the tests closest to the change first.** A change to a module half the project imports selected 38–51 test files; Stop ran them until its 60 s budget ended and reported "not verified". With more than eight selected, it now runs the ones that name what changed, at least one per changed file, and the rest run in the background as before. On this repository a rename goes from 51 files to 10 and a signature change from 38 to 3, and both end in a pass. `hooks.stopTestDepth` set to `hooks.affectedTestDepth` still runs everything at Stop.
- **Stop skips the test files the agent has already passed.** Agents often write `npm run build 2>&1 | tail -5; node --test a b c`, which was never reused because the pipe could hide a failed build. Stop now runs the build and the remaining tests only: if its build of the same code passes, so did the agent's.
- **A rename or a change to every caller starts from the full list of lines to edit.** "Rename X to Y" and "update every caller of X" get each line that defines, imports or uses the symbol, instead of ranked search hits.
- **A request for a different message is asked about.** "Print one clear line instead" leaves the text, the commands, the exit status and the similar cases open. The questions are now about those, not about success output and `--json`. A request for several exit codes that lists none is asked which code means what.

### Fixed
- **The list of affected files missed callers behind a re-export, and still said it was complete.** The graph records `export { x } from "./x.js"` as a plain import, so callers that import from an `index.ts` were left out. Re-exports, also renamed ones, are now read from the files. A file that names the symbol in code but is not linked by an import is reported separately, not as "not affected".
- **`who_calls` and `graphward who-calls` show uses the call graph has no edge for**, such as tests of the built output, under `alsoUsedIn`.
- **"When X happens, … Report it as one line instead." is a change request.** Any request that opened with "When" was taken for a question.
- **"Add a `--flag` …" is a feature even when the request also describes failures.** Words like "failing" or "broken" made it a fix, so nothing was asked.
- **Tests run at Stop get the environment of a normal shell.** Claude Code sets `CLAUDE_PROJECT_DIR` for hooks only, and GraphWard passed it on to the project's tests. A test that starts a tool reading it failed at Stop and passed everywhere else, so agents hunted a failure they could not reproduce.
- **A failing test's reason is in the Stop message.** Node prints a multi-line message below `error: |-`; only that first line was kept, so the agent had to run the tests again to see what failed.
- **Planning Stop's tests no longer rebuilds the graph** when a changed file is only tested through another module (5.6 s to 0.2 s on this repository).

## 1.6.0 - 2026-12-22

### Changed
- **The "no persisted intelligence" nudge is shown to the user, not the agent.** It went into the agent's context in every fresh session, where it was never acted on; it is now a `systemMessage`, still at most once a day per project.
- **The audit reviews in rounds and proves between them.** `audit` plan with phase `review` hands out one round: at most 12 routes and 2 risky files per task, riskiest first (no login, ids without an owner check, changes and deletes). `next` says to verify that round's findings before the next one, and how many routes and files are still waiting. `plan` takes an optional `budget` (USD left, when the host shows a cap). It sizes each round so half the budget is kept for proving findings, and when the budget is too small for any task it says to report now. `reviewed` also takes the path of a file a task read; that file is not handed out again until it changes. The scan note and the `/graphward audit` workflow now say to ask the lead questions after the first round, not before it. On Outline, one run spent its whole $3.50 on review and proved nothing, and another skipped the subagents to save money.
- **No task gate by default.** `hooks.taskGate` is `"off"` unless a project sets it, and new installs write `"off"`. There is no contract, approval question or readiness check before an edit; the host's own permissions decide. `"confirm"`, `"auto-low-risk"` and `"auto"` work as before, and the new `"auto"` mode approves a concrete request of any size from its own wording (sensitive files still ask). AI-DLC workflows still record a task, which confirms itself when there is no gate.
- **Stop never blocks on "not verified".** When the affected tests cannot run, Stop ends the turn with a notice instead of blocking (set `hooks.stopBlockUnverified: true` for the old behaviour). Real test failures still block once. The affected run is capped at 60 s (was 240 s) and skips a leading build step when no compiled source changed.
- **Lean instructions.** The generated CLAUDE.md, Copilot and Gemini blocks are about 750 characters instead of about 7,900 (set `"instructions": "full"` for the long form). SessionStart adds nothing unless strict freshness is on.
- **Fewer listed MCP tools without a gate.** With no task gate the server lists 12 tools instead of 15, leaving out the three task-gate tools (`mcp.tools: "core"` or `"all"` lists more; every tool stays callable).
- **Triage asks less.** Without a gate, only a vague goal ("make it better") or a few words with no target are sent to clarifying questions; "fix the bug where X repeats" goes straight to work. "Where / which / who / when" questions are read as questions.
- **The `/graphward` workflow skips the task contract unless a gate is configured.**
- **AI-DLC is opt-in.** By default setup installs only the six core workflows: `graphward`, `initialize-graphward`, `sync-graphward`, `analyze-impact`, `review-engineering-change` and `map-architecture`. The nine AI-DLC workflows (`scope-requirement`, `discover-codebase`, `create-project`, `decompose-backlog`, `deliver-backlog`, `grill-me`, `handoff`, `tdd`, `design-an-interface`) and the 15 specialist agents are installed only with `"aidlc": "on"` in `gw.config.json`. Hosts list every installed command, skill and agent to the model on each request, so a Claude Code install now adds 6 commands and no agents to that list, instead of 15 commands, 15 workflow skills and 15 agents. Internal engines are still installed, hidden from the model. Codex keeps its `graphward` agent. On `gw update`, managed AI-DLC files you have not edited are removed unless the project opts in.

### Fixed
- **A vague request is asked about even when the agent has no question tool.** The spec instructions named only `AskUserQuestion`. In headless runs, and on hosts without it, an agent could open a spec session, note that it could not ask, take its own recommended options and edit. The instructions now say to write the questions in the reply and end the turn. The first edit is also sent back once when a spec session has open questions and the user has answered none of them; before, any session counted as having asked.
- **A chat reply to those questions is taken as the answer.** "Go with your recommendations" or "1a 2b" was triaged as a vague request of its own, so the user was asked about their own answers. This also works when the agent asked without a spec session, and after `claude --resume`, which used to clear the pending questions. A message that asks for its own change is still judged as a new request.
- **Stop no longer runs the affected tests again right after an early run.** The early run cleared its "running" marker before writing its record, so Stop saw neither and started the tests a second time.
- **A request that says not to change anything is a question.** "Before I do, tell me which files would be affected. Do not modify any files." was routed as a feature needing approval because it opened with "I want to change"; explicit no-change wording now goes to the answer lane.
- **A name at the end of a sentence is recognised.** "…change computeFreshness." did not pin the symbol in the context pack, because the full stop read as member access.
- **`audit` prove no longer counts a broken test run as proof.** A finding is confirmed only when its test runs and fails on its check: the output shows a failing test count or an assertion. It no longer happens when the run crashed first, for example a missing module, command or service, a runner that did not start, a timeout, or a bare non-zero exit. Such runs report `result: "broken"` with the reason and leave the finding unproven. On Outline the agents' vitest command never started (no `node_modules`, no database), and seven findings were marked proven.
- **Parallel subagents no longer lose each other's writes to the findings log.** Every change to `.graphward/findings/findings.json` is one load, change and save step under a lock (`.graphward/findings/.lock`, taken over after 30 s if its writer died), and the file is written through a temporary file and a rename. `prove` runs its test outside the lock. Before, the last writer won, and on Outline a second review round got the first round's routes again.
- **Setup on a project with JavaScript files outside TypeScript's reach went from minutes to seconds.** When a tsconfig has no `allowJs`, TypeScript never loads `.js` files. The graph builder took each one as missing and rebuilt the whole program, about 1 s per file. It did this twice per setup: once for the graph and once for the facts. Files a rebuild cannot load are now remembered and parsed on their own, with the same output as before. On Outline v1.9.2 (1,578 files, 299 JS migrations), `graphward --yes --lightweight --ide claude-code` takes 20.8 s (was 600 s), and `graphward update` takes 11 s (was 299 s).
- **Audit fixes from the held-out Outline test** (`benchmark/audit-2026-12/README.md`):
  - **Subagents run in the foreground with GraphWard's prompts.** In the test, the main agent started its subagents in the background and wrote its own shorter prompts. One run then sat idle until the time limit, and no subagent recorded anything. `plan` now says: one Agent call per task, `run_in_background` false, and each task's prompt exactly as given.
  - **Subagents can record from a shell.** Review prompts name the tool (`mcp__graphward__audit`) and give the exact command for agents that only have a shell: `graphward audit record '<finding JSON>'`, plus `reviewed`, `prove` and `dismiss`.
  - **Rule findings are leads.**
    - The scan note groups them by rule with two examples each, under "Rule leads … often false alarms", instead of listing them as findings. In the test, the agent restated 15 of them as its own findings.
    - Each review task gets the leads in its own files, to check and dismiss with a cite, not to copy.
    - `verify` no longer sends unchecked rule leads to the strongest model.
  - **Verify comes before the report.** The scan note ends with the steps: review, ask, verify, search, report.
  - **Less rule noise:**
    - Shell-injection and unescaped-HTML skip developer scripts (migrations, scripts, seeds, fixtures, tools).
    - Unescaped-HTML ignores `env.*`, nonces and CONSTANT_NAMES.
    - Removing a member from a group or collection counts as a change, not a destroy.
    - On Outline: 77 findings down to 55. On Actual: the same 8 of 9 advisories flagged.
  - **`unawaited-async` ignored `router.post(...)` (committed earlier)**. It cut 272 false findings on Outline.

### Added
- **Installed SCIP indexers run on their own.** Graph builds read `index.scip` since TKT-037, but nothing ran an indexer. `gw map`, initialize and setup now run scip-python, scip-java, scip-go or rust-analyzer when one is installed, the project has files in its language and its index under `.graphward/scip/` is missing or older than them. Hooks never do. A failure or a timeout (3 minutes) leaves the graph as it was; `gw map` prints what each indexer did. `graph.scip: "read"` keeps the old behaviour.
- **Impact questions get the complete list of files that import or call what they name.** "Which files would be affected if I change `computeFreshness`?", "who calls X", "list every file that imports lib/x.ts" get, instead of ranked search hits, every importer and caller from the graph's import, re-export and call edges, each with the line that uses it, split into source and tests. A file counts only while it still names the symbol; files changed since the graph was built are re-checked against their import statements, and only then is the list called complete. Files that name the symbol without importing it (comments, strings, fixtures) are listed apart. On the benchmark's impact question Haiku now takes 10.0 s and 79k tokens against plain Claude Code's 10.7 s and 83k (it took 20.8 s and 127k), and Sonnet matches plain.
- **The audit splits its work across models.** `audit` action `plan` returns tasks, each with a ready prompt and a model:
  - `review` (Sonnet by default): the unreviewed routes, grouped by file, and up to 12 risky files without routes (ranked by payment, auth, tenant and similar words and by open findings), balanced into at most `audit.parallel` slices (default 4, at most 8).
  - `verify` (Opus): findings without a pending question and not yet proven, up to 3 per task, highest severity first. The task writes a failing test and runs `prove`, or gives the cite that shows the finding is safe.
  - `search` (Haiku): for each proven bug, looks for the same mistake elsewhere and reports the places without recording them.
  - The main agent starts the tasks at once as subagents with each task's model, or does them itself in order on a host without subagents. Subagents never ask the user; their intent questions are recorded with `ask`, and the main agent asks them in one AskUserQuestion call.
  - Set the models in `.graphward/gw.config.json`: `"audit": { "models": { "review": "sonnet", "verify": "opus", "search": "haiku" }, "parallel": 4 }`. Nothing is installed, so no agent list is added to every request.
  - On Actual's sync-server, the plan puts all 50 routes and 12 risky files into 4 slices. This has not yet been measured with models.
- **The audit checks who may act on which record, and works through every route.**
  - **Route checklist:** each route with its login check, role check, the record IDs it takes from the request, whether it checks the record's owner, and what it does (read, change, destroy). Express routers and route maps (`{ "GET /x/:id": handler }`) are covered. `audit` `reviewed` marks routes as reviewed; a review lapses when the route's code changes. The scan note lists unreviewed routes, and the workflow is not done while any remain.
  - **New rules:**
    - `missing-ownership-check`: routes that act on a record ID from the request without checking that it belongs to the caller, in a project that checks ownership elsewhere; one finding per router.
    - `shared-access-destroys`: delete, reset or re-key allowed through shared access.
    - `session-ignores-user-flag`: login rejects disabled users, but the session check does not, so their sessions keep working.
  - **Dismissing needs a cited line** (`cite: "file:line"`, which must exist and is stored with the dismissal). A finding that asks for the user's intent cannot be dismissed at all; it goes to the user. In the real-project run, an agent had dismissed a true advisory on its own.
  - **Result:** on Actual Budget's sync server, the model-free rules now flag 8 of the 9 advisories (before: 6). Those rules were written while looking at this project, so the number needs a held-out project.
- **Audit route rules and a scan run by the prompt hook.** New model-free rules for Express-style routers:
  - a router with no login check while other routers have one;
  - a route without the admin check its router's other routes make;
  - changing a password, secret or role with only a login check;
  - a request value reaching a file path, directly or through a helper, unchecked;
  - a config or secrets object sent back to the caller;
  - `startsWith` prefix checks with no boundary.

  On Actual Budget's sync server at v26.1.0 they find 6 of the 9 security advisories fixed later, in 0.2 s; before them the rules found 0. On `/graphward audit [area]` the prompt hook now runs the scan itself and puts the findings and intent questions in the agent's context, so they arrive even if the agent never calls the `audit` tool. `unawaited-async` no longer matches a Promise's `resolve` parameter.
- **`/graphward audit [area]`: logic, business and security findings that are remembered.** Model-free rules (TypeScript compiler API) flag code that departs from its peers — a lookup without the tenant filter its siblings use, a route without their permission check — plus constant drift, event names nobody listens for, and single-file patterns (boolean sort comparator, unawaited async call, seconds × 1000 on minutes, pagination off by one, hard-coded secret, shell or HTML injection, path traversal). A deviation that might be deliberate carries a question: is it a bug, intended, or relied on by another system? Answers go to a committed log, `.graphward/findings/` (`findings.json` plus a `README.md` summary), and are not asked again while the code is unchanged; when it changes, the finding returns with the earlier answer. Answers are checked against the user's own AskUserQuestion pick when the hooks record it. `prove` runs a failing test to confirm a bug, and marks it fixed when the test later passes. On the 260-file erp fixture the rules find 11 of 12 seeded bugs in under 100 ms.
  - MCP tool `audit` (scan, record, answer, dismiss, prove, list); dismissing needs a reason.
  - CLI `graphward audit [area|all]` for CI: no model, exits 1 on an open or confirmed high-severity finding. With no area it scans the files changed since the merge base.
  - The `/graphward` workflow's audit mode: scan, read, ask the open intent questions in one call, record model findings with an example, prove confirmed bugs, and fix only on the user's pick. Triage leaves `/graphward audit` alone (no spec or clarify note).
- **Spec answers must come from the user.** The Claude Code hooks now record what the user actually said: AskUserQuestion responses (PostToolUse) and prompts (UserPromptSubmit), in `.graphward/.hooks-state/user-answers.jsonl`. `spec_session`'s `answer` accepts an answer only when it matches the user's response to that question, or quotes their own message (`quote`); the user's pick wins over the agent's wording. `confirm` needs a reply from the user after the last answer. In the spec benchmark an agent with no way to ask had picked every recommended option itself and recorded the session as settled. Hosts without these hooks keep working; their answers are marked unverified in the summary.
- **Questions from the code graph (`spec_session` grounding).** A new session returns what the graph knows about the files the request touches, so the agent can use it rather than ask. Facts: which modules import them and which tests cover them. Suggested decisions, each with evidence and a recommended answer: may callers see a behaviour change (with the importers listed), should untested code get tests, and which thing a word means when it names two exported symbols. `action: "ground"` with a `query` looks up a sub-feature.
- **Contract questions for new commands and endpoints.** When the request names a command, flag or endpoint, grounding suggests the decisions scripts and tests depend on:
  - the exact success output and the `--json` shape;
  - exit codes and messages for a missing argument or an unknown name or ID.

  A request to remove or delete things also gets: can a removed ID be reused, and when one of several items fails, are the others still removed? A request to list things also gets order and default limit. Where the touched code already has a convention (an existing `--json`, exit code 2 for usage errors), the line is cited.
- **`/graphward feature <request>`.** Says outright that the request is a new feature to specify before building: triage sends it to the spec lane whatever the wording, so it no longer depends on the wording rules. The command word is stripped before retrieval, grounding and the stored request. Plain requests are still triaged as before.
- **Proposed values that the code already uses.** When a request proposes an exit code (2 and up) that the code already exits with, or a `--flag` the touched code already reads, the spec note and the hook-started session ask which to use, citing the existing line. In the spec benchmark (s11) an agent took a proposed exit 2 that already meant "usage error" and failed both hidden tests.
- **The send-back keeps the agent's options as written.** Its labels (up to 8 words) and descriptions reach the user unchanged, and its "(Recommended)" marks the recommended option. Before, labels were cut to 5 words ("Opus analyse, Sonnet code, Haiku search" became "…Haiku") and descriptions were dropped.
- **No send-back to a tool the agent does not have.** Each GraphWard MCP server now records that it is running (`.graphward/.hooks-state/mcp/<pid>.json`). A question is sent back to `spec_session` only when a live server serves it. A host still running a server from before `spec_session` gets its questions through, and the spec note tells it to ask directly.
- **The send-back starts the session itself.** When an agent asks without a spec session, the hook starts one from the user's request and adds the agent's own questions and the contract questions to it. It sends back the first round to ask in their place, so an agent that simply asks again still asks the right questions.
- **Questions go through the spec session.** For a request triaged as a feature to specify (or an underspecified change), the first AskUserQuestion without a spec session is sent back once, asking the agent to start one so the grounded and contract questions reach the user; asking again goes through. In the spec benchmark 7 of 12 agents asked directly and drew out fewer requirements. The spec-lane note itself also lists the output and bad-input questions (plus ID reuse and order and limits where they apply), so they are asked even without a session. Claude Code's PreToolUse matcher now includes `AskUserQuestion`; existing installs pick it up on the next `graphward update`.
- **Fewer `spec_session` round trips.** One call can now add questions, settle facts as they are added (`answer` plus `evidence` on a fact, checked like `resolve`), record answers and skip categories. `start` accepts `questions` too.
- **`spec_session` `check`.** The spec (`docs/specs/<slug>/spec.md`) is checked like code and fails with a list of problems; nothing is fixed quietly. It checks that:
  - every requirement `REQ-…` is an EARS statement with SHALL;
  - no vague word ("fast", "secure", "user-friendly") lacks a measure;
  - nothing is left TBD;
  - every decision the user made appears;
  - every cited `file:line` exists.

  It warns about modules that import a cited file but are not mentioned, and about missing "Out of scope" or "Test seams" sections.
- **`spec_session` `tickets`.** Writes traceable tickets (`tickets.json` and `tickets.md`): each names the requirements it delivers and what blocks it. GraphWard adds:
  - the likely files and the tests that already cover them, from the graph;
  - a 1–10 complexity score (files, fan-in, missing tests);
  - the order, with preparatory refactors first;
  - a parallel-safe flag (no blocking link and no shared file).

  `check` then requires every requirement to map to a ticket, and tickets to name only real requirements. `/decompose-backlog` uses it.
- **First-edit reminder.** When a prompt was triaged as an underspecified feature and the session edits a source file before any `spec_session` has started, that first edit gets a one-line reminder. Edits through the shell count too: `python3`/`sed -i` scripts and heredocs that write source files to settle the open decisions with the user first. It is a note, never a block.
- **Spec benchmark (`benchmark/spec-2026-12/`).** A simulated user, a second model, knows a hidden brief and answers only what it is asked. It says "check the code" for anything the repository already decides and counts that question as code-answerable. Hidden acceptance tests, one per requirement, are written into the run copy only after the session ends. `selfcheck` proves each test fails on the base and passes with a reference implementation. There are three scenarios: `gw claims remove`, `gw verify --history` and `gw config check`.
- **`spec_session`: grounded question sessions for features and vague requests.** A new MCP tool (in the core profile) keeps a decision tree under `docs/specs/<slug>/` (`decisions.json` and a readable `decisions.md`) and returns the next step after every call. Questions are either facts or decisions. Facts are resolved from the repository with `file:line` evidence; the evidence is checked and the user is never asked. Decisions are asked in rounds of up to four, shaped for `AskUserQuestion`, with the recommended option first. Each node belongs to one of 11 areas (scope, actors, behaviour, data, interfaces, failure, quality, integrations, operations, terminology, done), and the session asks for a final confirmation only once every area is settled or marked not applicable. Sessions resume by slug.
- **Spec lane in triage.** Without a task gate, a new feature that the request does not fully specify now gets a `spec_session` instruction instead of "make the change directly". Vague change requests (the clarify lane) start a `spec_session` from the grounded questions triage already drafts. Fully specified features still go straight to work.
- **`/grill-me` and `/scope-requirement` run on `spec_session`.** `/scope-requirement` writes `docs/specs/<slug>/spec.md` with numbered EARS acceptance criteria (`REQ-001`…) and test seams. `/decompose-backlog` settles an unconfirmed initiative the same way before decomposing.
- **Stop tests direct importers first and the rest in the background.** Stop now runs only the tests that import a changed file (`hooks.stopTestDepth`, default 1) and ends the turn when they pass. The wider selection (`affectedTestDepth`, default 2) runs in a detached `gw verify`. If that run fails on code that is still unchanged, the failure is reported once, at the next prompt or Stop. A file with no direct test is fully tested at Stop, as before. On the benchmark's bug fix, Stop went from about 65 s to 7 s; the background run took 59 s.
- **Stop skips tests for comment-only changes.** When every changed source file differs from `HEAD` only in comments or blank lines, Stop ends the turn without building or running tests. Two checks must agree: each changed line is blank or a comment, and the file matches `HEAD` once comments are removed by a string-aware scanner, so `//` inside a string or code wrapped in `/* */` still counts as a change. New, deleted and untracked files, Python indentation, and languages it does not know are always verified. On the benchmark's typo-fix run, Stop dropped from about 100 s to 70 ms.
- **Generated module map.** `.graphward/context/module-map.md` is now rewritten from the dependency graph with every graph build, next to the repo brief. It replaces the hand-written map, which drifted out of date and was flagged as stale on every session. Each source module is listed under its directory with: the first sentence of its leading comment; how many non-test modules import it; the tests that import it; and its main exports. The map records the graph hash it was rendered from, so freshness scores it as current. Above 1,500 modules it lists the most-imported 1,500. It adds about 70 ms to a graph build on this repository and about 0.1 s on a 20,000-module one.
- **Pre-edit context.** The first time a session edits a source file, the PreToolUse hook names the modules that import it and the tests that cover it, from the code graph (about 35 ms; `hooks.editContext: "off"` to disable). The agent can run those tests instead of the whole suite and keep callers compatible without grepping for them.

### Performance
- **Hooks answer from a warm process.** The first hook in a session starts a per-user GraphWard process on a private Unix socket (owner-only, owner-checked); later hooks ask it instead of starting Node and loading the hooks again. Median hook time fell from 80–91 ms to about 52 ms, a question's prompt hook from 330 to 224 ms, and the post-edit audit of a code change from about 1 s to 0.37 s. Stop always runs in its own process. The socket name carries the build, the Node binary and the GraphWard settings in the environment, so a rebuild or other settings get a new process; an idle one exits after 15 minutes. Processes a hook starts get the asking session's environment. Off in test runners, on Windows and with `GRAPHWARD_NO_HOOK_DAEMON=1`.
- **Trivial requests and comment-only edits skip the extra work.** A prompt that triage reads as a trivial chore (a typo, a comment) gets the triage line without a context pack; an edit that changes only comments gets no edit context and no audit. A typo session's hooks took about 0.9 s instead of 2.1 s.
- **The per-prompt context pack takes about 0.3 s instead of about 2 s.** CCE search started Python and loaded the embedding model for every query (about 1.2 s). A warm worker per index generation now keeps CCE's retriever loaded behind a private unix socket and answers in about 15 ms. It uses CCE's own interpreter, searches its own copy of the index, and exits after 10 idle minutes. The first search starts it; if it cannot start or answer, search runs the CCE CLI as before (`GRAPHWARD_CCE_WORKER=0` turns it off). The bundled `cce serve` could not be used: it fails at startup in CCE 0.4.25.
- **Hooks start in about 80 ms instead of about 190 ms.** `hook` no longer loads every CLI command; the entry point loads only the hooks module (bare `node` is about 70 ms).
- **Knowledge sync with nothing changed takes about 4 s instead of about 33 s.** Graphify extraction and CCE indexing are skipped when the source snapshot already matches, CCE indexing runs alongside the graph work, derived facts are computed once per sync and cached under the source hash, and span hashes are memoised.
- **The code graph builds about 40% faster.** The TypeScript program is built once for every analysed file, instead of being rebuilt (and its type-checker caches lost) whenever a file outside `tsconfig.json` came up, and two per-call linear scans became index lookups (10.6 s to 6.2 s on this repository).
- **The code graph scales to large repositories.** Each file now resolves imports and calls against the `tsconfig.json` that owns it, found by set lookup instead of re-reading the configurations for every file. An incremental update builds a TypeScript program from only the changed files, and the brief reuses the graph already in memory. On a generated 5,000-module repository a full build dropped from 189 s to 7.3 s and a one-file update from 2.3 s to 1.5 s. A 20,000-module repository builds in 32 s and updates in about 5.5 s; before this change it crashed with "Maximum call stack size exceeded". The output graph is identical to before on this repository and the generated ones.

### Fixed
- **Feature requests that name a target but not its behaviour are no longer treated as fully specified.** Without a task gate, adding a new command, endpoint, page, export or similar surface now goes to the spec lane unless the request pins its behaviour down (numbers, quoted values, conditions). Before, "Add a `gw config check` command that tells me what's wrong with my gw.config.json" went straight to "make the change directly" because it named a command and a file. A wish ("I'd like `gw verify --history` to show me past runs") is a change request, not a question. The spec-lane instruction now opens with "do not edit files yet".
- **Feature requests worded without a "command" noun now reach the spec lane too.** Three such requests got no questions:
  - "Let me filter `gw claims list` so I only see the claims I care about" was not read as a change.
  - "I want to export my claims as Markdown…" lost its "I want to" before the wish was seen, so it read as "export my claims…".
  - "Add a way to fix a typo in a claim" was classed as a chore.

  Capability phrasing now counts as a feature request: "add a way / option / ability to", "let me / allow us to", "make it possible to" and "…so I can…". A bare "I want…" needs a named command or flag. Separately, "Update the version in package.json to 2.0.0" (a named file and its new value) no longer goes to the spec lane.
- **Requests that put the ask after some context now reach the spec lane.** Real requests from another project were read as questions: "…it would be nice to have a general diagnostic dump. Can you create a diagnostic command line argument?" and "…so it would be nice to be able to specify a default format in the config file". Now:
  - a wish or a "can you add / create…" sentence anywhere in the prompt counts;
  - a wish leaves the behaviour open even when it names a file, unless it gives the value;
  - a quoted bare name (`"hooks"`) no longer counts as stated behaviour.
- **Test failure reports name the failing tests.** GraphWard saved only the last 800 characters of a test run. For a long run that is just the summary ("# fail 1"), so a background failure could not be traced to a test, and a flaky one could not be identified once it passed on a re-run. A failing run's recorded output now ends with the failing test names and their error lines, for node's test runner, vitest/jest and pytest.
- **Requests for a plan are no longer told to "make the change".** Triage judged a request mostly by its first verb. "…so first build a proper plan and let me know how…" was labelled a concrete feature, and "Build a plan for X" counted as a code change. Asking for a plan, proposal or roadmap anywhere in the prompt now makes it a planning request, unless the same prompt also asks for the change ("…and implement it"). "Investigate…", "check…" and "…let me know what you find" are now research requests, which still get the context note. Separately, a follow-up such as "Yes, go ahead and clean it up the way you suggested" no longer goes to the clarify lane, which would ask questions the earlier turns already answered.
- **The context note points at the code, not at text that restates the request.** The text-search ranking gave a bonus for every word pair of the request found on a line, so long instruction strings and test fixtures quoting a similar request outranked the implementation. For "add a `--fail-on-stale` flag to `gw freshness`", five of the six pointers were unrelated and `src/freshness` was ninth. Now a line earns at most one exact-phrase bonus, words found only inside string literals count less, and very long lines are damped. On the benchmark's prompts the implementing file is now first for the impact, rename and vague requests and second for the feature request; results on the outside project are unchanged. The note's test list also puts tests named after a word in the request first, instead of listing a hub module's dozens of tests alphabetically.
- **Existing lint errors no longer block every Stop.** Stop's affected run kept the project's whole-project checks, ran lint before the tests and stopped at the first failure, so a project with existing lint errors blocked every change (the tests never ran). Lint-style commands (`lint`, `eslint`, `prettier`, `stylelint`, `biome`, `format`) now run after the affected tests, and when the tests pass and only lint fails, Stop ends the turn as not verified with the lint output instead of blocking. A failing test still blocks; `gw verify` and CI still run lint.
- **New installs get the recommended settings again.** Setup migrated the configuration before installing the adapters, and on a fresh project that migration wrote a bare default `gw.config.json`. The installer only seeds the file when it is missing, so it kept the bare one: new projects came up with the full instructions, no Stop-run affected tests, and Stop blocking until `gw verify` (lint included) passed. Migration now leaves a missing file to the installer. Projects set up while this was broken can turn the settings on with `graphward update` in a terminal.
- **Test runners no longer run GraphWard's copies of your tests.** CCE indexes a mirror of the project under `.graphward/providers/cce/project/workspace/`, which vitest, jest and `**/*.ts` tsconfigs do not skip, so every test ran twice and stale copies were type-checked. The mirror's source files are now removed as soon as indexing ends (search always reads the project's own files); the next index copies them back.
- **A timed-out test run no longer blocks every Stop.** When the affected tests hit the Stop time limit and nothing changed afterwards, Stop reused that run as a failure and blocked on every later turn, whatever was asked. A timed-out run, or one where files changed mid-run, now ends the turn as not verified, whether it just ran or is reused, and a timed-out background run is no longer reported as a failure. Real test failures still block once.
- **Antigravity edits no longer stall at the task gate.** Antigravity has no prompt-submit hook, but it sends the user's prompt as `lastUserInput` with every tool call. GraphWard now reads it, so under `hooks.taskGate: "auto-low-risk"` clear bug fixes, chores and fully specified changes are scoped from the prompt, as in Claude Code. Pasting the approval challenge as a message approves a task there too. In benchmark runs on 1.4.2, every Antigravity code change was denied first, and one rename spent about 170 steps working out how to get past the gate.
- **Wrong MCP calls say what was expected.** An argument error now includes the tool's expected arguments, and the gate's "no task contract" denial shows an example contract. Antigravity's `call_mcp_tool` never shows agents a tool's schema, so before this they only saw `contract is required.`
- **Antigravity agents no longer poll the test run.** Under `hooks.stopVerify: "auto"`, the Antigravity Stop hook now runs the affected tests itself, as Claude Code's does, and is rendered with the same 300 s timeout (tool hooks keep 30 s). Before, Stop told the agent to run `gw verify`, Antigravity moved it to the background, and the agent checked its status on every turn: a one-line typo fix made 76 status checks and used 7.8M tokens. Rerun `gw setup` to update `.agents/hooks.json`.
- **Antigravity agents are told the Stop hook runs the tests.** `.agents/rules/graphward.md`, which both the Antigravity IDE and CLI read, now ends with a short verification note: under `hooks.stopVerify: "auto"` the agent just finishes, and does not run `npm test` or `gw verify` or poll a background test run. Antigravity CLI now installs this rule too. In benchmark runs without the note, Flash agents ran the full suite on their own and checked its status 127–157 times, using 15–20M tokens on a one-file change. `AGENTS.md` is unchanged because Codex and other hosts share it.
- **The first edit no longer gets the PreToolUse hook killed.** Auto-scoping an edit prepares task context inside the hook. When the saved graph had to be rebuilt in full (for example, its commit is not in this checkout's history), that rebuild took about 30 s of CPU and up to 167 s under load. Hosts kill the hook at 30 s, so the edit failed, the rebuilt graph was never saved, and the next edit started the rebuild again. The hook path now keeps the current graph and rebuilds it with one background `gw map`, and an auto-scoped edit no longer needs a user decision while that runs. Incremental refreshes still run in the hook. In the benchmark sandbox the first edit check dropped from 167 s to 14 s, and the next one takes under 1 s.
- **The edit hook no longer re-derives every claim.** Binding an auto-scoped task built a context pack, and the pack's claim check rebuilt the whole dependency graph in memory: about 9 s idle, and past the hosts' 30 s limit while background indexing ran. The hook never shows that pack, so it now skips the check and records that claims were not verified. `get_engineering_context` and `prepare_task_context` still verify claims. The first edit check in the benchmark sandbox dropped from 14 s to 2 s.
- **A refactor proposal can be auto-approved again.** `propose_task_contract` added up to six suggested files to a feature or refactor scope before checking it against the six-entry limit for prompt-derived approval, so even a one-file rename came back with "scope has 7 entries (limit 6)". In the benchmark an agent re-proposed ten times and spent 33M tokens. Under `hooks.taskGate: "auto-low-risk"` it now adds only the suggestions that still fit and lists the rest under `scopeAdvice.stillMissing`. Other gate modes are unchanged.

## 1.4.2 - 2026-11-27 — Antigravity Stop hook

### Fixed
- **Antigravity's Stop hook no longer blocks repeatedly.** Antigravity doesn't send `stop_hook_active`; it counts repeated Stops in `executionNum`, which resets on the next prompt. GraphWard now reads it, so a repeated Stop on unchanged files ends the turn as not verified instead of blocking again. In benchmark runs on 1.4.1, a single rename was blocked 3 times before it could finish.

## 1.4.1 - Unreleased — Stop hook no longer loops

### Fixed
- **Stop checks the right project.** A leftover `.graphward/gw.config.json` in a child folder no longer captures the hook after the agent changes into that folder. An installed project always wins, and the verify command Stop names contains the full project path.
- **Stop no longer blocks forever.** It blocks once per unchanged state in a turn, then ends the turn with a `NOT VERIFIED` notice. It never records a pass that way, and the next turn's Stop blocks again. Cursor's `loop_count` is honoured too.
- **Long test suites work.** A running verification lets the turn end. When the last full run took more than 9 minutes, Stop asks for a background run instead of a foreground one that cannot finish.
- **Interrupted runs resume.** Checks that already passed are reused on identical content, configuration and runtime; `--full` reruns everything. Interrupting `gw verify` also stops the check it started.
- **One verification at a time.** A second `gw verify` waits for the running one and uses its result.
- **Python imports resolve in the code graph.** `from app.core import auth` and relative imports now link to files, so impact analysis no longer depends on Graphify for them. Graphs built earlier are rebuilt once.

### Added
- **Affected tests for pytest, `cd folder && …` commands and folders of several repositories.** Changes to `conftest.py`, `__init__.py` or Python project configuration run everything.
- **`graphward update` offers settings added since the project was set up.** Nothing is switched on without an answer, and runs without a terminal only list them.
- `gw verify` prints each check to stderr as it starts and finishes.

## 1.4.0 - 2026-11-24 — One-command setup

### Simple install and CLI
- **`npx graphward` sets a project up.** The interactive setup detects your coding agents and asks whether you want Full search (semantic plus structural) or Lightweight (built-in only). It shows each step as it runs and says what to do next. In a project that is already set up, it offers Update, Status or Uninstall. `--yes` runs it without prompts, for CI and scripts.
- **Five visible commands:** `graphward`, `status`, `update`, `verify` and `uninstall`. Older commands still work as hidden aliases, because installed hooks and skills call them; `--help --all` lists them. One behaviour change: `graphward --ide X --yes` now runs the full setup, not only the agent-file install.
- **New terminal UI with no added dependencies.** Colour and animation turn off in CI, in pipes, and with `NO_COLOR` or `FORCE_COLOR=0`.

### Lighter and faster
- **The MCP server lists 15 core tools by default instead of 31.** Agents that load every tool schema use about 55% fewer tokens for them. The hidden tools still answer when called by name. Set `"mcp": { "tools": "all" }` in `.graphward/gw.config.json`, or `GRAPHWARD_MCP_TOOLS=all`, to list them all.
- **Faster code search.** Search steps run in parallel. CCE results are cached per index generation and query, and every hit is still checked against current file contents. On a 1,594-file project, a repeated search takes about 0.7 s instead of 2–3 s.
- **Faster first setup on large projects.** Merging Graphify's evidence into the graph uses a per-file lookup and produces the same graph: 225 s down to 17 s. Above 400 files, the semantic index builds in the background while built-in search serves queries. Full setup on that project dropped from 158 s, plus minutes of indexing, to 80 s.
- **Session start reuses cached file hashes** (11.5 s down to 0.45 s). The graph refreshes incrementally in folders that aren't git repositories too.

### Accuracy
- **Multi-repo workspaces:** a call into another repository resolves only within the same language family. Test detection uses each file's own path.
- **Features and refactors approve themselves when fully specified.** A request with a concrete target and behaviour, narrow scope and nothing sensitive is approved by the request itself under `hooks.taskGate: "auto-low-risk"`. In-place edits followed by build or test checks count as edits within that scope.
- **Search uses the request text**, not the answer template, to build retrieval queries.

### Agent workflow reliability (IMP-015)
- **Task gate**: proposals return `howToConfirm`; Claude `AskUserQuestion` approval accepts the challenge as the selected label or an `Approve scope (Recommended)` label; scope entries accept globs (`src/**`); in-scope edits keep bound context valid (per-file baseline), out-of-scope drift still blocks; file edits outside the project are not gated.
- **Discovery**: quote-aware read-only shell classifier allows pipelines/lists of `ls`, `cat`, `rg`, `grep`, `find`, `git log|diff|show`, `sed -n 'N,Mp'`; writing flags and substitution still require a task.
- **Context budgets**: `prepare_task_context` (MCP and `gw aidlc prepare-task`) returns a compact receipt; `get_engineering_context` gains `format` (`json` default, `markdown`, `full`); skeleton outlines and claims are charged to the token budget; per-node provenance badges removed (data already on nodes).
- **Freshness**: content-hash first (sources unchanged since `gw evidence-record` are not drift), backtick and JSON `"evidence"` citations checked, machine state excluded, edit hook scores only documents citing the edited file (~2.0s → ~0.3s per edit).
- **Gates**: dead-exports no longer misses `dir/index.js` namespace/dynamic imports and exempts npm-script entry files; env-vars ignores comments, platform variables and test fixtures and reads mixed-case names.
- **CLI**: a flag-only invocation implies `install` only for install options; `gw --json` and similar now fail without writing.
- **Hooks**: event log rotates at 1 MB; Stop no longer blocks on a clean Git tree after committing verified work, and explains HEAD-bound verification records.
- **Dependencies**: `@modelcontextprotocol/sdk` 1.32.1; `npm audit` clean.
- **Source hygiene**: removed a literal NUL byte from `src/evidence/index.ts`.
- **Brownfield / multi-repo adoption**:
  - Oversized files skipped by provider indexing are recorded as `excludedFiles` instead of unknowns, so they no longer degrade preparation. Readiness asks for a reduced-coverage decision only when one of them is inside the task's scope.
  - Codex namespaced tools (`collaborationspawn_agent`, `clocksleep`), agent orchestration and MCP resource listing pass the task gate.
  - `record_task_change_mapping` merges entries by criterion and returns `unmappedCriteria`; completeness is still enforced by `validate_change`.
  - The construction-exit gate runs safety gates against working-tree changes. An open flight opened before the task was confirmed becomes a recommendation instead of a blocker.
  - migration-lint honours `changedFiles`. It recognises migrations by directory (`migrations/`, `db/migrate/`, `alembic/versions/`) or file name, no longer by any path containing "migrat", and skips rollback bodies (`downgrade()`, `def down`, `exports.down`) and `#` comments.
  - dead-exports exempts Next.js convention exports and `*.config.*` files.
  - `validate_change` treats `.graphward/**` as low risk and leaves it out of impact analysis.
  - MCP `validate_change` and `sync_engineering_knowledge` default to `detail: "summary"`: all counts, with only non-passing claims, citations and documents listed, and gate findings and impact details capped at 25 (`detail: "full"` restores every row).
  - Knowledge references also resolve inside top-level child directories (child repos).
  - Unverified evidence documents state the specific reason.
- **Host hook contracts** (checked against the Claude Code, Codex, Cursor and Antigravity hook docs):
  - The PreToolUse gate classifies calls by what they can do instead of denying every tool it does not know. Only in-project file edits, non-read-only shell, `evaluate_experiment_step`, and third-party MCP tools that write project paths or run local code need a confirmed task. Reads, search, browser, agents, task lists and all other GraphWard MCP tools (under any server name, including Cursor `MCP:<tool>` and Antigravity `mcp_<server>_<tool>`) always pass.
  - Recognised host tool names: Cursor `Shell`/`Write`/`Delete`, Antigravity `write_to_file`/`replace_file_content`/`multi_replace_file_content`/`run_command`, Codex `apply_patch`/`Bash` and namespaced locals.
  - Read-only shell now also covers formatting env prefixes (`TZ=`, `LANG=`, `LC_*=`), `date`, `ps`, `df`, `--version` probes, `npm ls`, `docker ps/logs/inspect`, `kubectl get/describe/logs`, `git fetch`, list-only `git branch`/`remote`/`tag`/`stash`/`config --get`, and `curl` without output-file or upload flags.
  - A command `Cwd` inside the project (Antigravity `run_command` in `backend/`) is no longer denied as "another project"; a working directory outside the project is left to the host.
  - Claude Code's PreToolUse matcher is anchored, so `TodoWrite` and `BashOutput` no longer reach the gate. Context output uses the matching `hookEventName` for PostToolUse and Stop.
  - Cursor sessionStart/postToolUse context uses `additional_context`.
  - Antigravity PreToolUse always answers with a `decision`, PostToolUse answers `{}`, and session start is wired to `SessionStart`; `PreInvocation` fired every turn and reset session tracking.
  - Reinstalling removes GraphWard entries from hook events it no longer installs, keeping user entries.
- Note: entries for 1.1.0–1.3.1 were never recorded here.

## 1.0.4 - Hardening & Verification Release
- **Coverage-gap detector**: Automatically generates preflight characterization tests for un-tested code paths.
- **Clarification gate**: Deterministic graph-based boundary and consumer checks instead of LLM self-assessment.
- **Test-impact analysis**: `graphward verify` defaults to impact-filtered tests via BFS over reverse dependency edges (`--full` bypasses).
- **Secrets scan**: Embedded credentials detection on all `.graphward/` writes via `writeProtectedFile` with default gitignoring.
- **Provenance gate**: Explicitly blocks verification if approval is based solely on `agentOnly` (agent-generated) tests.
- **File locking**: Concurrent process safety for `.graphward/` via atomic hardlinks and stale-lock recovery.
- **Tree-sitter parser**: Safe `null` fallback logic to regex extractors for Python, Go, and Rust.
- **Benchmark harness**: 25-task evaluation suite with A/B comparison mode and published README metrics.
- **Records**: Verification records renamed from receipts, utilizing stable cryptographic hashes.
- **Schemas**: Published open JSON schemas for configuration elements.
- **README**: Divided into structured Quick Mode and Team Mode guides.

## 1.0.3
- Tree-sitter integration bug fixes and initial multi-language AST prep.

## 1.0.2
- Bug fixes and verification improvements.

## 1.0.1
- Minor patches for GraphWard initialization logic.

## 1.0.0 - Welcome to GraphWard
- Renamed project from `engineering-intelligence` to `GraphWard`.
- Foundational restructure for standalone agent tooling.

---

# Pre-rename History (engineering-intelligence)


## 4.1.0 — Antigravity custom agents

- Antigravity and Antigravity CLI now install native Markdown custom agents at
  `.agents/agents/<name>/agent.md`.
- Existing workflow, skill, rule, and locally edited legacy agent files are
  preserved during updates; workflows remain available as compatibility entry
  points.

## 3.0.0 — Correctness release

This release is mostly about **removing things that were not true**. Several
subsystems reported success they had not earned; each is now either enforced for
real or labelled honestly. Every claim below was reproduced before and after.

### Breaking

| Change | Why | What to do |
|---|---|---|
| Path aliases (`$EI`, `$AIDLC`) removed from all rendered files | The alias preamble sat **above** the YAML fence, so no host could parse `name` / `description` / `argument-hint` — skill auto-invocation was silently dead for every skill and command. Aliases also produced 240 glued tokens like `$EIknowledge-base/`. | Nothing, unless you wrote custom skills using the aliases — replace them with literal `.graphward/...` paths. |
| `claims add` requires `--author`, and never yields `verified` | Free text anchored to real code used to report `verified` forever. | Add `--author "you"`. Use `claims derive` for facts you want machine-checked. |
| `claims.json` gains `kind` (`derived` \| `asserted`) | Only re-computable statements may be called facts. | None — claims written before this are read as `asserted`, never promoted. |
| `.claude/settings.json` / `.cursor/hooks.json` are **merged**, not owned | A pre-existing settings file used to conflict, silently skipping the whole enforcement layer. | None. Your `permissions`, `model`, `env` and your own hooks are preserved; `uninstall` removes only our entries. |
| `gw.config.json` is seeded, not managed | Editing it — the documented way to enable enforcement — caused a permanent doctor warning and update conflicts. | None. It is yours after first write. |
| Stop hook requires a verification **record** | The old gate matched shell history, so `rm -rf build` satisfied it. | Run `gw verify .` (or let the agent). |
| API: `isValidationCommand` → `looksLikeValidationCommand`; `statusFromFindings(findings, failOn?)` | The old name implied it gated something. | Only affects direct library consumers. |

### Fixed

- **Frontmatter at byte 0** across all 9 adapters, with a render-time guard.
- **`analyzeImpact` returned confident empty answers** — multi-line imports were
  invisible and 5 of 7 languages were dropped. It now returns the real importers.
- **The graph asserted falsehoods**: edges fabricated from comments and string
  literals, 25 of 48 node paths that did not exist on disk, a structurally
  always-empty `unknowns`, and type-only imports double-counted as runtime
  dependencies. All now correct, with `unknown` emitted where resolution fails.
- **Freshness rewarded emptiness** — an uncited doc scored 100/"fresh", beating a
  conscientious one. Uncited docs are now `unverifiable`; a future "last updated"
  date no longer inflates a score above 100.
- **Two of four gates could never fail** (`env-vars`, `dead-exports` emit no
  `error` findings). Added `--fail-on warning` to make them blocking.
- **`api-diff` false positives**: HTTP client calls (`api.get(...)` in an axios
  wrapper) read as route registrations, and comparison was per-file so moving a
  route between files looked breaking. Now framework-anchored and repo-wide.
- **MCP tools were unreachable** — no adapter registered the server and 3 of 69
  templates named a tool. The server is now registered (`.mcp.json`) and all
  tools are named in the installed instructions.
- The dashboard skill catalog was 289 hand-maintained lines and had already
  drifted (one skill missing entirely); it is now derived from the templates.

### Added

- `gw verify` — runs the project's own checks and writes a
  record binding the result to a sha256 of every changed file.
- `gw claims derive` — computes module imports, package
  dependencies and HTTP routes from source as **derived** (re-computable) claims.
- `gw gate <name> --fail-on error|warning`.
- `derive_claims` MCP tool; `.mcp.json` / `.cursor/mcp.json` registration.
- `bench/replay.mjs` (`npm run bench`) — a zero-inference replay measuring
  whether the derived-fact layer notices real commits, and how noisy it is.

### Known limits, measured

Running `npm run bench` on this repository's own last 12 commits:

```
detection rate:                   0.417
median churn per detected commit: 3 (max 4)
```

The derived-fact layer sees **imports, package dependencies and HTTP routes**. It
is precise (low churn) but **narrow**: it does not notice changes made *inside*
functions, which is most of them. Treat derived facts as a reliable map of
structure, not as a change detector. This number is published because it is the
honest one, not because it flatters.
