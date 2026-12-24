/**
 * Messages a host puts into the conversation as if the user had sent them: a finished background
 * task, a scheduled run, the output of a `!` command, a watched pull request. Nobody typed them, so
 * they get no context note or instructions, and they are never recorded as the user's own words.
 */
const MACHINE_MESSAGE = /^(?:\[SYSTEM NOTIFICATION\b|<(?:task-notification|scheduled-task|bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr|local-command-caveat|ci-monitor-event|side-sessions-event|teammate-message|cross-session-message)\b)/;
/** Host context placed before the message itself. */
const LEADING_REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/;

/** The part of a prompt the user typed; undefined when the host wrote all of it. */
export function typedPrompt(prompt: string): string | undefined {
  const text = prompt.replace(LEADING_REMINDERS, "");
  if (text !== prompt && !text.trim()) return undefined;
  return MACHINE_MESSAGE.test(text.trimStart()) ? undefined : text;
}
