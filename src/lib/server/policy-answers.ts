// src/lib/server/policy-answers.ts
// Answers one guest question from checked passages: the stay's own rule lines and cancellation summary, and the
// verified Knowledge Base sections. Jev picks which passages answer it (one request, a yes/no per passage); code
// applies the thresholds, drops other cancellation tiers, removes repeats and builds the cards. The guest's
// question only ever goes into Jev's state: no GROQ is built from it.
import { typeSafeAi } from "@ai-sdk/typesafe-ai";
import {
  experimental_decide as decide,
  type Experimental_DecisionQuestion,
} from "ai";

import {
  NO_ANSWER,
  stayCancellationCard,
  stayRulesCard,
  type AnswerCard,
} from "@/lib/ask";
import { houseRuleParts, type HouseRuleKey } from "@/lib/stay-details";
import type { HouseRules, PolicyBlock, StayPolicy } from "@/lib/stays";

import type { KbSection, Knowledge } from "./policy-kb";

// ------------------------------------------------------------------ policy (tunable)

export const ANSWER_POLICY = {
  /** A passage is picked at this P(true) or more. */
  pick: 0.6,
  /** At most this many Knowledge Base cards. */
  maxKbCards: 3,
  /** Jev is cut off after this long. */
  timeoutMs: 5000,
} as const;

export interface AskStay {
  title: string;
  houseRules: HouseRules;
  cancellationPolicy?: Pick<StayPolicy, "title" | "kind" | "summary"> | null;
}

type Candidate =
  | {
      kind: "rule";
      id: string;
      key: HouseRuleKey;
      text: string;
      article: string;
      section: string;
    }
  | {
      kind: "cancellation";
      id: string;
      text: string;
      article: string;
      section: string;
    }
  | {
      kind: "kb";
      id: string;
      section: KbSection;
      text: string;
      article: string;
      sectionName: string;
    };

const STAY_RULES_ARTICLE = "This stay's house rules";
const STAY_CANCELLATION_ARTICLE = "This stay's cancellation policy";

/** Every passage Jev can pick, in a fixed order: the stay's rule lines, its cancellation summary, then the KB. */
export function buildCandidates(
  stay: AskStay,
  knowledge: Knowledge,
): Candidate[] {
  const out: Candidate[] = [];
  let extra = 0;
  for (const part of houseRuleParts(stay.houseRules)) {
    const id =
      part.key === "extra" ? `stay:extra${extra++}` : `stay:${part.key}`;
    out.push({
      kind: "rule",
      id,
      key: part.key,
      text: part.text,
      article: STAY_RULES_ARTICLE,
      section: stay.title,
    });
  }
  const cp = stay.cancellationPolicy;
  if (cp?.summary && cp.summary.trim()) {
    out.push({
      kind: "cancellation",
      id: "stay:cancellation",
      text: cp.summary,
      article: STAY_CANCELLATION_ARTICLE,
      section: cp.title,
    });
  }
  for (const s of knowledge.sections) {
    // The KB describes every tier. Only the stay's own tier can apply: drop the others before asking.
    if (s.policy?.kind === "cancellation" && s.policy.title !== cp?.title)
      continue;
    out.push({
      kind: "kb",
      id: s.id,
      section: s,
      text: s.plain.join("\n"),
      article: s.entryTitle,
      sectionName: s.heading ?? "Overview",
    });
  }
  return out;
}

const PICK_CRITERIA = {
  true: "The passage is about the situation the guest asks about and says what they want to know, or part of it.",
  false:
    "The passage is about a different situation or subject, even if it shares words with the question, or it does not say what the guest wants to know.",
} as const;

export function buildPickQuestions(
  candidates: Candidate[],
): Record<string, Experimental_DecisionQuestion> {
  const q: Record<string, Experimental_DecisionQuestion> = {};
  candidates.forEach((c, i) => {
    q[`p:${i}`] = {
      type: "boolean",
      instructions: {
        task: "Does this passage answer the guest's question, or part of it?",
        passage: {
          article: c.article,
          section: c.kind === "kb" ? c.sectionName : c.section,
          text: c.text,
        },
      },
      criteria: PICK_CRITERIA,
    };
  });
  return q;
}

type BoolAnswer = { type?: string; probability?: number };

/** P(true) of each candidate, in order. A refusal or a missing answer counts as 0. */
export function pickProbabilities(
  candidates: Candidate[],
  answers: Record<string, BoolAnswer | undefined>,
): number[] {
  return candidates.map((_, i) => {
    const a = answers[`p:${i}`];
    return a?.type === "boolean" && typeof a.probability === "number"
      ? a.probability
      : 0;
  });
}

const anySignal = (...signals: (AbortSignal | undefined)[]): AbortSignal => {
  const list = signals.filter((s): s is AbortSignal => !!s);
  return list.length === 1 ? list[0] : AbortSignal.any(list);
};

/**
 * Cards from the picks. Stay cards first (rules, then cancellation); then at most 3 Knowledge Base cards, one per
 * entry, ordered by their best P.
 */
