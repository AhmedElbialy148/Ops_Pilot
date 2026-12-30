import "server-only";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatModel, JsonSchema } from "./chat";

// Stands in for the AI when AI_MODE is "recorded": for local use without a key, and for browser tests. It follows a few
// fixed rules, and knows only what is in the messages it is given.

type Item = { label: string; source: string; service: string; at: string; text: string };

export const recordedChat: ChatModel = {
  async ask({ messages, tools, output }) {
    const evidence = readEvidence(messages);
    const question = readQuestion(messages);
    const offered = (tools ?? []).map((tool) => tool.name);
    const message = output && "body" in ((output.properties ?? {}) as object) ? new AIMessage(JSON.stringify(draftTicket(messages)))
      : question !== null
      ? output ? new AIMessage(JSON.stringify(reply(question, evidence))) : searchFor(question, messages, evidence, offered)
      : output ? new AIMessage(JSON.stringify({ findings: conclude(evidence, output) })) : nextSearch(messages, evidence, offered);
    return { message, usage: null };
  },
};

function nextSearch(messages: BaseMessage[], evidence: Item[], offered: string[]): AIMessage {
  const asked = messages.filter((message) => ToolMessage.isInstance(message)).length;
  const searches =
    asked === 0
      ? [
          { name: "search_logs", args: {} },
          { name: "list_changes", args: {} },
          { name: "find_earlier_incidents", args: {} },
        ]
      : messages.some((message) => ToolMessage.isInstance(message) && message.name === "search_runbooks")
        ? []
        : [{ name: "search_runbooks", args: { query: mainSymptom(evidence) } }];
  return searching(searches.filter((search) => offered.includes(search.name)), asked);
}

const searching = (calls: { name: string; args: Record<string, unknown> }[], asked: number) =>
  new AIMessage({
    content: calls.length ? "" : "done",
    tool_calls: calls.map((call, index) => ({ ...call, id: `recorded-${asked + index + 1}`, type: "tool_call" as const })),
  });

/** Evidence lines look like: L3 {"source":"...","at":"...","text":"..."}. Items that were left out for length have no text. */
function readEvidence(messages: BaseMessage[]): Item[] {
  return messages.flatMap((message) =>
    [...message.text.matchAll(/^([LCRI]\d+) (\{.*\})$/gm)].map(([, label, json]) => {
      const { source, at = "", text = "" } = JSON.parse(json!) as { source: string; at?: string; text?: string };
      return { label: label!, source, service: source.split(" / ")[0]!, at, text };
    }));
}

const isError = (item: Item) => item.label.startsWith("L") && / \/ (error|fatal)$/.test(item.source);

