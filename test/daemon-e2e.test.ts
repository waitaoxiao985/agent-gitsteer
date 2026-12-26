import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startDaemon } from '../src/daemon.js';
import { handleMcpToolCall } from '../src/mcp-server.js';
import { initRepository } from '../src/init.js';
import { loadRuleSet } from '../src/rules.js';

describe('GitSteer Daemon + Hooks + MCP end-to-end', () => {
  it('delivers once, returns {} when idle, snapshots on redirect, and enforces rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitsteer-e2e-'));
    let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
    try {
      // Prepare a tiny git repo so redirect snapshot creation is verified for real.
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@gitsteer.local'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'GitSteer Test'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
      // Dirty working tree to verify `git stash create` snapshot leaves working tree untouched.
      writeFileSync(join(dir, 'index.ts'), 'export const v = 2;\n', 'utf8');

      const init = initRepository({ repoRoot: dir });
      assert.ok(init.rulesCreated);

      daemon = await startDaemon({
        port: 0,
        dbPath: join(dir, 'gs.sqlite'),
        repoRoot: dir,
        persistRuntime: false,
      });
      const base = `http://${daemon.config.host}:${daemon.config.port}`;
      const auth = {
        Authorization: `Bearer ${daemon.config.token}`,
        'Content-Type': 'application/json',
      };

      // Unauthorized call rejected.
      const unauth = await fetch(`${base}/v1/sessions`);
      assert.equal(unauth.status, 401);

      // Enqueue a redirect steer -> non-destructive git snapshot created.
      const steerRes = await fetch(`${base}/v1/steer`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          rootSessionId: 'conv-root-42',
          source: 'human',
          lane: 'redirect',
          body: 'Use gateway auth module instead of middleware.',
          cwd: dir,
        }),
      });
      assert.equal(steerRes.status, 201);
      const steerData = (await steerRes.json()) as { event: { id: string; snapshotRef: string | null } };
      assert.ok(steerData.event.snapshotRef?.startsWith('refs/gitsteer/snapshots/'));

      // First Antigravity PreInvocation receives steer.
      const hook1 = await fetch(`${base}/v1/hook/antigravity`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          hookEventName: 'PreInvocation',
          conversationId: 'conv-sub-1',
          rootConversationId: 'conv-root-42',
          cwd: dir,
        }),
      });
      const payload1 = (await hook1.json()) as { stdout: { injectSteps?: unknown[] } };
      assert.equal(payload1.stdout.injectSteps?.length, 1);

      // Second PreInvocation MUST return `{}` (idle cache protection).
      const hook2 = await fetch(`${base}/v1/hook/antigravity`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          hookEventName: 'PreInvocation',
          conversationId: 'conv-root-42',
          rootConversationId: 'conv-root-42',
          cwd: dir,
        }),
      });
      const payload2 = (await hook2.json()) as { stdout: Record<string, unknown> };
      assert.deepEqual(payload2.stdout, {});

      // PreToolUse blocks .env edit with exitCode 0 and decision: deny.
      const denyHook = await fetch(`${base}/v1/hook/antigravity`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          hookEventName: 'PreToolUse',
          conversationId: 'conv-root-42',
          rootConversationId: 'conv-root-42',
          cwd: dir,
          toolCall: { name: 'write_file', args: { Path: join(dir, '.env'), Content: 'SECRET=1' } },
        }),
      });
      const denyPayload = (await denyHook.json()) as {
        exitCode: number;
        stdout: { decision: string };
      };
      assert.equal(denyPayload.exitCode, 0);
      assert.equal(denyPayload.stdout.decision, 'deny');

      // Claude Code PostToolUse 3 consecutive errors emits loop warning.
      for (let i = 0; i < 3; i += 1) {
        const ccRes = await fetch(`${base}/v1/hook/claude-code`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({
            hook_event_name: 'PostToolUse',
            session_id: 'cc-loop',
            cwd: dir,
            tool_name: 'Bash',
            tool_response: { is_error: true, content: 'Command failed' },
          }),
        });
        const ccPayload = (await ccRes.json()) as {
          stdout: { hookSpecificOutput?: { additionalContext?: string } };
        };
        if (i === 2) {
          assert.ok(ccPayload.stdout.hookSpecificOutput?.additionalContext?.includes('3 consecutive'));
        } else {
          assert.equal(ccPayload.stdout.hookSpecificOutput, undefined);
        }
      }

      // MCP steer_send / steer_peek / steer_ack / steer_rule_add directly against store.
      const sent = await handleMcpToolCall(
        'steer_send',
        { rootSessionId: 'cc-loop', lane: 'hint', body: 'Check tsconfig paths', originLabel: 'side-chat' },
        daemon.store,
      );
      const sentObj = JSON.parse(sent.content[0].text) as { event: { id: string; source: string } };
      assert.equal(sentObj.event.source, 'peer_note');

      const peeked = await handleMcpToolCall(
        'steer_peek',
        { rootSessionId: 'cc-loop', claim: true },
        daemon.store,
      );
      const peekedObj = JSON.parse(peeked.content[0].text) as { events: Array<{ id: string }> };
      assert.equal(peekedObj.events.length, 1);

      const acked = await handleMcpToolCall(
        'steer_ack',
        { eventId: sentObj.event.id, note: 'Checked paths' },
        daemon.store,
      );
      assert.ok(acked.content[0].text.includes('"status":"acked"'));

      await handleMcpToolCall(
        'steer_rule_add',
        { kind: 'note', value: 'Never skip targeted unit tests', cwd: dir },
        daemon.store,
      );
      const reloaded = loadRuleSet(dir);
      assert.ok(reloaded.steeringNotes.some((n) => n.includes('Never skip targeted unit tests')));
    } finally {
      if (daemon) await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