export function cardsFromPicks(
  candidates: Candidate[],
  p: number[],
): { cards: AnswerCard[]; topics: string[] } {
  const picked = candidates
    .map((c, i) => ({ c, p: p[i] }))
    .filter((x) => x.p >= ANSWER_POLICY.pick);
  const cards: AnswerCard[] = [];
  const topics: string[] = [];

  // Stay rules: the picked lines, in houseRuleParts order (the candidates are already in that order).
  const rules = picked.filter(
    (x): x is { c: Extract<Candidate, { kind: "rule" }>; p: number } =>
      x.c.kind === "rule",
  );
  const rulesCard = stayRulesCard(
    rules.map((x) => ({ key: x.c.key, text: x.c.text })),
  );
  if (rulesCard) {
    cards.push(rulesCard);
    topics.push(...rules.map((x) => x.c.id));
  }

  // Stay cancellation: as the fallback builds it.
  const canc = picked.find((x) => x.c.kind === "cancellation");
  if (canc) {
    const cardSource = candidates.find((c) => c.kind === "cancellation");
    if (cardSource && cardSource.kind === "cancellation") {
      const card = stayCancellationCard({
        title: cardSource.section,
        summary: cardSource.text,
      });
      if (card) {
        cards.push(card);
        topics.push(canc.c.id);
      }
    }
  }

  // Knowledge Base: group the picked sections by attributed policy. The KB repeats itself (damage text appears
  // in several entries), so when a group spans entries only the entry with the highest total P is kept.
  const kb = picked.filter(
    (x): x is { c: Extract<Candidate, { kind: "kb" }>; p: number } =>
      x.c.kind === "kb",
  );
  const totals = new Map<string, Map<string, number>>(); // policy title -> entry path -> total P
  for (const x of kb) {
    const title = x.c.section.policy?.title;
    if (!title) continue;
    const byEntry = totals.get(title) ?? new Map<string, number>();
    byEntry.set(x.c.section.path, (byEntry.get(x.c.section.path) ?? 0) + x.p);
    totals.set(title, byEntry);
  }
  const winner = (title: string): string =>
    [...totals.get(title)!.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const kept = kb.filter((x) => {
    const title = x.c.section.policy?.title;
    return !title || winner(title) === x.c.section.path;
  });

  // One card per entry: its kept sections in entry order, ordered by the best P among them.
  const byPath = new Map<string, { sections: typeof kept; best: number }>();
  for (const x of kept) {
    const e = byPath.get(x.c.section.path) ?? { sections: [], best: 0 };
    e.sections.push(x);
    e.best = Math.max(e.best, x.p);
    byPath.set(x.c.section.path, e);
  }
  const entries = [...byPath.entries()]
    .sort((a, b) => b[1].best - a[1].best)
    .slice(0, ANSWER_POLICY.maxKbCards);
  for (const [path, e] of entries) {
    const sections = e.sections
      .map((x) => x.c.section)
      .sort((a, b) => indexOf(a) - indexOf(b));
    const policies = [
      ...new Set(
        sections.map((s) => s.policy?.title).filter((t): t is string => !!t),
      ),
    ];
    const kinds = [
      ...new Set(
        sections.map((s) => s.policy?.kind).filter((t): t is string => !!t),
      ),
    ];
    const blocks: PolicyBlock[] = sections.flatMap((s) => s.blocks);
    cards.push({
      key: `kb-${path}`,
      title: sections[0].entryTitle,
      blocks,
      source: {
        label:
          policies.length === 0
            ? "Roam guest policies"
            : policies.length === 1
              ? `Roam policy: ${policies[0]}`
              : `Roam policies: ${policies.join(", ")}`,
        icon: "policy",
      },
      link:
        policies.length === 1 && kinds.length === 1
          ? { label: "Read full policy", section: kinds[0] }
          : { label: "See all policies" },
    });
    topics.push(...sections.map((s) => s.id));
  }

  return cards.length > 0
    ? { cards, topics }
    : { cards: [NO_ANSWER], topics: [] };
}

/** A section's position in its entry: the number after `#` in its id. */
const indexOf = (s: KbSection) => Number(s.id.slice(s.id.lastIndexOf("#") + 1));

export interface AnswerResult {
  cards: AnswerCard[];
  topics: string[];
  /** For the server's log: how many passages Jev judged, and how many it picked. */
  candidates: number;
  picked: number;
}

/**
 * One Jev request (5 s, one retry) judges every candidate. Throws when Jev fails: the route turns that into 502
 * `jev_failed` and the app falls back to its keyword answers.
 */
export async function answerQuestion(
  question: string,
  stay: AskStay,
  knowledge: Knowledge,
  signal?: AbortSignal,
  deps: { decide?: typeof decide } = {},
): Promise<AnswerResult> {
  const candidates = buildCandidates(stay, knowledge);
  if (candidates.length === 0)
    return { cards: [NO_ANSWER], topics: [], candidates: 0, picked: 0 };

  const result = await (deps.decide ?? decide)({
    model: typeSafeAi.decisionModel("jev-latest"),
    state: {
      question,
      stay: {
        title: stay.title,
        cancellationPolicy: stay.cancellationPolicy?.title ?? null,
      },
    },
    questions: buildPickQuestions(candidates),
    maxRetries: 1,
    abortSignal: anySignal(
      signal,
      AbortSignal.timeout(ANSWER_POLICY.timeoutMs),
    ),
  });
  const p = pickProbabilities(
    candidates,
    result.answers as unknown as Record<string, BoolAnswer>,
  );
  const { cards, topics } = cardsFromPicks(candidates, p);
  return {
    cards,
    topics,
    candidates: candidates.length,
    picked: p.filter((x) => x >= ANSWER_POLICY.pick).length,
  };
}
