#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readRuntimeConfig, startDaemon } from './daemon.js';
import { runHookShim } from './hook-shim.js';
import { initRepository } from './init.js';
import { startMcpServer } from './mcp-server.js';
import { appendProtectedPathRule, appendSteeringNote, loadRuleSet } from './rules.js';
import { createGitSnapshot, listGitSnapshots } from './snapshot.js';
import type { HostKind, SteerLane, SteerSource } from './types.js';

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function callDaemon(
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const cfg = readRuntimeConfig();
  if (!cfg) {
    throw new Error('GitSteer daemon is not running. Start it with: gitsteer daemon');
  }
  const res = await fetch(`http://${cfg.host}:${cfg.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status}`));
  }
  return data;
}

function openBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function printHelp(): void {
  console.log(`GitSteer v0.1.0 — Cross-harness mid-flight steering & .steer/rules.yaml guardrails

Usage:
  gitsteer init [--repo <dir>] [--fast-curl] [--port <n>]
                                        Initialize .steer/rules.yaml + Antigravity & Claude Code hooks
  gitsteer daemon [--port <n>]          Start local loopback daemon + Web UI server
  gitsteer mcp                          Run stdio MCP server (steer_send/peek/ack/list/rule_add)
  gitsteer send <msg> [--session <id>] [--lane hint|redirect|abort] [--source human|policy|peer_note]
  gitsteer status                       Show active sessions, pending steers, and savings metrics
  gitsteer ui                           Open the local Web control panel in your browser
  gitsteer rules                        Print active .steer/rules.yaml rules
  gitsteer rule-add <note|glob> [--path-rule] [--reason <text>]
  gitsteer snapshots                    List non-destructive git snapshots created on redirect/abort
  gitsteer hook <antigravity|claude-code> [--strict-deny]
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positionals, flags } = parseFlags(rest);

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'hook') {
    const rawHost = positionals[0];
    const host: HostKind = rawHost === 'claude-code' ? 'claude-code' : 'antigravity';
    await runHookShim(host, Boolean(flags['strict-deny']));
    return;
  }

  if (cmd === 'mcp') {
    startMcpServer();
    return;
  }

  if (cmd === 'init') {
    const repoRoot = typeof flags.repo === 'string' ? resolve(flags.repo) : process.cwd();
    const cliEntryPath = join(import.meta.dirname, 'cli.js');
    const hookEntryPath = join(import.meta.dirname, 'hook-fast.js');
    const fastCurl = Boolean(flags['fast-curl']);
    const daemonPort = typeof flags.port === 'string' ? Number(flags.port) : 43120;
    const result = initRepository({ repoRoot, cliEntryPath, hookEntryPath, fastCurl, daemonPort });
    console.log('Initialized GitSteer in:', repoRoot);
    console.log('Hook mode:', result.hookMode);
    console.log('Rules file:', result.rulesPath, result.rulesCreated ? '(created)' : '(exists)');
    console.log('Updated files:');
    for (const f of result.updatedFiles) console.log('  -', f);
    console.log('\nAdd this snippet to your MCP config for Codex / Cursor / OpenCode / Antigravity:');
    console.log(JSON.stringify(result.mcpSnippet, null, 2));
    return;
  }

  if (cmd === 'daemon') {
    const port = typeof flags.port === 'string' ? Number(flags.port) : 43120;
    const daemon = await startDaemon({ port, repoRoot: process.cwd() });
    console.log(`GitSteer daemon listening on http://${daemon.config.host}:${daemon.config.port}`);
    console.log(`Web UI: http://${daemon.config.host}:${daemon.config.port}/?t=${daemon.config.token}`);
    const shutdown = async (): Promise<void> => {
      await daemon.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'send') {
    const text = positionals.join(' ').trim();
    if (!text) {
      throw new Error('Usage: gitsteer send "<correction>" [--session <id>] [--lane hint|redirect|abort]');
    }
    const rootSessionId = typeof flags.session === 'string' ? flags.session : '*';
    const lane: SteerLane =
      flags.lane === 'redirect' || flags.lane === 'abort' ? flags.lane : 'hint';
    const source: SteerSource =
      flags.source === 'policy' || flags.source === 'peer_note' ? flags.source : 'human';
    const res = await callDaemon('/v1/steer', 'POST', {
      rootSessionId,
      lane,
      source,
      body: text,
      cwd: process.cwd(),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'status') {
    const [sessions, metrics, events] = await Promise.all([
      callDaemon('/v1/sessions'),
      callDaemon('/v1/metrics'),
      callDaemon('/v1/events'),
    ]);
    console.log(JSON.stringify({ metrics: metrics.metrics, sessions: sessions.sessions, recentEvents: (events.events as unknown[]).slice(0, 10) }, null, 2));
    return;
  }

  if (cmd === 'ui') {
    const cfg = readRuntimeConfig();
    if (!cfg) {
      throw new Error('Daemon is not running. Start it with: gitsteer daemon');
    }
    const url = `http://${cfg.host}:${cfg.port}/?t=${cfg.token}`;
    console.log('Opening:', url);
    openBrowser(url);
    return;
  }

  if (cmd === 'rules') {
    console.log(JSON.stringify(loadRuleSet(process.cwd()), null, 2));
    return;
  }

  if (cmd === 'rule-add') {
    const value = positionals.join(' ').trim();
    if (!value) {
      throw new Error('Usage: gitsteer rule-add "<note-or-glob>" [--path-rule] [--reason "<text>"]');
    }
    if (flags['path-rule']) {
      const reason = typeof flags.reason === 'string' ? flags.reason : `Protected path: ${value}`;
      const path = appendProtectedPathRule(process.cwd(), value, reason, 'deny');
      console.log('Added protected_path rule to', path);
    } else {
      const path = appendSteeringNote(process.cwd(), value);
      console.log('Added steering_note to', path);
    }
    return;
  }

  if (cmd === 'snapshots') {
    if (flags.create) {
      const ref = createGitSnapshot(process.cwd(), `manual_${Date.now()}`);
      console.log(ref ? `Created snapshot: ${ref}` : 'No git repository found.');
      return;
    }
    console.log(JSON.stringify(listGitSnapshots(process.cwd()), null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "gitsteer help" for usage.`);
}

main().catch((err) => {
  console.error(`[gitsteer] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
