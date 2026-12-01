// src/lib/server/ask-request.ts
// The body of POST /api/ask, validated before anything is read from it. The slug becomes a GROQ param, the question
// only ever goes into Jev's state.
import { z } from "zod";

export const askRequestSchema = z
  .object({
    slug: z.string().min(1).max(96).regex(/^[a-z0-9-]+$/),
    question: z.string().trim().min(1).max(300),
  })
  .strict();

export type AskRequestBody = z.infer<typeof askRequestSchema>;
