import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { GuardrailDecision, ProtectedPathRule, RuleSet, SecretPatternRule } from './types.js';

export const DEFAULT_RULES_YAML = `# GitSteer repository rules (.steer/rules.yaml)
# Deterministic <10ms guardrails evaluated synchronously inside PreToolUse/PostToolUse hooks.
version: 1

limits:
  max_consecutive_errors: 3
  max_steps_per_session: 120
  max_steer_body_chars: 300

protected_paths:
  - pattern: ".env"
    action: deny
    reason: "Do not modify .env files directly without explicit human approval."
  - pattern: ".env.*"
    action: deny
    reason: "Environment secret files are protected by .steer/rules.yaml."
  - pattern: "**/*.pem"
    action: deny
    reason: "Private keys and certificates are protected."
  - pattern: ".git/**"
    action: deny
    reason: "Never mutate .git internals directly."

secret_patterns:
  - name: "openai_or_sk_key"
    regex: "sk-[A-Za-z0-9_-]{20,}"
    action: deny
  - name: "aws_access_key"
    regex: "AKIA[0-9A-Z]{16}"
    action: deny
  - name: "github_pat"
    regex: "ghp_[A-Za-z0-9]{30,}"
    action: deny

steering_notes:
  - "Prefer minimal, reversible edits and verify with targeted tests."
`;

export function defaultRuleSet(): RuleSet {
  return {
    version: 1,
    limits: {
      maxConsecutiveErrors: 3,
      maxStepsPerSession: 120,
      maxSteerBodyChars: 300,
    },
    protectedPaths: [],
    secretPatterns: [],
    steeringNotes: [],
    sourcePath: null,
  };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Lightweight zero-dependency YAML subset parser for .steer/rules.yaml.
 */
export function parseRulesYaml(content: string, sourcePath: string | null = null): RuleSet {
  const rules = defaultRuleSet();
  rules.sourcePath = sourcePath;

  let section: '' | 'limits' | 'protected_paths' | 'secret_patterns' | 'steering_notes' = '';
  let currentItem: Record<string, string> | null = null;

  const flushItem = (): void => {
    if (!currentItem) return;
    if (section === 'protected_paths' && currentItem.pattern) {
      rules.protectedPaths.push({
        pattern: currentItem.pattern,
        action: currentItem.action === 'warn' ? 'warn' : 'deny',
        reason: currentItem.reason || `Protected path matched: ${currentItem.pattern}`,
      });
    } else if (section === 'secret_patterns' && currentItem.regex) {
      rules.secretPatterns.push({
        name: currentItem.name || 'secret',
        regex: currentItem.regex,
        action: currentItem.action === 'warn' ? 'warn' : 'deny',
      });
    }
    currentItem = null;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripInlineComment(rawLine).trimEnd();
    if (!cleaned.trim()) continue;

    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      flushItem();
      if (trimmed.startsWith('version:')) {
        const n = Number(unquote(trimmed.slice('version:'.length)));
        if (Number.isFinite(n) && n > 0) rules.version = n;
        section = '';
      } else if (trimmed === 'limits:') {
        section = 'limits';
      } else if (trimmed === 'protected_paths:') {
        section = 'protected_paths';
      } else if (trimmed === 'secret_patterns:') {
        section = 'secret_patterns';
      } else if (trimmed === 'steering_notes:') {
        section = 'steering_notes';
      }
      continue;
    }

    if (section === 'limits') {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = Number(unquote(trimmed.slice(colonIdx + 1)));
      if (!Number.isFinite(val) || val <= 0) continue;
      if (key === 'max_consecutive_errors') rules.limits.maxConsecutiveErrors = Math.floor(val);
      if (key === 'max_steps_per_session') rules.limits.maxStepsPerSession = Math.floor(val);
      if (key === 'max_steer_body_chars') rules.limits.maxSteerBodyChars = Math.floor(val);
      continue;
    }

    if (section === 'steering_notes') {
      if (trimmed.startsWith('- ')) {
        const note = unquote(trimmed.slice(2));
        if (note) rules.steeringNotes.push(note);
      }
      continue;
    }

    if (section === 'protected_paths' || section === 'secret_patterns') {
      if (trimmed.startsWith('- ')) {
        flushItem();
        currentItem = {};
        const rest = trimmed.slice(2).trim();
        const colonIdx = rest.indexOf(':');
        if (colonIdx !== -1) {
          currentItem[rest.slice(0, colonIdx).trim()] = unquote(rest.slice(colonIdx + 1));
        }
      } else if (currentItem) {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1) {
          currentItem[trimmed.slice(0, colonIdx).trim()] = unquote(trimmed.slice(colonIdx + 1));
        }
      }
    }
  }

  flushItem();
  return rules;
}

