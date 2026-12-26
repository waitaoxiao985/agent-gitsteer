#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const hostArg = process.argv[2] === 'claude-code' ? 'claude-code' : 'antigravity';
const strictDeny = process.argv.includes('--strict-deny');

function readStdin(): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => resolve(Buffer.alloc(0)));
  });
}

function getRuntimePath(): string {
  const home = process.env.GITSTEER_HOME || join(homedir(), '.gitsteer');
  return join(home, 'runtime.json');
}

function postRaw(port: number, token: string, body: Buffer): Promise<string | null> {
  return new Promise((resolve) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/v1/hook-raw/${hostArg}`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
        timeout: 1500,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

function denyPayload(reason: string): string {
  if (hostArg === 'claude-code') {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    });
  }
  return JSON.stringify({ decision: 'deny', reason });
}

async function run(): Promise<void> {
  const body = await readStdin();
  try {
    const cfg = JSON.parse(readFileSync(getRuntimePath(), 'utf8')) as {
      port: number;
      token: string;
    };
    const out = await postRaw(cfg.port, cfg.token, body.length ? body : Buffer.from('{}'));
    if (out !== null) {
      process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
      return;
    }
  } catch {
    // Daemon offline or runtime.json missing — fall through to lazy offline check.
  }

  try {
    const raw = body.length ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {};
    const eventName = String(raw.hookEventName || raw.hook_event_name || '');
    if (eventName === 'PreToolUse') {
      const [{ evaluatePreToolUse, loadRuleSet }, { normalizeHookPayload, buildHookResponse }] =
        await Promise.all([import('./rules.js'), import('./adapters/index.js')]);
      const normalized = normalizeHookPayload(hostArg, raw);
      const rules = loadRuleSet(normalized.cwd || process.cwd());
      const decision = evaluatePreToolUse(
        rules,
        normalized.toolName || '',
        normalized.toolArgs,
        normalized.cwd || process.cwd(),
        0,
      );
      if (decision.action === 'deny') {
        const res = buildHookResponse(hostArg, normalized, [], decision, raw);
        process.stdout.write(`${JSON.stringify(res.stdout)}\n`);
        return;
      }
    }
  } catch (err) {
    if (strictDeny) {
      process.stdout.write(`${denyPayload(`[GitSteer strict-deny] ${err instanceof Error ? err.message : 'hook error'}`)}\n`);
      return;
    }
  }

  process.stdout.write('{}\n');
}

void run();
