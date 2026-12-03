import { PRIVACY_ACK_REQUIRED } from '@beh/shared';
import { parseRetryAfter } from './countdown.ts';

export type ApiError =
  | { kind: 'unauthorized' }
  | { kind: 'privacy' }
  | { kind: 'forbidden' }
  | { kind: 'notFound' }
  | { kind: 'invalid' }
  /** 409 with a problem type the caller acts on (e.g. PLACEMENT_STALE); plain 409 is invalid. */
  | { kind: 'conflict'; type: string }
  | { kind: 'limited'; retryAfter: number }
  | { kind: 'server' }
  | { kind: 'network' };

export type ApiResult =
  | { ok: true; status: number; data: unknown }
  | { ok: false; error: ApiError };

/** Maps a non-2xx answer to what the UI must do. O(1). */
export function classify(
  status: number,
  retryAfter: string | null,
  problemType: string | undefined,
  nowMs: number,
): ApiError {
  if (status === 401) return { kind: 'unauthorized' };
  if (status === 403) {
    return problemType === PRIVACY_ACK_REQUIRED ? { kind: 'privacy' } : { kind: 'forbidden' };
  }
  if (status === 404) return { kind: 'notFound' };
  if (status === 429) return { kind: 'limited', retryAfter: parseRetryAfter(retryAfter, nowMs) };
  if (status === 409 && problemType && problemType !== 'about:blank') {
    return { kind: 'conflict', type: problemType };
  }
  if (status >= 400 && status < 500) return { kind: 'invalid' };
  return { kind: 'server' };
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  /**
   * A 401 here means the session ended (default). Sign-in calls set false: their 401 is a wrong
   * code, not a lost session.
   */
  session?: boolean;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

let onUnauthorized: () => void = () => undefined;
/** The app's single "session ended → back to sign-in" handler (FR-02). */
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}
/** A non-JSON call (a file download) found the session ended: same handler. */
export function sessionEnded(): void {
  clearPrefetched();
  onUnauthorized();
}

async function readJson(res: Response): Promise<unknown> {
  const type = res.headers.get('content-type') ?? '';
  if (res.status === 204 || !/json/.test(type)) return undefined;
  return res.json();
}

/** A prefetched answer is used only this soon after it was asked for. */
export const PREFETCH_TTL_MS = 10_000;
const prefetched = new Map<string, { at: number; result: Promise<ApiResult> }>();

/**
 * Starts a GET now (NFR-11, FIX-28): the next request() for the same path takes this answer,
 * once, within PREFETCH_TTL_MS, instead of asking again. Used when /session has answered and the
 * first view's data can travel with its chunk rather than after it.
 */
export function prefetch(path: string): void {
  prefetched.set(path, { at: Date.now(), result: send(path, {}, fetch) });
}

/**
 * Gate delta L4 (FR-02): drops every prefetched answer. A prefetch belongs to the session that
 * asked for it, so sign-out, a new sign-in and a 401 clear it (never handed to another user). O(n).
 */
export function clearPrefetched(): void {
  prefetched.clear();
}

function takePrefetched(path: string): Promise<ApiResult> | undefined {
  const hit = prefetched.get(path);
  if (!hit) return undefined;
  prefetched.delete(path);
  return Date.now() - hit.at < PREFETCH_TTL_MS ? hit.result : undefined;
}

/** Calls the API under /api/v1. Never throws: network and parse failures become errors. */
export function request(
  path: string,
  opts: RequestOptions = {},
  fetchImpl: FetchLike = fetch,
): Promise<ApiResult> {
  const early = (opts.method ?? 'GET') === 'GET' ? takePrefetched(path) : undefined;
  return early ?? send(path, opts, fetchImpl);
}

async function send(path: string, opts: RequestOptions, fetchImpl: FetchLike): Promise<ApiResult> {
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin' };
  if (opts.body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetchImpl(`/api/v1${path}`, init);
  } catch {
    return { ok: false, error: { kind: 'network' } };
  }
  let data: unknown;
  try {
    data = await readJson(res);
  } catch {
    return { ok: false, error: { kind: 'server' } };
  }
  if (res.ok) return { ok: true, status: res.status, data };
  const type = (data as { type?: unknown } | undefined)?.type;
  const error = classify(
    res.status,
    res.headers.get('retry-after'),
    typeof type === 'string' ? type : undefined,
    Date.now(),
  );
  if (error.kind === 'unauthorized' && opts.session !== false) {
    clearPrefetched();
    onUnauthorized();
  }
  return { ok: false, error };
}

/** A shared Zod schema, seen only through its safeParse. */
export interface Parser<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

/** Calls the API and validates the answer; a malformed answer counts as a server error. */
export async function call<T>(
  path: string,
  schema: Parser<T>,
  opts: RequestOptions,
  fetchImpl?: FetchLike,
): Promise<{ ok: true; value: T } | { ok: false; error: ApiError }> {
  const res = await request(path, opts, fetchImpl);
  if (!res.ok) return res;
  const out = schema.safeParse(res.data);
  return out.success ? { ok: true, value: out.data } : { ok: false, error: { kind: 'server' } };
}
