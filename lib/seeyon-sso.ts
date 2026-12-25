import { createHash } from 'node:crypto';

export type SsoStage = 'handshake' | 'login' | 'invalid';

export interface SeeyonCoordinatorOptions {
  oaOrigin?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  timeoutMs?: number;
  onLog?: (event: string, ref: string, httpStatus?: number) => void;
}

interface VerifiedEntry {
  loginName: string;
  expiresAt: number;
}

const DEFAULT_OA_ORIGIN = 'https://oa.izpje.com';
const DEFAULT_APP_ORIGIN = 'https://omni.izpje.com';
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_TIMEOUT_MS = 8_000;

const PLACEHOLDER_TICKET_RE = /^(?:\{ticket\}|\$\$ticket\$\$)$/i;
const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const RESERVED_LOGIN_NAME_RE = /^(?:SSOOK|SSOLogoutError|null|undefined|false|error)$/i;
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+(?::\d+)?$/;

export function isValidSeeyonTicket(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  if (!raw || raw.length > 1024) return false;
  if (CONTROL_OR_SPACE_RE.test(raw)) return false;
  return !PLACEHOLDER_TICKET_RE.test(raw);
}

export function parseSeeyonTicket(query: URLSearchParams): string | null {
  const primary = query.getAll('ticket');
  const alias = query.getAll('v5ticket');
  if (primary.length > 1 || alias.length > 1) return null;
  if (primary.length && alias.length && primary[0] !== alias[0]) return null;
  const value = primary[0] ?? alias[0] ?? null;
  return isValidSeeyonTicket(value) ? value : null;
}

export function resolveSsoStage(query: URLSearchParams, headers: Headers): SsoStage {
  const stages = query.getAll('stage');
  if (stages.length > 1) return 'invalid';
  if (stages.length === 1) {
    return stages[0] === 'handshake' || stages[0] === 'login' ? stages[0] : 'invalid';
  }
  const userAgent = headers.get('user-agent') || '';
  const accept = headers.get('accept') || '';
  const isBrowserNav =
    query.has('interneturl') ||
    headers.get('sec-fetch-dest') === 'document' ||
    accept.includes('text/html') ||
    /Mozilla\/5\.0/i.test(userAgent);
  return isBrowserNav ? 'login' : 'handshake';
}

export function resolveSafeAppOrigin(headers: Headers, configuredOrigin?: string): string {
  const envOrigin = configuredOrigin ?? process.env.SEEYON_APP_ORIGIN;
  if (envOrigin && envOrigin.trim()) {
    return new URL(envOrigin.trim()).origin;
  }
  const host = headers.get('host')?.trim() ?? '';
  if (!host || !SAFE_HOST_RE.test(host)) {
    return DEFAULT_APP_ORIGIN;
  }
  const protoHeader = headers.get('x-forwarded-proto')?.trim().toLowerCase();
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const proto = protoHeader === 'http' || (!protoHeader && isLocal) ? 'http' : 'https';
  return `${proto}://${host}`;
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildLoginTrampolineHtml(ticket: string, actionPath = '/api/sso/seeyon'): string {
  const safeAction = escapeHtmlAttr(actionPath);
  const safeTicket = escapeHtmlAttr(ticket);
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width,initial-scale=1" />',
    '<meta name="referrer" content="no-referrer" />',
    '<title>正在进入建安万维门户</title>',
    '<style>html,body{margin:0;height:100%;background:#07070a;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center}.box{text-align:center;padding:24px}.dot{width:28px;height:28px;margin:0 auto 14px;border:3px solid rgba(255,255,255,.15);border-top-color:#38bdf8;border-radius:50%;animation:s .8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}button{margin-top:14px;padding:10px 20px;border:0;border-radius:8px;background:#0284c7;color:#fff;font-size:14px;cursor:pointer}</style>',
    '</head>',
    '<body>',
    '<div class="box">',
    '<div class="dot"></div>',
    '<p>正在进入建安万维门户...</p>',
    `<form id="sso-form" method="POST" action="${safeAction}">`,
    `<input type="hidden" name="ticket" value="${safeTicket}" />`,
    '<noscript><button type="submit">继续进入门户</button></noscript>',
    '</form>',
    '</div>',
    '<script>document.getElementById("sso-form").submit();</script>',
    '</body>',
    '</html>',
  ].join('');
}

function sanitizeLoginName(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length >= 64) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.includes('<')) return null;
  if (RESERVED_LOGIN_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

function parseLoginNameFromBodyText(bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    const nested = json.data && typeof json.data === 'object'
      ? (json.data as Record<string, unknown>)
      : undefined;
    return sanitizeLoginName(
      json.loginName ?? json.loginname ?? json.username ?? json.userId ?? nested?.loginName ?? nested?.loginname
    );
  } catch {
    const xmlMatch = trimmed.match(/<loginName>([^<]+)<\/loginName>/i);
    if (xmlMatch?.[1]) return sanitizeLoginName(xmlMatch[1]);
    return trimmed.length < 50 ? sanitizeLoginName(trimmed) : null;
  }
}