export function findRulesFile(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, '.steer', 'rules.yaml');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadRuleSet(cwd: string): RuleSet {
  const path = findRulesFile(cwd);
  if (!path) return defaultRuleSet();
  try {
    return parseRulesYaml(readFileSync(path, 'utf8'), path);
  } catch {
    return defaultRuleSet();
  }
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, process.platform === 'win32' ? 'i' : '');
}

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'create_file',
  'delete_file',
]);

const SHELL_TOOLS = new Set(['run_command', 'Bash', 'shell', 'exec_command']);

const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;

function normalizeRelPath(filePath: string, cwd: string): string {
  const cleaned = filePath.replace(/\\/g, '/');
  if (cwd && isAbsolute(filePath)) {
    const rel = relative(cwd, filePath).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) return rel;
  }
  return cleaned.replace(/^\.\//, '');
}

function extractWriteTargets(toolName: string, args: Record<string, unknown> = {}): string[] {
  const targets: string[] = [];
  if (WRITE_TOOLS.has(toolName)) {
    for (const key of ['Path', 'path', 'file_path', 'filePath', 'notebook_path', 'target']) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) {
        targets.push(value.trim());
      }
    }
  }
  return targets;
}

function extractWrittenContent(toolName: string, args: Record<string, unknown> = {}): string {
  const chunks: string[] = [];
  if (WRITE_TOOLS.has(toolName)) {
    for (const key of ['Content', 'content', 'Replacement', 'new_string', 'new_source']) {
      const value = args[key];
      if (typeof value === 'string') chunks.push(value);
    }
    if (Array.isArray(args.Edits)) {
      for (const edit of args.Edits) {
        if (edit && typeof edit === 'object' && typeof (edit as Record<string, unknown>).Replacement === 'string') {
          chunks.push(String((edit as Record<string, unknown>).Replacement));
        }
      }
    }
  } else if (SHELL_TOOLS.has(toolName)) {
    for (const key of ['CommandLine', 'command', 'cmd']) {
      if (typeof args[key] === 'string') chunks.push(String(args[key]));
    }
  }
  return chunks.join('\n');
}

export function matchProtectedPath(
  rules: ProtectedPathRule[],
  candidatePath: string,
  cwd: string,
): ProtectedPathRule | null {
  const rel = normalizeRelPath(candidatePath, cwd);
  const base = rel.split('/').pop() ?? rel;

  // Avoid false-positive blocks on harmless template files unless matched verbatim.
  const isSafeTemplate = SAFE_ENV_TEMPLATE_RE.test(rel);

  for (const rule of rules) {
    if (isSafeTemplate && rule.pattern === '.env.*') continue;
    const re = globToRegExp(rule.pattern);
    if (re.test(rel) || (!rule.pattern.includes('/') && re.test(base))) {
      return rule;
    }
  }
  return null;
}

export function matchSecretPattern(
  rules: SecretPatternRule[],
  text: string,
): SecretPatternRule | null {
  if (!text) return null;
  for (const rule of rules) {
    try {
      const re = new RegExp(rule.regex);
      if (re.test(text)) return rule;
    } catch {
      // Ignore malformed user regexes instead of crashing the hook.
    }
  }
  return null;
}

