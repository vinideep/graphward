/**
 * How to ask when the host gives the agent no question tool (a headless run, most hosts other than
 * Claude Code). In benchmark round 17 the instructions named only AskUserQuestion; Haiku noted that
 * "AskUserQuestion isn't available in this session", took its own recommended options and edited.
 */
export const ASK_IN_CHAT = "No AskUserQuestion tool? Write the questions with their options in your reply and end your turn without editing; the user answers in the next message. A missing tool is not permission to choose for them.";
