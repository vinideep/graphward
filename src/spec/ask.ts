/**
 * How to ask when the host gives the agent no question tool (a headless run, most hosts other than
 * Claude Code). In benchmark round 17 the instructions named only AskUserQuestion; Haiku noted that
 * "AskUserQuestion isn't available in this session", took its own recommended options and edited.
 */
export const ASK_IN_CHAT = "No AskUserQuestion tool? Write the questions with their options in your reply and end your turn without editing; the user answers in the next message. A missing tool is not permission to choose for them.";

/**
 * What to ask first. In the 2026-12 hard-ticket benchmark GraphWard's questions followed its categories
 * (compatibility, bad input, "add tests?") and drew out half of the rules that decided the result; Haiku
 * merely told to ask went through the request itself ("when does a change take effect?") and got 82%.
 */
export const RULE_QUESTIONS = "Ask about the rules first: most of what is built wrong is a rule the request never stated. For each input, option and behaviour it names, go through: the edges (first, last, zero, empty, over the limit); two at once, or a tie; the opposite direction (more and less, add and remove); a value that is missing, unknown or of another kind; the order of things and when each takes effect; how amounts are split or rounded; data and calls that exist today. Every rule you would otherwise guess is a decision to put to the user, also when you have a good default (make it the recommended option). One question per topic, covering all its cases (all invalid input is one topic). Decide yourself, and list in the summary: whatever the request, a standard it names (SQL, cron, HTTP) or the code already settles; that existing behaviour stays; limits nobody mentioned; tests, docs and libraries. A wide request usually needs five to nine questions, a small one one or two.";

/** Before the summary: the last chance to notice a rule that would be guessed while coding. */
export const RULES_LEFT = "First go through the code you are about to write: if you would still have to guess a rule (an edge, a tie, an order, a missing value, a rounding), add it as a question and ask it before the summary.";
