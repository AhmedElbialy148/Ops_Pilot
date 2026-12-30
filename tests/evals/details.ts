import { CAUSE_CATEGORIES, COMPONENTS } from "@/server/demo-shop/vocabulary";
import { ANSWERS } from "../../evals/answers";
import { INCIDENTS } from "../../evals/incidents";

// What would give an incident of the set away if an instruction to the agent contained it. Compared as words in small
// letters, so line breaks, quotes and signs between them make no difference.

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
const joined = (text: string) => ` ${wordsOf(text).join(" ")} `;

const RUN = 3;
/** Long, but they say nothing about an incident. */
const ORDINARY = new Set(["about", "after", "again", "before", "every", "minutes", "nothing", "other", "since", "their", "there", "these", "those", "which", "without"]);
const isTelling = (word: string) => word.length >= 5 && !ORDINARY.has(word);
/** Three words in a row, of which two are telling: "scratch disk cleaned", but not "is not in". */
const runsOf = (text: string) => {
  const words = wordsOf(text);
  return words.map((_, n) => words.slice(n, n + RUN)).filter((run) => run.length === RUN && run.filter(isTelling).length >= 2).map((run) => run.join(" "));
};
/** Names, settings, codes and numbers: floor-plan, max.message.bytes, PAYMENT_TIMEOUT, shop-media-test, 9200ms, 53100. */
const codesOf = (text: string) => text.split(/[\s"',;()]+/).map((word) => word.replace(/[.:]+$/, ""))
  .filter((word) => /[a-z\d][._=/][a-z\d]/i.test(word) || /-.*-|^[a-z]{4,}-[a-z]{4,}$/.test(word) || /[a-z]-?\d|\d{2}[a-z]/i.test(word) || /\d{4}/.test(word))
  // "8.0", "from=24", years and round numbers could stand anywhere.
  .filter((word) => !/^(20\d\d|\d+000)$/.test(word) && (/\d{4}/.test(word) || word.length >= 8));

/** The components and categories are given to the agent on purpose. A ticket is what it proposes in the end. */
const allowed = new Set([...COMPONENTS, ...Object.keys(CAUSE_CATEGORIES), "create_ticket"].map(joined));
const component = new RegExp(COMPONENTS.join("|"));

const details = new Map<string, string>();
for (const { id, service, logs, changes, documents = [] } of INCIDENTS) {
  const { name, mustNot, cause } = ANSWERS[id]!;
  // "#" and {-9m} are replaced when the incident is made.
  const texts = [...logs.map(([, , , message]) => message), ...changes.map(([, , , , summary]) => summary), ...documents.flatMap(({ title, text }) => [title, text])]
    .flatMap((text) => text.split(/\w*#\w*|\{[+-]\w+\}/)).flatMap((text) => text.split(component));
  const found = [
    id, name, mustNot, service, ...logs.map(([, , one]) => one), ...changes.flatMap(([, one, , reference]) => [one, reference]),
    ...(cause?.decisive ?? []).map(({ text }) => text), ...texts.flatMap(runsOf), ...texts.flatMap(codesOf),
  ];
  for (const detail of found.map(joined)) if (detail.trim() && !allowed.has(detail)) details.set(detail, id);
}

/** The details of the set in this text, each with its incident. The text itself is not shown. */
export const detailsIn = (instructions: string): string[] => {
  const text = joined(instructions);
  return [...details].filter(([detail]) => text.includes(detail)).map(([detail, id]) => `${id}:${detail.trimEnd()}`);
};
