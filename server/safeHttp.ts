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

export async function safeServiceRequest<T>({
  service,
  url,
  apiKey,
  method = 'GET',
  body,
}: {
  service: string;
  url: string;
  apiKey: string;
  method?: 'GET' | 'POST';
  body?: unknown;
}): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const payload = text ? parseJson(text) : undefined;

  if (!response.ok) {
    throw new SafeServiceError(
      service,
      response.status,
      errorDetail(payload, response.statusText || 'request failed')
    );
  }

  return payload as T;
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
