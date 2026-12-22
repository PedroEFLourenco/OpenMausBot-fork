const list = (paths, limit = 40) => {
  const shown = paths.slice(0, limit);
  const more = paths.length > limit ? `\n… and ${paths.length - limit} more.` : "";
  return `${shown.map((file) => `- ${file}`).join("\n")}${more}`;
};

export function conflictFixBrief(files, { pass, started }) {
  if (pass === 1) {
    return [
      "A `git merge upstream/main` stopped with conflicts in these files:",
      list(files),
      "Resolve every conflict: keep upstream's new behaviour and every fork feature together. Where upstream changed a",
      "file the fork deleted, keep it deleted unless the fork's code now needs it; then remove the analytics or Cloud parts.",
      "Work through the whole list. Run `pnpm typecheck` when you can. Leave no `<<<<<<<` markers.",
      "Stage nothing; the updater commits when every conflict is gone.",
    ].join("\n");
  }
  return [
    `After pass ${pass - 1} of conflict fixing, ${files.length} of the original ${started} files still have conflict`,
    "markers or are unmerged. Finish them now:",
    list(files),
    "Do not stop until every file above is clean. Stage nothing; the updater commits when all are resolved.",
  ].join("\n");
}

export function conflictReviewBrief({ certifyRound, started, reviewFile }) {
  return [
    `Review pass ${certifyRound}: the fixer reported no conflict markers or unmerged paths left.`,
    `The merge started with ${started} conflicted files. Read docs/fork/INVARIANTS.md and verify every fork feature is still`,
    "present and works with upstream's new behaviour. If a fork feature was dropped or broken, restore it now.",
    `If everything is correct, write exactly ok to ${reviewFile} in the repo root (one line, nothing else).`,
    "Do not stage or commit. The updater continues only after that file contains ok and git still shows no conflict markers.",
  ].join("\n");
}

export function cleanReviewBrief({ certifyRound, reviewFile }) {
  return [
    `Review pass ${certifyRound}: the official source merged with no conflicts.`,
    "Read docs/fork/INVARIANTS.md and verify every fork feature is still present and works with upstream's new behaviour.",
    "If a fork feature was dropped or broken, restore it now.",
    `If everything is correct, write exactly ok to ${reviewFile} in the repo root (one line, nothing else).`,
    "Do not stage or commit. The updater continues only after that file contains ok and git still shows no conflict markers.",
  ].join("\n");
}

export function restoreForkFeaturesBrief() {
  return [
    "The merge review did not certify that every fork feature is still present.",
    "Read docs/fork/INVARIANTS.md. Restore every fork feature that is missing or broken, and keep upstream's new behaviour.",
    "Leave no conflict markers. Stage nothing; the updater continues after the next review.",
  ].join("\n");
}
