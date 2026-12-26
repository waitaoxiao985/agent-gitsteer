import type {
  GuardrailDecision,
  HookAdapterResponse,
  HostKind,
  NormalizedHookEvent,
  SteerEvent,
} from '../types.js';
import { buildAntigravityResponse, normalizeAntigravityPayload } from './antigravity.js';
import { buildClaudeCodeResponse, normalizeClaudeCodePayload } from './claude-code.js';

export function normalizeHookPayload(host: HostKind, raw: Record<string, unknown>): NormalizedHookEvent {
  if (host === 'claude-code') {
    return normalizeClaudeCodePayload(raw);
  }
  return normalizeAntigravityPayload(raw);
}

export function buildHookResponse(
  host: HostKind,
  normalized: NormalizedHookEvent,
  steers: SteerEvent[],
  guardrail: GuardrailDecision,
  raw: Record<string, unknown> = {},
): HookAdapterResponse {
  if (host === 'claude-code') {
    const rawEventName = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
    return buildClaudeCodeResponse(normalized, steers, guardrail, rawEventName);
  }
  return buildAntigravityResponse(normalized, steers, guardrail);
}
