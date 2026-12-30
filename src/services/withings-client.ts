import { createHash, createHmac } from "node:crypto";
import { URL, URLSearchParams } from "node:url";
import { DEFAULT_LIMIT, MAX_WITHINGS_LIMIT, SERVER_NAME, SERVER_VERSION, WITHINGS_API_BASE_URL, WITHINGS_AUTH_URL, WITHINGS_SIGNATURE_PATH, WITHINGS_TOKEN_PATH } from "../constants.js";
import type { WithingsConfig, WithingsTokenSet } from "../types.js";
import { disabledCacheStatus, type CacheStatus } from "./cache.js";
import { fetchWithCache, getCacheStats } from "./http-cache.js";
import { fetchWithRetry } from "./http-retry.js";
import { redactErrorMessage } from "./redaction.js";
import { TokenStore } from "./token-store.js";

export interface ListParams {
  after?: string;
  before?: string;
  page?: number;
  offset?: number;
  cursor?: string;
  limit?: number;
  all_pages?: boolean;
  max_pages?: number;
}

type WithingsActionParams = Record<string, string | number | boolean | undefined>;

export class WithingsClient {
  private readonly tokenStore: TokenStore;

  constructor(private readonly config: WithingsConfig) {
    this.tokenStore = new TokenStore(config.tokenPath, config.tokenEncryptionKey);
  }

