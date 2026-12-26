export function renderWebUiHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>GitSteer · 跨宿主 Agent 纠偏控制台</title>
  <style>
    :root {
      --bg: #0f1115;
      --surface: #171a21;
      --surface-2: #1f242e;
      --border: #2a313e;
      --text: #eef1f6;
      --muted: #8b95a7;
      --accent: #4f8cff;
      --ok: #2ecc71;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --surface: #ffffff;
        --surface-2: #eef1f5;
        --border: #d8dee8;
        --text: #15181e;
        --muted: #5a6475;
        --accent: #2563eb;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 14px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .brand { font-weight: 700; font-size: 16px; display: flex; gap: 8px; align-items: center; }
    .pill {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    main { max-width: 1180px; margin: 0 auto; padding: 18px 20px; display: grid; gap: 16px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .stat .label { font-size: 12px; color: var(--muted); }
    .stat .val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .grid { display: grid; grid-template-columns: 1.2fr 1fr; gap: 16px; }
    @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    h2 { font-size: 14px; margin: 0 0 10px; color: var(--text); }
    label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
    input, select, textarea, button {
      font: inherit;
      font-size: 13px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      padding: 8px 10px;
    }
    textarea { width: 100%; min-height: 74px; resize: vertical; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
    .row > * { flex: 1; min-width: 110px; }
    button {
      background: var(--accent);
      color: #fff;
      border: none;
      cursor: pointer;
      font-weight: 600;
      padding: 8px 14px;
      flex: 0 0 auto;
    }
    button.secondary { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
    button.danger { background: var(--danger); }
    .list { display: grid; gap: 8px; max-height: 360px; overflow: auto; }
    .item {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 10px;
      background: var(--surface-2);
      font-size: 12px;
    }
    .item-head { display: flex; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
    .badge { font-size: 11px; padding: 1px 6px; border-radius: 6px; font-weight: 600; }
    .lane-hint { background: rgba(79,140,255,0.18); color: var(--accent); }
    .lane-redirect { background: rgba(245,158,11,0.2); color: var(--warn); }
    .lane-abort { background: rgba(239,68,68,0.2); color: var(--danger); }
    .status-acked { color: var(--ok); }
    .muted { color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
    .empty { color: var(--muted); font-size: 12px; padding: 10px 0; }
  </style>
</head>
<body>
  <header>
    <div class="brand">GitSteer <span class="pill">MIT · Local Only</span></div>
    <button class="secondary" id="refreshBtn">刷新</button>
  </header>
  <main>
    <section class="stats" id="stats"></section>
    <section class="grid">
      <div class="card">
        <h2>发送运行中纠偏指令（Steer）</h2>
        <div class="row">
          <div>
            <label for="sessionSelect">目标会话</label>
            <select id="sessionSelect"><option value="*">*（全部活跃会话）</option></select>
          </div>
          <div>
            <label for="laneSelect">通道等级</label>
            <select id="laneSelect">
              <option value="hint">hint（软提示）</option>
              <option value="redirect">redirect（自动 Git 快照 + 改向）</option>
              <option value="abort">abort（自动 Git 快照 + 熔断）</option>
            </select>
          </div>
        </div>
        <label for="steerBody">结构化差分指令（≤300 字，避免贴全文击穿 Cache）</label>
        <textarea id="steerBody" placeholder="例如：鉴权统一走 src/gateway/auth.ts，禁止改 middleware/"></textarea>
        <div class="row" style="margin-top:8px; justify-content:space-between;">
          <span class="muted" id="sendStatus"></span>
          <button id="sendBtn">发送到纠偏信箱</button>
        </div>
      </div>

      <div class="card">
        <h2>.steer/rules.yaml 护栏规则</h2>
        <div class="list" id="rulesBox" style="max-height:170px;"></div>
        <div class="row" style="margin-top:10px;">
          <input id="noteInput" placeholder="新增团队防跑偏 note（一键写入 .steer/rules.yaml）" />
          <button class="secondary" id="addNoteBtn">固化规则</button>
        </div>
      </div>
    </section>

    <section class="grid">
      <div class="card">
        <h2>纠偏信箱与回执流</h2>
        <div class="list" id="eventsList"></div>
      </div>
      <div class="card">
        <h2>活跃会话与审计 / 快照</h2>
        <div class="list" id="sessionsList"></div>
      </div>
    </section>
  </main>

  <script>
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString() : '-';

    async function api(path, opts) {
      const res = await fetch(path, {
        ...opts,
        headers: { 'Content-Type': 'application/json', ...(opts?.headers || {}) },
      });
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    }

    async function refresh() {
      const [m, s, e, r] = await Promise.all([
        api('/v1/metrics'),
        api('/v1/sessions'),
        api('/v1/events'),
        api('/v1/rules'),
      ]);
      const met = m.metrics;
      document.getElementById('stats').innerHTML = [
        ['活跃会话', met.totalSessions],
        ['待消费纠偏', met.pendingSteers],
        ['已投递 / 已回执', met.deliveredSteers + ' / ' + met.ackedSteers],
        ['护栏拦截', met.blockedCalls],
        ['死循环告警', met.loopWarnings],
        ['Git 快照', met.snapshotsCreated],
        ['估算省返工轮次', met.estimatedTurnsSaved],
      ].map(([k,v]) => '<div class="stat"><div class="label">'+esc(k)+'</div><div class="val">'+esc(v)+'</div></div>').join('');

      const sel = document.getElementById('sessionSelect');
      const prev = sel.value;
      sel.innerHTML = '<option value="*">*（全部活跃会话）</option>' +
        s.sessions.map(x => '<option value="'+esc(x.rootSessionId)+'">'+esc(x.host+' · '+x.rootSessionId.slice(0,12))+'</option>').join('');
      if ([...sel.options].some(o => o.value === prev)) sel.value = prev;

      document.getElementById('eventsList').innerHTML = e.events.length
        ? e.events.map(ev =>
            '<div class="item">' +
              '<div class="item-head">' +
                '<span><span class="badge lane-'+esc(ev.lane)+'">'+esc(ev.lane)+'</span> <span class="muted">'+esc(ev.source)+'</span> <span class="mono">'+esc(ev.id)+'</span></span>' +
                '<span class="status-'+esc(ev.status)+'">'+esc(ev.status)+' · '+fmtTime(ev.createdAt)+'</span>' +
              '</div>' +
              '<div>'+esc(ev.body)+'</div>' +
              '<div class="row" style="margin:6px 0 0; justify-content:space-between;">' +
                '<span class="muted mono">session: '+esc(ev.rootSessionId.slice(0,16))+(ev.snapshotRef ? ' · snap: '+esc(ev.snapshotRef) : '')+'</span>' +
                '<button class="secondary promote-btn" data-body="'+esc(ev.body)+'">固化为规则</button>' +
              '</div>' +
            '</div>'
          ).join('')
        : '<div class="empty">暂无纠偏事件</div>';

      document.querySelectorAll('.promote-btn').forEach(btn => {
        btn.onclick = async () => {
          const note = btn.getAttribute('data-body') || '';
          if (!note) return;
          await api('/v1/rules/note', { method: 'POST', body: JSON.stringify({ note }) });
          document.getElementById('sendStatus').textContent = '已写入 .steer/rules.yaml';
          refresh();
        };
      });

      document.getElementById('sessionsList').innerHTML = s.sessions.length
        ? s.sessions.map(x =>
            '<div class="item">' +
              '<div class="item-head"><strong>'+esc(x.host)+'</strong><span class="mono">'+esc(x.rootSessionId.slice(0,16))+'</span></div>' +
              '<div class="muted">steps: '+esc(x.stepCount)+' · errStreak: '+esc(x.consecutiveErrors)+' · blocked: '+esc(x.blockedCount)+' · last: '+fmtTime(x.lastEventAt)+'</div>' +
              '<div class="mono muted">'+esc(x.cwd)+'</div>' +
            '</div>'
          ).join('')
        : '<div class="empty">尚未捕获宿主会话（执行 gitsteer init 后运行 Agent）</div>';

      const rules = r.rules;
      const items = [
        ...rules.protectedPaths.map(p => '<div class="item"><span class="badge lane-abort">'+esc(p.action)+'</span> <span class="mono">'+esc(p.pattern)+'</span><div class="muted">'+esc(p.reason)+'</div></div>'),
        ...rules.secretPatterns.map(p => '<div class="item"><span class="badge lane-abort">secret</span> <span class="mono">'+esc(p.name)+'</span></div>'),
        ...rules.steeringNotes.map(n => '<div class="item"><span class="badge lane-hint">note</span> '+esc(n)+'</div>'),
      ];
      document.getElementById('rulesBox').innerHTML = items.length ? items.join('') : '<div class="empty">暂无规则</div>';
    }

    document.getElementById('sendBtn').onclick = async () => {
      const body = document.getElementById('steerBody').value.trim();
      if (!body) return;
      const rootSessionId = document.getElementById('sessionSelect').value;
      const lane = document.getElementById('laneSelect').value;
      const res = await api('/v1/steer', {
        method: 'POST',
        body: JSON.stringify({ rootSessionId, source: 'human', lane, body }),
      });
      document.getElementById('steerBody').value = '';
      document.getElementById('sendStatus').textContent = '已入队 ' + res.event.id + (res.event.snapshotRef ? '（已存快照）' : '');
      refresh();
    };

    document.getElementById('addNoteBtn').onclick = async () => {
      const input = document.getElementById('noteInput');
      const note = input.value.trim();
      if (!note) return;
      await api('/v1/rules/note', { method: 'POST', body: JSON.stringify({ note }) });
      input.value = '';
      refresh();
    };

    document.getElementById('refreshBtn').onclick = refresh;
    refresh();
    setInterval(refresh, 4000);
  </script>
</body>
</html>`;
}