/** The words that most errors share, without numbers and IDs. */
function mainSymptom(evidence: Item[]): string {
  const counts = new Map<string, number>();
  for (const { text } of evidence.filter(isError)) {
    const words = text.split(": ").at(-1)!.replace(/\{.*$/, "").replace(/\S*\d\S*/g, " ").replace(/\s+/g, " ").trim();
    if (words) counts.set(words, (counts.get(words) ?? 0) + 1);
  }
  const [most] = [...counts].sort((a, b) => b[1] - a[1]);
  return (most?.[0] ?? "errors after a change").slice(0, 200);
}

type Conclusion = {
  title: string; service: string; category: string; explanation: string; next: string; decisive: Item[]; weak?: boolean;
};
type Rule = (logs: Item[], changes: Item[]) => Conclusion | null;

/** Signs that an operator would look for, tried in turn. */
const RULES: Rule[] = [
  function poolTooSmall(logs, changes) {
    const log = logs.find(({ text }) => /\bidle=0\b/.test(text) && /\bwaiting=[1-9]/.test(text));
    const change = changes.find(({ text }) => {
      const [, from, to] = /pool\S* from (\d+) to (\d+)/i.exec(text) ?? [];
      return Number(to) < Number(from);
    });
    return log && change ? {
      title: "A settings change made the connection pool too small", service: change.service, category: "wrong_configuration",
      explanation: "No connection is idle while requests wait for one. The pool was made smaller shortly before the errors began.",
      next: "Restore the earlier pool size and watch the number of waiting requests.", decisive: [log, change],
    } : null;
  },
  function certificateEnded(logs) {
    const log = logs.find(({ text, at }) => Date.parse(/notAfter=(\S+)/.exec(text)?.[1] ?? "") < Date.parse(at));
    return log ? {
      title: "The certificate of the other side is past its end date", service: /"peer":"([^"]+)"/.exec(log.text)?.[1] ?? log.service,
      category: "expired_certificate",
      explanation: "The certificate's end date is earlier than the time of the log, and secure connections have failed since then.",
      next: "Read the end date of the certificate that is served now, and renew it.", decisive: [log],
    } : null;
  },
  function storageSlow(logs) {
    const log = logs.find(({ text }) => Number(/\bawait_ms=(\d+)/.exec(text)?.[1]) >= 500);
    return log ? {
      title: "A volume answers far too slowly", service: log.service, category: "slow_dependency",
      explanation: "Each request to the volume waits very long although the volume is hardly used, so requests that need it run out of time.",
      next: "Compare the wait time of this volume with the others, and check its health.", decisive: [log],
    } : null;
  },
  function versionsDiffer(logs, changes) {
    const versions = logs.flatMap((log) => {
      const version = /\bschemaVersion=(\d+)/.exec(log.text)?.[1];
      return version ? [{ log, version }] : [];
    });
    const [first] = versions;
    const other = versions.find(({ version }) => version !== first?.version);
    const sent = other && [first!, other].sort((a, b) => Number(b.version) - Number(a.version))[0]!.log;
    const sender = / from ([\w-]+)/.exec(sent?.text ?? "")?.[1];
    const change = changes.find(({ service }) => service === sender);
    return sent && change ? {
      title: "A release changed the form of the data it sends", service: change.service, category: "incompatible_change",
      explanation: "The data arrives in a newer version than the agreed one, and a release of the sender changed its fields shortly before.",
      next: "Undo the release of the sender, or send both forms until every reader is updated.",
      decisive: [sent, change, ...versions.map(({ log }) => log).filter((log) => log !== sent)],
    } : null;
  },
  function hostUnknown(logs, changes) {
    for (const log of logs) {
      const host = /ENOTFOUND ([\w.-]+)/.exec(log.text)?.[1];
      const change = host && changes.find(({ text }) => text.includes(host));
      if (change) {
        return {
          title: "A settings change points to a host that does not exist", service: change.service, category: "wrong_configuration",
          explanation: "The host name cannot be found, and a change set exactly this name shortly before the errors began.",
          next: "Look up the host name, and restore the earlier value.", decisive: [log, change],
        };
      }
    }
    return null;
  },
  function onlyTiming(logs, changes) {
    const error = logs.find(isError);
    if (!error) return null;
    const latest = changes.filter(({ service, at }) => service === error.service && at <= error.at).at(-1);
    return {
      title: `Errors in ${error.service} without a clear cause`.slice(0, 200), service: error.service, category: "code_defect",
      explanation: latest
        ? "The errors began after the latest change of this service. Nothing else in the evidence explains them."
        : "The evidence shows the errors, but nothing that explains them.",
      next: "Read the first error in full, and compare it with the latest change.",
      decisive: [error, ...(latest ? [latest] : [])], weak: true,
    };
  },
];

function conclude(evidence: Item[], output: JsonSchema): object[] {
  const logs = evidence.filter(({ label }) => label.startsWith("L"));
  const changes = evidence.filter(({ label }) => label.startsWith("C"));
  for (const rule of RULES) {
    const found = rule(logs, changes);
    if (!found) continue;
    const allowed = allowedComponents(output);
    return [{
      title: found.title,
      component: allowed.includes(found.service) ? found.service : (allowed.at(-1) ?? found.service),
      cause_category: found.category,
      fault_evidence: found.weak ? [] : found.decisive.map(({ label }) => ({ label, shows: found.title })),
      qualifier: found.weak ? "weak" : "well_supported",
      explanation: found.explanation,
      supporting: [...found.decisive, ...logs.filter(isError).slice(0, 1)].map(({ label }) => label),
      contradicting: [],
      next_check: found.next,
    }];
  }
  return [];
}

