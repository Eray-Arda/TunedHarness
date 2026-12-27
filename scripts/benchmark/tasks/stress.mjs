// Long-context tasks: forty generated incident reports that must be read, not searched.
import { questions } from "./explorer.mjs";

function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const NAMES = ["Imani", "Jonas", "Priya", "Tomasz", "Leila", "Marco", "Yuki", "Freya", "Diego", "Amara"];
const SERVICES = ["billing", "search", "mail", "login", "reports", "uploads", "maps", "chat"];
const NUM = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
const CAUSES = {
  certificate: ["The TLS certificate had run out the night before and nobody had renewed it.", "The security credential the proxy shows to browsers was no longer valid as of midnight.", "Clients refused the connection because the server's certificate was past its end date."],
  disk: ["The volume holding the write-ahead log had no free space left.", "Old exports had filled the partition completely, so every write failed."],
  deploy: ["A release that morning had renamed a column which the running version still read.", "The new build shipped with a feature flag switched the wrong way round."],
  dns: ["A record in the internal zone pointed to a machine that had been retired.", "Name lookups returned an address from the old data centre."],
};
const FILLER = [
  "The on-call channel filled quickly, and for a while three people looked at the same dashboard without saying so.",
  "Several graphs looked alarming but turned out to be a consequence of the retry traffic and not a cause.",
  "Support had already received a handful of tickets, most of them describing slow pages and not errors.",
  "We compared the request logs of two machines line by line, which took longer than it should have.",
  "A restart was discussed and rejected, because it would have destroyed the evidence we still needed.",
  "The status page was updated late, and the wording was corrected once more in the evening.",
  "Traffic was moved to the second site in small steps so that a mistake there would have stayed small.",
  "During the review we noticed that the runbook still described a tool that no longer exists.",
  "Nobody was sure who owned the alert, so it had been silenced twice in the weeks before.",
  "The numbers in this report were taken from the metrics store the next day and checked by a second person.",
];

function reports(seed) {
  const rand = rng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const kinds = Object.keys(CAUSES);
  const list = [];
  const minutes = Array.from({ length: 40 }, (_, i) => i).map((i) => 31 + ((i * 17 + seed * 7) % 40)); // all different
  for (let i = 0; i < 40; i++) {
    list.push({ n: 101 + i, service: pick(SERVICES), lead: pick(NAMES), writer: pick(NAMES), kind: pick(kinds), minutes: minutes[i],
      people: 2 + Math.floor(rand() * 15), causedBy: i > 5 && rand() < 0.2 ? 101 + Math.floor(rand() * i) : null });
  }
  const files = { "README.md": "# Incident reports\n\nOne file per incident in reports/.\n" };
  for (const r of list) {
    const filler = (n) => Array.from({ length: n }, () => pick(FILLER)).join(" ");
    files[`reports/incident-${r.n}.md`] = [`# Incident ${r.n}`, filler(18),
      `The first complaint concerned ${r.service}. ${r.lead} took charge of the response, and ${NUM[r.people]} people joined in the end. ${filler(16)}`,
      `${pick(CAUSES[r.kind])} ${filler(18)}`,
      `Users were affected for ${r.minutes} minutes. ${filler(16)}`,
      r.causedBy ? `Looking back, this would not have happened without the repair made after incident ${r.causedBy}. ${filler(14)}` : filler(15),
      `${filler(14)} Written by ${r.writer}.`].join("\n\n") + "\n";
  }
  return { list, files };
}

const esc = (n) => new RegExp(`\\b${n}\\b`);
function longTask(index) {
  const { list, files } = reports(index * 11 + 3);
  const longest = [...list].sort((a, b) => b.minutes - a.minutes)[0];
  const certificate = list.filter((r) => r.kind === "certificate").map((r) => r.n);
  const chained = list.filter((r) => r.causedBy);
  const most = [...list].sort((a, b) => b.people - a.people || a.n - b.n)[0];
  const self = list.filter((r) => r.lead === r.writer).map((r) => r.n);
  const only = (nums) => ({ all: nums.map(esc), exact: nums });
  const key = [
    { id: "A1", required: true, all: [esc(longest.n), esc(longest.minutes)], wrong: [] },
    { id: "A2", required: true, ...only(certificate), wrong: [] },
    { id: "A3", required: true, all: chained.flatMap((r) => [esc(r.n), esc(r.causedBy)]), wrong: [] },
    { id: "A4", required: true, all: [esc(most.n)], wrong: [] },
    { id: "A5", required: true, ...only(self), wrong: [] },
  ];
  return {
    id: `context-${index}`, role: "explorer", source: "made", files, key,
    prompt: questions("The folder reports/ holds forty incident reports. Read every report completely with your file reading tool; the wording differs from report to report, so searching for keywords misses things.", [
      "Which incident affected users for the longest time, and for how many minutes?",
      "List the numbers of all incidents whose cause was an expired certificate.",
      "Which incidents were made possible by the repair of an earlier incident? Give pairs (later, earlier).",
      "In which incident did the most people join the response? If several tie, name the one with the lowest number.",
      "List the numbers of all incidents where the person in charge of the response also wrote the report.",
    ]),
  };
}
export const CONTEXT_TASKS = [1, 2, 3, 4].map(longTask);
/** Coding tasks reused to measure one, two and four qwen4 helpers at once. */
export const PARALLEL_TASKS = ["pricing-engine", "csv-ledger", "sliding-rate-limiter", "task-scheduler"];