  authUrl(state?: string, scopes?: string[]): string {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: (scopes?.length ? scopes : this.config.scopes).join(",")
    });
    if (state) params.set("state", state);
    return `${WITHINGS_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(input: string): Promise<{ ok: true; token_path: string; scope?: string; expires_at?: number }> {
    const code = this.extractCode(input);
    const tokens = await this.requestTokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri
    });
    const redirectScope = this.extractScope(input);
    await this.tokenStore.withLock(async () => this.tokenStore.write({ ...tokens, scope: tokens.scope ?? redirectScope }));
    return { ok: true, token_path: this.config.tokenPath, scope: tokens.scope ?? redirectScope, expires_at: tokens.expires_at };
  }

  async get(path: string, params?: WithingsActionParams): Promise<unknown> {
    return this.request(path, params);
  }

  async post(path: string, body?: WithingsActionParams): Promise<unknown> {
    return this.request(path, body);
  }

  async revokeAccess(): Promise<{ ok: true; token_path: string; local_tokens_cleared: boolean }> {
    await this.tokenStore.withLock(async () => this.tokenStore.clear());
    return { ok: true, token_path: this.config.tokenPath, local_tokens_cleared: true };
  }

  cacheStatus(): CacheStatus {
    const httpStats = getCacheStats();
    const http_cache = {
      size: httpStats.size,
      hit_count: httpStats.hit_count,
      miss_count: httpStats.miss_count,
      hit_rate: httpStats.hit_rate,
      default_ttl_seconds: 60,
      bypass_env_var: "WITHINGS_NO_CACHE"
    };
    // Authenticated health responses must never read or populate identity-blind caches.
    // Do not even open legacy SQLite files: their rows have no verified account owner.
    return { ...disabledCacheStatus(this.config.cachePath), http_cache };
  }

  async list(path: string, params: ListParams & WithingsActionParams = {}): Promise<{ records: unknown[]; next_page?: number; next_offset?: number; next_cursor?: string; pages_fetched: number }> {
    const limit = Math.min(Math.max(params.limit ?? DEFAULT_LIMIT, 1), MAX_WITHINGS_LIMIT);
    const maxPages = params.all_pages ? Math.max(1, params.max_pages ?? 1) : 1;
    const maxRecords = limit * maxPages;
    // A multi-page operation must never combine records from different accounts.
    // Legacy tokens without identity can still serve a single-page request.
    const paginationUser = params.all_pages && maxPages > 1
      ? normalizeUserId((await this.getValidToken()).userid)
      : undefined;
    if (params.all_pages && maxPages > 1 && !paginationUser) {
      throw new Error("Withings account identity is unavailable for pagination. Re-authorize before retrying.");
    }
    const records: unknown[] = [];
    const canonical = Object.fromEntries(Object.entries(buildListRequestParams(params, 0, limit)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const fingerprint = createHash("sha256").update(path + JSON.stringify(canonical)).digest("base64url");
    let offset = params.offset ?? Math.max(((params.page ?? 1) - 1) * limit, 0);
    let skip = 0;
    if (params.cursor) {
      const cursor = decodeCursor(params.cursor);
      if (cursor.fingerprint !== fingerprint) throw new Error("Withings continuation requires the same endpoint, filters and page size.");
      offset = cursor.offset;
      skip = cursor.skip;
    }
    let pages = 0;
    let nextOffset: number | undefined;
    let nextCursor: string | undefined;

    while (pages < maxPages) {
      const payload = await this.request(path, buildListRequestParams(params, offset, limit), paginationUser);
      const pageRecords = extractRecords(payload);
      if (skip > pageRecords.length) throw new Error("Withings page changed; start the query again.");
      const remaining = maxRecords - records.length;
      const available = pageRecords.slice(skip);
      records.push(...available.slice(0, remaining));
      pages += 1;
      if (available.length > remaining) {
        // A local cap split a vendor page. Refetch that exact page and skip only
        // rows already delivered; never invent a vendor continuation offset.
        nextOffset = undefined;
        nextCursor = encodeCursor({ offset, skip: skip + remaining, fingerprint });
        break;
      }
      if (!extractMore(payload)) { nextOffset = undefined; nextCursor = undefined; break; }
      nextOffset = extractOffset(payload);
      if (nextOffset === undefined || nextOffset <= offset) {
        throw new Error("Withings pagination did not advance; refusing an incomplete collection.");
      }
      nextCursor = encodeCursor({ offset: nextOffset, skip: 0, fingerprint });
      if (!params.all_pages || records.length >= maxRecords) break;
      offset = nextOffset;
      skip = 0;
    }

    // A legacy page number is safe only when it exactly represents the vendor's
    // offset. Never advertise an estimate that can silently skip rows.
    const nextPage = nextOffset !== undefined && nextOffset % limit === 0 ? nextOffset / limit + 1 : undefined;
    return { records, next_page: nextPage, next_offset: nextOffset, next_cursor: nextCursor, pages_fetched: pages };
  }

  private extractCode(input: string): string {
    try {
      const url = new URL(input);
      const code = url.searchParams.get("code");
      if (code) return code;
    } catch {
      // Not a URL; treat as raw code.
    }
    return input;
  }

  private extractScope(input: string): string | undefined {
    try {
      const url = new URL(input);
      return url.searchParams.get("scope") ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async request(path: string, body: WithingsActionParams = {}, expectedUser?: string): Promise<unknown> {
    const token = await this.getValidToken();
    if (expectedUser && normalizeUserId(token.userid) !== expectedUser) {
      throw new Error("Withings account identity changed during pagination. Re-authorize before retrying.");
    }
    const cleanBody = cleanParams(body);
    const url = this.buildUrl(path);
    const response = await this.fetchWithRetry(url, {
      method: "POST",
      headers: this.formHeaders(token.access_token),
      body: new URLSearchParams(stringifyParams(cleanBody)).toString()
    });

    if (await isRejectedToken(response)) {
      const refreshed = await this.refreshToken(true, token);
      const retry = await this.fetchWithRetry(url, {
        method: "POST",
        headers: this.formHeaders(refreshed.access_token),
        body: new URLSearchParams(stringifyParams(cleanBody)).toString()
      });
      return this.parseResponse(retry);
    }

    return this.parseResponse(response);
  }

  private buildUrl(path: string): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    return new URL(`${WITHINGS_API_BASE_URL}${cleanPath}`).toString();
  }

  private async getValidToken(): Promise<WithingsTokenSet> {
    const tokens = await this.tokenStore.read();
    if (!tokens?.access_token) {
      throw new Error("Withings token not found. Run withings-mcp-server auth, or use withings_get_auth_url then withings_exchange_code.");
    }
    const expiresAt = tokens.expires_at ?? 0;
    const shouldRefresh = Boolean(tokens.refresh_token && expiresAt && expiresAt - Math.floor(Date.now() / 1000) < 3600);
    return shouldRefresh ? this.refreshToken(false, tokens) : tokens;
  }

  private async refreshToken(force: boolean, original: WithingsTokenSet): Promise<WithingsTokenSet> {
    return this.tokenStore.withLock(async () => {
      const current = await this.tokenStore.read();
      if (!current?.refresh_token) {
        throw new Error("Withings refresh token not found. Re-authorize with withings-mcp-server auth.");
      }
      const originalUser = normalizeUserId(original.userid);
      if (!originalUser || normalizeUserId(current.userid) !== originalUser) {
        throw new Error("Withings account identity changed or is unavailable. Re-authorize before retrying.");
      }
      if (current.access_token !== original.access_token && current.expires_at && current.expires_at - Math.floor(Date.now() / 1000) >= 3600) return current;
      if (!force && current.expires_at && current.expires_at - Math.floor(Date.now() / 1000) >= 3600) return current;

      const refreshed = await this.requestTokens({ grant_type: "refresh_token", refresh_token: current.refresh_token });
      if (normalizeUserId(refreshed.userid) !== originalUser) {
        throw new Error("Withings refresh account identity changed or is unavailable. Re-authorize before retrying.");
      }
      const next = { ...current, ...refreshed, scope: refreshed.scope ?? current.scope };
      await this.tokenStore.write(next);
      return next;
    });
  }

  private async requestTokens(params: WithingsActionParams): Promise<WithingsTokenSet> {
    const nonce = await this.getNonce();
    const body = {
      action: "requesttoken",
      client_id: this.config.clientId,
      ...params,
      nonce
    };
    const signed = { ...body, signature: this.sign(body) };
    const response = await this.fetchWithRetry(this.buildUrl(WITHINGS_TOKEN_PATH), {
      method: "POST",
      headers: this.publicFormHeaders(),
      body: new URLSearchParams(stringifyParams(signed)).toString()
    }, true);
    const data = await this.parseResponse(response) as Record<string, unknown>;
    const tokenBody = isObject(data.body) ? data.body : data;
    const expiresIn = typeof tokenBody.expires_in === "number" ? tokenBody.expires_in : undefined;
    if (typeof tokenBody.access_token !== "string" || !tokenBody.access_token ||
        typeof tokenBody.refresh_token !== "string" || !tokenBody.refresh_token ||
        !expiresIn || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new Error("Withings token response was incomplete; saved credentials were preserved.");
    }
    return {
      userid: normalizeUserId(tokenBody.userid),
      access_token: String(tokenBody.access_token ?? ""),
      refresh_token: typeof tokenBody.refresh_token === "string" ? tokenBody.refresh_token : undefined,
      token_type: typeof tokenBody.token_type === "string" ? tokenBody.token_type : undefined,
      scope: Array.isArray(tokenBody.scope) ? tokenBody.scope.join(",") : typeof tokenBody.scope === "string" ? tokenBody.scope : undefined,
      expires_in: expiresIn,
      expires_at: expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : undefined
    };
  }

  private async getNonce(): Promise<string> {
    const timestamp = Math.round(Date.now() / 1000);
    const body = { action: "getnonce", client_id: this.config.clientId, timestamp };
    const signed = { ...body, signature: this.sign(body) };
    const response = await this.fetchWithRetry(this.buildUrl(WITHINGS_SIGNATURE_PATH), {
      method: "POST",
      headers: this.publicFormHeaders(),
      body: new URLSearchParams(stringifyParams(signed)).toString()
    });
    const payload = await this.parseResponse(response) as Record<string, unknown>;
    const bodyPayload = isObject(payload.body) ? payload.body : payload;
    const nonce = bodyPayload.nonce;
    if (typeof nonce !== "string" || !nonce) throw new Error("Withings nonce response did not include a nonce.");
    return nonce;
  }

  private sign(params: WithingsActionParams): string {
    const values = Object.keys(params)
      .filter((key) => ["action", "client_id", "nonce", "timestamp"].includes(key))
      .sort()
      .map((key) => params[key])
      .join(",");
    return createHmac("sha256", this.config.clientSecret).update(values).digest("hex");
  }

  private formHeaders(accessToken: string): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "Accept-Language": "en_US",
      "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`
    };
  }

  private publicFormHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "Accept-Language": "en_US",
      "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`
    };
  }

  private async parseResponse(response: Response): Promise<unknown> {
    const text = await response.text();
    const payload = text ? safeJson(text) : null;
    if (!response.ok) {
      const details = payload && typeof payload === "object" ? JSON.stringify(payload) : text;
      throw new Error(`Withings API HTTP ${response.status}: ${redactErrorMessage(details || response.statusText)}`);
    }
    if (isObject(payload) && typeof payload.status === "number" && payload.status !== 0) {
      throw new Error(`Withings API status ${payload.status}: ${redactErrorMessage(JSON.stringify(payload))}`);
    }
    return payload ?? {};
  }

  private async fetchWithRetry(url: string, init: RequestInit, noRetry = false): Promise<Response> {
    // A signed token request contains a single-use nonce and authorization code
    // or rotating refresh credential. Never blindly replay that same payload.
    const retryWrappedFetch = (u: string, i?: RequestInit) => fetchWithRetry(u, i ?? {}, noRetry ? { noRetry: true } : {});
    return fetchWithCache(url, init, {
      defaultTtlSeconds: 60,
      envVarBypass: "WITHINGS_NO_CACHE",
      innerFetch: retryWrappedFetch
    });
  }
}

