export type SteerSource = 'human' | 'policy' | 'peer_note';
export type SteerLane = 'hint' | 'redirect' | 'abort';
export type SteerStatus = 'pending' | 'delivered' | 'acked' | 'expired' | 'cancelled';
export type HostKind = 'antigravity' | 'claude-code' | 'mcp-pull';

export interface SteerEvent {
  id: string;
  rootSessionId: string;
  source: SteerSource;
  lane: SteerLane;
  body: string;
  ttlMs: number;
  idempotencyKey: string;
  status: SteerStatus;
  createdAt: number;
  expiresAt: number;
  deliveredAt: number | null;
  ackedAt: number | null;
  ackNote: string | null;
  snapshotRef: string | null;
  originLabel: string | null;
}

export interface EnqueueSteerInput {
  rootSessionId: string;
  source: SteerSource;
  lane: SteerLane;
  body: string;
  ttlMs?: number;
  idempotencyKey?: string;
  snapshotRef?: string | null;
  originLabel?: string | null;
  maxBodyChars?: number;
}

export interface SessionRecord {
  rootSessionId: string;
  host: HostKind;
  cwd: string;
  stepCount: number;
  consecutiveErrors: number;
  blockedCount: number;
  warnedCount: number;
  lastToolName: string | null;
  lastEventAt: number;
  createdAt: number;
}

export interface AuditEntry {
  id: number;
  ts: number;
  rootSessionId: string;
  host: string;
  kind: string;
  summary: string;
  detailJson: string;
}

export interface MetricsSummary {
  totalSessions: number;
  pendingSteers: number;
  deliveredSteers: number;
  ackedSteers: number;
  expiredSteers: number;
  blockedCalls: number;
  loopWarnings: number;
  snapshotsCreated: number;
  estimatedTurnsSaved: number;
}

export interface ProtectedPathRule {
  pattern: string;
  action: 'deny' | 'warn';
  reason: string;
}

export interface SecretPatternRule {
  name: string;
  regex: string;
  action: 'deny' | 'warn';
}

export interface RuleLimits {
  maxConsecutiveErrors: number;
  maxStepsPerSession: number;
  maxSteerBodyChars: number;
}

export interface RuleSet {
  version: number;
  limits: RuleLimits;
  protectedPaths: ProtectedPathRule[];
  secretPatterns: SecretPatternRule[];
  steeringNotes: string[];
  sourcePath: string | null;
}

export interface GuardrailDecision {
  action: 'allow' | 'deny' | 'warn';
  ruleId?: string;
  reason?: string;
  steerHint?: string;
}

export type HookEventKind =
  | 'SessionStart'
  | 'PreInvocation'
  | 'PostInvocation'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop';

export interface NormalizedHookEvent {
  host: HostKind;
  event: HookEventKind;
  rootSessionId: string;
  sessionId: string;
  cwd: string;
  stepIdx: number;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  toolError?: string;
  continuationActive?: boolean;
  lastUserInput?: string;
}

export interface HookAdapterResponse {
  exitCode: number;
  stdout: Record<string, unknown>;
}

export interface SnapshotInfo {
  ref: string;
  commit: string;
  createdAt: string;
  subject: string;
}

export interface RuntimeConfig {
  port: number;
  host: string;
  token: string;
  dbPath: string;
  pid: number;
  startedAt: number;
  repoRoot: string;
}
