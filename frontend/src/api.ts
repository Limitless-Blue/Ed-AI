const BASE = "/api";

export async function fetchJSON<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

export async function postJSON<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

export class AIRequestError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

export function aiErrorCode(error: unknown): string {
  return error instanceof AIRequestError ? error.code : "CONNECTION_LOST";
}

async function responseError(res: Response): Promise<AIRequestError> {
  try {
    const { detail } = await res.json();
    if (typeof detail?.code === "string") return new AIRequestError(detail.code);
  } catch { /* The server may return a non-JSON error response. */ }
  if (res.status === 429) return new AIRequestError("RATE_LIMIT");
  if (res.status === 401 || res.status === 403) return new AIRequestError("AUTHENTICATION_FAILED");
  return new AIRequestError("SERVICE_UNAVAILABLE");
}

export async function postAIJSON<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await responseError(res);
  return res.json();
}

/** Read complete SSE lines, including responses split across network chunks. */
export async function streamAIMessage(
  path: string,
  payload: unknown,
  onToken: (token: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) throw await responseError(res);
  if (!res.body) throw new AIRequestError("SERVICE_UNAVAILABLE");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
      } else {
        buffer += decoder.decode(value, { stream: true });
      }

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (done && buffer) lines.push(buffer);

      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trimStart();
        if (data === "[DONE]") return;

        const event: { token?: string; error?: string } = JSON.parse(data);
        if (typeof event.error === "string") throw new AIRequestError(event.error);
        if (typeof event.token !== "string") continue;
        if (event.token === "\x00RATE_LIMIT") throw new AIRequestError("RATE_LIMIT");
        if (event.token.startsWith("\x00ERROR:")) {
          throw new AIRequestError(event.token.slice(7));
        }
        onToken(event.token);
      }

      if (done) break;
    }
    throw new AIRequestError("CONNECTION_LOST");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function streamTutorMessage(
  payload: { message: string; socratic_mode: boolean; context: object },
  onToken: (token: string) => void,
  onError?: (msg: string) => void,
): Promise<void> {
  try {
    await streamAIMessage("/tutor/message", payload, onToken);
  } catch (error) {
    onError?.(aiErrorCode(error));
  }
}
