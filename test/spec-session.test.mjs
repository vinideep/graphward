/**
 * Grounded question sessions: facts come from the code and are never asked, decisions are asked in
 * rounds of up to four with the recommendation first, and a session confirms only at full coverage.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startSession, addQuestions, resolveFromRepo, recordAnswers, skip, nextStep, confirmSession, loadSession, CATEGORIES } from '../dist/spec/session.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-spec-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'lib'), { recursive: true });
  await writeFile(path.join(root, 'lib/upload-security.ts'), 'export const MAX_UPLOADS_PER_HOUR = 5;\nexport const MAX_UPLOADS_PER_DAY = 20;\n');
  return root;
}
const decision = (category, question, options, extra = {}) => ({ category, kind: 'decision', question, options, recommended: 0, ...extra });

test('facts are resolved from the code with checked evidence and never asked', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add a CSV export endpoint for quote requests');
  await addQuestions(root, slug, [
    { id: 'limit-today', category: 'failure', kind: 'fact', question: 'What rate limit do uploads use today?' },
    decision('interfaces', 'Should the export be public?', ['Signed-in users only', 'Public']),
  ]);
  let step = nextStep(await loadSession(root, slug));
  assert.deepEqual(step.factsToResolve.map(fact => fact.id), ['limit-today']);
  assert.equal(step.ask.length, 0, 'decisions wait until the open facts are answered from the code');
  assert.match(step.instruction, /Never ask the user a fact/);

  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', []), /needs at least one evidence file/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: 'lib/missing.ts' }]), /not found/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: 'lib/upload-security.ts', line: 99 }]), /outside/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: '../etc/passwd' }]), /project-relative/);
  await resolveFromRepo(root, slug, 'limit-today', '5 per hour, 20 per day', [{ path: 'lib/upload-security.ts', line: 1 }]);
  step = nextStep(await loadSession(root, slug));
  assert.equal(step.factsToResolve.length, 0);
  assert.equal(step.ask.length, 1);
});

test('rounds hold at most four settled-prerequisite decisions, recommendation first', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add team billing');
  await addQuestions(root, slug, [
    decision('scope', 'Which plans get team billing?', ['All paid plans', 'Enterprise only']),
    decision('actors', 'Who may change the billing owner?', ['Owners only', 'Owners and admins'], { recommended: 1, why: 'Admins already manage seats.' }),
    decision('data', 'Keep invoices per team or per user?', ['Per team', 'Per user']),
    decision('interfaces', 'Expose billing in the public API?', ['No, internal only', 'Yes, versioned']),
    decision('failure', 'What happens when a card fails?', ['Grace period of 7 days', 'Suspend immediately']),
    decision('done', 'Proration on plan change?', ['Prorate daily', 'Next cycle'], { id: 'proration', dependsOn: ['q1'] }),
  ]);
  const step = nextStep(await loadSession(root, slug));
  assert.equal(step.ask.length, 4, 'four per round: the AskUserQuestion limit');
  assert.ok(!step.ask.some(question => question.id === 'proration'), 'waits for its prerequisite');
  const actors = step.ask.find(question => /billing owner/.test(question.question));
  assert.equal(actors.options[0].label, 'Owners and admins (Recommended)', 'the recommended option comes first');
  assert.match(actors.question, /Admins already manage seats/);
  assert.ok(step.ask.every(question => question.header.length <= 12 && question.options.length >= 2 && question.options.length <= 4));
  assert.equal(step.blocked, 2);
});

test('a session confirms only at full coverage; skipping needs a reason; decisions.md is written', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Rename the export command');
  await addQuestions(root, slug, [decision('scope', 'Keep the old name as an alias?', ['Yes, for one release', 'No'])]);
  await assert.rejects(confirmSession(root, slug), /Not ready to confirm/);
  await recordAnswers(root, slug, [{ id: 'q1', answer: 'Yes, for one release' }]);
  await assert.rejects(skip(root, slug, { category: 'data' }, 'not-applicable', ''), /needs a reason/);
  let step = nextStep(await loadSession(root, slug));
  assert.ok(step.coverage.uncovered.includes('data') && !step.readyToConfirm);
  assert.match(step.instruction, /Coverage is incomplete/);
  for (const category of Object.keys(CATEGORIES).filter(id => id !== 'scope')) await skip(root, slug, { category }, 'not-applicable', 'a rename has no such concern');
  step = nextStep(await loadSession(root, slug));
  assert.equal(step.readyToConfirm, true);
  // Exact wording is the requirement asking agents miss most: the final yes must quote new output lines.
  assert.match(step.instruction, /quote in that same question the exact text of each such line/);
  assert.match(step.summary, /Keep the old name as an alias\? → Yes, for one release \[you, unverified\]/, 'no hook log here, so the answer is marked unverified');
  const confirmed = await confirmSession(root, slug);
  assert.ok(confirmed.confirmedAt);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'Another?', ['A', 'B'])]), /confirmed/);
  const markdown = await readFile(path.join(root, 'docs/specs', slug, 'decisions.md'), 'utf8');
  assert.match(markdown, /Status: confirmed/);
  assert.match(markdown, /\| Scope and non-goals \| Keep the old name as an alias\? \| Yes, for one release \| user \|/);
});

test('bad input is rejected: options, unknown prerequisites, cycles and categories', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add audit logging');
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'One option only?', ['A'])]), /2–4 options/);
  await assert.rejects(addQuestions(root, slug, [decision('nonsense', 'Q?', ['A', 'B'])]), /Unknown category/);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'Q?', ['A', 'B'], { dependsOn: ['nope'] })]), /unknown question/);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'X?', ['A', 'B'], { id: 'x', dependsOn: ['y'] }), decision('scope', 'Y?', ['A', 'B'], { id: 'y', dependsOn: ['x'] })]), /cycle/);
});

test('the spec_session MCP tool runs a session end to end and attaches code evidence to decisions', async t => {
  const root = await project(t);
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const registry = await createConsolidatedRegistry(root);
  const call = args => registry.execute('spec_session', { root, ...args });
  const started = await call({ action: 'start', request: 'Add an upload limit for quote attachments' });
  assert.ok(started.categories && started.slug);
  const added = await call({ action: 'add', slug: started.slug, questions: [decision('failure', 'Reuse the upload limits per hour and per day?', ['Yes, same limits', 'Stricter limits'])] });
  assert.equal(added.ask.length, 1);
  assert.match(added.ask[0].question, /Found: lib\/upload-security\.ts:\d/, 'the question cites what the code does today');
  const answered = await call({ action: 'answer', slug: started.slug, answers: [{ id: 'q1', answer: 'Yes, same limits' }] });
  assert.equal(answered.round, 1);
  assert.equal(answered.path, `docs/specs/${started.slug}/decisions.md`);
  await assert.rejects(call({ action: 'next' }), /needs the session slug/);
});

test('answers must come from the user: AskUserQuestion responses or quoted messages, never the agent', async t => {
  const root = await project(t);
  const { recordAskResponse, recordUserPrompt } = await import('../dist/spec/answers.js');
  await recordUserPrompt(root, 's', 'Add a CSV export endpoint for quote requests'); // the log exists from the first prompt
  const { slug } = await startSession(root, 'Add a CSV export endpoint for quote requests');
  await addQuestions(root, slug, [decision('actors', 'Who may download the export?', ['Admins only', 'Any signed-in user'])]);
  const asked = nextStep(await loadSession(root, slug)).ask[0];
  // The agent picks the recommendation itself: rejected.
  await assert.rejects(recordAnswers(root, slug, [{ id: asked.id, answer: 'Admins only' }]), /No answer from the user found/);
  // The user picks an option through AskUserQuestion; the hook records it.
  await recordAskResponse(root, 's', [asked], { answers: { [asked.question]: 'Any signed-in user' } });
  let session = await recordAnswers(root, slug, [{ id: asked.id, answer: 'Admins only' }]);
  let node = session.nodes.find(item => item.id === asked.id);
  assert.equal(node.answer, 'Any signed-in user', "the user's pick wins over what the agent wrote");
  assert.equal(node.verified, true);
  // A plain-text answer is accepted only with a quote that appears in one of the user's messages.
  await addQuestions(root, slug, [decision('data', 'Which columns go in the CSV?', ['All fields', 'A fixed subset'])]);
  const columns = (await loadSession(root, slug)).nodes.at(-1).id;
  await assert.rejects(recordAnswers(root, slug, [{ id: columns, answer: 'All fields', quote: 'all fields please' }]), /No answer from the user/);
  await recordUserPrompt(root, 's', 'For the columns: all fields please, in table order.');
  session = await recordAnswers(root, slug, [{ id: columns, answer: 'All fields, in table order', quote: 'all fields please' }]);
  node = session.nodes.find(item => item.id === columns);
  assert.equal(node.userSaid, 'all fields please');
  // The final yes must also be the user's.
  await skip(root, slug, { categories: Object.keys(CATEGORIES).filter(c => !['actors', 'data'].includes(c)) }, 'not-applicable', 'small export');
  assert.equal(nextStep(await loadSession(root, slug)).readyToConfirm, true);
  await assert.rejects(confirmSession(root, slug), /has not approved the summary/);
  await new Promise(resolve => setTimeout(resolve, 5));
  await recordUserPrompt(root, 's', 'Yes, looks right.');
  assert.ok((await confirmSession(root, slug)).confirmedAt);
});

test('without a recorded log (a host without these hooks) answers are kept but marked unverified', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add a CSV export endpoint');
  await addQuestions(root, slug, [decision('actors', 'Who may download it?', ['Admins', 'Anyone'])]);
  const session = await recordAnswers(root, slug, [{ id: 'q1', answer: 'Admins' }]);
  assert.equal(session.nodes[0].verified, false);
  assert.match((await import('../dist/spec/session.js')).summarize(session), /unverified/);
});

test('hooks record the user words and remind the first edit once when the questions were skipped', async t => {
  const root = await project(t);
  const { runHook } = await import('../dist/hooks/index.js');
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/claims.ts'), 'export const claims = [];\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptTriage: 'auto', promptContext: 'off', taskGate: 'off' } }));
  const prompt = await runHook('user-prompt-submit', root, { session_id: 's9', prompt: 'Add a `gw claims remove` command so I can delete claims I added by mistake.', cwd: root }, 'claude-code');
  assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /do not edit files yet/);
  const { readUserWords } = await import('../dist/spec/answers.js');
  assert.equal((await readUserWords(root)).at(-1).kind, 'prompt');
  await runHook('post-tool-use', root, { session_id: 's9', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Remove by id?', options: [{ label: 'Yes' }] }] }, tool_response: { answers: { 'Remove by id?': 'Yes' } } }, 'claude-code');
  assert.deepEqual((await readUserWords(root)).at(-1), { ...(await readUserWords(root)).at(-1), kind: 'ask', question: 'Remove by id?', answer: 'Yes' });
  const edit = () => runHook('pre-tool-use', root, { session_id: 's9', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/claims.ts') } }, 'claude-code');
  const first = await edit();
  assert.match(first.stdout, /no spec_session has been started/);
  assert.doesNotMatch((await edit()).stdout ?? '', /no spec_session/, 'only once');
  // Editing through the shell (a python heredoc) with nothing asked is sent back once (TKT-036).
  await runHook('user-prompt-submit', root, { session_id: 's10', prompt: 'Add a `gw claims remove` command so I can delete claims I added by mistake.', cwd: root }, 'claude-code');
  const shell = await runHook('pre-tool-use', root, { session_id: 's10', tool_name: 'Bash', tool_input: { command: "python3 - <<'EOF'\np='src/claims.ts'\ns=open(p).read()\nopen(p,'w').write(s + '//')\nEOF" }, cwd: root }, 'claude-code');
  assert.equal(JSON.parse(shell.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(shell.stdout, /nothing has been asked yet/);
  // Spec benchmark round 6 (s7): the same edit followed by read-only commands got no reminder.
  await runHook('user-prompt-submit', root, { session_id: 's11', prompt: 'Add a `gw claims remove` command so I can delete claims I added by mistake.', cwd: root }, 'claude-code');
  const wrapped = await runHook('pre-tool-use', root, { session_id: 's11', tool_name: 'Bash', tool_input: { command: "python3 - <<'EOF'\np='src/claims.ts'\ns=open(p).read()\nopen(p,'w').write(s + '//')\nEOF\ncat package.json | grep build; ls src" }, cwd: root }, 'claude-code');
  assert.match(wrapped.stdout, /nothing has been asked yet/);
});

test('asking without a spec session is sent back once, and the spec note carries the contract questions', async t => {
  const root = await project(t);
  const { runHook } = await import('../dist/hooks/index.js');
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/claims.ts'), 'export const claims = [];\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'claims', bin: { claims: 'cli.js' } }));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptTriage: 'auto', promptContext: 'off', taskGate: 'off' } }));
  const prompt = await runHook('user-prompt-submit', root, { session_id: 'a1', prompt: 'Add a way to fix a typo in a claim I already added.', cwd: root }, 'claude-code');
  const note = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(note, /do not edit files yet/);
  assert.match(note, /What exactly does it print on success/);
  assert.match(note, /What happens on bad input/);
  // No live GraphWard MCP server with spec_session (a host still on an older server): asking goes through.
  assert.match(note, /no spec_session tool/);
  await runHook('user-prompt-submit', root, { session_id: 'a4', prompt: 'Add a way to archive a claim.', cwd: root }, 'claude-code');
  assert.doesNotMatch((await runHook('pre-tool-use', root, { session_id: 'a4', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Soft archive?', options: [{ label: 'Yes' }, { label: 'No' }] }] } }, 'claude-code')).stdout ?? '', /deny/);
  const { recordServerPresence } = await import('../dist/mcp/presence.js');
  await recordServerPresence(root, 'test');
  const ask = () => runHook('pre-tool-use', root, { session_id: 'a1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Edit by id?', options: [{ label: 'Yes, by id (Recommended)', description: 'Like the remove command' }, { label: 'No' }] }] } }, 'claude-code');
  const first = JSON.parse((await ask()).stdout).hookSpecificOutput;
  assert.equal(first.permissionDecision, 'deny');
  // The hook starts the session itself: the agent's question plus the contract ones, as one round.
  assert.match(first.permissionDecisionReason, /started spec session "([^"]+)"/);
  // The agent's labels and descriptions arrive as given; its "(Recommended)" stays on its option.
  assert.match(first.permissionDecisionReason, /Edit by id\? Options: Yes, by id \(Recommended\) \(Like the remove command\) \| No/);
  assert.match(first.permissionDecisionReason, /What exactly does it print on success/);
  const slug = first.permissionDecisionReason.match(/started spec session "([^"]+)"/)[1];
  const session = await loadSession(root, slug);
  assert.equal(session.request, 'Add a way to fix a typo in a claim I already added.');
  assert.ok(session.nodes.length >= 3);
  assert.doesNotMatch((await ask()).stdout ?? '', /spec_session/, 'only once');
  // A session now exists, so the first-edit reminder stays quiet.
  const edit = await runHook('pre-tool-use', root, { session_id: 'a1', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/claims.ts') } }, 'claude-code');
  assert.doesNotMatch(edit.stdout ?? '', /no spec_session has been started/);
  // With a session started after the prompt, asking goes straight through.
  await runHook('user-prompt-submit', root, { session_id: 'a2', prompt: 'Add a way to rename the author of a claim.', cwd: root }, 'claude-code');
  const renaming = await startSession(root, 'Add a way to rename the author of a claim.');
  // Linux stamps files with a clock a few milliseconds behind: the session's own time counts.
  const behind = new Date(Date.now() - 500);
  await utimes(path.join(root, 'docs/specs', renaming.slug, 'decisions.json'), behind, behind);
  assert.doesNotMatch((await runHook('pre-tool-use', root, { session_id: 'a2', tool_name: 'AskUserQuestion', tool_input: { questions: [] } }, 'claude-code')).stdout ?? '', /deny/);
  // A request outside the spec lane is never sent back.
  await runHook('user-prompt-submit', root, { session_id: 'a3', prompt: 'Fix the typo in src/claims.ts', cwd: root }, 'claude-code');
  assert.doesNotMatch((await runHook('pre-tool-use', root, { session_id: 'a3', tool_name: 'AskUserQuestion', tool_input: { questions: [] } }, 'claude-code')).stdout ?? '', /deny/);
});

test('a spec-lane request is sent back once before its first edit when nothing was asked; Stop is the backup', async t => {
  const root = await project(t);
  const { runHook } = await import('../dist/hooks/index.js');
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/claims.ts'), 'export const claims = [];\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptTriage: 'auto', promptContext: 'off', taskGate: 'off' } }));
  const { recordServerPresence } = await import('../dist/mcp/presence.js');
  await recordServerPresence(root, 'test');
  const FEATURE = 'Add a way to fix a typo in a claim I already added.';
  const submit = id => runHook('user-prompt-submit', root, { session_id: id, prompt: FEATURE, cwd: root }, 'claude-code');
  const edit = async id => (await runHook('pre-tool-use', root, { session_id: id, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/claims.ts') } }, 'claude-code')).stdout ?? '';
  const ask = (id, event = 'pre-tool-use') => runHook(event, root, { session_id: id, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'By id?', options: [{ label: 'Yes' }, { label: 'No' }] }] }, tool_response: { answers: { 'By id?': 'Yes' } } }, 'claude-code');
  const stop = async id => (await runHook('stop', root, { session_id: id, cwd: root }, 'claude-code')).stdout ?? '';
  const SENT_BACK = /nothing has been asked yet|built without asking the user anything/;

  // Nothing asked: the first edit is sent back with a ready round and the wording rule.
  await submit('b1');
  const first = JSON.parse(await edit('b1')).hookSpecificOutput;
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason, /nothing has been asked yet/);
  assert.match(first.permissionDecisionReason, /exact text of every new or changed output line/);
  assert.match(first.permissionDecisionReason, /started spec session "[^"]+"/);
  assert.doesNotMatch(await edit('b1'), /"deny"/, 'the next edit goes through');
  assert.doesNotMatch(await stop('b1'), SENT_BACK, 'and Stop does not send it back again');

  // Asked first (before or after the tool ran), or not a spec-lane request: no send-back.
  await submit('b2'); await ask('b2');
  assert.doesNotMatch(await edit('b2'), /"deny"/);
  await submit('b3'); await ask('b3', 'post-tool-use');
  assert.doesNotMatch(await edit('b3'), /"deny"/);
  await runHook('user-prompt-submit', root, { session_id: 'b4', prompt: 'Fix the typo in src/claims.ts', cwd: root }, 'claude-code');
  assert.doesNotMatch(await edit('b4'), /"deny"/);
  assert.doesNotMatch(await stop('b4'), SENT_BACK);
  // A new prompt is judged afresh.
  await runHook('user-prompt-submit', root, { session_id: 'b1', prompt: 'Add a way to merge two claims.', cwd: root }, 'claude-code');
  assert.match(await edit('b1'), /nothing has been asked yet/);

  // Backup: an edit the pre-edit check did not send back (recorded, not sent back) is sent back at Stop, once.
  // "A session since the prompt" compares millisecond times: keep this prompt after the sessions above.
  await new Promise(resolve => setTimeout(resolve, 25));
  await submit('b5');
  const statePath = path.join(root, '.graphward/.hooks-state/b5.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, JSON.stringify({ ...state, specTurn: { ...state.specTurn, edited: true } }));
  assert.match(await stop('b5'), /built without asking the user anything/);
  assert.doesNotMatch(await stop('b5'), SENT_BACK, 'once');
});

/** A project with triage on, a live spec_session server and one source file. */
async function chatProject(t) {
  const root = await project(t);
  const { runHook } = await import('../dist/hooks/index.js');
  const { recordServerPresence } = await import('../dist/mcp/presence.js');
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/freshness.ts'), 'export const freshness = [];\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptTriage: 'auto', promptContext: 'off', taskGate: 'off' } }));
  await recordServerPresence(root, 'test');
  const output = async (event, input) => {
    const stdout = (await runHook(event, root, { cwd: root, ...input }, 'claude-code')).stdout;
    return stdout ? JSON.parse(stdout) : {};
  };
  return {
    root,
    submit: async (id, prompt) => (await output('user-prompt-submit', { session_id: id, prompt })).hookSpecificOutput?.additionalContext ?? '',
    edit: async id => (await output('pre-tool-use', { session_id: id, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/freshness.ts') } })).hookSpecificOutput ?? {},
  };
}
const VAGUE = 'Make the freshness command better.';
const PART = decision('scope', 'Which part should change?', ['CLI text output', 'Report file']);
const pause = () => new Promise(resolve => setTimeout(resolve, 25)); // "since the prompt" compares millisecond times

test('an agent that opened a spec session but asked nobody is sent back once before its first edit', async t => {
  const { root, submit, edit } = await chatProject(t);
  // Every place that says how to ask also says what to do without the question tool.
  assert.match(await submit('c1', VAGUE), /underspecified[\s\S]*No AskUserQuestion tool\? Write the questions[\s\S]*end your turn without editing/);
  await pause();
  // Benchmark round 17: Haiku started a session under its own slug, got the round, then edited.
  await startSession(root, VAGUE, 'freshness-command');
  const { session } = await addQuestions(root, 'freshness-command', [PART]);
  assert.match(nextStep(session).instruction, /No AskUserQuestion tool\?/);
  const first = await edit('c1');
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason, /nothing has been asked yet/);
  assert.match(first.permissionDecisionReason, /Spec session "freshness-command" has these questions open[\s\S]*- Which part should change\?[\s\S]*Options: CLI text output/);
  assert.match(first.permissionDecisionReason, /A missing tool is not permission to choose for them/);
  assert.notEqual((await edit('c1')).permissionDecision, 'deny', 'no gate: the next edit goes through');
});

test('a spec session the user answered, or with nothing left to ask, does not send the edit back', async t => {
  const { root, submit, edit } = await chatProject(t);
  await submit('d1', VAGUE);
  await pause();
  await startSession(root, VAGUE, 'answered');
  await addQuestions(root, 'answered', [PART, decision('done', 'What counts as done?', ['Reasons shown', 'Faster'])]);
  await submit('other', 'CLI text output please, for the freshness work');
  await recordAnswers(root, 'answered', [{ id: 'q1', answer: 'CLI text output', quote: 'CLI text output please' }]);
  assert.notEqual((await edit('d1')).permissionDecision, 'deny', 'the user answered one question; the rest is the agent\'s call');

  await submit('d2', VAGUE);
  await pause();
  await startSession(root, VAGUE, 'settled');
  await skip(root, 'settled', { categories: Object.keys((await loadSession(root, 'settled')).categories) }, 'not-applicable', 'The repository settles it');
  assert.notEqual((await edit('d2')).permissionDecision, 'deny', 'nothing was open for the user');
});

test('a chat reply to open spec questions is taken as the answer, not triaged as a new vague request', async t => {
  const { root, submit, edit } = await chatProject(t);
  const open = async (id, slug) => {
    await submit(id, VAGUE);
    await pause();
    await startSession(root, VAGUE, slug);
    await addQuestions(root, slug, [PART]);
  };
  const WAITING = /is waiting for the user's answers/;
  const replies = ['1a 2b 3a', 'go with your recommendations', 'Better output', 'Add it to the CLI text output, and print why each document is stale'];
  for (const [index, reply] of replies.entries()) {
    await open(`e${index}`, `chat-${index}`);
    const note = await submit(`e${index}`, reply);
    assert.match(note, WAITING, reply);
    assert.match(note, new RegExp(`"chat-${index}"`), reply);
    assert.doesNotMatch(note, /underspecified|do not edit files yet/, reply);
    assert.notEqual((await edit(`e${index}`)).permissionDecision, 'deny', `${reply}: the user has replied`);
  }
  // A second round of questions gets its reply recognised too.
  await open('e8', 'chat-8');
  await submit('e8', 'go with your recommendations');
  assert.match(await submit('e8', '2b'), WAITING);
  // Resuming the session (claude --resume) keeps the questions waiting; a fresh start does not.
  const { runHook } = await import('../dist/hooks/index.js');
  const start = (id, source) => runHook('session-start', root, { session_id: id, source, cwd: root }, 'claude-code');
  await open('e13', 'chat-13');
  await start('e13', 'resume');
  assert.match(await submit('e13', 'go with your recommendations'), WAITING);
  await open('e14', 'chat-14');
  await start('e14', 'startup');
  assert.doesNotMatch(await submit('e14', 'go with your recommendations'), WAITING);
  // Asked in chat without a session: the unedited vague turn was still left open for the user.
  await submit('e15', VAGUE);
  await pause();
  const bare = await submit('e15', 'go with your recommendations');
  assert.match(bare, /previous request \("Make the freshness command better\."\) was left open for the user's answers/);
  assert.doesNotMatch(bare, /underspecified/);
  assert.notEqual((await edit('e15')).permissionDecision, 'deny', 'the user has replied');
  // A message that names its own change is a new request, judged on its own.
  await open('e9', 'chat-9');
  assert.doesNotMatch(await submit('e9', 'Fix the typo in src/freshness.ts'), WAITING);
  await open('e10', 'chat-10');
  const fresh = await submit('e10', 'Add a `gw claims remove` command so I can delete claims I added by mistake.');
  assert.doesNotMatch(fresh, WAITING);
  assert.match(fresh, /do not edit files yet/);
  // A question the user asks back still gets its code context; a plain answer needs none.
  await open('e12', 'chat-12');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptTriage: 'auto', promptContext: 'auto', taskGate: 'off' } }));
  const question = await submit('e12', 'Where is freshness defined, and which files import it?');
  assert.match(question, WAITING);
  assert.match(question, /src\/freshness\.ts/);
  const answer = await submit('e12', 'Go with the freshness recommendations you listed');
  assert.match(answer, WAITING);
  assert.doesNotMatch(answer, /src\/freshness\.ts/);
  // So is another vague instruction, with or without a session open.
  await open('e16', 'chat-16');
  const vague = await submit('e16', 'Make the verification report nicer');
  assert.doesNotMatch(vague, WAITING);
  assert.doesNotMatch(vague, /underspecified/, 'in the middle of a conversation the agent knows what it is about');
  // Without open questions, a vague message is still a vague request.
  assert.match(await submit('e11', 'Make the output better for users'), /underspecified/);
});

