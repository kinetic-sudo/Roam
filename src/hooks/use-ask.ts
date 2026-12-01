// src/hooks/use-ask.ts
// "Ask about this stay" answers come from the server: POST /api/ask { slug, question } -> { cards, topics }.
import { useAuth } from "@clerk/expo";
import { useCallback, useEffect, useRef } from "react";

import type { AnswerCard } from "@/lib/ask";

export interface AskAnswer {
  cards: AnswerCard[];
  /** The server's passage ids (`kb:<path>#<n>`, `stay:<key>`): for analytics, never shown. */
  topics: string[];
}

/** Carries the HTTP status (0 when the request never got one: no network, or the 10 s timeout). */
export class AskError extends Error {
  constructor(readonly status: number) {
    super(`ask failed (${status})`);
    this.name = "AskError";
  }
}

const TIMEOUT_MS = 10_000;

// Session cache: the same question about the same stay is answered once. Failures are never cached.
const cache = new Map<string, AskAnswer>();
const keyOf = (slug: string, question: string) => `${slug}\n${question}`;

/**
 * Returns `ask(slug, question, signal)`. Posts with the Clerk session token as a bearer token, gives up after
 * 10 s, and throws on any non-200: the screen then answers from its local keyword match instead.
 * An abort through `signal` (the screen closing) is rethrown as is.
 */
export function useAsk() {
  const { getToken } = useAuth();
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  });

  return useCallback(async (slug: string, question: string, signal?: AbortSignal): Promise<AskAnswer> => {
    const q = question.trim();
    const key = keyOf(slug, q);
    const hit = cache.get(key);
    if (hit) return hit;

    // `AbortSignal.timeout` is not available everywhere in React Native: time out by hand.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) controller.abort();

    try {
      const token = await getTokenRef.current();
      if (!token) throw new AskError(401);
      const res = await fetch("/api/ask", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ slug, question: q }),
        signal: controller.signal,
      });
      if (!res.ok) throw new AskError(res.status);
      const answer = (await res.json()) as AskAnswer;
      cache.set(key, answer);
      return answer;
    } catch (e) {
      if (e instanceof AskError) throw e;
      if (signal?.aborted && !timedOut) throw e; // the screen closed
      throw new AskError(0);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }, []);
}
