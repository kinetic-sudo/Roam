// src/app/api/ask+api.ts
// POST /api/ask  { slug, question }  ->  { cards, topics }
// Answers a guest's question about one stay from checked text: the stay's own rules and cancellation summary, and
// the verified Knowledge Base sections. Checks the Clerk session, reads the stay from the public CDN (the slug is
// a param) and the checked Knowledge Base snapshot, and asks Jev (one request) which passages answer the question.
// Errors: 401 no session, 400 bad body, 404 stay_not_found, 502 stay_unavailable / knowledge_unavailable /
// jev_failed. The question is never logged and never goes into GROQ.
import { ASK_STAY_QUERY } from "@/lib/queries";
import { sanityQuery } from "@/lib/sanity";

import { askRequestSchema } from "@/lib/server/ask-request";
import { requireSession } from "@/lib/server/auth";
import { HttpError, errorResponse } from "@/lib/server/http-error";
import { answerQuestion, type AskStay } from "@/lib/server/policy-answers";
import { policyKnowledge } from "@/lib/server/policy-kb";

const ROUTE_TIMEOUT_MS = 25_000;

export async function POST(request: Request): Promise<Response> {
  try {
    await requireSession(request);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new HttpError(400, "bad_request");
    }
    const parsed = askRequestSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "bad_request");
    const { slug, question } = parsed.data;

    const signal = AbortSignal.timeout(ROUTE_TIMEOUT_MS);
    const started = Date.now();
    // The stay and the checked snapshot load together. The snapshot is cached, so after the first request it is free.
    const [stayResult, knowledgeResult] = await Promise.allSettled([
      sanityQuery<AskStay | null>(ASK_STAY_QUERY, { slug }, signal),
      policyKnowledge(),
    ]);
    if (stayResult.status === "rejected")
      throw new HttpError(502, "stay_unavailable");
    if (!stayResult.value) throw new HttpError(404, "stay_not_found");
    if (knowledgeResult.status === "rejected") throw knowledgeResult.reason;
    const kbMs = Date.now() - started;

    let answer;
    const jevStarted = Date.now();
    try {
      answer = await answerQuestion(
        question,
        stayResult.value,
        knowledgeResult.value,
        signal,
      );
    } catch {
      throw new HttpError(502, "jev_failed");
    }
    // Counts and timings only: never the question.
    console.log("ask", {
      candidates: answer.candidates,
      picked: answer.picked,
      kbMs,
      jevMs: Date.now() - jevStarted,
    });

    return Response.json({ cards: answer.cards, topics: answer.topics });
  } catch (e) {
    return errorResponse(e, "ask error");
  }
}