/** As describeFindings() writes them. The first one counts. */
function draftTicket(messages: BaseMessage[]): object {
  const [, json] = messages.map((message) => /^The findings, [^\n]*\n<data-\w+>\n(\{.*\})$/m.exec(message.text)).find(Boolean) ?? [];
  const { title, component, explanation, next_check, supporting } = JSON.parse(json!) as {
    title: string; component: string; explanation: string; next_check: string; supporting: string[];
  };
  return {
    title: `Fix ${component}: ${title.charAt(0).toLowerCase()}${title.slice(1)}`,
    body: `${title}. ${explanation} [${supporting.slice(0, 2).join(", ")}]\n\nDo first: ${next_check}`,
  };
}

function allowedComponents(output: JsonSchema): string[] {
  const { properties } = output as { properties?: { findings?: { items?: { properties?: { component?: { enum?: string[] } } } } } };
  return properties?.findings?.items?.properties?.component?.enum ?? [];
}

/** As describeKnown() writes it. Null in an investigation. */
function readQuestion(messages: BaseMessage[]): string | null {
  for (const message of messages) {
    const [, json] = /^The question:\n<data-\w+>\n(".*")$/m.exec(message.text) ?? [];
    if (json) return JSON.parse(json) as string;
  }
  return null;
}

/** Looks once for a service that the evidence does not mention. */
function searchFor(question: string, messages: BaseMessage[], evidence: Item[], offered: string[]): AIMessage {
  const asked = messages.some((message) => ToolMessage.isInstance(message));
  const service = asked ? undefined : servicesIn(question).find((name) => !evidence.some((item) => item.service === name));
  return searching(service && offered.includes("search_logs") ? [{ name: "search_logs", args: { service } }] : [], 0);
}

/** "the newsletter service" and "newsletter-service" name a service. "This service" does not. */
function servicesIn(question: string): string[] {
  const names = [...question.toLowerCase().matchAll(/\b([a-z][a-z\d]*(?:-[a-z\d]+)+)\b|\b([a-z][a-z\d]*) service\b/g)]
    .flatMap(([, whole, first]) => whole ?? (/^(?:the|this|that|a|an|any|each|every|which|what|one|same|other|affected|failing|broken)$/.test(first!) ? [] : `${first}-service`));
  return [...new Set(names)];
}

const MISSING = { citations: [], covered: false, answer: "The evidence says nothing about this." };

/** Knows what happened when, what changed and what a cause looks like. Everything else is not covered. */
function reply(question: string, evidence: Item[]): object {
  const named = servicesIn(question);
  const about = named.length ? evidence.filter((item) => named.includes(item.service)) : evidence;
  const byTime = (label: string) => about.filter((item) => item.label.startsWith(label) && item.at).sort((a, b) => a.at.localeCompare(b.at));
  const [logs, changes] = [byTime("L"), byTime("C")];
  const first = logs.find(isError);
  const change = changes.at(-1);
  const time = ({ at }: Item) => `${at.slice(11, 19)} UTC`;
  const found = (answer: string, ...cited: Item[]) => ({ citations: cited.map(({ label }) => label), covered: true, answer });

  if (/\bchange|\bdeploy|\brelease|\bsetting/i.test(question)) {
    if (!change) return MISSING;
    const text = `The last change was in ${change.service} at ${time(change)}: ${change.text.slice(0, 300)}`;
    if (!/\b(?:before|after|since)\b/i.test(question) || !first) return found(text, change);
    const before = first.at < change.at;
    const yes = /\bbefore\b/i.test(question) === before;
    return found(
      `${yes ? "Yes" : "No"}. The first error that was collected is from ${time(first)}, ${before ? "before" : "after"} the last change. ${text}`,
      first, change);
  }
  if (/\bwhy\b|\bcause/i.test(question)) {
    for (const rule of RULES) {
      const cause = rule(logs, changes);
      if (cause) return found(`${cause.title}. ${cause.explanation}`, ...cause.decisive);
    }
    return MISSING;
  }
  if (first && (named.length || /\bwhen\b|\bstart|\bbegin|\bbegan|\bfirst\b|\berror/i.test(question))) {
    return found(`The first error that was collected is from ${first.service} at ${time(first)}: ${first.text.slice(0, 300)}`, first);
  }
  if (named.length && about.length) return found(`Nothing that was collected about ${named.join(" and ")} is an error.`, ...about.slice(0, 3));
  return MISSING;
}