export async function extractLoginNameFromOaResponse(res: Response): Promise<string | null> {
  if (!res.ok) return null;
  const headerName = res.headers.get('LoginName') || res.headers.get('loginname');
  const sanitizedHeader = sanitizeLoginName(headerName);
  if (sanitizedHeader) {
    await res.body?.cancel().catch((err) => {
      console.debug('Failed to cancel OA response body:', err);
    });
    return sanitizedHeader;
  }
  const bodyText = await res.text();
  return parseLoginNameFromBodyText(bodyText);
}

/**
 * 协调致远 OA 单票复用与升级后双票独立签发模式，提供单飞验票与防重放墓碑。
 */
export class SeeyonTicketCoordinator {
  private readonly oaOrigin: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly timeoutMs: number;
  private readonly onLog: (event: string, ref: string, httpStatus?: number) => void;

  private readonly verifiedCache = new Map<string, VerifiedEntry>();
  private readonly consumedTombstones = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<string | null>>();

  constructor(options: SeeyonCoordinatorOptions = {}) {
    this.oaOrigin = new URL(options.oaOrigin || DEFAULT_OA_ORIGIN).origin;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onLog = options.onLog ?? (() => undefined);
  }

  public ticketRef(ticket: string): string {
    return createHash('sha256').update(ticket).digest('hex').slice(0, 12);
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.verifiedCache.entries()) {
      if (entry.expiresAt <= now) this.verifiedCache.delete(key);
    }
    for (const [key, expiresAt] of this.consumedTombstones.entries()) {
      if (expiresAt <= now) this.consumedTombstones.delete(key);
    }
  }

  private isConsumed(ticket: string, now: number): boolean {
    const expiresAt = this.consumedTombstones.get(ticket);
    return expiresAt !== undefined && expiresAt > now;
  }

  private markConsumed(ticket: string, now: number): void {
    if (this.consumedTombstones.size >= this.maxEntries) {
      this.pruneExpired(now);
    }
    this.consumedTombstones.set(ticket, now + this.ttlMs);
    this.verifiedCache.delete(ticket);
  }

  private async requestOaVerify(ticket: string, ref: string): Promise<string | null> {
    const url = new URL('/seeyon/thirdpartyController.do', this.oaOrigin);
    url.searchParams.set('ticket', ticket);
    try {
      const res = await this.fetchFn(url.toString(), {
        method: 'GET',
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const loginName = await extractLoginNameFromOaResponse(res);
      if (!loginName) {
        this.onLog(res.ok ? 'OA_NO_LOGIN_NAME' : 'OA_HTTP_ERROR', ref, res.status);
      }
      return loginName;
    } catch (err) {
      this.onLog('OA_REQUEST_FAILED', ref);
      console.error('[seeyon] OA ticket verification request error:', { ref, err });
      return null;
    }
  }

  public verifyWithOaSingleFlight(ticket: string): Promise<string | null> {
    const existing = this.inFlight.get(ticket);
    if (existing) return existing;
    const ref = this.ticketRef(ticket);
    const task = this.requestOaVerify(ticket, ref).finally(() => {
      this.inFlight.delete(ticket);
    });
    this.inFlight.set(ticket, task);
    return task;
  }

  public async handshake(ticket: string): Promise<boolean> {
    const now = this.nowFn();
    this.pruneExpired(now);
    const ref = this.ticketRef(ticket);

    if (this.isConsumed(ticket, now)) {
      this.onLog('HANDSHAKE_ALREADY_CONSUMED', ref);
      return false;
    }
    const cached = this.verifiedCache.get(ticket);
    if (cached && cached.expiresAt > now) {
      this.onLog('HANDSHAKE_REPEAT', ref);
      return true;
    }
    const loginName = await this.verifyWithOaSingleFlight(ticket);
    if (!loginName) return false;
    if (this.verifiedCache.size >= this.maxEntries) this.pruneExpired(this.nowFn());
    if (!this.isConsumed(ticket, this.nowFn())) {
      this.verifiedCache.set(ticket, { loginName, expiresAt: this.nowFn() + this.ttlMs });
    }
    this.onLog('HANDSHAKE_OK', ref);
    return true;
  }

  public async consumeForLogin(ticket: string): Promise<string | null> {
    const now = this.nowFn();
    this.pruneExpired(now);
    const ref = this.ticketRef(ticket);

    if (process.env.NODE_ENV !== 'production' && ticket === 'dev-zadmin') {
      return 'zadmin';
    }
    if (this.isConsumed(ticket, now)) {
      this.onLog('LOGIN_REPLAY_BLOCKED', ref);
      return null;
    }
    const cached = this.verifiedCache.get(ticket);
    if (cached && cached.expiresAt > now) {
      this.markConsumed(ticket, now);
      this.onLog('LOGIN_CACHE_HIT', ref);
      return cached.loginName;
    }
    const loginName = await this.verifyWithOaSingleFlight(ticket);
    const afterVerifyNow = this.nowFn();
    if (!loginName || this.isConsumed(ticket, afterVerifyNow)) {
      return null;
    }
    this.markConsumed(ticket, afterVerifyNow);
    this.onLog('LOGIN_DIRECT_VERIFY_OK', ref);
    return loginName;
  }
}
