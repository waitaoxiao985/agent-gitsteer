import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ensureRulesFile } from './rules.js';
import { getAuthHeaderPath } from './daemon.js';

export interface InitOptions {
  repoRoot?: string;
  hookEntryPath?: string;
  cliEntryPath?: string;
  hosts?: Array<'antigravity' | 'claude-code'>;
  fastCurl?: boolean;
  daemonPort?: number;
}

export interface InitResult {
  rulesPath: string;
  rulesCreated: boolean;
  updatedFiles: string[];
  hookMode: 'hook-fast-node' | 'curl-direct';
  mcpSnippet: Record<string, unknown>;
}

function quoteCmdArg(value: string): string {
  return value.includes(' ') || /[^\x20-\x7e]/.test(value) ? `"${value}"` : value;
}

function readJsonOrEmpty(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function backupIfExists(filePath: string): void {
  if (existsSync(filePath)) {
    copyFileSync(filePath, `${filePath}.gitsteer.bak`);
  }
}

function writeJson(filePath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function buildHookCommand(
  hookEntryPath: string,
  host: 'antigravity' | 'claude-code',
  fastCurl: boolean,
  daemonPort: number,
): string {
  if (fastCurl) {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const headerFile = getAuthHeaderPath();
    // Reads Bearer token from local ~/.gitsteer/auth.hdr so secrets are never committed to Git.
    return `${curlBin} -sS -m 2 -X POST -H @${quoteCmdArg(headerFile)} -H "Content-Type: application/json" --data-binary @- http://127.0.0.1:${daemonPort}/v1/hook-raw/${host}`;
  }
  return `${quoteCmdArg(process.execPath)} ${quoteCmdArg(hookEntryPath)} ${host}`;
}

export function initRepository(options: InitOptions = {}): InitResult {
  const repoRoot = resolve(options.repoRoot || process.cwd());
  const hookEntryPath = resolve(options.hookEntryPath || join(import.meta.dirname, 'hook-fast.js'));
  const cliEntryPath = resolve(options.cliEntryPath || join(import.meta.dirname, 'cli.js'));
  const hosts = options.hosts || ['antigravity', 'claude-code'];
  const fastCurl = Boolean(options.fastCurl);
  const daemonPort = options.daemonPort ?? 43120;
  const updatedFiles: string[] = [];

  const rules = ensureRulesFile(repoRoot);
  if (rules.created) updatedFiles.push(rules.path);

  if (hosts.includes('antigravity')) {
    const agPath = join(repoRoot, '.agents', 'hooks.json');
    backupIfExists(agPath);
    const config = readJsonOrEmpty(agPath);
    const cmd = buildHookCommand(hookEntryPath, 'antigravity', fastCurl, daemonPort);

    config.gitsteer = {
      PreInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 5 }] }],
      Stop: [{ type: 'command', command: cmd, timeout: 5 }],
    };
    writeJson(agPath, config);
    updatedFiles.push(agPath);
  }

  if (hosts.includes('claude-code')) {
    const ccPath = join(repoRoot, '.claude', 'settings.json');
    backupIfExists(ccPath);
    const config = readJsonOrEmpty(ccPath);
    const hooks =
      config.hooks && typeof config.hooks === 'object'
        ? (config.hooks as Record<string, unknown>)
        : {};
    const cmd = buildHookCommand(hookEntryPath, 'claude-code', fastCurl, daemonPort);

    const ensureHookGroup = (eventName: string, matcher?: string): void => {
      const existing = Array.isArray(hooks[eventName])
        ? (hooks[eventName] as Array<Record<string, unknown>>)
        : [];
      const filtered = existing.filter((entry) => !JSON.stringify(entry).includes('gitsteer'));
      const newEntry: Record<string, unknown> = {
        hooks: [{ type: 'command', command: cmd, timeout: 5 }],
      };
      if (matcher !== undefined) newEntry.matcher = matcher;
      hooks[eventName] = [...filtered, newEntry];
    };

    ensureHookGroup('UserPromptSubmit');
    ensureHookGroup('PreToolUse', '*');
    ensureHookGroup('PostToolUse', '*');
    ensureHookGroup('Stop');
    config.hooks = hooks;

    writeJson(ccPath, config);
    updatedFiles.push(ccPath);
  }

  const mcpSnippet = {
    mcpServers: {
      gitsteer: {
        command: process.execPath,
        args: [cliEntryPath, 'mcp'],
      },
    },
  };

  return {
    rulesPath: rules.path,
    rulesCreated: rules.created,
    updatedFiles,
    hookMode: fastCurl ? 'curl-direct' : 'hook-fast-node',
    mcpSnippet,
  };
}
