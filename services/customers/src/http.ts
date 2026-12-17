/**
 * JSON over HTTPS with timeouts and retries (429, 5xx, honoring Retry-After).
 * Unlike the connectors' helper, errors never quote the response body: in a
 * contact feed the body can hold names and emails, and errors reach the logs.
 */
export class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`HTTP ${status} from ${new URL(url).host}${new URL(url).pathname}`);
    this.name = "HttpError";
  }
}

export interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function delayMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 60_000);
  return Math.min(500 * 2 ** attempt, 30_000);
}

export async function requestJson<T>(url: string, opts: RequestOptions = {}): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = opts.maxRetries ?? 5;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
        headers: { Accept: "application/json", ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }), ...opts.headers },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (attempt < maxRetries) {
        await sleep(delayMs(attempt, null));
        continue;
      }
      throw new Error(`request to ${new URL(url).host} failed: ${err instanceof Error ? err.name : "error"}`);
    }
    clearTimeout(timer);
    if (res.ok) return (await res.json()) as T;
    if (RETRYABLE.has(res.status) && attempt < maxRetries) {
      await sleep(delayMs(attempt, res.headers.get("retry-after")));
      continue;
    }
    throw new HttpError(res.status, url);
  }
}
