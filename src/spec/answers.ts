import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * What the user actually said, recorded by the Claude Code hooks, so a spec session cannot be
 * settled by the agent answering its own questions.
 *
 * In the 2026-12 spec benchmark an agent with no way to ask "picked the recommended option on
 * each" and recorded the session as settled. The hooks see every AskUserQuestion response
 * (PostToolUse) and every prompt the user sends (UserPromptSubmit). spec_session's "answer" action
 * accepts an answer only when it matches one of these. The agent cannot write to this log through
 * GraphWard; it lives under .graphward/.hooks-state/, which is gitignored.
 */

export const ANSWER_LOG = ".graphward/.hooks-state/user-answers.jsonl";
const MAX_PROMPT_CHARS = 8000;

export type UserWords =
  | { kind: "ask"; at: string; session?: string; question: string; answer: string }
  | { kind: "prompt"; at: string; session?: string; text: string };

async function append(root: string, entry: UserWords): Promise<void> {
  const file = path.join(root, ANSWER_LOG);
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(entry)}\n`, "utf8");
}

/** PostToolUse for AskUserQuestion: one entry per answered question. */
export async function recordAskResponse(root: string, session: string | undefined, questions: unknown, response: unknown, input?: unknown): Promise<number> {
  const answers = pickAnswers(response) ?? pickAnswers(input);
  if (!answers || !Array.isArray(questions)) return 0;
  let recorded = 0;
  const at = new Date().toISOString();
  for (const item of questions) {
    const question = (item as { question?: unknown })?.question;
    if (typeof question !== "string") continue;
    const answer = answers[question];
    if (typeof answer !== "string" || !answer.trim()) continue;
    await append(root, { kind: "ask", at, session, question, answer });
    recorded += 1;
  }
  return recorded;
}

function pickAnswers(value: unknown): Record<string, unknown> | undefined {
  const answers = (value as { answers?: unknown } | undefined)?.answers;
  return answers && typeof answers === "object" && !Array.isArray(answers) ? answers as Record<string, unknown> : undefined;
}

/** UserPromptSubmit: the user's own message, which may answer questions asked in plain text. */
export async function recordUserPrompt(root: string, session: string | undefined, text: string): Promise<void> {
  if (!text.trim()) return;
  await append(root, { kind: "prompt", at: new Date().toISOString(), session, text: text.slice(0, MAX_PROMPT_CHARS) });
}

/** Undefined when the log does not exist (a host without these hooks); then answers cannot be checked. */
export async function readUserWords(root: string, since?: string): Promise<UserWords[] | undefined> {
  let raw: string;
  try { raw = await readFile(path.join(root, ANSWER_LOG), "utf8"); } catch { return undefined; }
  const entries: UserWords[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line) as UserWords); } catch { /* a torn line */ }
  }
  return since ? entries.filter(entry => entry.at >= since) : entries;
}

const norm = (text: string) => text.toLowerCase().replace(/\(recommended\)/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

export interface CheckedAnswer { answer: string; userSaid: string; via: "question" | "message" }

/**
 * Finds the user's words for one question. `quote` is what the agent says the user wrote in a chat
 * message; it must appear in a recorded prompt. Without a quote, the latest AskUserQuestion response
 * to this question counts. The returned answer keeps the agent's fuller wording only when it
 * contains what the user picked; otherwise the user's own words win.
 */
export function matchUserAnswer(words: UserWords[], question: string, given: string, quote?: string): CheckedAnswer | undefined {
  if (quote?.trim()) {
    const q = norm(quote);
    if (q.length >= 1 && words.some(entry => entry.kind === "prompt" && norm(entry.text).includes(q))) {
      return { answer: given.trim() || quote.trim(), userSaid: quote.trim(), via: "message" };
    }
    // The user's own words typed into a question form count too, whatever the agent called the question
    // there. A short pick ("Yes", an option label) does not: it says nothing without its question.
    const said = q.split(" ");
    if (said.length >= 6) {
      const entry = words.filter((item): item is Extract<UserWords, { kind: "ask" }> => item.kind === "ask").reverse()
        .find(item => { const spoken = new Set(norm(item.answer).split(" ")); return said.filter(word => spoken.has(word)).length / said.length >= 0.9; });
      if (entry) return { answer: given.trim() || entry.answer, userSaid: entry.answer, via: "question" };
    }
  }
  // The tool's own wording starts with the node's question; an agent that rephrased it still shares
  // most of its words.
  const key = norm(question);
  const tokens = new Set(key.split(" ").filter(word => word.length >= 3));
  const overlap = (text: string) => { if (norm(text).startsWith(key)) return 1; const other = new Set(norm(text).split(" ")); return tokens.size ? [...tokens].filter(word => other.has(word)).length / tokens.size : 0; };
  const asked = words.filter((entry): entry is Extract<UserWords, { kind: "ask" }> => entry.kind === "ask" && overlap(entry.question) >= 0.7);
  const latest = asked.at(-1);
  if (!latest) return undefined;
  const picked = latest.answer.replace(/\s*\(Recommended\)\s*/gi, " ").trim();
  return { answer: norm(given).includes(norm(picked)) ? given.trim() : picked, userSaid: latest.answer, via: "question" };
}
