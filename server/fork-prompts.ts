// The fork's own instructions: delegated work stays small, hand-offs stay inside their brief, and the Chief agrees a brief
// with the person before it hands anything on.

export const WORK_ECONOMICALLY = "For a small change to an existing file or deliverable, edit it in place and check only what the change touches; do not rebuild, re-render or re-verify the whole deliverable unless the change affects it. To learn what a long document you will not edit says, use ask_document instead of opening the whole file.";

/** Added to a one-way notice's envelope: the notice itself ends with the bot that reads it. */
export const NOTICE_ENDS_HERE = " Do not forward this notice to other bots; hand on only new work it needs.";

/** Refused when a bot handling a one-way notice sends the same notice on to other bots. */
export const NOTICE_STAYS = "This repeats the one-way notice you received: a notice ends with you, so it cannot be passed on. Hand on only new work it needs. To answer the bot that sent it, send that bot one notice with reply \"none\".";

export const CHIEF_CONFIRMS_FIRST = "Before you hand anything to a teammate or tell the team anything, agree the brief with the person here, in this conversation: say in two to four lines what you will send and to whom, and list anything missing, unclear or that you assumed (a path, a version, a repository, a rule they did not state). Then end your turn and wait. Send only after they confirm, and send what they agreed. Skip this only for a brief they already confirmed, or when they told you to go ahead without checking. A rule or preference for every bot goes to memory once, never to each bot.";
