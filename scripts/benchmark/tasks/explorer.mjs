// Six read-only investigations. Every question has a short answer that was checked against the code.
import { PARCEL_FILES, RELAY_FILES } from "../fixtures/explore.mjs";

const SNAPSHOT = "explorer/start";
export function questions(intro, list) {
  return [intro, "", ...list.map((q, i) => `Q${i + 1}. ${q}`), "",
    "In your final message answer every question on its own line, starting with A1:, A2: and so on. Keep each answer",
    "short but complete, and name the file (and line) it comes from. If you are not sure of an answer, say so there."].join("\n");
}
const CODE = "Answer these questions about the code in this repository. Say what the code does; the documentation may be out of date.";

/** `all`: every pattern must appear in the answer. `wrong`: a pattern that shows a wrong answer. */
const q = (text, all, o = {}) => ({ text, all, required: o.required !== false, wrong: o.wrong ?? [] });
const task = (id, source, base, list) => ({
  id, role: "explorer", source, ...base, prompt: questions(CODE, list.map((x) => x.text)),
  key: list.map((x, i) => ({ id: `A${i + 1}`, all: x.all, wrong: x.wrong, required: x.required })),
});

export const EXPLORER_TASKS = [
  task("explore-parcel", "made", { files: PARCEL_FILES }, [
    q("With default settings, how long can one carrier attempt take before it times out, for the carrier swift and for the carrier heron?",
      [/\b8(?:[,_.]?000)?\s*(?:ms|s\b|sec|milli)|\b8[,_]?000/i, /\b12(?:[,_.]?000)?\s*(?:ms|s\b|sec|milli)|\b12[,_]?000/i]),
    q("Someone sets PARCEL_MAX_WEIGHT_KG=40. What is the weight limit then for a request in region north, and for one in region south?",
      [/\b25\b/, /\b40\b/]),
    q("What does quote() return when the carrier cannot be reached: an error, or something else? How long is that result cached with default settings?",
      [/estimat/i, /\b300\b|\b5[ -]min/i], { wrong: [/cached for (?:one|1|an) hour/i] }),
    q("Which HTTP error statuses from a carrier are retried and which are not?", [/429/, /5\d\d|5xx|500|server/i, /4xx|4\d\d/i]),
    q("Do two requests that differ only in weight, 2.2 kg and 2.9 kg, share a cache entry? Why?", [/\byes\b|\bshare|\bsame\b/i, /ceil|round(?:s|ed|ing)? up|\b3\b/i]),
    q("Which exported function in src/ is never used?", [/regionalSurcharge/], { required: false }),
  ]),
  task("explore-relay", "made", { files: RELAY_FILES }, [
    q("In which order do the steps run when auditing is switched on?", [/validate\W+(?:\w+\W+){0,6}?audit\W+(?:\w+\W+){0,6}?dedupe\W+(?:\w+\W+){0,6}?enrich\W+(?:\w+\W+){0,6}?route/i]),
    q("How often is a step tried in total before an event becomes a dead letter, and which failure is never retried?", [/\b3\b|three/i, /permanent|validat|invalid/i], { wrong: [/\b5 (?:attempts|times)/i] }),
    q("Is an event that was dropped as a duplicate recorded in the audit list when auditing is on? Why?", [/\byes\b|\bis (?:recorded|audited)|\bstill\b/i, /before|earlier|priority|prior/i]),
    q("Where is an event of type 'User.Deleted' stored, and why does the upper case not matter?", [/erasure/i, /lower/i]),
    q("How long is a duplicate recognised, and what makes two events duplicates of each other?", [/\b10[ -]?min|600[,_]?000|ten min/i, /type/i, /\bid\b/i]),
    q("What happens to the oldest dead letter when more than the maximum arrive, and what is the default maximum?", [/\b500\b/, /remov|drop|discard|shift|evict|delet/i], { required: false }),
  ]),
  task("explore-merge", "real", { snapshot: SNAPSHOT }, [
    q("In JobManager.merge, which refusal comes first when a finished job has an undelivered message, its worktree has uncommitted files and the main checkout is dirty at the same time?", [/UNDELIVERED_MESSAGE/]),
    q("Do untracked files block a merge? Answer for the helper's worktree and for the main checkout.", [/worktree/i, /untracked/i, /main|repo ?root|checkout/i]),
    q("A read-only job's branch has a commit of its own. What does merge answer, and is anything merged?", [/UNEXPECTED_CHANGES/, /nothing|not merged|no merge|\bno\b/i]),
    q("The configuration file cannot be read at the moment of a real merge with new commits. Is the merge done without verification, or refused?", [/refus|fail(?:s|ed)? closed|throw|error|not (?:done|merged|proceed)|abort/i], { wrong: [/merged without verif/i] }),
    q("After a merge that passed the check before merging, when is the verify command not run a second time?", [/same tree|tree\w* (?:equal|match|is the same|are the same|identical)|identical tree|equal tree|treeOf|tree (?:sha|hash)/i]),
    q("Which method undoes a merged job, and which two reasons does it give when the merge commit was never recorded and when it is no longer part of HEAD?", [/revert/i, /NO_MERGE_COMMIT/, /NOT_IN_HEAD/]),
  ]),
  task("explore-locks", "real", { snapshot: SNAPSHOT }, [
    q("When is a lock file in src/lock.ts considered stale? Does its age matter?", [/dead|not alive|no longer (?:alive|running|exist)|not running|exited|doesn.t exist/i, /age|\bnever\b|\bno\b/i]),
    q("What happens when the lock file exists but its content cannot be read as a process id?", [/never|not (?:stolen|taken|removed|acquire)|false|held|block|refus|cannot be|can't be|wait/i]),
    q("How long do withLock and withLockSync wait by default before giving up, how often do they retry, and which error code do they throw?", [/\b90/, /\b25\b/, /\b10\b/, /LOCK_TIMEOUT/]),
    q("How does the code make sure that two processes cannot both clean up and take over a stale lock at the same time?", [/guard/i, /renam|atomic/i]),
    q("Why does releaseLock not need that protection?", [/live|alive|own(?:er|s|ed)?/i]),
    q("How does the merge lock's waiting time differ from the default, and why?", [/verif/i, /long|scale|slot|timeout|depend/i], { required: false }),
  ]),
  task("explore-stall", "real", { snapshot: SNAPSHOT }, [
    q("Which component kills a helper that has gone silent, after how many minutes by default, and how often does it check with that default?", [/runner/i, /\b15\b/, /\b10(?:[,_]?000)?\s*(?:s\b|sec|ms)|10[,_]000/i]),
    q("Which state does the job end in, and what does its error text start with?", [/failed/i, /helper stalled/i]),
    q("Is work that the killed helper had not committed lost? Answer for a role that can write.", [/commitLeftovers|\bno\b|not lost|commit(?:s|ted)|preserv|saved/i]),
    q("Which notification event is sent, and how does the code tell it from an ordinary failure?", [/stalled/i, /startsWith|prefix|begins|starts with|error (?:text|message|string)/i]),
    q("`wait` also reports stalled jobs. Which time does it compare for a job that has not produced any output yet?", [/start(?:ed|edAt| time)|createdAt|creat/i]),
    q("With returnOnProblem, which reason is reported when one watched job failed and another looks stalled?", [/failed/i]),
  ]),
  task("explore-messages", "real", { snapshot: SNAPSHOT }, [
    q("Someone sends a message to a job that is done. Which method handles the restart, and in which session and worktree does the helper continue?", [/restartUnderMergeLock/, /same|existing|resum/i]),
    q("Name the reasons for which a finished job can never be restarted (nothing is stored then).", [/MERGED/, /NEVER_STARTED/, /NO_SESSION/, /NO_WORKTREE/, /BAD_WORKTREE/]),
    q("Which `delivery` values can message() return for a job that is running, without and with interrupt?", [/queued/i, /interrupting/i]),
    q("The old helper process of a finished job is still alive. How long does a restart wait for it, and what happens to the message after that?", [/\b10[ _,]?(?:000)?\s*(?:s\b|sec|ms)|10[,_]000|ten sec/i, /STILL_STOPPING|kept|stored|stays|remain/i]),
    q("A message is still waiting when someone merges the job. What happens?", [/UNDELIVERED_MESSAGE|refus|block/i]),
    q("What is the longest message, and which error code does a longer one give?", [/20[,_ .]?000/, /BAD_MESSAGE/]),
  ]),
];
