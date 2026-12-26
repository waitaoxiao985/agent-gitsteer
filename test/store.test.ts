import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SteerStore } from '../src/store.js';

describe('SteerStore (SQLite WAL)', () => {
  it('enforces idempotency, lane priority, TTL expiry, and single-delivery claim', () => {
    const store = new SteerStore(':memory:');
    try {
      const now = 1_000_000;
      const first = store.enqueueEvent(
        {
          rootSessionId: 'root-1',
          source: 'human',
          lane: 'hint',
          body: 'Use gateway auth module',
          idempotencyKey: 'k1',
        },
        now,
      );
      assert.equal(first.duplicate, false);

      const dup = store.enqueueEvent(
        {
          rootSessionId: 'root-1',
          source: 'human',
          lane: 'hint',
          body: 'Duplicate should be ignored',
          idempotencyKey: 'k1',
        },
        now + 10,
      );
      assert.equal(dup.duplicate, true);
      assert.equal(dup.event.id, first.event.id);

      store.enqueueEvent(
        {
          rootSessionId: 'root-1',
          source: 'policy',
          lane: 'abort',
          body: 'Stop runaway refactor',
          idempotencyKey: 'k2',
        },
        now + 20,
      );
      store.enqueueEvent(
        {
          rootSessionId: 'root-1',
          source: 'human',
          lane: 'hint',
          body: 'Already expired',
          idempotencyKey: 'k-exp',
          ttlMs: 5,
        },
        now,
      );

      // Claim at now + 100: expired event skipped, abort arrives before hint.
      const claimed = store.claimPending('root-1', now + 100);
      assert.equal(claimed.length, 2);
      assert.equal(claimed[0].lane, 'abort');
      assert.equal(claimed[1].lane, 'hint');

      // Second claim MUST be empty (protects prompt cache).
      assert.deepEqual(store.claimPending('root-1', now + 200), []);

      // Ack updates metrics.
      const acked = store.ackEvent(claimed[1].id, 'Switched to gateway auth', now + 300);
      assert.equal(acked?.status, 'acked');

      const metrics = store.getMetrics();
      assert.equal(metrics.deliveredSteers, 1);
      assert.equal(metrics.ackedSteers, 1);
      assert.equal(metrics.expiredSteers, 1);
    } finally {
      store.close();
    }
  });

  it('compacts steer body to maxBodyChars', () => {
    const store = new SteerStore(':memory:');
    try {
      const longBody = 'a'.repeat(500);
      const { event } = store.enqueueEvent({
        rootSessionId: 's1',
        source: 'human',
        lane: 'hint',
        body: longBody,
        maxBodyChars: 120,
      });
      assert.equal(event.body.length, 120);
      assert.ok(event.body.endsWith('…'));
    } finally {
      store.close();
    }
  });

  it('tracks consecutive tool error streaks and resets on success', () => {
    const store = new SteerStore(':memory:');
    try {
      store.recordToolOutcome('s1', 'antigravity', '/repo', 'run_command', true);
      store.recordToolOutcome('s1', 'antigravity', '/repo', 'run_command', true);
      const s = store.recordToolOutcome('s1', 'antigravity', '/repo', 'run_command', true);
      assert.equal(s.consecutiveErrors, 3);
      const reset = store.recordToolOutcome('s1', 'antigravity', '/repo', 'run_command', false);
      assert.equal(reset.consecutiveErrors, 0);
    } finally {
      store.close();
    }
  });
});
