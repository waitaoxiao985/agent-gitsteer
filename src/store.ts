import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AuditEntry,
  EnqueueSteerInput,
  HostKind,
  MetricsSummary,
  SessionRecord,
  SteerEvent,
  SteerLane,
  SteerSource,
  SteerStatus,
} from './types.js';

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_BODY_CHARS = 300;

interface SteerEventRow {
  id: string;
  root_session_id: string;
  source: SteerSource;
  lane: SteerLane;
  body: string;
  ttl_ms: number;
  idempotency_key: string;
  status: SteerStatus;
  created_at: number;
  expires_at: number;
  delivered_at: number | null;
  acked_at: number | null;
  ack_note: string | null;
  snapshot_ref: string | null;
  origin_label: string | null;
}

interface SessionRow {
  root_session_id: string;
  host: HostKind;
  cwd: string;
  step_count: number;
  consecutive_errors: number;
  blocked_count: number;
  warned_count: number;
  last_tool_name: string | null;
  last_event_at: number;
  created_at: number;
}

interface AuditRow {
  id: number;
  ts: number;
  root_session_id: string;
  host: string;
  kind: string;
  summary: string;
  detail_json: string;
}

function mapEvent(row: SteerEventRow): SteerEvent {
  return {
    id: row.id,
    rootSessionId: row.root_session_id,
    source: row.source,
    lane: row.lane,
    body: row.body,
    ttlMs: row.ttl_ms,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    deliveredAt: row.delivered_at,
    ackedAt: row.acked_at,
    ackNote: row.ack_note,
    snapshotRef: row.snapshot_ref,
    originLabel: row.origin_label,
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    rootSessionId: row.root_session_id,
    host: row.host,
    cwd: row.cwd,
    stepCount: row.step_count,
    consecutiveErrors: row.consecutive_errors,
    blockedCount: row.blocked_count,
    warnedCount: row.warned_count,
    lastToolName: row.last_tool_name,
    lastEventAt: row.last_event_at,
    createdAt: row.created_at,
  };
}