const INTERNAL_LIST_PARAM_KEYS = new Set([
  "after",
  "before",
  "page",
  "offset",
  "cursor",
  "limit",
  "all_pages",
  "max_pages",
  "privacy_mode",
  "response_format"
]);

// Withings is inconsistent across actions (same class of vendor bug as Polar #4):
// - getmeas / sleep get / heart list → startdate/enddate as Unix epoch seconds
// - getactivity / getworkouts / sleep getsummary → startdateymd/enddateymd as YYYY-MM-DD
// Sending epoch params to ymd endpoints is ignored or rejected, so filters silently drop.
const YMD_DATE_ACTIONS = new Set(["getactivity", "getworkouts", "getsummary"]);

export type WithingsDateParamStyle = "epoch" | "ymd";

export function dateParamStyleForAction(action: unknown): WithingsDateParamStyle {
  return typeof action === "string" && YMD_DATE_ACTIONS.has(action) ? "ymd" : "epoch";
}

function buildListRequestParams(params: ListParams & WithingsActionParams, offset: number, limit: number): WithingsActionParams {
  return {
    ...pickUpstreamParams(params),
    ...withingsDateRange(params),
    offset,
    limit
  };
}

function pickUpstreamParams(params: WithingsActionParams): WithingsActionParams {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !INTERNAL_LIST_PARAM_KEYS.has(key))) as WithingsActionParams;
}

