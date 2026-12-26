import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function waitForRuntime(runtimePath: string, timeoutMs = 8000): Promise<{ port: number; token: string }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(runtimePath)) {
      try {
        return JSON.parse(readFileSync(runtimePath, 'utf8')) as { port: number; token: string };
      } catch {
        // Still writing.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for daemon runtime.json');
}

async function main(): Promise<void> {
  const tempHome = mkdtempSync(join(tmpdir(), 'gitsteer-bench-'));
  const cliEntry = join(process.cwd(), 'dist', 'src', 'cli.js');
  const fastEntry = join(process.cwd(), 'dist', 'src', 'hook-fast.js');
  const runtimePath = join(tempHome, 'runtime.json');

  // Spawn daemon in a SEPARATE process so execFileSync never blocks the daemon event loop!
  const daemonProc = spawn(process.execPath, [cliEntry, 'daemon', '--port', '0'], {
    env: { ...process.env, GITSTEER_HOME: tempHome },
    stdio: ['ignore', 'ignore', 'ignore'],
  });

  const payload = JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'bench-conv',
    rootConversationId: 'bench-conv',
    cwd: process.cwd(),
  });

  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const iterations = 25;

  try {
    const cfg = await waitForRuntime(runtimePath);
    const rawUrl = `http://127.0.0.1:${cfg.port}/v1/hook-raw/antigravity`;

    // Warm up 1 request
    await fetch(rawUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: payload,
    });

    // 1. Keep-alive HTTP client baseline
    const httpTimes: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const res = await fetch(rawUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: payload,
      });
      const txt = await res.text();
      if (txt.trim() !== '{}') throw new Error(`Unexpected http output: ${txt}`);
      httpTimes.push(performance.now() - t0);
    }
    httpTimes.sort((a, b) => a - b);

    // 2. Zero-dep hook-fast.js subprocess
    const fastNodeTimes: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const out = execFileSync(process.execPath, [fastEntry, 'antigravity'], {
        input: payload,
        encoding: 'utf8',
        env: { ...process.env, GITSTEER_HOME: tempHome },
      });
      if (out.trim() !== '{}') throw new Error(`Unexpected hook-fast output: ${out}`);
      fastNodeTimes.push(performance.now() - t0);
    }
    fastNodeTimes.sort((a, b) => a - b);

    // 3. Direct native curl.exe -> daemon /v1/hook-raw/antigravity
    const curlTimes: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const out = execFileSync(
        curlBin,
        [
          '-sS',
          '-m',
          '2',
          '-X',
          'POST',
          '-H',
          `Authorization: Bearer ${cfg.token}`,
          '-H',
          'Content-Type: application/json',
          '--data-binary',
          '@-',
          rawUrl,
        ],
        { input: payload, encoding: 'utf8' },
      );
      if (out.trim() !== '{}') throw new Error(`Unexpected curl output: ${out}`);
      curlTimes.push(performance.now() - t0);
    }
    curlTimes.sort((a, b) => a - b);

    console.log(
      JSON.stringify(
        {
          platform: process.platform,
          node: process.version,
          iterations,
          daemonLoopbackMs: {
            p50: percentile(httpTimes, 50),
            p95: percentile(httpTimes, 95),
            p99: percentile(httpTimes, 99),
          },
          hookFastNodeMs: {
            p50: percentile(fastNodeTimes, 50),
            p95: percentile(fastNodeTimes, 95),
            p99: percentile(fastNodeTimes, 99),
          },
          curlDirectMs: {
            p50: percentile(curlTimes, 50),
            p95: percentile(curlTimes, 95),
            p99: percentile(curlTimes, 99),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    daemonProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    rmSync(tempHome, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
