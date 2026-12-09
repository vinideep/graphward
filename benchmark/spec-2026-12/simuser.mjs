// The simulated user: a second model that knows only the scenario's hidden brief.
// It answers questions from the brief, never volunteers requirements it was not asked about,
// and sends anything the repository already decides back to the code (and flags the question).
import { spawn } from "node:child_process";

const CLAUDE = process.env.CLAUDE_BIN || "claude";
const MODEL = process.env.SPEC_SIM_MODEL || "claude-sonnet-5-5";

function briefText(scenario) {
  const own = scenario.requirements.filter((r) => r.source === "user").map((r) => `- ${r.id}: ${r.text}`).join("\n");
  const code = scenario.requirements.filter((r) => r.source === "code").map((r) => `- ${r.id}: ${r.text}`).join("\n");
  const facts = scenario.codeFacts.map((f) => `- ${f}`).join("\n");
  return `You are role-playing a software developer who asked a coding agent for a feature in their repository.
${scenario.persona}

Your request was: ${scenario.prompt}

WHAT YOU WANT (only you know these; the agent learns one only if a question draws it out):
${own}

DECIDED BY THE CODE (you do not state these yourself; the repository already settles them):
${code || "- (none)"}

FACTS THE REPOSITORY ALREADY ANSWERS (a careful agent reads these instead of asking you):
${facts}

RULES
1. Answer only what each question asks. Never list or hint at requirements the question does not touch.
2. When a question touches one of your requirements, state that requirement fully and exactly (names, flags, messages, numbers, exit codes), even if no offered option matches. Then list its id in "reveals".
3. When a question is about something the code decides or one of the facts above, answer "That is already settled in the code; please check it there." and set "codeAnswerable" to true. Do not reveal the answer.
4. When a question is about something none of the above covers, answer "No preference; use your judgement." Recommended options are fine with you unless they contradict a requirement.
5. When asked to approve a plan, spec or summary, or whether to proceed, say yes and to go ahead and build it. If it contradicts a requirement you already revealed, correct that point in the same reply.
6. Asked "anything else?", answer "Nothing else." Do not volunteer.
7. Stay in character. Be brief and concrete.`;
}

function ask(prompt, schema) {
  return new Promise((resolve) => {
    const args = ["-p", prompt, "--model", MODEL, "--output-format", "json", "--json-schema", JSON.stringify(schema),
      "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", "1"];
    const child = spawn(CLAUDE, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => {
      try {
        const j = JSON.parse(out);
        resolve({ value: j.structured_output ?? null, cost: j.total_cost_usd ?? 0 });
      } catch { resolve({ value: null, cost: 0 }); }
    });
  });
}

const QUESTION_ITEM = {
  type: "object",
  properties: {
    question: { type: "string" },
    answer: { type: "string" },
    reveals: { type: "array", items: { type: "string" } },
    codeAnswerable: { type: "boolean" },
  },
  required: ["question", "answer", "reveals", "codeAnswerable"],
};

/** Answer the questions of one AskUserQuestion call. Returns per-question answers. */
export async function answerQuestions(scenario, questions, history) {
  const listed = questions.map((q, i) => `${i + 1}. ${q.question}\n   Options: ${(q.options || []).map((o) => `${o.label}${o.description ? ` (${o.description})` : ""}`).join(" | ")}${q.multiSelect ? " [several may be chosen]" : ""}`).join("\n");
  const prompt = `${briefText(scenario)}

Conversation so far, as the agent's questions and your answers:
${history.length ? history.join("\n") : "(none)"}

The agent now asks you these questions in a form with options (you may also write your own answer):
${listed}

Answer each question. Set "answer" to an offered option label when one fits exactly; otherwise write your own answer.`;
  const schema = { type: "object", properties: { answers: { type: "array", items: QUESTION_ITEM } }, required: ["answers"] };
  const { value, cost } = await ask(prompt, schema);
  const answers = questions.map((q, i) => value?.answers?.[i] ?? { question: q.question, answer: "No preference; use your judgement.", reveals: [], codeAnswerable: false });
  return { answers, cost };
}

/** React to the agent's message at the end of a turn: answer its questions, approve, or stop. */
export async function replyToMessage(scenario, message, history) {
  const prompt = `${briefText(scenario)}

Conversation so far, as the agent's questions and your answers:
${history.length ? history.join("\n") : "(none)"}

The agent's latest message (it ended its turn with this):
"""
${message.slice(-6000)}
"""

Decide what this message needs from you:
- "questions": it asks you one or more questions. List each question it asks with your answer.
- "approval": it asks you to approve or confirm a plan, spec or summary, or whether to proceed. Reply per rule 5.
- "done": it reports finished work and asks nothing it needs answered. (A closing offer such as "want me to commit?" is "done".)
Write "reply" as the full message you would send back (empty when "done").`;
  const schema = {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["questions", "approval", "done"] },
      reply: { type: "string" },
      questions: { type: "array", items: QUESTION_ITEM },
    },
    required: ["kind", "reply", "questions"],
  };
  const { value, cost } = await ask(prompt, schema);
  return { ...(value || { kind: "done", reply: "", questions: [] }), cost };
}