function withingsDateRange(params: ListParams & WithingsActionParams): Record<string, string | number> {
  const style = dateParamStyleForAction(params.action);
  if (style === "ymd") {
    const range: Record<string, string> = {};
    if (params.after) range.startdateymd = toYmdDate(params.after, "after");
    if (params.before) range.enddateymd = toYmdDate(params.before, "before");
    if (range.startdateymd && range.enddateymd && range.startdateymd > range.enddateymd) {
      throw new Error("Invalid Withings date range: after must be earlier than before.");
    }
    return range;
  }

  const range: Record<string, number> = {};
  if (params.after) range.startdate = toEpochSeconds(params.after, "after");
  if (params.before) range.enddate = toEpochSeconds(params.before, "before");
  if (range.startdate !== undefined && range.enddate !== undefined && range.startdate > range.enddate) {
    throw new Error("Invalid Withings date range: after must be earlier than before.");
  }
  return range;
}

function toYmdDate(value: string, field: "after" | "before"): string {
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})(?:$|[Tt ])/);
  if (match) {
    const date = match[1];
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new Error(`Invalid Withings ${field} filter: ${value}`);
    }
    return date;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid Withings ${field} filter: use YYYY-MM-DD or an ISO 8601 date-time, for example 2026-06-09 or 2026-06-09T00:00:00Z.`);
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function toEpochSeconds(value: string, field: "after" | "before"): number {
  const trimmed = value.trim();
  // Date-only bounds expand to start/end of UTC day so a plain before=YYYY-MM-DD keeps the final day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = field === "before" ? "T23:59:59Z" : "T00:00:00Z";
    return Math.floor(Date.parse(`${trimmed}${suffix}`) / 1000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid Withings ${field} filter: use YYYY-MM-DD or an ISO 8601 date-time with timezone, for example 2026-06-09 or 2026-06-09T00:00:00Z.`);
  }
  return Math.floor(parsed / 1000);
}

