You write programming tasks for a study of how coding agents deal with the short tickets people really write. The project is in ./project (read it first, docs/RULES.md included). Do not change it.

Write TWO new tasks. Area for your tasks: {{AREA}}.

Each task is a feature this project does not have yet. It must be hard: a strong programmer who only reads the ticket would get several things wrong, because the person who wrote it has rules in mind that the ticket does not mention. Someone who knows the rules can build it in under 250 changed lines, with no new dependency.

For each task create ./out/<id>/ (id: a short snake_case name) with:

- ticket.md: what the busy person types, 2 to 5 sentences in their own voice. The two tickets must sound like two different people. It gives every name the tests depend on (functions, their module, option and field names, error codes, new API route names) and does not state, hint at or announce the rules it leaves out. No headings and no bullet list.
- persona.txt: one sentence on who the person is.
- rules.json: a JSON array of 6 to 9 strings, the rules in the person's head. Each is one clear, self-contained statement that settles a real choice: a competent developer could reasonably have done it another way, and could think of asking about it. Do not include anything that the ticket, docs/RULES.md or the code already settles.
- facts.json: a JSON array of 1 to 3 strings, things the code or docs already answer.
- full.md: the same task with every rule written out, as a complete specification.
- hidden.test.js: 12 to 18 tests with node:test and node:assert, one top-level test(...) per behaviour with a one-line name in plain words. It is run from the project's test folder, so it imports from '../src/...' and may use './support.js'. Each rule is covered by at least one test, and each test checks one thing, so that one misunderstanding does not fail many tests. Never test anything that neither the ticket, the rules, docs/RULES.md nor the existing code settles; where the ticket leaves a harmless detail open (an error's message, extra fields, a default the rules do not give), accept every reasonable version.
- reference/src/...: a complete, correct solution, only the files that change or are new, at their paths in the project.
- mutants/<short_name>/src/...: four or more wrong solutions, each the reference with one rule done the other plausible way, again only the files that differ from the project.

Then prove it. For every task copy ./project to a temporary folder under ./tmp, add hidden.test.js to its test folder, and run `node --test test/hidden.test.js` with: the untouched project (must fail most tests), the reference (must pass all, and the project's own `node --test "test/*.test.js"` must pass too), and each mutant (must fail at least one test and pass most). Fix what does not hold. Tests must not depend on the time of day, the machine or the order they run in.

When both tasks hold, answer with one line per task: its id and how many tests it has.
