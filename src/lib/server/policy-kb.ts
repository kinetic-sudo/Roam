// src/lib/server/policy-kb.ts
// Roam's guest-policy Knowledge Base, checked. The KB's entries are written by Sanity's build, not by Roam, and some
// are wrong. So each snapshot is checked once: Jev compares every block with the full text of the policies the
// entry was built from, and a section is shown only when every block passes. Unchecked text is never returned.
import { typeSafeAi } from "@ai-sdk/typesafe-ai";
import { experimental_decide as decide, type Experimental_DecisionQuestion } from "ai";

import { POLICY_TEXT_QUERY } from "@/lib/queries";
import { sanityQuery } from "@/lib/sanity";
import type { PolicyBlock } from "@/lib/stays";

import { callContextTool } from "./context";
import { HttpError } from "./http-error";
import { parseEntry, parseOutline, type KbEntry } from "./kb-markdown";

// ------------------------------------------------------------------ policy (tunable)

export const KB_POLICY = {
  /** A block passes at this P(supports) or more. */
  support: 0.9,
  /** A section's source counts at this probability or more (and is not `none`). */
  attribution: 0.6,
  /** The snapshot is reused this long; after that it keeps serving while a refresh runs. */
  ttlMs: 10 * 60 * 1000,
  /** The whole load (outline, reads, check) is cut off after this long. */
  loadTimeoutMs: 20_000,
  /** After a failed refresh, wait this long before trying again. */
  retryAfterMs: 30_000,
} as const;

export interface PolicyText {
  kind: string;
  title: string;
  /** `pt::text(body)`: the policy's full text. */
  text: string;
}

export interface KbSection {
  /** `kb:<path>#<n>`: also the topic id sent to analytics. */
  id: string;
  path: string;
  entryTitle: string;
  heading?: string;
  /** What a card renders (heading as h3, then the content). */
  blocks: PolicyBlock[];
  /** The content blocks' text, one entry per block. */
  plain: string[];
  /** The Roam policy this section was taken from, or null when it could not be attributed. */
  policy: { kind: string; title: string } | null;
}

export interface Knowledge {
  /** Verified sections only, in entry order. */
  sections: KbSection[];
  policies: PolicyText[];
}

type Verdict = { index: number; verified: boolean; policyTitle: string | null };
type State = {
  snapshot: { at: number; value: Knowledge } | null;
  inflight: Promise<Knowledge> | null;
  verdicts: Map<string, { hash: string; sections: Verdict[] }>;
  failedAt: number;
};

// Expo's dev server re-evaluates an API route module on every request, so module-level variables would not
// survive. The state lives on globalThis.
const KEY = "__roamPolicyKb";
const state = (): State => {
  const g = globalThis as unknown as Record<string, State | undefined>;
  return (g[KEY] ??= { snapshot: null, inflight: null, verdicts: new Map(), failedAt: 0 });
};

/** For tests. */
export const resetKnowledge = () => {
  (globalThis as unknown as Record<string, State | undefined>)[KEY] = undefined;
};

// ------------------------------------------------------------------ the check

const BLOCK_CRITERIA = {
  supports: "The policies state everything the passage says, or directly imply it.",
  partly:
    "The policies state some of what the passage says, but the passage also says something the policies do not.",
  contradicts: "The policies say something different from the passage on a point the passage makes.",
  says_nothing: "The policies do not address what the passage says.",
} as const;

const blockQuestion = (entry: KbEntry, heading: string | undefined, passage: string): Experimental_DecisionQuestion => ({
  type: "choice",
  instructions: {
    task: "How do Roam's policies in `policies` relate to this passage from a guest help article built from them?",
    article: entry.title,
    section: heading ?? "Introduction",
    passage,
  },
  criteria: BLOCK_CRITERIA,
});

const sourceQuestion = (
  entry: KbEntry,
  heading: string | undefined,
  passage: string,
  titles: string[],
): Experimental_DecisionQuestion => ({
  type: "choice",
  instructions: {
    task: "Which of Roam's policies in `policies` is this section of a guest help article taken from?",
    article: entry.title,
    section: heading ?? "Introduction",
    passage,
  },
  criteria: Object.fromEntries([...titles, "none"].map((t) => [t, null])),
});

type Answer = { type?: string; choice?: string; probabilities?: Record<string, number> };

/** P(option) from a Choice answer: its distribution, or all the weight on the chosen option. */
const probOf = (a: Answer | undefined, option: string): number =>
  a?.type === "choice" || a?.choice !== undefined ? (a.probabilities?.[option] ?? (a.choice === option ? 1 : 0)) : 0;

