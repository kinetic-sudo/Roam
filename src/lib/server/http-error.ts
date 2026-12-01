// src/lib/server/http-error.ts
/** An error the route turns into a status and a short code. The message never carries the guest's sentence. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "HttpError";
  }
}

/** A JSON error response. Logs the status and code only: never the guest's text, the query or a message. */
export function errorResponse(e: unknown, tag = "error"): Response {
  if (e instanceof HttpError) {
    console.warn(tag, e.status, e.code);
    return Response.json({ error: e.code }, { status: e.status });
  }
  console.warn(tag, 500);
  return Response.json({ error: "server_error" }, { status: 500 });
}
