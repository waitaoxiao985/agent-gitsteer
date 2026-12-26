import { readRuntimeConfig } from './daemon.js';
import { buildHookResponse, normalizeHookPayload } from './adapters/index.js';
import { evaluatePreToolUse, loadRuleSet } from './rules.js';
import type { HookAdapterResponse, HostKind } from './types.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeResponse(res: HookAdapterResponse): void {
  process.stdout.write(`${JSON.stringify(res.stdout)}\n`);
  process.exitCode = 0;
}

/**
 * Ultra-thin hook shim invoked synchronously by Antigravity or Claude Code.
 *
 * Guarantees:
 * - Always exits 0 with valid JSON on stdout.
 * - Uses strict-deny only when --strict-deny is passed for security gates;
 *   otherwise fails open with `{}` so user coding is never blocked.
 * - Falls back to local synchronous .steer/rules.yaml checks when daemon is offline.
 */
export async function runHookShim(host: HostKind, strictDeny = false): Promise<void> {
  let raw: Record<string, unknown> = {};
  try {
    const input = await readStdin();
    if (input.trim()) {
      raw = JSON.parse(input) as Record<string, unknown>;
    }

    const cfg = readRuntimeConfig();
    if (cfg) {
      try {
        const res = await fetch(`http://${cfg.host}:${cfg.port}/v1/hook/${host}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(raw),
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const payload = (await res.json()) as HookAdapterResponse;
          if (payload && typeof payload.stdout === 'object' && payload.stdout !== null) {
            writeResponse(payload);
            return;
          }
        }
      } catch {
        // Daemon unreachable or timed out; fall through to offline guardrail check.
      }
    }

    const normalized = normalizeHookPayload(host, raw);
    if (normalized.event === 'PreToolUse') {
      const rules = loadRuleSet(normalized.cwd || process.cwd());
      const decision = evaluatePreToolUse(
        rules,
        normalized.toolName || '',
        normalized.toolArgs,
        normalized.cwd || process.cwd(),
        0,
      );
      if (decision.action === 'deny') {
        writeResponse(buildHookResponse(host, normalized, [], decision, raw));
        return;
      }
    }

    writeResponse({ exitCode: 0, stdout: {} });
  } catch (err) {
    if (strictDeny) {
      const normalized = normalizeHookPayload(host, raw);
      writeResponse(
        buildHookResponse(
          host,
          normalized,
          [],
          {
            action: 'deny',
            ruleId: 'internal:strict_deny',
            reason: `[GitSteer strict-deny] Hook error: ${err instanceof Error ? err.message : 'unknown'}`,
          },
          raw,
        ),
      );
      return;
    }
    writeResponse({ exitCode: 0, stdout: {} });
  }
}