/** The best option and its probability. */
function topOf(a: Answer | undefined): { option: string; p: number } | null {
  if (!a || a.choice === undefined) return null;
  const probs = a.probabilities;
  if (!probs) return { option: a.choice, p: 1 };
  const [option, p] = Object.entries(probs).sort((x, y) => y[1] - x[1])[0] ?? [a.choice, 1];
  return { option, p };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface KbDeps {
  /** A call to the Knowledge Base endpoint. */
  callTool?: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
  fetchPolicies?: (signal?: AbortSignal) => Promise<PolicyText[]>;
  decide?: typeof decide;
  now?: () => number;
}

/**
 * Checks one entry: one Jev request, a Choice per block (and per section when the entry has several sources).
 * A section is verified when it has no table and every block has P(supports) >= 0.9. Verdicts are reused while the
 * entry's Markdown and its source policies' text are unchanged.
 */
async function checkEntry(
  entry: KbEntry,
  markdown: string,
  sources: PolicyText[],
  st: State,
  deps: KbDeps,
  signal: AbortSignal,
  counts: { checked: number; reused: number },
): Promise<Verdict[]> {
  const hash = await sha256(`${markdown}\n${JSON.stringify(sources.map((p) => [p.title, p.text]))}`);
  const cached = st.verdicts.get(entry.path);
  if (cached?.hash === hash) {
    counts.reused++;
    return cached.sections;
  }

  const candidates = entry.sections.filter((s) => !s.table && s.plain.length > 0);
  const titles = sources.map((p) => p.title);
  const questions: Record<string, Experimental_DecisionQuestion> = {};
  for (const s of candidates) {
    s.plain.forEach((text, j) => {
      questions[`block:${s.index}:${j}`] = blockQuestion(entry, s.heading, text);
    });
    if (sources.length > 1) questions[`source:${s.index}`] = sourceQuestion(entry, s.heading, s.plain.join("\n"), titles);
  }
  if (Object.keys(questions).length === 0) {
    st.verdicts.set(entry.path, { hash, sections: [] });
    return [];
  }

  const result = await (deps.decide ?? decide)({
    model: typeSafeAi.decisionModel("jev-latest"),
    state: { policies: sources.map((p) => ({ title: p.title, text: p.text })) },
    questions,
    maxRetries: 1,
    abortSignal: signal,
  });
  const answers = result.answers as unknown as Record<string, Answer>;
  counts.checked++;

  const verdicts: Verdict[] = candidates.map((s) => {
    const verified = s.plain.every((_, j) => probOf(answers[`block:${s.index}:${j}`], "supports") >= KB_POLICY.support);
    let policyTitle: string | null = null;
    if (sources.length === 1) policyTitle = sources[0].title;
    else {
      const top = topOf(answers[`source:${s.index}`]);
      if (top && top.option !== "none" && top.p >= KB_POLICY.attribution && titles.includes(top.option)) policyTitle = top.option;
    }
    return { index: s.index, verified, policyTitle };
  });
  st.verdicts.set(entry.path, { hash, sections: verdicts });
  return verdicts;
}

async function load(st: State, deps: KbDeps): Promise<Knowledge> {
  const started = Date.now();
  const signal = AbortSignal.timeout(KB_POLICY.loadTimeoutMs);
  const call =
    deps.callTool ??
    ((name: string, args: Record<string, unknown>, s?: AbortSignal) =>
      callContextTool(process.env.SANITY_CONTEXT_KB_URL, name, args, s));
  const fetchPolicies = deps.fetchPolicies ?? ((s?: AbortSignal) => sanityQuery<PolicyText[]>(POLICY_TEXT_QUERY, {}, s));

  const { kbId, paths } = parseOutline(await call("initial_context", {}, signal));
  if (!kbId || paths.length === 0) throw new Error("kb outline");

  const [markdowns, policies] = await Promise.all([
    Promise.all(paths.map((path) => call("knowledge_base_read", { knowledgeBase: kbId, paths: [path] }, signal))),
    fetchPolicies(signal),
  ]);

  const counts = { checked: 0, reused: 0 };
  const perEntry = await Promise.all(
    paths.map(async (path, i): Promise<KbSection[]> => {
      const entry = parseEntry(path, markdowns[i]);
      if (!entry) return [];
      // Sources map to Sanity policies by exact title. An entry with no matching source is excluded.
      const sources = [...new Set(entry.sources)]
        .map((t) => policies.find((p) => p.title === t))
        .filter((p): p is PolicyText => !!p);
      if (sources.length === 0) return [];

      const verdicts = await checkEntry(entry, markdowns[i], sources, st, deps, signal, counts);
      return verdicts
        .filter((v) => v.verified)
        .map((v): KbSection => {
          const s = entry.sections.find((x) => x.index === v.index)!;
          const p = v.policyTitle ? policies.find((x) => x.title === v.policyTitle) : undefined;
          return {
            id: `kb:${path}#${s.index}`,
            path,
            entryTitle: entry.title,
            heading: s.heading,
            blocks: s.blocks,
            plain: s.plain,
            policy: p ? { kind: p.kind, title: p.title } : null,
          };
        });
    }),
  );

  const sections = perEntry.flat();
  console.log("kb snapshot", { entries: paths.length, checked: counts.checked, reused: counts.reused, sections: sections.length, ms: Date.now() - started });
  return { sections, policies };
}

/**
 * The checked snapshot. Fresh for 10 minutes; after that it keeps serving while a refresh runs, so only the very
 * first load waits. Concurrent first requests share one load. If a refresh fails the previous snapshot keeps
 * serving. With no snapshot, or if the check itself fails, this throws 502 `knowledge_unavailable`: unchecked
 * text is never shown.
 */
export async function policyKnowledge(deps: KbDeps = {}): Promise<Knowledge> {
  const st = state();
  const now = (deps.now ?? Date.now)();

  const refresh = (): Promise<Knowledge> => {
    st.inflight ??= load(st, deps)
      .then((value) => {
        st.snapshot = { at: (deps.now ?? Date.now)(), value };
        st.failedAt = 0;
        return value;
      })
      .catch((e: unknown) => {
        st.failedAt = (deps.now ?? Date.now)();
        throw e instanceof HttpError && e.code === "knowledge_unavailable" ? e : new HttpError(502, "knowledge_unavailable");
      })
      .finally(() => {
        st.inflight = null;
      });
    return st.inflight;
  };

  if (st.snapshot) {
    const fresh = now - st.snapshot.at < KB_POLICY.ttlMs;
    const coolingDown = st.failedAt !== 0 && now - st.failedAt < KB_POLICY.retryAfterMs;
    if (!fresh && !coolingDown) refresh().catch(() => {});
    return st.snapshot.value;
  }
  return refresh();
}
