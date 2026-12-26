import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RULES_YAML,
  evaluatePostToolUseLoop,
  evaluatePreToolUse,
  parseRulesYaml,
} from '../src/rules.js';

describe('Rules & deterministic guardrails', () => {
  const rules = parseRulesYaml(DEFAULT_RULES_YAML, '/repo/.steer/rules.yaml');

  it('parses limits, protected_paths, secret_patterns, and steering_notes', () => {
    assert.equal(rules.version, 1);
    assert.equal(rules.limits.maxConsecutiveErrors, 3);
    assert.equal(rules.limits.maxSteerBodyChars, 300);
    assert.ok(rules.protectedPaths.length >= 4);
    assert.ok(rules.secretPatterns.length >= 3);
    assert.ok(rules.steeringNotes.length >= 1);
  });

  it('blocks writes to .env and .pem while allowing .env.example and read_file', () => {
    const envBlock = evaluatePreToolUse(
      rules,
      'write_file',
      { Path: '/repo/.env', Content: 'FOO=bar' },
      '/repo',
      1,
    );
    assert.equal(envBlock.action, 'deny');

    const envProdBlock = evaluatePreToolUse(
      rules,
      'Edit',
      { file_path: '/repo/.env.production', new_string: 'X=1' },
      '/repo',
      1,
    );
    assert.equal(envProdBlock.action, 'deny');

    const pemBlock = evaluatePreToolUse(
      rules,
      'Write',
      { file_path: '/repo/certs/server.pem', content: 'data' },
      '/repo',
      1,
    );
    assert.equal(pemBlock.action, 'deny');

    const exampleAllow = evaluatePreToolUse(
      rules,
      'write_file',
      { Path: '/repo/.env.example', Content: 'API_KEY=changeme' },
      '/repo',
      1,
    );
    assert.equal(exampleAllow.action, 'allow');

    const readAllow = evaluatePreToolUse(
      rules,
      'read_file',
      { Path: '/repo/.env' },
      '/repo',
      1,
    );
    assert.equal(readAllow.action, 'allow');
  });

  it('blocks accidental hardcoded API keys in writes and shell commands', () => {
    const fakeKey = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWx1234';
    const writeDecision = evaluatePreToolUse(
      rules,
      'write_file',
      { Path: '/repo/src/config.ts', Content: `export const k = "${fakeKey}";` },
      '/repo',
      1,
    );
    assert.equal(writeDecision.action, 'deny');
    assert.equal(writeDecision.ruleId, 'secret:openai_or_sk_key');

    const cmdDecision = evaluatePreToolUse(
      rules,
      'run_command',
      { CommandLine: `echo ${fakeKey} > tmp.txt` },
      '/repo',
      1,
    );
    assert.equal(cmdDecision.action, 'deny');
  });

  it('detects consecutive error loops only at multiples of threshold', () => {
    assert.equal(evaluatePostToolUseLoop(rules, 1, 'Bash').action, 'allow');
    assert.equal(evaluatePostToolUseLoop(rules, 2, 'Bash').action, 'allow');
    assert.equal(evaluatePostToolUseLoop(rules, 3, 'Bash').action, 'warn');
    assert.equal(evaluatePostToolUseLoop(rules, 4, 'Bash').action, 'allow');
    assert.equal(evaluatePostToolUseLoop(rules, 6, 'Bash').action, 'warn');
  });
});
