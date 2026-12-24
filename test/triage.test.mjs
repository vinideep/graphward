/**
 * Per-request triage. One fixed workflow is wrong for every request: concrete fixes need GraphWard
 * out of the way, questions gain from retrieval, features need approval, and vague change requests
 * should be clarified before anyone edits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { triageRequest, triageInstruction, requestSignals } from '../dist/aidlc/triage.js';
import { runHook, defaultConfigFile } from '../dist/hooks/index.js';

const lane = prompt => triageRequest(prompt).lane;

test('questions and investigations are answered with context only', () => {
  assert.equal(lane('How does the Stop hook decide to block a session?'), 'answer');
  assert.equal(lane('Where does this repository decide that a shell command is read-only?'), 'answer');
  assert.equal(lane('Plan the migration of storage to SQLite'), 'plan');
});

test('a request for a plan, research or a recommendation is never routed to "make the change"', () => {
  // Real prompts from a 2026-12 session: the first was triaged "concrete feature, make the change
  // directly" because "build" appeared in "first build a proper plan".
  const planning = [
    'Can you check the latest skills and agents used for the spec generation and ticket generation like mat pocock grill me kind if things we can use to ask lot of questions to the user so that we can avoid grey area and make things very accurate using thus graphward, so first build a proper plan and let me know how we can make this product accurate and very powerfull',
    'Build a plan for moving the verification records to SQLite',
    'Before you start, write a detailed plan for the cache rewrite',
    'Investigate why the Stop hook is slow and let me know what you find',
    'Research how other tools generate tickets from a spec and recommend an approach',
  ];
  for (const prompt of planning) assert.ok(['plan', 'answer'].includes(lane(prompt)), `${lane(prompt)}: ${prompt}`);
  for (const prompt of planning) assert.ok(['plan', 'answer'].includes(triageRequest(prompt, [], { autoApproveAll: true, gateOff: true }).lane), prompt);
  // A plan-shaped noun inside a real change request is still a change.
  assert.notEqual(lane('Create a plan entity with a monthly price in src/billing/plans.ts'), 'plan');
  assert.notEqual(lane('Investigate the flaky stop-loop test and fix it'), 'plan');
});

test('a follow-up that points back at the conversation is not sent to the clarify lane', () => {
  // The earlier turns settle what "it" and "that" mean; asking again costs the user a round trip.
  for (const prompt of ['Yes, go ahead and clean it up the way you suggested', 'Okay go ahead and do those things now please', 'Sounds good, improve that part as discussed above']) {
    assert.notEqual(lane(prompt), 'clarify', prompt);
  }
  assert.equal(lane('Clean up the hooks code'), 'clarify', 'a fresh vague request is still clarified');
});

test('without a gate, a new command whose behaviour is not described gets a spec session', () => {
  // Spec benchmark prompts (2026-12): naming the command and a file is not describing behaviour.
  const ungated = prompt => triageRequest(prompt, [], { gateOff: true, autoApproveAll: true }).lane;
  for (const prompt of ['Add a `gw claims remove` command so I can delete claims I added by mistake.', "I'd like `gw verify --history` to show me past verification runs.", "Add a `gw config check` command that tells me what's wrong with my gw.config.json."]) assert.equal(ungated(prompt), 'spec', prompt);
  // A described flag or a detailed request still goes straight to work; a wish to know is a question.
  assert.equal(ungated('Add a --fail-on-stale flag to the freshness command so it exits with status 2'), 'direct');
  assert.equal(ungated('Add a --verbose flag to gw map that prints the node count'), 'direct');
  assert.equal(ungated('Add a `gw prune --dry-run` command that lists the records it would delete, exits 0 when nothing would be deleted, and never deletes anything'), 'direct');
  assert.equal(ungated("I'd like to know how the Stop hook decides to block"), 'answer');
});

test('without a gate, a capability asked for in other words also gets a spec session', () => {
  // Held-out spec benchmark prompts (s4–s6): no "command" noun, or a wish that names no command.
  const ungated = prompt => triageRequest(prompt, [], { gateOff: true, autoApproveAll: true }).lane;
  for (const prompt of ['Let me filter `gw claims list` so I only see the claims I care about.', 'I want to export my claims as Markdown so I can paste them into a PR description.', 'Add a way to fix a typo in a claim without deleting and re-adding it.', 'Make it possible to pause the sync job']) assert.equal(ungated(prompt), 'spec', prompt);
  // A named file and the value it should end up with is a chore, however it is phrased.
  for (const prompt of ['Update the version in package.json to 2.0.0', 'I want to bump the version in package.json to 2.0.0']) assert.notEqual(ungated(prompt), 'spec', prompt);
  assert.equal(ungated('Let me know what you find in src/a.ts'), 'answer');
  assert.equal(ungated('I want to understand how the cache works'), 'answer');
});

test('concrete fixes and chores go direct; a chore naming its file is trivial', () => {
  const bug = triageRequest('Bug report: running `gw freshness` on a project whose only problem is an uncited document reports "Block implementation". Please find the cause and fix it.');
  assert.equal(bug.lane, 'direct');
  assert.equal(bug.kind, 'fix');
  const typo = triageRequest('Fix the typo "retreival" in the comment at the top of src/freshness/index.ts');
  assert.equal(typo.lane, 'direct');
  assert.equal(typo.trivial, true);
});

test('vague change requests are clarified first, with questions grounded in retrieved code', () => {
  const pointers = [{ path: 'src/freshness/index.ts', line: 226, signature: 'function computeDriftDecision(' }, { path: 'src/cli/index.ts', line: 737, signature: 'if (options.command === "freshness") {' }];
  const triage = triageRequest('Make the freshness command better', pointers);
  assert.equal(triage.lane, 'clarify');
  assert.ok(triage.questions.length >= 2 && triage.questions.length <= 3);
  assert.ok(triage.questions[0].options.some(option => option.startsWith('src/freshness/index.ts')), JSON.stringify(triage.questions[0]));
  assert.ok(!triage.questions.some(question => /confirm the (?:proposed|intended) scope/i.test(question.question)), 'never a generic confirm-scope question');
  for (const prompt of ['Clean up the hooks code', 'Optimize the graph build', 'Improve things']) assert.equal(lane(prompt), 'clarify', prompt);
  assert.match(triageRequest('Optimize the graph build').questions[1].options[0], /measurable speed-up/);
});

test('concrete features, refactors and security changes are confirmed in the same turn', () => {
  for (const prompt of ['Add a --fail-on-stale flag to the `gw freshness` command that exits with status 2', 'Rename readRecords to readVerificationRecords in src/verify/index.ts', 'Fix JWT expiration in src/auth.ts']) assert.equal(lane(prompt), 'confirm', prompt);
  const instruction = triageInstruction(triageRequest('Rename readRecords to readVerificationRecords in src/verify/index.ts'), { host: 'claude-code', sessionId: 'abc' });
  assert.match(instruction, /propose_task_contract \(host claude-code, sessionId abc\)/);
  assert.match(instruction, /in this same turn call AskUserQuestion/);
  assert.match(instruction, /Do not end your turn/);
});

test('the prompt hook adds the lane instruction; triage off adds none', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-triage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/freshness.ts'), 'export function computeDriftDecision() { return "Proceed"; }\n');
  let session = 0; // each request is the first one of its conversation
  const context = async (hooks, prompt) => {
    await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
    const out = (await runHook('user-prompt-submit', root, { session_id: `s${++session}`, prompt, cwd: root }, 'claude-code')).stdout;
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  };
  const grounded = await context({ promptTriage: 'auto', promptContext: 'auto' }, 'Make the freshness drift decision better');
  assert.match(grounded, /underspecified[\s\S]*spec_session[\s\S]*1\. Which part should change\? Options: src\/freshness\.ts[\s\S]*ONE AskUserQuestion call/);
  // A new feature the prompt does not specify gets a full question session; a fully specified one stays direct.
  assert.match(await context({ promptTriage: 'auto' }, 'Add a CSV export for quote requests'), /new feature that the request does not fully specify[\s\S]*spec_session[\s\S]*never ask it/);
  assert.match(await context({ promptTriage: 'auto' }, 'Make the freshness drift decision better'), /1\. Which file, command or component should change\?/, 'without retrieval the question stays open-ended');
  assert.match(await context({ promptTriage: 'auto' }, 'Add a --fail-on-stale flag to the freshness command so it exits with status 2'), /Make the change directly. Run only/, 'no task gate by default: no proposal or approval');
  assert.match(await context({ promptTriage: 'auto', taskGate: 'confirm' }, 'Add a --fail-on-stale flag to the freshness command so it exits with status 2'), /sessionId s\d/);
  assert.match(await context({ promptTriage: 'auto' }, 'Bug report: computeDriftDecision returns "Block implementation" for uncited docs; it should return "Proceed". Fix it.'), /Make the change directly/);
  assert.equal(await context({ promptTriage: 'off' }, 'Make the freshness drift decision better'), '');
  // `/graphward feature`: the spec note even for a settled change; the command is not part of the request.
  assert.match(await context({ promptTriage: 'auto' }, '/graphward feature Update the version in package.json to 2.0.0'), /asked to specify this feature first[\s\S]*spec_session/);
});

test('new installs seed promptTriage = auto', () => {
  assert.equal(JSON.parse(defaultConfigFile()).hooks.promptTriage, 'auto');
});

test('under auto-low-risk, fully specified features and renames go straight to the direct lane', () => {
  const auto = prompt => triageRequest(prompt, [], { autoApproveConcrete: true });
  for (const prompt of ['Add a --fail-on-stale flag to the `gw freshness` command that exits with status 2', 'Rename readRecords to readVerificationRecords in src/verify/index.ts', 'Add a --verbose flag to gw map that prints the node count']) {
    const triage = auto(prompt);
    assert.equal(triage.lane, 'direct', prompt);
    assert.equal(triage.concrete, true);
    assert.match(triageInstruction(triage, { host: 'claude-code', sessionId: 's' }), /Your request approves it/);
  }
  // Security changes, vague goals and targetless requests keep their approval/clarify lanes.
  assert.equal(auto('Fix JWT expiration in src/auth.ts').lane, 'confirm');
  assert.equal(auto('Make the freshness command better.').lane, 'clarify');
  assert.equal(auto('Add a --fail-on-stale flag to the CLI').lane, 'confirm');
  assert.equal(auto('Add an endpoint `/v1/report` that returns the report').lane, 'confirm');
});

test('/graphward feature forces the spec lane, whatever the wording', () => {
  const options = { autoApproveConcrete: true, autoApproveAll: true, gateOff: true };
  const triage = triageRequest('/graphward feature Update the version in package.json to 2.0.0', [], options);
  assert.equal(triage.lane, 'spec');
  assert.match(triageInstruction(triage, { host: 'claude-code', sessionId: 's' }), /spec_session/);
  assert.equal(triageRequest('/graphward:graphward feature: export claims', [], options).lane, 'spec');
  assert.equal(triageRequest('Update the version in package.json to 2.0.0', [], options).lane, 'direct', 'without the command the same request is a plain change');
  assert.equal(triageRequest('/graphward feature', [], options).lane === 'spec', false, 'the bare command with no request is not forced');
  assert.equal(triageRequest('/graphward audit src/billing', [], options).lane, 'answer', 'an audit changes nothing, so no spec session');
});

test('issue-style wording: defect statements go direct, capability requests get a spec session (TKT-027)', () => {
  // benchmark/triage: real issue titles rarely start with "fix" or "add". Before TKT-027, 21% of
  // defects were sent to the spec lane and 65% of capability requests to the answer lane.
  const lane = prompt => triageRequest(prompt, [], { autoApproveConcrete: true, autoApproveAll: true, gateOff: true }).lane;
  const defects = [
    'gw snapshot panics when the workspace contains a broken symlink',
    'The claims list drops entries whose author has a space in the name',
    'Stop hook: affected tests run twice when a file is saved during the run',
    'Since 1.4.2 the graph no longer includes Python imports',
    'gw map --json returns HTTP 500 from the visualizer server on an empty graph',
    'Verification receipts are written with the wrong timestamp; it should use UTC instead of local time',
  ];
  for (const prompt of defects) assert.equal(lane(prompt), 'direct', prompt);
  const capabilities = [
    'Support TOML config files alongside gw.config.json',
    'Option to skip the Stop hook for documentation-only changes',
    'Hooks: allow a per-directory override of verifyScope',
    'Would be really handy to have a summary line at the end of gw verify',
    'Is it possible to have gw audit write SARIF?',
    'Users keep asking for a way to export the dependency graph as DOT',
    'gw doctor should check that the MCP server binary is on PATH',
    'When a claim is stale, warn me before the session starts.',
  ];
  for (const prompt of capabilities) assert.equal(lane(prompt), 'spec', prompt);
  // Chores and questions keep their lanes, whatever the defect or capability words in them.
  for (const prompt of ['Bump typescript to 5.9 in package.json', 'Remove the deprecated --legacy flag from gw sync', 'Refresh package-lock.json to pick up the fixed semver (CVE-2026-1234)']) assert.equal(lane(prompt), 'direct', prompt);
  for (const prompt of ['How do I make gw verify skip the build step?', 'gw sync rebuilds the graph twice on every run, is this intended?', 'Let me know why the snapshot is missing files']) assert.equal(lane(prompt), 'answer', prompt);
  // A statement that names no request gets one conditional line instead of silence; a question gets none.
  const statement = triageRequest('Each graph snapshot is written to disk twice when the hook runs on Windows', [], { gateOff: true, autoApproveAll: true });
  if (statement.lane === 'answer') assert.match(triageInstruction(statement, { host: 'claude-code', sessionId: 's' }), /fix it directly[\s\S]*spec_session before editing/);
  const unclear = triageRequest('Graph snapshots on network drives', [], { gateOff: true, autoApproveAll: true });
  assert.equal(unclear.lane, 'answer');
  assert.match(triageInstruction(unclear, { host: 'claude-code', sessionId: 's' }), /reads as a statement/);
  assert.equal(triageInstruction(triageRequest('How does the Stop hook pick tests?'), { host: 'claude-code', sessionId: 's' }), undefined);
  // An identifier that starts with a verb ("build.cache") does not make a feature request.
  assert.notEqual(lane('build.cache: stale entries are kept after a branch switch'), 'spec');
  assert.equal(lane('build.cache: entries are lost after a branch switch'), 'direct');
});

test('a wish or "can you add…" later in a real request reaches the spec lane (jrnl-style wording)', () => {
  const lane = prompt => triageRequest(prompt, [], { autoApproveConcrete: true, autoApproveAll: true, gateOff: true }).lane;
  assert.equal(lane('Rather than asking users to check their Node version, GraphWard version, operating system, etc., it would be nice to have a general diagnostic dump that outputs all these values. Can you create a diagnostic command line argument?'), 'spec');
  assert.equal(lane('Some users always want output in a specific format. They can add --json to each command, but this is tedious. So it would be nice to be able to specify a default format in the config file.'), 'spec');
  assert.equal(lane('If there are duplicate keys on the same level of gw.config.json (e.g. "hooks" shows up twice), GraphWard just picks one. That is fine, but it would also be good to give some feedback. Warn me when there are duplicate keys in the config file.'), 'spec');
  // Still not features: a question, a follow-up naming its file, a settled value.
  assert.equal(lane('It would be nice to know why the build is slow'), 'answer');
  assert.equal(lane('Rather than grep, can you explain how who-calls works?'), 'answer');
  assert.equal(lane('Thanks, that works. Could you add the same check to src/b.ts?'), 'direct');
  assert.equal(lane('I want to bump the version in package.json to 2.0.0'), 'direct');
});

test('questions that look like requests stay answers unless they also ask for the change (TKT-030)', () => {
  const lane = prompt => triageRequest(prompt, [], { autoApproveConcrete: true, autoApproveAll: true, gateOff: true }).lane;
  for (const question of [
    'Is there a way to make gw sync follow symlinked folders?',
    'Question about gw verify: does it read the affected test command from the config?',
    'Clarification on the Stop hook timeout in the docs',
    'gw status prints a stale brief. Why is the brief not refreshed by gw sync?',
    'Moving GraphWard to a monorepo. Is there any sample setup for workspaces? Suggestions are welcome.',
  ]) assert.equal(lane(question), 'answer', question);
  // An explicit ask still wins: the question is how the request is framed.
  assert.notEqual(lane('Is there a way to make gw sync follow symlinked folders? If not, please add one.'), 'answer');
  // A strong defect blocks the question reading, so it is weighed as a defect report.
  const crash = requestSignals('gw sync stopped. Why is it throwing a TypeError on an empty repository?');
  assert.equal(crash.asksHowOrWhy, false);
  assert.equal(crash.defect, 'strong');
});

test('issue titles that state the change reach the spec lane; chat reads and questions do not (TKT-032)', () => {
  const lane = prompt => triageRequest(prompt, [], { autoApproveConcrete: true, autoApproveAll: true, gateOff: true }).lane;
  for (const request of [
    // Spec benchmark s12 (jrnl#1694): a title plus "it would help…".
    'Display location of config file and documentation after initial setup. When I first ran `graphward setup` it created a configuration file, but nothing told me where it was. It would help new users if setup said where the configuration was created.',
    'Scrub home directory paths from gw context output',
    'The stale-graph warning should name the files that changed',
    'A `--since` option to limit gw verify to recent commits',
  ]) assert.equal(lane(request), 'spec', request);
  for (const read of [
    'What should the default budget be?',
    'Show me who calls loadGwConfig',
    'Include the test files in your answer',
    'Detect which tests cover src/cli/app.ts',
    'It would help to know which file defines triageRequest',
  ]) assert.equal(lane(read), 'answer', read);
});

test('proposals in the body and output changes described against today reach the spec lane; reads do not (TKT-036)', () => {
  const lane = prompt => triageRequest(prompt, [], { autoApproveConcrete: true, autoApproveAll: true, gateOff: true }).lane;
  for (const request of [
    // An output verb in the title, then what the program prints today.
    'Show the elapsed time in `gw verify`. Currently it prints only PASS or FAIL, so I cannot tell which run was slow.',
    'Print a summary line at the end of gw sync\n\nRight now the command just exits silently when nothing changed.',
    'List skipped files in the freshness report. By default the report leaves them out entirely.',
    // Proposals and needs stated in the body.
    'Claims export\n\nThe export writes every claim. I suggest adding a filter by status.',
    'Stale graph warnings take a lot of room in the prompt note. Need some option to hide them.',
    'Context pack for monorepos\n\nShould we support one pack per workspace package?',
    'Supporting --json when --quiet is set',
    'Audit export to CSV would be a very useful addition for reviews.',
  ]) assert.equal(lane(request), 'spec', request);
  for (const read of [
    'Show me what gw verify prints currently',
    'List the files that currently import loadGwConfig',
    'Report the number of TODOs in src/hooks',
    'Should we support Windows paths here, or is that already handled? What do you think?',
  ]) assert.equal(lane(read), 'answer', read);
  // Advice to file elsewhere is no feature to specify.
  assert.notEqual(lane('I would suggest filing a bug with the upstream project instead'), 'spec');
});

test('a request that forbids changes is a question, whatever verbs it uses', () => {
  for (const prompt of [
    'I want to change the signature of computeFreshness (in src/freshness/index.ts). Before I do, tell me exactly which files would be affected. Do not modify any files.',
    "Rename readRecords to readVerificationRecords? Don't change anything yet, just list the callers.",
    'Before we change the retry policy, list every caller of withRetry in src/.',
  ]) assert.equal(triageRequest(prompt).lane, 'answer', prompt);
  // Saying what must not change is not forbidding the change itself.
  assert.notEqual(triageRequest('Add a --json flag to gw status. Do not change the existing text output.').lane, 'answer');
});

test('"When X happens, …. <Do Y> instead." is a change; a message without its text gets a spec session', () => {
  const lane = prompt => triageRequest(prompt, [], { gateOff: true, autoApproveAll: true }).lane;
  for (const spec of [
    'When the lockfile is missing, `shop install` prints a stack trace. Print one clear line instead.',
    'Where the token has expired we dump the whole response. Show a short friendly message instead.',
    '`shop sync` answers a refused connection with raw Go errors. It should just print a helpful one-line error.',
  ]) assert.equal(lane(spec), 'spec', spec);
  // The text is given: nothing to ask.
  assert.equal(lane('When the lockfile is missing, `shop install` crashes. Print "Error: no lockfile, run shop init" instead.'), 'direct');
  for (const question of [
    'When does the daemon exit? Use the graph to find out.',
    'When is the graph rebuilt. Keep it short.',
    'When I run the tests they take ten minutes. Report the slowest ones.',
    'When I run `gw map` it is slow. Show me where the time goes.',
  ]) assert.equal(lane(question), 'answer', question);
  // Wording about messages in an ordinary fix does not make it a feature.
  for (const fix of ['Fix the typo in the error message in src/cli/app.ts.', 'The build fails with a stack trace when the token is missing.']) assert.equal(lane(fix), 'direct', fix);
});

test('an explicit new option is a feature, whatever failures the request describes', () => {
  const lane = prompt => triageRequest(prompt, [], { gateOff: true, autoApproveAll: true });
  const added = lane("`shop check` reports broken configs and failing rules alike, so CI can't tell them apart. Add a `--strict` flag that separates them.");
  assert.equal(added.kind, 'feature');
  assert.equal(added.lane, 'spec');
  assert.equal(lane('Fix the crash when the `--strict` flag is passed twice.').kind, 'fix');
  assert.equal(lane('`shop check --strict` crashes with a TypeError on an empty file.').kind, 'fix');
});

test('a ticket that gives named code a wide new ability without its rules gets a spec session', () => {
  const free = { gateOff: true, autoApproveAll: true, autoApproveConcrete: true };
  const route = prompt => { const { lane, kind } = triageRequest(prompt, [], free); return `${lane} ${kind ?? ''}`.trim(); };
  // The reason comes first and the change after it; words like "error" and "can't be read" do not make it a fix.
  assert.equal(route("Partners send us files. Let importOrders take mappings: [{ from, to, transform }] and a dry run."), 'spec feature');
  assert.equal(route("Our logs are noisy. Make createLogger in src/log.ts support levels, sampling, redaction and rotation. When a level can't be read, the error needs its name."), 'spec feature');
  assert.equal(route('Uploads are slow for big shops. Extend `createPool` with priorities.'), 'spec feature');
  // The wording does not matter, only how much is named and how few rules come with it; defaults in a
  // signature are not rules, and neither "instead of" nor a field called `exceptions` makes it a defect.
  assert.equal(route('Our jobs need priorities and retries. Extend src/jobs/pool.js: createPool({ clock, size = 1, attempts = 3, delayMs = 100 }) with add({ id, key, run }) and drain().'), 'spec feature');
  assert.equal(route('bestRoute in src/routes.js should find the cheapest route instead of the shortest. Stops: depot { id }, customer { id, window }, break { minutes }.'), 'spec feature');
  assert.equal(route('createBooking must handle recurring bookings { every, interval, until, exceptions } and shared rooms.'), 'spec feature');
  assert.equal(route('notifyUser only sends email. It has to support SMS, push and Slack, with preferences per user and quiet hours.'), 'spec feature');
  // A list on the side, or one that says what goes wrong, is no reason to ask.
  assert.equal(requestSignals('You should be aware that a fake site copies us. I would complain to Google, the registrar, the host and the browser vendors.').namedChange, undefined);
  assert.equal(route("Pasting styles onto text resets its size, font, alignment and line height. Only the colour should change.").startsWith('spec'), false);
  // Rules written out: nothing to ask.
  assert.equal(route('Extend createPool in src/pool.js as follows.\n- A higher number is a higher priority.\n- Equal priorities keep their order.\n- A failed job is tried three times.\n- Closing rejects what is queued.'), 'direct feature');
  // One new input is a small change, not a feature to specify.
  assert.equal(route('Let parseDate take an optional locale.'), 'direct feature');
  assert.equal(route('Make `parseDate` accept lower-case month names.'), 'direct feature');
  // Defects and questions stay what they are.
  assert.equal(route('Make loadConfig return null instead of throwing when the file is missing.'), 'direct fix');
  assert.equal(route('Let importOrders take mappings: [{ from, to }] again, it crashes since 2.1.'), 'direct fix');
  assert.equal(route('Does compileFilter support IN, LIKE and BETWEEN?'), 'answer');
});

test('a small request that states its result is built without questions; a new message is not', () => {
  const free = { gateOff: true, autoApproveAll: true, autoApproveConcrete: true };
  const route = prompt => triageRequest(prompt, [], free).lane;
  assert.equal(route('getProfile should return { id, name, email } instead of only the id.'), 'direct');
  assert.equal(route('Add `--quiet` to the build command; it hides everything except errors.'), 'direct');
  assert.equal(route('Add a `--number-nonblank` option to `show`. Expected behavior: - Lines with spaces count. - Empty lines get no number. - It wins over `-n`.'), 'direct');
  // The text of a warning, a whole command and an open wish still need the user.
  assert.equal(route('`gw context` should warn when it does not use the --budget I gave. It quietly uses 2000 instead.'), 'spec');
  assert.equal(route("Add a `gw config check` command that tells me what's wrong with my settings."), 'spec');
  assert.equal(route('We need a way to export claims.'), 'spec');
});

test('a ticket that opens with a complaint and asks for new inputs is new work; a bug report that names inputs is not', () => {
  const free = { gateOff: true, autoApproveAll: true, autoApproveConcrete: true };
  const route = prompt => { const triage = triageRequest(prompt, [], free); return `${triage.lane} ${triage.kind}`; };
  assert.equal(route('our jobs just die on the first hiccup so the queue needs retries. in src/queue.js let a job take `retries` and `backoffMs`.'), 'spec feature');
  assert.equal(route('The dashboard hangs while big reports load, so buildReport needs `onProgress`, `signal` and `chunkSize`.'), 'spec feature');
  // The same names in a sentence about today's behaviour.
  assert.equal(route('importRows accepts `delimiter` and `quote` but silently uses a comma anyway. It should use what it is given.'), 'direct fix');
  assert.equal(route("saveNote doesn't accept `tags` and `author` any more since the last update, it fails with an error."), 'direct fix');
  // One new input with its value is small enough to build.
  assert.equal(route('Let `retry` take `max`, default 3.'), 'direct feature');
});
