export class SafeServiceError extends Error {
  readonly status: number;
  readonly service: string;

  constructor(service: string, status: number, detail: string) {
    super(`${service} request failed (${status}): ${detail}`);
    this.name = 'SafeServiceError';
    this.status = status;
    this.service = service;
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
const GET_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_ERROR_DETAIL_LENGTH = 300;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export async function safeServiceRequest<T>({
  service,
  url,
  apiKey,
  method = 'GET',
  body,
  allowNotFound = false,
}: {
  service: string;
  url: string;
  apiKey: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  /** Return undefined instead of throwing when the service answers 404. */
  allowNotFound?: boolean;
}): Promise<T> {
  // Only idempotent reads are retried. A POST is never retried here, because
  // the service may have stored the proposal even if the response was lost.
  const attempts = method === 'GET' ? GET_ATTEMPTS : 1;

  for (let attempt = 1; ; attempt += 1) {
    const canRetry = attempt < attempts;
    let response: Response;
    let text: string;

    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      if (canRetry) {
        await delay(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }

      throw new SafeServiceError(service, 0, networkErrorDetail(error));
    }

    if (response.status === 404 && allowNotFound) {
      return undefined as T;
    }

    if (!response.ok) {
      if (canRetry && RETRYABLE_STATUSES.has(response.status)) {
        await delay(retryDelay(response, attempt));
        continue;
      }

      const payload = text ? parseJson(text) : undefined;
      throw new SafeServiceError(
        service,
        response.status,
        truncateDetail(
          errorDetail(payload, response.statusText || 'request failed')
        )
      );
    }

    return (text ? parseJson(text) : undefined) as T;
  }
}

function retryDelay(response: Response, attempt: number) {
  const retryAfter = Number(response.headers.get('retry-after'));

  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS);
  }

  return RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function networkErrorDetail(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return `request timed out after ${REQUEST_TIMEOUT_MS} ms`;
  }

  return truncateDetail(
    error instanceof Error && error.message ? error.message : 'network error'
  );
}

function truncateDetail(detail: string) {
  return detail.length > MAX_ERROR_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}...`
    : detail;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorDetail(payload: unknown, fallback: string) {
  if (!payload || typeof payload !== 'object') {
    return typeof payload === 'string' && payload ? payload : fallback;
  }

  const record = payload as Record<string, unknown>;

  if (typeof record.detail === 'string') {
    return record.detail;
  }

  if (Array.isArray(record.detail)) {
    return record.detail.map(formatDetailItem).join('; ');
  }

  // Safe returns 429 rate-limit and quota errors as {"error_msg": "..."}.
  if (typeof record.error_msg === 'string') {
    return record.error_msg;
  }

  if (typeof record.message === 'string') {
    return record.message;
  }

  if (typeof record.data === 'string') {
    return record.data;
  }

  return fallback;
}

function formatDetailItem(item: unknown) {
  if (!item || typeof item !== 'object' || !('msg' in item)) {
    return JSON.stringify(item);
  }

  const message = String(item.msg);
  const location =
    'loc' in item && Array.isArray(item.loc) ? item.loc.map(String).join('.') : '';

  return location ? `${location}: ${message}` : message;
}
