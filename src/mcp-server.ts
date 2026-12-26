import { createInterface } from 'node:readline';
import { readRuntimeConfig, getDefaultDbPath } from './daemon.js';
import { SteerStore } from './store.js';
import { appendProtectedPathRule, appendSteeringNote, loadRuleSet } from './rules.js';
import { createGitSnapshot } from './snapshot.js';
import type { SteerLane } from './types.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: 'steer_send',
    description:
      'Send a compact mid-flight steering note to another running coding agent session via GitSteer. Marked as peer_note (untrusted data tier, never escalated to system policy).',
    inputSchema: {
      type: 'object',
      properties: {
        rootSessionId: { type: 'string', description: 'Target root session ID, or "*" to broadcast.' },
        lane: { type: 'string', enum: ['hint', 'redirect'], description: 'Urgency lane for peer notes.' },
        body: { type: 'string', description: 'Compact structured correction (<=300 chars).' },
        originLabel: { type: 'string', description: 'Sender label (e.g. side-chat, codex-reviewer).' },
      },
      required: ['rootSessionId', 'body'],
    },
  },
  {
    name: 'steer_peek',
    description:
      'Check pending steering messages for this session (MCP fallback for hosts without lifecycle hooks). Set claim=true to consume them once.',
    inputSchema: {
      type: 'object',
      properties: {
        rootSessionId: { type: 'string', description: 'Your root conversation/session ID.' },
        claim: { type: 'boolean', description: 'If true, atomically mark returned messages as delivered.' },
      },
      required: ['rootSessionId'],
    },
  },
  {
    name: 'steer_ack',
    description: 'Acknowledge that a delivered steering event was read and applied.',
    inputSchema: {
      type: 'object',
      properties: {
        eventId: { type: 'string', description: 'The GitSteer event ID (e.g. evt_...).' },
        note: { type: 'string', description: 'Short confirmation note (what changed).' },
      },
      required: ['eventId'],
    },
  },
  {
    name: 'steer_list_sessions',
    description: 'List active coding agent sessions tracked by GitSteer.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'steer_rule_add',
    description: 'Promote a recurring steering lesson into .steer/rules.yaml so the whole team shares it via Git.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['note', 'protected_path'] },
        value: { type: 'string', description: 'Steering note text or protected path glob.' },
        reason: { type: 'string', description: 'Optional reason (for protected_path rules).' },
        cwd: { type: 'string', description: 'Repository root (defaults to current working directory).' },
      },
      required: ['kind', 'value'],
    },
  },
];

function writeRpc(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function callDaemonOrNull(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const cfg = readRuntimeConfig();
  if (!cfg) return null;
  try {
    const res = await fetch(`http://${cfg.host}:${cfg.port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  fallbackStore?: SteerStore,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const store = fallbackStore ?? new SteerStore(getDefaultDbPath());
  const shouldClose = !fallbackStore;

  try {
    if (name === 'steer_send') {
      const rootSessionId = String(args.rootSessionId ?? '*');
      const lane: SteerLane = args.lane === 'redirect' ? 'redirect' : 'hint';
      const body = String(args.body ?? '');
      const originLabel = typeof args.originLabel === 'string' ? args.originLabel : 'mcp-peer';

      const daemonRes = await callDaemonOrNull('/v1/steer', 'POST', {
        rootSessionId,
        source: 'peer_note', // MCP tool callers are always untrusted peer_note tier.
        lane,
        body,
        originLabel,
      });
      if (daemonRes) {
        return { content: [{ type: 'text', text: JSON.stringify(daemonRes) }] };
      }
      const rules = loadRuleSet(process.cwd());
      const snapshotRef =
        lane === 'redirect' ? createGitSnapshot(process.cwd(), `mcp_${Date.now()}`) : null;
      const result = store.enqueueEvent({
        rootSessionId,
        source: 'peer_note',
        lane,
        body,
        originLabel,
        snapshotRef,
        maxBodyChars: rules.limits.maxSteerBodyChars,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    if (name === 'steer_peek') {
      const rootSessionId = String(args.rootSessionId ?? '*');
      const claim = Boolean(args.claim);
      const daemonRes = await callDaemonOrNull(
        `/v1/peek?sessionId=${encodeURIComponent(rootSessionId)}&claim=${claim ? '1' : '0'}`,
        'GET',
      );
      if (daemonRes) {
        return { content: [{ type: 'text', text: JSON.stringify(daemonRes) }] };
      }
      const events = claim ? store.claimPending(rootSessionId) : store.peekPending(rootSessionId);
      return { content: [{ type: 'text', text: JSON.stringify({ events }) }] };
    }

    if (name === 'steer_ack') {
      const eventId = String(args.eventId ?? '');
      const note = typeof args.note === 'string' ? args.note : '';
      const daemonRes = await callDaemonOrNull(
        `/v1/steer/${encodeURIComponent(eventId)}/ack`,
        'POST',
        { note },
      );
      if (daemonRes) {
        return { content: [{ type: 'text', text: JSON.stringify(daemonRes) }] };
      }
      const event = store.ackEvent(eventId, note);
      if (!event) {
        return { content: [{ type: 'text', text: `Steer event not found: ${eventId}` }], isError: true };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ event }) }] };
    }

    if (name === 'steer_list_sessions') {
      const daemonRes = await callDaemonOrNull('/v1/sessions', 'GET');
      if (daemonRes) {
        return { content: [{ type: 'text', text: JSON.stringify(daemonRes) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ sessions: store.listSessions() }) }] };
    }

    if (name === 'steer_rule_add') {
      const kind = args.kind === 'protected_path' ? 'protected_path' : 'note';
      const value = String(args.value ?? '').trim();
      const reason = typeof args.reason === 'string' ? args.reason : `Protected by team rule: ${value}`;
      const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd();
      if (!value) {
        return { content: [{ type: 'text', text: 'value must not be empty' }], isError: true };
      }
      const path =
        kind === 'protected_path'
          ? appendProtectedPathRule(cwd, value, reason, 'deny')
          : appendSteeringNote(cwd, value);
      return { content: [{ type: 'text', text: JSON.stringify({ path, kind, value }) }] };
    }

    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  } catch (err) {
    return {
      content: [{ type: 'text', text: err instanceof Error ? err.message : 'Tool error' }],
      isError: true,
    };
  } finally {
    if (shouldClose) store.close();
  }
}

export function startMcpServer(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    // Notifications carry no id and expect no reply.
    if (req.id === undefined) return;

    if (req.method === 'initialize') {
      writeRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'gitsteer', version: '0.1.0' },
        },
      });
      return;
    }

    if (req.method === 'ping') {
      writeRpc({ jsonrpc: '2.0', id: req.id, result: {} });
      return;
    }

    if (req.method === 'tools/list') {
      writeRpc({ jsonrpc: '2.0', id: req.id, result: { tools: TOOL_DEFINITIONS } });
      return;
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = String(params.name ?? '');
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      const result = await handleMcpToolCall(toolName, toolArgs);
      writeRpc({ jsonrpc: '2.0', id: req.id, result });
      return;
    }

    writeRpc({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  });
}