test('answers that match are kept when another one does not; the user\'s own typed words count under a reworded question', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const nodePath = await import('node:path');
  const spec = await import('../dist/spec/session.js');
  const said = await import('../dist/spec/answers.js');
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'gw-answers-'));
  try {
    const { slug } = await spec.startSession(dir, 'Let importOrders take mappings and a dry run');
    await spec.addQuestions(dir, slug, [
      { id: 'd-dry', category: 'behaviour', kind: 'decision', question: 'What does a dry run print?', options: ['Counts only', 'Every row'], recommended: 0 },
      { id: 'd-unknown', category: 'failure', kind: 'decision', question: 'What happens with a column no mapping names?', options: ['Ignore it', 'Fail'], recommended: 0 },
      { id: 'd-twice', category: 'behaviour', kind: 'decision', question: 'Which mapping wins when two write the same field?', options: ['The last', 'The first'], recommended: 0 },
    ]);
    const questions = [{ question: 'What does a dry run print?' }, { question: 'Unmapped input: drop or raise?' }];
    await said.recordAskResponse(dir, 's', questions, { answers: { 'What does a dry run print?': 'Counts only', 'Unmapped input: drop or raise?': 'Keep the column and put it into the notes of the order.' } });
    await assert.rejects(spec.recordAnswers(dir, slug, [
      { id: 'd-dry', answer: 'Counts only' },
      { id: 'd-unknown', answer: 'Kept in the notes', quote: 'Keep the column and put it into the notes of the order' },
      { id: 'd-twice', answer: 'The last', quote: 'The last' },
    ]), /Recorded: d-dry, d-unknown \(do not ask these again\)\. No answer from the user found for d-twice\./);
    const status = Object.fromEntries((await spec.loadSession(dir, slug)).nodes.map(node => [node.id, node.status]));
    assert.deepEqual(status, { 'd-dry': 'answered', 'd-unknown': 'answered', 'd-twice': 'open' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
