import { execFileSync } from 'node:child_process';
import type { SnapshotInfo } from './types.js';

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Creates a non-destructive git snapshot before redirect/abort steering.
 * Uses `git stash create` + `git update-ref refs/gitsteer/snapshots/<id>`,
 * so the working tree and user stash stack remain completely untouched.
 */
export function createGitSnapshot(cwd: string, id: string): string | null {
  if (!cwd) return null;
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return null;

  const safeId = id.replace(/[^A-Za-z0-9_.-]/g, '_');
  const message = `gitsteer-${safeId}`;
  const stashCommit = runGit(cwd, ['stash', 'create', message]);
  const targetCommit = stashCommit || runGit(cwd, ['rev-parse', 'HEAD']);
  if (!targetCommit) return null;

  const ref = `refs/gitsteer/snapshots/${safeId}`;
  const updated = runGit(cwd, ['update-ref', ref, targetCommit]);
  return updated !== null ? ref : null;
}

export function listGitSnapshots(cwd: string, limit = 20): SnapshotInfo[] {
  const out = runGit(cwd, [
    'for-each-ref',
    '--sort=-creatordate',
    `--count=${limit}`,
    '--format=%(refname)\t%(objectname:short)\t%(creatordate:iso-strict)\t%(subject)',
    'refs/gitsteer/snapshots',
  ]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [ref = '', commit = '', createdAt = '', subject = ''] = line.split('\t');
      return { ref, commit, createdAt, subject };
    });
}