export function evaluatePreToolUse(
  rules: RuleSet,
  toolName: string,
  args: Record<string, unknown> | undefined,
  cwd: string,
  stepCount: number,
): GuardrailDecision {
  const targets = extractWriteTargets(toolName, args);
  for (const target of targets) {
    const matched = matchProtectedPath(rules.protectedPaths, target, cwd);
    if (matched) {
      return {
        action: matched.action,
        ruleId: `protected_path:${matched.pattern}`,
        reason: `[GitSteer] ${matched.reason} (${target})`,
      };
    }
  }

  const content = extractWrittenContent(toolName, args);
  if (content) {
    const secret = matchSecretPattern(rules.secretPatterns, content);
    if (secret) {
      return {
        action: secret.action,
        ruleId: `secret:${secret.name}`,
        reason: `[GitSteer] Blocked potential secret matching rule "${secret.name}". Store secrets outside source control.`,
      };
    }
  }

  if (stepCount > 0 && stepCount === rules.limits.maxStepsPerSession) {
    return {
      action: 'warn',
      ruleId: 'limit:max_steps_per_session',
      reason: `Session reached ${stepCount} model steps.`,
      steerHint: `Session reached ${stepCount} steps. Pause, verify progress against the goal, and summarize before continuing.`,
    };
  }

  return { action: 'allow' };
}

export function evaluatePostToolUseLoop(
  rules: RuleSet,
  consecutiveErrors: number,
  toolName: string,
): GuardrailDecision {
  const threshold = rules.limits.maxConsecutiveErrors;
  if (threshold > 0 && consecutiveErrors >= threshold && consecutiveErrors % threshold === 0) {
    return {
      action: 'warn',
      ruleId: 'limit:max_consecutive_errors',
      reason: `${consecutiveErrors} consecutive tool failures detected (last: ${toolName}).`,
      steerHint: `Detected ${consecutiveErrors} consecutive tool errors (last: ${toolName}). Stop retrying blindly; inspect assumptions or ask the human.`,
    };
  }
  return { action: 'allow' };
}

export function ensureRulesFile(repoRoot: string): { path: string; created: boolean } {
  const path = join(repoRoot, '.steer', 'rules.yaml');
  if (existsSync(path)) {
    return { path, created: false };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, DEFAULT_RULES_YAML, 'utf8');
  return { path, created: true };
}

export function appendSteeringNote(repoRoot: string, note: string): string {
  const { path } = ensureRulesFile(repoRoot);
  const sanitized = note.trim().replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
  if (!sanitized) throw new Error('Steering note cannot be empty.');
  const content = readFileSync(path, 'utf8');
  if (content.includes('steering_notes:')) {
    appendFileSync(path, `  - "${sanitized}"\n`, 'utf8');
  } else {
    appendFileSync(path, `\nsteering_notes:\n  - "${sanitized}"\n`, 'utf8');
  }
  return path;
}

export function appendProtectedPathRule(
  repoRoot: string,
  pattern: string,
  reason: string,
  action: 'deny' | 'warn' = 'deny',
): string {
  const { path } = ensureRulesFile(repoRoot);
  const content = readFileSync(path, 'utf8');
  const safePattern = pattern.trim().replace(/"/g, '\\"');
  const safeReason = reason.trim().replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
  const block = `  - pattern: "${safePattern}"\n    action: ${action}\n    reason: "${safeReason}"\n`;

  if (content.includes('protected_paths:')) {
    const idx = content.indexOf('protected_paths:') + 'protected_paths:'.length;
    const newlineIdx = content.indexOf('\n', idx);
    if (newlineIdx !== -1) {
      const updated = content.slice(0, newlineIdx + 1) + block + content.slice(newlineIdx + 1);
      writeFileSync(path, updated, 'utf8');
      return path;
    }
  }
  appendFileSync(path, `\nprotected_paths:\n${block}`, 'utf8');
  return path;
}