function extractRecords(payload: unknown): unknown[] {
  if (!isObject(payload) || payload.status !== 0) {
    throw new Error("Withings response did not include a successful collection envelope.");
  }
  const body = "body" in payload ? payload.body : payload;
  if (Array.isArray(body)) return body;
  if (!isObject(body)) throw new Error("Withings response did not include a recognized collection.");
  for (const key of ["series", "measuregrps", "activities", "workouts", "sleep", "heart", "devices", "records"]) {
    if (Array.isArray(body[key])) return body[key] as unknown[];
  }
  throw new Error("Withings response did not include a recognized collection.");
}

function extractMore(payload: unknown): boolean {
  const body = isObject(payload) && isObject(payload.body) ? payload.body : payload;
  return isObject(body) && (body.more === true || body.more === 1);
}

function extractOffset(payload: unknown): number | undefined {
  const body = isObject(payload) && isObject(payload.body) ? payload.body : payload;
  return isObject(body) && typeof body.offset === "number" && Number.isSafeInteger(body.offset) && body.offset >= 0
    ? body.offset : undefined;
}

function cleanParams(input: WithingsActionParams): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== "")) as Record<string, string | number | boolean>;
}

function stringifyParams(input: Record<string, string | number | boolean | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]));
}

// Withings reports an invalid or expired access token as HTTP 401 or JSON
// status 100, 101, 102, 200 or 401. Other statuses are not token failures.
const REJECTED_TOKEN_STATUSES = new Set([100, 101, 102, 200, 401]);

async function isRejectedToken(response: Response): Promise<boolean> {
  if (response.status === 401) return true;
  if (!response.ok) return false;
  const payload = await response.clone().json().catch(() => null);
  return isObject(payload) && typeof payload.status === "number" && REJECTED_TOKEN_STATUSES.has(payload.status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function normalizeUserId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  return undefined;
}

interface ListCursor { offset: number; skip: number; fingerprint: string }
function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
function decodeCursor(value: string): ListCursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!isObject(cursor) || Object.keys(cursor).sort().join(",") !== "fingerprint,offset,skip" ||
        !Number.isSafeInteger(cursor.offset) || Number(cursor.offset) < 0 ||
        !Number.isSafeInteger(cursor.skip) || Number(cursor.skip) < 0 || typeof cursor.fingerprint !== "string") throw new Error();
    return cursor as unknown as ListCursor;
  } catch { throw new Error("Invalid Withings continuation cursor."); }
}