export class SteerStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS sessions (
        root_session_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        blocked_count INTEGER NOT NULL DEFAULT 0,
        warned_count INTEGER NOT NULL DEFAULT 0,
        last_tool_name TEXT,
        last_event_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS steer_events (
        id TEXT PRIMARY KEY,
        root_session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        lane TEXT NOT NULL,
        body TEXT NOT NULL,
        ttl_ms INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        delivered_at INTEGER,
        acked_at INTEGER,
        ack_note TEXT,
        snapshot_ref TEXT,
        origin_label TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_steer_events_claim
        ON steer_events (status, root_session_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        root_session_id TEXT NOT NULL,
        host TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_ts
        ON audit_log (ts DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertSession(rootSessionId: string, host: HostKind, cwd: string, now = Date.now()): SessionRecord {
    const existing = this.db
      .prepare('SELECT * FROM sessions WHERE root_session_id = ?')
      .get(rootSessionId) as SessionRow | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO sessions (root_session_id, host, cwd, last_event_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(rootSessionId, host, cwd, now, now);
    } else {
      this.db
        .prepare(
          `UPDATE sessions
           SET host = ?, cwd = CASE WHEN ? <> '' THEN ? ELSE cwd END, last_event_at = ?
           WHERE root_session_id = ?`,
        )
        .run(host, cwd, cwd, now, rootSessionId);
    }
    return this.getSession(rootSessionId)!;
  }

  getSession(rootSessionId: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE root_session_id = ?')
      .get(rootSessionId) as SessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  listSessions(limit = 50): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY last_event_at DESC LIMIT ?')
      .all(limit) as unknown as SessionRow[];
    return rows.map(mapSession);
  }

  recordStep(rootSessionId: string, host: HostKind, cwd: string, now = Date.now()): SessionRecord {
    this.upsertSession(rootSessionId, host, cwd, now);
    this.db
      .prepare(
        `UPDATE sessions
         SET step_count = step_count + 1, last_event_at = ?
         WHERE root_session_id = ?`,
      )
      .run(now, rootSessionId);
    return this.getSession(rootSessionId)!;
  }

  recordToolOutcome(
    rootSessionId: string,
    host: HostKind,
    cwd: string,
    toolName: string,
    hasError: boolean,
    now = Date.now(),
  ): SessionRecord {
    this.upsertSession(rootSessionId, host, cwd, now);
    if (hasError) {
      this.db
        .prepare(
          `UPDATE sessions
           SET consecutive_errors = consecutive_errors + 1,
               last_tool_name = ?,
               last_event_at = ?
           WHERE root_session_id = ?`,
        )
        .run(toolName, now, rootSessionId);
    } else {
      this.db
        .prepare(
          `UPDATE sessions
           SET consecutive_errors = 0,
               last_tool_name = ?,
               last_event_at = ?
           WHERE root_session_id = ?`,
        )
        .run(toolName, now, rootSessionId);
    }
    return this.getSession(rootSessionId)!;
  }

  incrementBlocked(rootSessionId: string): void {
    this.db
      .prepare('UPDATE sessions SET blocked_count = blocked_count + 1 WHERE root_session_id = ?')
      .run(rootSessionId);
  }

  incrementWarned(rootSessionId: string): void {
    this.db
      .prepare('UPDATE sessions SET warned_count = warned_count + 1 WHERE root_session_id = ?')
      .run(rootSessionId);
  }

  enqueueEvent(input: EnqueueSteerInput, now = Date.now()): { event: SteerEvent; duplicate: boolean } {
    const idempotencyKey = input.idempotencyKey?.trim() || `auto_${randomUUID()}`;
    const existing = this.db
      .prepare('SELECT * FROM steer_events WHERE idempotency_key = ?')
      .get(idempotencyKey) as SteerEventRow | undefined;

    if (existing) {
      return { event: mapEvent(existing), duplicate: true };
    }

    const maxChars = input.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
    const trimmed = input.body.trim();
    if (!trimmed) {
      throw new Error('Steer event body must not be empty.');
    }
    const compactBody =
      trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(1, maxChars - 1))}…` : trimmed;
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : DEFAULT_TTL_MS;
    const id = `evt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const expiresAt = now + ttlMs;

    this.db
      .prepare(
        `INSERT INTO steer_events (
           id, root_session_id, source, lane, body, ttl_ms, idempotency_key,
           status, created_at, expires_at, snapshot_ref, origin_label
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.rootSessionId.trim() || '*',
        input.source,
        input.lane,
        compactBody,
        ttlMs,
        idempotencyKey,
        now,
        expiresAt,
        input.snapshotRef ?? null,
        input.originLabel ?? null,
      );

    this.appendAudit(
      input.rootSessionId.trim() || '*',
      input.source,
      'steer_enqueued',
      `[${input.lane}] ${compactBody}`,
      { id, source: input.source, lane: input.lane, snapshotRef: input.snapshotRef ?? null },
      now,
    );

    const row = this.db
      .prepare('SELECT * FROM steer_events WHERE id = ?')
      .get(id) as unknown as SteerEventRow;
    return { event: mapEvent(row), duplicate: false };
  }

  claimPending(rootSessionId: string, now = Date.now(), limit = 5): SteerEvent[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE steer_events
           SET status = 'expired'
           WHERE status = 'pending' AND expires_at <= ?`,
        )
        .run(now);

      const rows = this.db
        .prepare(
          `SELECT * FROM steer_events
           WHERE status = 'pending'
             AND (root_session_id = ? OR root_session_id = '*')
           ORDER BY
             CASE lane WHEN 'abort' THEN 0 WHEN 'redirect' THEN 1 ELSE 2 END ASC,
             created_at ASC
           LIMIT ?`,
        )
        .all(rootSessionId, limit) as unknown as SteerEventRow[];

      if (rows.length === 0) {
        this.db.exec('COMMIT');
        return [];
      }

      const updateStmt = this.db.prepare(
        `UPDATE steer_events SET status = 'delivered', delivered_at = ? WHERE id = ?`,
      );
      for (const row of rows) {
        updateStmt.run(now, row.id);
      }

      this.db.exec('COMMIT');
      return rows.map((row) => ({ ...mapEvent(row), status: 'delivered' as const, deliveredAt: now }));
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  peekPending(rootSessionId: string, now = Date.now()): SteerEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM steer_events
         WHERE status = 'pending'
           AND expires_at > ?
           AND (root_session_id = ? OR root_session_id = '*')
         ORDER BY
           CASE lane WHEN 'abort' THEN 0 WHEN 'redirect' THEN 1 ELSE 2 END ASC,
           created_at ASC`,
      )
      .all(now, rootSessionId) as unknown as SteerEventRow[];
    return rows.map(mapEvent);
  }

  ackEvent(id: string, note = '', now = Date.now()): SteerEvent | null {
    const existing = this.db
      .prepare('SELECT * FROM steer_events WHERE id = ?')
      .get(id) as SteerEventRow | undefined;
    if (!existing) {
      return null;
    }
    this.db
      .prepare(
        `UPDATE steer_events
         SET status = 'acked', acked_at = ?, ack_note = ?, delivered_at = COALESCE(delivered_at, ?)
         WHERE id = ?`,
      )
      .run(now, note.slice(0, 300), now, id);
    this.appendAudit(
      existing.root_session_id,
      existing.source,
      'steer_acked',
      `Acked ${id}${note ? `: ${note}` : ''}`,
      { id, note },
      now,
    );
    const updated = this.db
      .prepare('SELECT * FROM steer_events WHERE id = ?')
      .get(id) as unknown as SteerEventRow;
    return mapEvent(updated);
  }

  cancelEvent(id: string): boolean {
    const result = this.db
      .prepare(`UPDATE steer_events SET status = 'cancelled' WHERE id = ? AND status = 'pending'`)
      .run(id);
    return Number(result.changes) > 0;
  }

  listEvents(limit = 100, rootSessionId?: string): SteerEvent[] {
    const rows = rootSessionId
      ? (this.db
          .prepare(
            `SELECT * FROM steer_events
             WHERE root_session_id = ? OR root_session_id = '*'
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(rootSessionId, limit) as unknown as SteerEventRow[])
      : (this.db
          .prepare('SELECT * FROM steer_events ORDER BY created_at DESC LIMIT ?')
          .all(limit) as unknown as SteerEventRow[]);
    return rows.map(mapEvent);
  }

  appendAudit(
    rootSessionId: string,
    host: string,
    kind: string,
    summary: string,
    detail: Record<string, unknown> = {},
    now = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (ts, root_session_id, host, kind, summary, detail_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(now, rootSessionId, host, kind, summary.slice(0, 400), JSON.stringify(detail));
  }

  listAudit(limit = 100): AuditEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_log ORDER BY ts DESC, id DESC LIMIT ?')
      .all(limit) as unknown as AuditRow[];
    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      rootSessionId: row.root_session_id,
      host: row.host,
      kind: row.kind,
      summary: row.summary,
      detailJson: row.detail_json,
    }));
  }

  getMetrics(): MetricsSummary {
    const sessionAgg = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(blocked_count), 0) AS blocked,
                COALESCE(SUM(warned_count), 0) AS warned
         FROM sessions`,
      )
      .get() as { total: number; blocked: number; warned: number };

    const steerAgg = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
           SUM(CASE WHEN status = 'acked' THEN 1 ELSE 0 END) AS acked,
           SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired,
           SUM(CASE WHEN snapshot_ref IS NOT NULL AND snapshot_ref <> '' THEN 1 ELSE 0 END) AS snapshots
         FROM steer_events`,
      )
      .get() as {
      pending: number | null;
      delivered: number | null;
      acked: number | null;
      expired: number | null;
      snapshots: number | null;
    };

    const delivered = Number(steerAgg.delivered ?? 0);
    const acked = Number(steerAgg.acked ?? 0);
    const blocked = Number(sessionAgg.blocked ?? 0);
    const warned = Number(sessionAgg.warned ?? 0);

    // Conservative heuristic: each blocked risky call or acknowledged steer avoids ~1 rework round.
    const estimatedTurnsSaved = blocked * 2 + acked;

    return {
      totalSessions: Number(sessionAgg.total ?? 0),
      pendingSteers: Number(steerAgg.pending ?? 0),
      deliveredSteers: delivered,
      ackedSteers: acked,
      expiredSteers: Number(steerAgg.expired ?? 0),
      blockedCalls: blocked,
      loopWarnings: warned,
      snapshotsCreated: Number(steerAgg.snapshots ?? 0),
      estimatedTurnsSaved,
    };
  }
}
