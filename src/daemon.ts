import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SteerStore } from './store.js';
import {
  appendProtectedPathRule,
  appendSteeringNote,
  evaluatePostToolUseLoop,
  evaluatePreToolUse,
  loadRuleSet,
} from './rules.js';
import { createGitSnapshot, listGitSnapshots } from './snapshot.js';
import { buildHookResponse, normalizeHookPayload } from './adapters/index.js';
import { renderWebUiHtml } from './web-ui.js';
import type {
  GuardrailDecision,
  HostKind,
  RuntimeConfig,
  SteerLane,
  SteerSource,
} from './types.js';

export function getGlobalStateDir(): string {
  return process.env.GITSTEER_HOME || join(homedir(), '.gitsteer');
}

export function getRuntimeConfigPath(): string {
  return join(getGlobalStateDir(), 'runtime.json');
}

export function getDefaultDbPath(): string {
  return join(getGlobalStateDir(), 'gitsteer.sqlite');
}

export function readRuntimeConfig(): RuntimeConfig | null {
  const path = getRuntimeConfigPath();
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as RuntimeConfig;
  } catch {
    return null;
  }
}

export function getAuthHeaderPath(): string {
  return join(getGlobalStateDir(), 'auth.hdr');
}

export function writeRuntimeConfig(config: RuntimeConfig): void {
  const dir = getGlobalStateDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(getRuntimeConfigPath(), JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  writeFileSync(getAuthHeaderPath(), `Authorization: Bearer ${config.token}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function clearRuntimeConfig(): void {
  for (const path of [getRuntimeConfigPath(), getAuthHeaderPath()]) {
    if (existsSync(path)) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    return tokensEqual(auth.slice('Bearer '.length).trim(), expectedToken);
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.gs_tok && tokensEqual(cookies.gs_tok, expectedToken)) {
    return true;
  }
  return false;
}

function isLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return true;
  return (
    hostHeader === `127.0.0.1:${port}` ||
    hostHeader === `localhost:${port}` ||
    hostHeader === '127.0.0.1' ||
    hostHeader === 'localhost'
  );
}

export interface DaemonOptions {
  port?: number;
  host?: string;
  token?: string;
  dbPath?: string;
  repoRoot?: string;
  persistRuntime?: boolean;
}

export interface RunningDaemon {
  server: Server;
  store: SteerStore;
  config: RuntimeConfig;
  close: () => Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host || '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const token = options.token || randomBytes(24).toString('hex');
  const dbPath = options.dbPath || getDefaultDbPath();
  const repoRoot = options.repoRoot || process.cwd();
  const persistRuntime = options.persistRuntime ?? true;

  const store = new SteerStore(dbPath);
  let boundPort = requestedPort;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort || 80}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (!isLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden host header' });
        return;
      }

      if (method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, { ok: true, service: 'gitsteer' });
        return;
      }

      // Local Web UI: exchange `?t=<token>` for an HttpOnly SameSite=Strict cookie.
      if (method === 'GET' && pathname === '/') {
        const queryTok = url.searchParams.get('t');
        if (queryTok && tokensEqual(queryTok, token)) {
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': `gs_tok=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        if (!isAuthorized(req, token)) {
          res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Unauthorized. Open this UI with `gitsteer ui` so the local token is attached.');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(renderWebUiHtml());
        return;
      }

      if (!isAuthorized(req, token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      // Guardrail & steering hook ingestion endpoint
      const hookMatch = pathname.match(/^\/v1\/hook(-raw)?\/(antigravity|claude-code)$/);
      if (method === 'POST' && hookMatch) {
        const rawOnly = Boolean(hookMatch[1]);
        const hostKind = hookMatch[2] as HostKind;
        const raw = await readJsonBody(req);
        const normalized = normalizeHookPayload(hostKind, raw);
        const effectiveCwd = normalized.cwd || repoRoot;
        const rules = loadRuleSet(effectiveCwd);

        let session = store.upsertSession(normalized.rootSessionId, hostKind, effectiveCwd);
        let guardrail: GuardrailDecision = { action: 'allow' };
        let claimed: ReturnType<SteerStore['claimPending']> = [];

        if (normalized.event === 'SessionStart' || normalized.event === 'PreInvocation') {
          session = store.recordStep(normalized.rootSessionId, hostKind, effectiveCwd);
          claimed = store.claimPending(normalized.rootSessionId);
        } else if (normalized.event === 'PreToolUse') {
          guardrail = evaluatePreToolUse(
            rules,
            normalized.toolName || '',
            normalized.toolArgs,
            effectiveCwd,
            session.stepCount,
          );
          if (guardrail.action === 'deny') {
            store.incrementBlocked(normalized.rootSessionId);
            store.appendAudit(
              normalized.rootSessionId,
              hostKind,
              'guardrail_deny',
              guardrail.reason || 'Blocked tool call',
              { ruleId: guardrail.ruleId, toolName: normalized.toolName },
            );
          } else if (guardrail.action === 'warn') {
            store.incrementWarned(normalized.rootSessionId);
            store.appendAudit(
              normalized.rootSessionId,
              hostKind,
              'guardrail_warn',
              guardrail.reason || 'Warning issued',
              { ruleId: guardrail.ruleId, toolName: normalized.toolName },
            );
          }
          // Claude Code injects context inside PreToolUse; Antigravity checks abort lane here.
          if (hostKind === 'claude-code') {
            claimed = store.claimPending(normalized.rootSessionId);
          } else {
            const pending = store.peekPending(normalized.rootSessionId);
            if (pending.some((s) => s.lane === 'abort' && s.source !== 'peer_note')) {
              claimed = store.claimPending(normalized.rootSessionId);
            }
          }
        } else if (normalized.event === 'PostToolUse') {
          const hasError = Boolean(normalized.toolError && normalized.toolError.trim());
          session = store.recordToolOutcome(
            normalized.rootSessionId,
            hostKind,
            effectiveCwd,
            normalized.toolName || 'unknown',
            hasError,
          );
          guardrail = evaluatePostToolUseLoop(
            rules,
            session.consecutiveErrors,
            normalized.toolName || 'unknown',
          );
          if (guardrail.action === 'warn' && guardrail.steerHint) {
            store.incrementWarned(normalized.rootSessionId);
            store.appendAudit(
              normalized.rootSessionId,
              hostKind,
              'loop_warning',
              guardrail.reason || 'Consecutive error loop detected',
              { consecutiveErrors: session.consecutiveErrors, toolName: normalized.toolName },
            );
            // Queue once for Antigravity PreInvocation; Claude Code receives it directly below.
            if (hostKind === 'antigravity') {
              store.enqueueEvent({
                rootSessionId: normalized.rootSessionId,
                source: 'policy',
                lane: 'hint',
                body: guardrail.steerHint,
                idempotencyKey: `loop:${normalized.rootSessionId}:${session.stepCount}:${session.consecutiveErrors}`,
                maxBodyChars: rules.limits.maxSteerBodyChars,
              });
              guardrail = { action: 'allow' };
            }
          }
          if (hostKind === 'claude-code') {
            claimed = store.claimPending(normalized.rootSessionId);
          }
        } else if (normalized.event === 'Stop') {
          if (!normalized.continuationActive) {
            claimed = store.claimPending(normalized.rootSessionId);
          }
        }

        const response = buildHookResponse(hostKind, normalized, claimed, guardrail, raw);
        if (claimed.length > 0) {
          store.appendAudit(
            normalized.rootSessionId,
            hostKind,
            'steer_delivered',
            `Delivered ${claimed.length} event(s) via ${normalized.event}`,
            { ids: claimed.map((c) => c.id), event: normalized.event },
          );
        }
        sendJson(res, 200, rawOnly ? response.stdout : response);
        return;
      }

      if (method === 'POST' && pathname === '/v1/steer') {
        const body = await readJsonBody(req);
        const rootSessionId = typeof body.rootSessionId === 'string' ? body.rootSessionId : '*';
        const source: SteerSource =
          body.source === 'policy' || body.source === 'peer_note' ? body.source : 'human';
        const lane: SteerLane =
          body.lane === 'redirect' || body.lane === 'abort' ? body.lane : 'hint';
        const text = typeof body.body === 'string' ? body.body : '';
        const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined;
        const originLabel = typeof body.originLabel === 'string' ? body.originLabel : undefined;

        const targetSession = rootSessionId !== '*' ? store.getSession(rootSessionId) : null;
        const snapCwd =
          typeof body.cwd === 'string' && body.cwd
            ? body.cwd
            : targetSession?.cwd || repoRoot;
        const rules = loadRuleSet(snapCwd);

        let snapshotRef: string | null = null;
        if ((lane === 'redirect' || lane === 'abort') && body.skipSnapshot !== true) {
          snapshotRef = createGitSnapshot(snapCwd, idempotencyKey || `${lane}_${Date.now()}`);
        }

        const result = store.enqueueEvent({
          rootSessionId,
          source,
          lane,
          body: text,
          ttlMs,
          idempotencyKey,
          snapshotRef,
          originLabel,
          maxBodyChars: rules.limits.maxSteerBodyChars,
        });
        sendJson(res, result.duplicate ? 200 : 201, result);
        return;
      }

      const ackMatch = pathname.match(/^\/v1\/steer\/([^/]+)\/ack$/);
      if (method === 'POST' && ackMatch) {
        const body = await readJsonBody(req);
        const note = typeof body.note === 'string' ? body.note : '';
        const updated = store.ackEvent(decodeURIComponent(ackMatch[1]), note);
        if (!updated) {
          sendJson(res, 404, { error: 'Steer event not found' });
          return;
        }
        sendJson(res, 200, { event: updated });
        return;
      }

      const cancelMatch = pathname.match(/^\/v1\/steer\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        const cancelled = store.cancelEvent(decodeURIComponent(cancelMatch[1]));
        sendJson(res, 200, { cancelled });
        return;
      }

      if (method === 'GET' && pathname === '/v1/peek') {
        const sessionId = url.searchParams.get('sessionId') || '*';
        const claim = url.searchParams.get('claim') === '1';
        const events = claim ? store.claimPending(sessionId) : store.peekPending(sessionId);
        sendJson(res, 200, { events });
        return;
      }

      if (method === 'GET' && pathname === '/v1/sessions') {
        sendJson(res, 200, { sessions: store.listSessions() });
        return;
      }

      if (method === 'GET' && pathname === '/v1/events') {
        const sessionId = url.searchParams.get('sessionId') || undefined;
        sendJson(res, 200, { events: store.listEvents(100, sessionId) });
        return;
      }

      if (method === 'GET' && pathname === '/v1/audit') {
        sendJson(res, 200, { entries: store.listAudit(100) });
        return;
      }

      if (method === 'GET' && pathname === '/v1/metrics') {
        sendJson(res, 200, { metrics: store.getMetrics() });
        return;
      }

      if (method === 'GET' && pathname === '/v1/rules') {
        const targetCwd = url.searchParams.get('cwd') || repoRoot;
        sendJson(res, 200, { rules: loadRuleSet(targetCwd) });
        return;
      }

      if (method === 'POST' && pathname === '/v1/rules/note') {
        const body = await readJsonBody(req);
        const note = typeof body.note === 'string' ? body.note : '';
        const targetRepo = typeof body.cwd === 'string' && body.cwd ? body.cwd : repoRoot;
        const path = appendSteeringNote(targetRepo, note);
        sendJson(res, 201, { path, rules: loadRuleSet(targetRepo) });
        return;
      }

      if (method === 'POST' && pathname === '/v1/rules/protected-path') {
        const body = await readJsonBody(req);
        const pattern = typeof body.pattern === 'string' ? body.pattern : '';
        const reason = typeof body.reason === 'string' ? body.reason : `Protected: ${pattern}`;
        const action = body.action === 'warn' ? 'warn' : 'deny';
        const targetRepo = typeof body.cwd === 'string' && body.cwd ? body.cwd : repoRoot;
        if (!pattern.trim()) {
          sendJson(res, 400, { error: 'pattern is required' });
          return;
        }
        const path = appendProtectedPathRule(targetRepo, pattern, reason, action);
        sendJson(res, 201, { path, rules: loadRuleSet(targetRepo) });
        return;
      }

      if (method === 'GET' && pathname === '/v1/snapshots') {
        const targetRepo = url.searchParams.get('cwd') || repoRoot;
        sendJson(res, 200, { snapshots: listGitSnapshots(targetRepo) });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const config: RuntimeConfig = {
    port: boundPort,
    host,
    token,
    dbPath,
    pid: process.pid,
    startedAt: Date.now(),
    repoRoot,
  };

  if (persistRuntime) {
    writeRuntimeConfig(config);
  }

  return {
    server,
    store,
    config,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      if (persistRuntime) {
        clearRuntimeConfig();
      }
    },
  };
}
