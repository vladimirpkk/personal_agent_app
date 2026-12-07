(() => {
  const TAB_META = {
    overview: ["审计大盘", "入站裁决 · 对话 Transcript · 工具与敏感外发审计"],
    inbound: ["入站决策审计", "记录每一条飞书入站消息的规则匹配与放行/拦截理由"],
    sessions: ["对话回放 & 会话", "查看持久化会话完整多轮对话、工具调用入参出参与历史挂载"],
    actions: ["敏感操作台账", "审计对外发消息、转发、查通讯录、高危权限审批与策略变更"],
    capabilities: ["Skills & MCP 资产", "实时盘点 Workers、独立 HOME Skills 与内外置 MCP 权限与调用统计"],
    cognitive: ["认知与待办", "4 块极简积木：知识库 Wiki · 记忆本 · 干净工作待办 · 介入收件箱与 4 环召回模拟器"],
    approvals: ["审批与求助", "ask_human 人工介入 · PermissionBroker · 草稿箱审批"],
    policy: ["规则演练 & 热更新", "干跑验证规则命中并安全热更新策略配置"],
    sandbox: ["消息联调沙盒", "仅 local-dev 模式可见：模拟群聊/私聊/OwnerYield 触发完整链路"],
  };

  let authToken = localStorage.getItem("agent_console_token") || "";
  let activeTab = "overview";
  let sse = null;
  let cachedCapabilities = null;
  let cachedSessions = [];
  let selectedSessionKey = "";
  let qrPollTimer = null;
  let activeQrSessionId = "";

  const $ = (id) => document.getElementById(id);

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(ms) {
    if (!ms) return "-";
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  }

  function fmtShortTime(ms) {
    if (!ms) return "-";
    return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
  }

  function verdictTag(v) {
    const map = {
      allow: "ok",
      ignore: "muted",
      deny: "err",
      owner_yield: "warn",
      control_cmd: "info",
      echo: "muted",
      intercepted: "info",
    };
    return `<span class="tag ${map[v] || "muted"}">${esc(v)}</span>`;
  }

  function outcomeTag(o) {
    const map = { ok: "ok", completed: "ok", denied: "warn", pending: "warn", error: "err", failed: "err", cancelled: "warn" };
    return `<span class="tag ${map[o] || "muted"}">${esc(o)}</span>`;
  }

  function scopeTag(scope, label) {
    const cls = scope === "owner_only" ? "warn" : scope === "all_authorized" ? "ok" : "info";
    return `<span class="tag ${cls}">${esc(label)}</span>`;
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const resp = await fetch(url, { ...opts, headers });
    if (resp.status === 401) {
      $("auth-modal").classList.remove("hidden");
      throw new Error("unauthorized");
    }
    const text = await resp.text();
    const data = text.trim() ? JSON.parse(text) : {};
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  async function downloadExport(url, filename) {
    const headers = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const resp = await fetch(url, { headers });
    if (resp.status === 401) {
      $("auth-modal").classList.remove("hidden");
      return;
    }
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // -------------------- Slide-Over Trace Drawer --------------------

  async function openTraceDrawer(traceId) {
    if (!traceId) return;
    $("drawer-trace-id").textContent = traceId;
    $("drawer-title").textContent = "加载完整回放...";
    $("drawer-body").innerHTML = `<div class="muted small">正在读取 SQLite 持久化记录...</div>`;
    $("trace-drawer").classList.remove("hidden");
    try {
      const detail = await api(`/api/audit/turns/${encodeURIComponent(traceId)}`);
      $("drawer-title").textContent = `Turn 回放 · ${detail.turn?.workerId || "-"}`;
      $("drawer-body").innerHTML = renderTurnBlock(detail.turn, detail.events || [], detail.actions || []);
    } catch (err) {
      $("drawer-body").innerHTML = `<div class="bubble error">加载失败: ${esc(err.message)}</div>`;
    }
  }

  function closeTraceDrawer() {
    $("trace-drawer").classList.add("hidden");
  }

  function renderTurnBlock(turn, events, actions) {
    if (!turn) return `<div class="muted small">未找到该 Turn 持久化记录。</div>`;
    const meta = turn.metadata || {};
    const routeBadge = turn.routeStrategy
      ? `<span class="tag info">route: ${esc(turn.routeStrategy)}${turn.routeReason ? ` (${esc(turn.routeReason)})` : ""}</span>`
      : "";

    const eventCards = (events || [])
      .map((ev) => {
        const isTool = ev.kind === "mcp_tool_call" || ev.kind === "tool_call";
        const icon =
          ev.kind === "mcp_tool_call"
            ? "🧰 MCP"
            : ev.kind === "route_selected"
              ? "🧭 路由"
              : ev.kind.startsWith("delegation")
                ? "🤝 委派"
                : ev.kind.startsWith("permission")
                  ? "🛡️ 权限"
                  : ev.kind.startsWith("escalation")
                    ? "🙋 人工介入"
                    : "⚙️ 工具";
        const badge = ev.isError ? `<span class="tag err">ERROR</span>` : `<span class="tag ok">OK</span>`;
        const dur = ev.durationMs !== undefined ? `${ev.durationMs}ms` : "";
        return `
          <details class="tool-card"${isTool && ev.isError ? " open" : ""}>
            <summary>
              <span><strong>${icon}</strong> <span class="mono">${esc(ev.title)}</span></span>
              <span class="row">${badge}<span class="muted mono">${esc(dur)}</span><span class="muted mono">${fmtShortTime(ev.tsMs)}</span></span>
            </summary>
            <pre>${esc(JSON.stringify(ev.payload, null, 2))}</pre>
          </details>
        `;
      })
      .join("");

    const actionBadges = (actions || [])
      .map(
        (a) =>
          `<div class="item-box small"><span class="tag info">${esc(a.category)}</span> <strong>${esc(a.action)}</strong> ${outcomeTag(a.outcome)} → <span class="mono">${esc(a.target || "-")}</span><div class="muted mt">${esc(a.summary)}</div></div>`
      )
      .join("");

    return `
      <div class="turn-block">
        <div class="row between">
          <div class="row">
            <strong>${esc(turn.workerId)}</strong>
            ${outcomeTag(turn.status)}
            ${routeBadge}
            <span class="pill">${esc(turn.lane)}</span>
            <span class="pill">${turn.durationMs}ms</span>
            <span class="pill">tools: ${turn.toolCallCount}${turn.failedToolCount ? ` (${turn.failedToolCount} err)` : ""}</span>
          </div>
          <span class="muted mono small">${fmtTime(turn.startedAtMs)}</span>
        </div>
        <div class="muted mono small">traceId: ${esc(turn.traceId)}${meta.chatId ? ` · chat: ${esc(meta.chatId)}` : ""}${meta.ruleName ? ` · rule: ${esc(meta.ruleName)}` : ""}</div>

        ${turn.inputText ? `<div><div class="small muted">用户输入</div><div class="bubble user">${esc(turn.inputText)}</div></div>` : ""}

        ${eventCards ? `<div class="stack"><div class="small muted">执行轨迹与工具调用（${events.length}）</div>${eventCards}</div>` : ""}

        ${turn.assistantText ? `<div><div class="small muted">模型输出</div><div class="bubble assistant">${esc(turn.assistantText)}</div></div>` : ""}
        ${turn.error ? `<div class="bubble error">错误 / 中止原因: ${esc(turn.error)}</div>` : ""}

        ${actionBadges ? `<div class="stack"><div class="small muted">产生的外部动作 / 审批（${actions.length}）</div>${actionBadges}</div>` : ""}
      </div>
    `;
  }

  // -------------------- Tab Refreshers --------------------

  async function refreshGatewayAuth() {
    try {
      const st = await api("/api/gateway/auth/status");
      const badge = $("gw-auth-badge");
      const detail = $("gw-auth-detail");
      const btn = $("gw-qr-start-btn");
      if (st.mode === "local-dev") {
        badge.className = "tag info";
        badge.textContent = "本地沙盒模式 (local-dev)";
        detail.textContent = "需以 GATEWAY_MODE=http-ws 启动以启用飞书扫码";
        btn.disabled = true;
        return;
      }
      btn.disabled = false;
      if (st.authenticated && st.state === "running") {
        badge.className = "tag ok";
        badge.textContent = "已连接飞书长连";
        detail.textContent = `userId=${st.userId || "?"} · region=${st.region || "feishu"}`;
        btn.textContent = "重新扫码切换账号";
      } else if (st.state === "unreachable") {
        badge.className = "tag err";
        badge.textContent = "lark-gateway 未启动";
        detail.textContent = st.error || "127.0.0.1:8781 未响应";
        btn.textContent = "网页扫码登录";
      } else {
        badge.className = "tag warn";
        badge.textContent = st.state === "login_required" ? "未登录（请扫码）" : String(st.state || "等待连接");
        detail.textContent = st.error || "点击右侧「网页扫码登录」";
        btn.textContent = "网页扫码登录";
      }
    } catch {
      // ignore
    }
  }

  function stopQrPolling() {
    if (qrPollTimer) {
      clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
    activeQrSessionId = "";
  }

  async function startWebQrLogin() {
    stopQrPolling();
    const region = $("gw-qr-region").value || "feishu";
    $("gw-qr-panel").classList.remove("hidden");
    $("gw-qr-status-text").textContent = "正在向飞书申请二维码...";
    $("gw-qr-img").removeAttribute("src");
    try {
      const res = await api("/api/gateway/auth/qr/start", {
        method: "POST",
        body: JSON.stringify({ region }),
      });
      activeQrSessionId = res.sessionId;
      $("gw-qr-img").src = res.qrImageDataUrl;
      $("gw-qr-status-text").textContent = res.statusLabel || "请使用手机飞书扫描二维码";
      qrPollTimer = setInterval(async () => {
        if (!activeQrSessionId) return;
        try {
          const st = await api(`/api/gateway/auth/qr/status?sessionId=${encodeURIComponent(activeQrSessionId)}`);
          $("gw-qr-status-text").textContent = st.statusLabel || st.status;
          if (st.status === "success") {
            stopQrPolling();
            await refreshGatewayAuth();
            setTimeout(() => $("gw-qr-panel").classList.add("hidden"), 2500);
          } else if (st.status === "expired" || st.status === "cancelled" || st.status === "error") {
            stopQrPolling();
          }
        } catch {
          stopQrPolling();
        }
      }, 1500);
    } catch (err) {
      $("gw-qr-status-text").textContent = `申请二维码失败：${err.message}`;
    }
  }

  async function refreshOverview() {
    void refreshGatewayAuth();
    const hours = Number($("analytics-window").value) || 24;
    const [appInfo, snap, analytics, inboundStats, recentTurns, escs, perms] = await Promise.all([
      api("/api/app/info"),
      api("/api/chat/snapshot"),
      api(`/api/audit/analytics?windowHours=${hours}`),
      api(`/api/chat/audit/stats?windowHours=${hours}`),
      api("/api/audit/turns?limit=20"),
      api("/api/escalations"),
      api("/api/permissions/pending"),
    ]);

    $("rev-pill").textContent = `rev: ${snap.policyRevision}`;
    $("sidebar-meta").textContent = `${appInfo.gatewayMode} · ${appInfo.ownerBotFeishuEnabled ? "OwnerBot 在线" : "Console 模式"}`;
    if (appInfo.gatewayMode === "local-dev") $("nav-sandbox").classList.remove("hidden");

    const allowCount = inboundStats.byVerdict?.allow || 0;
    const failedTurns = (analytics.turnsByStatus?.failed || 0) + (analytics.turnsByStatus?.cancelled || 0);
    const outCount = analytics.actionsByCategory?.outbound || 0;
    const fwdCount = analytics.actionsByCategory?.forward || 0;
    const pendingEscPerm = (escs.pending?.length || 0) + (perms.pendingIds?.length || 0);
    const totalBadge = (snap.pendingDrafts || 0) + pendingEscPerm;

    $("kpi-inbound").textContent = `${allowCount} / ${inboundStats.total || 0}`;
    $("kpi-turns").textContent = `${analytics.totalTurns || 0} (${failedTurns})`;
    $("kpi-tools").textContent = `${analytics.totalToolCalls || 0} (${analytics.failedToolCalls || 0})`;
    $("kpi-outbound").textContent = `${outCount} / ${fwdCount}`;
    $("kpi-active").textContent = String(snap.activeTurns?.length || 0);
    $("kpi-pending").textContent = `${snap.pendingDrafts || 0} / ${pendingEscPerm}`;

    const badge = $("badge-approvals");
    if (totalBadge > 0) {
      badge.textContent = String(totalBadge);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    // Top tools bar chart
    const topTools = analytics.topTools || [];
    const maxCalls = Math.max(1, ...topTools.map((t) => t.totalCalls));
    $("top-tools-chart").innerHTML = topTools.length
      ? topTools
          .map((t) => {
            const pct = Math.round((t.totalCalls / maxCalls) * 100);
            return `
              <div class="bar-row">
                <span class="mono" style="width:155px;overflow:hidden;text-overflow:ellipsis;">${esc(t.toolName)}</span>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
                <span class="mono" style="width:95px;text-align:right;">${t.totalCalls}次${t.errorCalls ? ` (${t.errorCalls}错)` : ""}</span>
              </div>`;
          })
          .join("")
      : `<div class="muted small">时间窗内暂无工具调用记录</div>`;

    // Workers & Lanes
    $("workers-list").innerHTML = (snap.workers || []).length
      ? snap.workers
          .map(
            (w) =>
              `<div class="item-box row between"><strong>${esc(w.id)}</strong><span class="tag ${w.connected ? "ok" : "muted"}">${w.connected ? "connected" : "idle"}</span></div>`
          )
          .join("")
      : `<div class="muted small">尚无活跃 ACP 子进程（首轮触发时按需拉起）</div>`;

    const lanes = snap.lanes || {};
    $("lanes-list").innerHTML = Object.entries(lanes)
      .map(
        ([name, m]) =>
          `<div class="item-box row between"><span class="mono">${esc(name)}</span><span class="small muted">running ${m.running}/${m.limit} · queued ${m.queued}</span></div>`
      )
      .join("");

    // Active turns
    const active = snap.activeTurns || [];
    $("active-turns-list").innerHTML = active.length
      ? active
          .map(
            (t) => `
            <div class="item-box row between">
              <div><strong>${esc(t.agent)}</strong> <span class="mono muted">${esc(t.traceId)}</span><div class="small muted mono">${esc(t.sessionKey)}</div></div>
              <button class="btn danger small" data-break="${esc(t.traceId)}">打断</button>
            </div>`
          )
          .join("")
      : `<div class="muted small">当前无在途 Turn</div>`;

    document.querySelectorAll("[data-break]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/turns/${encodeURIComponent(btn.dataset.break)}/break`, { method: "POST", body: "{}" });
        await refreshOverview();
      });
    });

    // Recent persisted turns
    const turns = recentTurns.turns || [];
    $("recent-turns-list").innerHTML = turns.length
      ? turns
          .map(
            (t) => `
            <div class="item-box" style="cursor:pointer;" data-open-trace="${esc(t.traceId)}">
              <div class="row between">
                <div class="row"><strong>${esc(t.workerId)}</strong> ${outcomeTag(t.status)} <span class="pill">${t.durationMs}ms</span> <span class="pill">tools:${t.toolCallCount}</span></div>
                <span class="muted mono small">${fmtShortTime(t.startedAtMs)}</span>
              </div>
              <div class="small muted mt" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.inputText || t.sessionKey)}</div>
            </div>`
          )
          .join("")
      : `<div class="muted small">暂无持久化 Turn 记录</div>`;

    document.querySelectorAll("[data-open-trace]").forEach((el) => {
      el.addEventListener("click", () => void openTraceDrawer(el.dataset.openTrace));
    });
  }

  async function refreshInbound() {
    const qs = new URLSearchParams();
    const q = $("inbound-q").value.trim();
    const verdict = $("inbound-verdict").value;
    if (q) qs.set("q", q);
    if (verdict) qs.set("verdict", verdict);
    qs.set("limit", "150");
    const data = await api(`/api/chat/audit/inbound?${qs.toString()}`);
    const rows = data.records || [];
    $("inbound-tbody").innerHTML = rows.length
      ? rows
          .map((r) => {
            const passive = (r.passiveRules || []).length ? ` + passive:[${r.passiveRules.join(",")}]` : "";
            const ruleCol = `${esc(r.ruleName || "-")}${esc(passive)}<div class="muted mono">${esc(r.profile || "-")} / ${esc(r.agent || "-")}</div>`;
            const actBtn = r.traceId
              ? `<button class="btn small" data-open-trace="${esc(r.traceId)}">回放</button>`
              : `<span class="muted small">-</span>`;
            return `
              <tr>
                <td class="mono" style="white-space:nowrap;">${fmtTime(r.tsMs)}</td>
                <td><strong>${esc(r.chatName)}</strong><div class="muted mono">${esc(r.chatType)} · ${esc(r.chatId)}</div></td>
                <td>${esc(r.senderName)}${r.isOwner ? ' <span class="tag warn">主人</span>' : ""}${r.atMe ? ' <span class="tag info">@我</span>' : ""}</td>
                <td style="max-width:300px;word-break:break-word;">${esc(r.contentPreview)}</td>
                <td>${verdictTag(r.verdict)}</td>
                <td>${ruleCol}</td>
                <td>${actBtn}</td>
              </tr>`;
          })
          .join("")
      : `<tr><td colspan="7" class="muted">暂无入站审计记录</td></tr>`;

    $("inbound-tbody").querySelectorAll("[data-open-trace]").forEach((b) => {
      b.addEventListener("click", () => void openTraceDrawer(b.dataset.openTrace));
    });
  }

  async function refreshSessions() {
    const data = await api("/api/sessions?limit=200");
    cachedSessions = data.sessions || [];
    renderSessionsList();
    if (selectedSessionKey) {
      await loadSessionTranscript(selectedSessionKey);
    }
  }

  function renderSessionsList() {
    const q = $("session-filter-q").value.trim().toLowerCase();
    const list = q
      ? cachedSessions.filter(
          (s) =>
            s.sessionKey.toLowerCase().includes(q) ||
            s.agent.toLowerCase().includes(q) ||
            JSON.stringify(s.metadata || {}).toLowerCase().includes(q)
        )
      : cachedSessions;
    $("sessions-count").textContent = String(list.length);
    $("sessions-list").innerHTML = list.length
      ? list
          .map(
            (s) => `
            <div class="session-item ${s.sessionKey === selectedSessionKey ? "active" : ""}" data-select-sk="${esc(s.sessionKey)}">
              <div class="row between">
                <strong>${esc(s.agent)}</strong>
                <span class="muted mono small">${fmtShortTime(s.updatedAtMs)}</span>
              </div>
              <div class="mono small muted" style="word-break:break-all;margin-top:4px;">${esc(s.sessionKey)}</div>
            </div>`
          )
          .join("")
      : `<div class="muted small">暂无持久化会话</div>`;

    $("sessions-list").querySelectorAll("[data-select-sk]").forEach((el) => {
      el.addEventListener("click", async () => {
        selectedSessionKey = el.dataset.selectSk;
        renderSessionsList();
        await loadSessionTranscript(selectedSessionKey);
      });
    });
  }

  async function loadSessionTranscript(sessionKey) {
    $("transcript-header-title").textContent = "对话 Transcript 回放";
    $("transcript-header-sub").textContent = sessionKey;
    $("transcript-body").innerHTML = `<div class="muted small">加载中...</div>`;
    try {
      const data = await api(`/api/audit/sessions/${encodeURIComponent(sessionKey)}/transcript?limit=100`);
      const turns = data.turns || [];
      $("transcript-header-title").textContent = `对话 Transcript 回放（共 ${turns.length} 轮）`;
      $("transcript-body").innerHTML = turns.length
        ? turns.map((t) => renderTurnBlock(t.turn, t.events, t.actions)).join("")
        : `<div class="muted small">该会话暂无已持久化的 Turn 对话记录。</div>`;
    } catch (err) {
      $("transcript-body").innerHTML = `<div class="bubble error">${esc(err.message)}</div>`;
    }
  }

  async function refreshActions() {
    const qs = new URLSearchParams();
    const q = $("actions-q").value.trim();
    const cat = $("actions-category").value;
    const outcome = $("actions-outcome").value;
    if (q) qs.set("q", q);
    if (cat) qs.set("category", cat);
    if (outcome) qs.set("outcome", outcome);
    qs.set("limit", "150");
    const data = await api(`/api/audit/actions?${qs.toString()}`);
    const rows = data.actions || [];
    $("actions-tbody").innerHTML = rows.length
      ? rows
          .map(
            (a) => `
            <tr>
              <td class="mono" style="white-space:nowrap;">${fmtTime(a.tsMs)}</td>
              <td><span class="tag info">${esc(a.category)}</span><div class="mono small mt">${esc(a.action)}</div></td>
              <td>${outcomeTag(a.outcome)}</td>
              <td><span class="mono">${esc(a.actorName || a.actorId || "-")}</span><div class="muted mono">→ ${esc(a.target || "-")}</div></td>
              <td style="max-width:340px;">
                <div>${esc(a.summary)}</div>
                <details class="tool-card mt"><summary>查看详情 JSON</summary><pre>${esc(JSON.stringify(a.details, null, 2))}</pre></details>
              </td>
              <td>${a.traceId ? `<button class="btn small" data-open-trace="${esc(a.traceId)}">回放</button>` : "-"}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="6" class="muted">暂无敏感操作记录</td></tr>`;

    $("actions-tbody").querySelectorAll("[data-open-trace]").forEach((b) => {
      b.addEventListener("click", () => void openTraceDrawer(b.dataset.openTrace));
    });
  }

  async function refreshCapabilities(rescan = false) {
    cachedCapabilities = await api(rescan ? "/api/capabilities/rescan" : "/api/capabilities", {
      method: rescan ? "POST" : "GET",
    });
    renderCapabilities();
  }

  function renderCapabilities() {
    const cap = cachedCapabilities;
    if (!cap) return;
    $("cap-scanned-at").textContent = `最近扫描：${fmtTime(cap.scannedAtMs)}`;

    $("cap-workers-grid").innerHTML = (cap.workers || []).length
      ? cap.workers
          .map(
            (w) => `
            <div class="item-box">
              <div class="row between">
                <strong>${esc(w.id)}</strong>
                <span class="tag ${w.runtimeStatus?.connected ? "ok" : "muted"}">${w.runtimeStatus?.connected ? "已连接" : "按需拉起"}</span>
              </div>
              <div class="mono small muted mt">${esc(w.command)} ${esc((w.args || []).join(" "))}</div>
              <div class="small muted mt">HOME: <span class="mono">${esc(w.homeDir)}</span></div>
              <div class="small muted">CODEX_HOME: <span class="mono">${esc(w.codexHome)}</span></div>
              <div class="row mt">
                <span class="pill">Skills: ${w.skillCount}</span>
                <span class="pill">外部 MCP: ${w.externalMcpCount}</span>
                ${w.defaultModel ? `<span class="pill">model: ${esc(w.defaultModel)}</span>` : ""}
                ${w.hasSystemPrompt ? `<span class="tag info">custom systemPrompt</span>` : ""}
              </div>
            </div>`
          )
          .join("")
      : `<div class="muted small">未配置 workers.yaml（当前扫描宿主机默认 Skills 目录）</div>`;

    $("cap-builtin-mcp-tbody").innerHTML = (cap.builtinMcpTools || [])
      .map(
        (t) => `
        <tr>
          <td class="mono"><strong>${esc(t.name)}</strong></td>
          <td>${scopeTag(t.scope, t.scopeLabel)}</td>
          <td>${esc(t.description)}</td>
          <td class="mono">${t.totalCalls}</td>
          <td class="mono">${t.errorCalls ? `<span class="tag err">${t.errorCalls}</span>` : "0"}</td>
          <td class="mono">${t.avgDurationMs ? `${t.avgDurationMs}ms` : "-"}</td>
        </tr>`
      )
      .join("");

    $("cap-ext-mcp-tbody").innerHTML = (cap.externalMcpServers || []).length
      ? cap.externalMcpServers
          .map(
            (m) => `
            <tr>
              <td class="mono">${esc(m.workerId)}</td>
              <td><strong>${esc(m.name)}</strong></td>
              <td><span class="tag info">${esc(m.transport)}</span></td>
              <td class="mono" style="word-break:break-all;">${esc(m.target)}</td>
              <td class="mono muted">${esc((m.envKeys || []).join(", ") || "-")}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">尚未在 workers.yaml 中挂载外部 MCP Server</td></tr>`;

    renderSkillsTable();
  }

  function renderSkillsTable() {
    if (!cachedCapabilities) return;
    const q = $("cap-skill-q").value.trim().toLowerCase();
    const list = (cachedCapabilities.skills || []).filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.path.toLowerCase().includes(q) ||
        s.workerIds.some((w) => w.toLowerCase().includes(q))
    );
    $("cap-skills-count").textContent = String(list.length);
    $("cap-skills-tbody").innerHTML = list.length
      ? list
          .map(
            (s) => `
            <tr>
              <td class="mono"><strong>${esc(s.name)}</strong></td>
              <td>${s.workerIds.map((w) => `<span class="pill">${esc(w)}</span>`).join(" ")}</td>
              <td style="max-width:420px;">${esc(s.description || "-")}</td>
              <td class="mono muted" style="max-width:280px;word-break:break-all;">${esc(s.path)}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="muted">未发现匹配的 SKILL.md</td></tr>`;
  }

  async function refreshApprovals() {
    const status = $("draft-status-filter").value;
    const [escs, perms, drafts, notifs] = await Promise.all([
      api("/api/escalations"),
      api("/api/permissions/pending"),
      api(`/api/chat/drafts${status ? `?status=${encodeURIComponent(status)}` : ""}`),
      api("/api/owner/notifications?limit=30"),
    ]);

    $("escalations-list").innerHTML = (escs.pending || []).length
      ? escs.pending
          .map(
            (e) => `
            <div class="item-box">
              <div class="row between"><strong>${esc(e.question)}</strong><span class="mono muted">${esc(e.escalationId)}</span></div>
              ${e.context ? `<div class="small muted mt">${esc(e.context)}</div>` : ""}
              <div class="row mt">
                <input id="esc-ans-${esc(e.escalationId)}" placeholder="输入回复给 Agent..." style="flex:1;" />
                <button class="btn primary small" data-esc-reply="${esc(e.escalationId)}">提交回复</button>
              </div>
            </div>`
          )
          .join("")
      : `<div class="muted small">无待处理求助</div>`;

    document.querySelectorAll("[data-esc-reply]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.escReply;
        const ans = $(`esc-ans-${id}`).value.trim();
        await api(`/api/escalations/${encodeURIComponent(id)}/respond`, {
          method: "POST",
          body: JSON.stringify({ answer: ans || "继续执行" }),
        });
        await refreshApprovals();
      });
    });

    $("permissions-list").innerHTML = (perms.pendingIds || []).length
      ? perms.pendingIds
          .map(
            (id) => `
            <div class="item-box row between">
              <span class="mono">${esc(id)}</span>
              <div class="row">
                <button class="btn primary small" data-perm-allow="${esc(id)}">允许一次</button>
                <button class="btn danger small" data-perm-deny="${esc(id)}">拒绝</button>
              </div>
            </div>`
          )
          .join("")
      : `<div class="muted small">无待审批高危工具请求</div>`;

    document.querySelectorAll("[data-perm-allow]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/permissions/${encodeURIComponent(btn.dataset.permAllow)}/respond`, {
          method: "POST",
          body: JSON.stringify({ optionId: "allow_once" }),
        });
        await refreshApprovals();
      });
    });
    document.querySelectorAll("[data-perm-deny]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/permissions/${encodeURIComponent(btn.dataset.permDeny)}/respond`, {
          method: "POST",
          body: JSON.stringify({ optionId: "reject_once" }),
        });
        await refreshApprovals();
      });
    });

    $("drafts-list").innerHTML = (drafts.drafts || []).length
      ? drafts.drafts
          .map(
            (d) => `
            <div class="item-box">
              <div class="row between">
                <div class="row">${outcomeTag(d.status)} <span class="mono">${esc(d.chatId)}</span> <span class="muted mono small">${esc(d.draftId)}</span></div>
                <button class="btn small" data-open-trace="${esc(d.traceId)}">查看来源 Trace</button>
              </div>
              <div class="bubble assistant mt">${esc(d.text)}</div>
              ${d.reason ? `<div class="small muted mt">原因：${esc(d.reason)}</div>` : ""}
              ${
                d.status === "pending"
                  ? `<div class="row mt">
                      <button class="btn primary small" data-draft-act="approve" data-draft-id="${esc(d.draftId)}">直接发送</button>
                      <button class="btn danger small" data-draft-act="reject" data-draft-id="${esc(d.draftId)}">丢弃</button>
                    </div>`
                  : ""
              }
            </div>`
          )
          .join("")
      : `<div class="muted small">无匹配草稿</div>`;

    $("drafts-list").querySelectorAll("[data-draft-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(
          `/api/chat/drafts/${encodeURIComponent(btn.dataset.draftId)}/${btn.dataset.draftAct}`,
          { method: "POST", body: "{}" }
        );
        await refreshApprovals();
      });
    });
    $("drafts-list").querySelectorAll("[data-open-trace]").forEach((btn) => {
      btn.addEventListener("click", () => void openTraceDrawer(btn.dataset.openTrace));
    });

    $("owner-notifs-list").innerHTML = (notifs.notifications || []).length
      ? notifs.notifications
          .map(
            (n) =>
              `<div class="item-box"><div class="row between"><strong>${esc(n.notification?.title || n.title || "")}</strong><span class="pill">${esc(n.notification?.kind || n.kind || "")}</span></div><div class="small muted mt">${esc(n.notification?.body || n.body || "")}</div>${n.statusText ? `<div class="small mt"><span class="tag ok">${esc(n.statusText)}</span></div>` : ""}</div>`
          )
          .join("")
      : `<div class="muted small">暂无通知记录</div>`;
  }

  async function refreshPolicy() {
    const data = await api("/api/chat/policy");
    $("policy-editor").value = JSON.stringify(data.config, null, 2);
  }

  async function refreshSandbox() {
    try {
      const data = await api("/api/dev/messages?limit=50");
      $("dev-messages").innerHTML = (data.messages || []).length
        ? data.messages
            .map(
              (m) => `
              <div class="item-box">
                <div class="row between">
                  <strong>${esc(m.senderName || m.senderId)}</strong>
                  <span class="tag ${m.direction === "outbound" ? "ok" : "info"}">${esc(m.direction)}</span>
                </div>
                <div class="mt">${esc(m.text)}</div>
                <div class="small muted mono mt">${esc(m.chatId)} · ${esc(m.msgId)}${m.reactions?.length ? ` · ${m.reactions.join(" ")}` : ""}</div>
              </div>`
            )
            .join("")
        : `<div class="muted small">暂无沙盒消息</div>`;
    } catch {
      // Ignore in http-ws mode
    }
  }

  async function refreshCurrentTab() {
    try {
      if (activeTab === "overview") await refreshOverview();
      else if (activeTab === "inbound") await refreshInbound();
      else if (activeTab === "sessions") await refreshSessions();
      else if (activeTab === "actions") await refreshActions();
      else if (activeTab === "capabilities") await refreshCapabilities(false);
      else if (activeTab === "cognitive") await refreshCognitive();
      else if (activeTab === "approvals") await refreshApprovals();
      else if (activeTab === "policy") await refreshPolicy();
      else if (activeTab === "sandbox") await refreshSandbox();
    } catch (err) {
      if (err.message !== "unauthorized") console.error(err);
    }
  }

  function connectSse() {
    if (sse) sse.close();
    const url = authToken ? `/api/events?token=${encodeURIComponent(authToken)}` : "/api/events";
    sse = new EventSource(url);
    sse.addEventListener("connected", () => {
      $("sse-dot").className = "status-dot ok";
      $("sse-label").textContent = "SSE 实时已连接";
    });
    sse.onerror = () => {
      $("sse-dot").className = "status-dot err";
      $("sse-label").textContent = "SSE 重连中...";
    };

    const appendLine = (kind, ev) => {
      const box = $("sse-feed");
      const line = document.createElement("div");
      line.className = "log-line";
      line.textContent = `[${fmtShortTime(ev.ts || Date.now())}] ${kind} ${ev.agent || ""} ${ev.traceId || ""} ${ev.phase || ev.title || ev.strategy || ""}`;
      box.prepend(line);
      while (box.children.length > 80) box.lastChild.remove();
    };

    for (const kind of [
      "turn_lifecycle",
      "route_selected",
      "delegation_started",
      "delegation_completed",
      "tool_start",
      "permission_requested",
      "escalation_requested",
      "escalation_resolved",
    ]) {
      sse.addEventListener(kind, (msg) => {
        try {
          appendLine(kind, JSON.parse(msg.data));
        } catch {
          // ignore
        }
        if (kind === "turn_lifecycle" || kind === "permission_requested" || kind === "escalation_requested") {
          if (activeTab === "overview") void refreshOverview();
          if (activeTab === "approvals") void refreshApprovals();
        }
      });
    }
  }

  // -------------------- Bindings --------------------

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${activeTab}`));
      const [title, sub] = TAB_META[activeTab] || ["审计后台", ""];
      $("page-title").textContent = title;
      $("page-subtitle").textContent = sub;
      void refreshCurrentTab();
    });
  });

  $("refresh-btn").addEventListener("click", () => void refreshCurrentTab());
  $("gw-qr-start-btn").addEventListener("click", () => void startWebQrLogin());
  $("gw-qr-refresh-btn").addEventListener("click", () => void startWebQrLogin());
  $("gw-qr-close-btn").addEventListener("click", () => {
    stopQrPolling();
    $("gw-qr-panel").classList.add("hidden");
  });
  $("analytics-window").addEventListener("change", () => void refreshOverview());
  $("clear-sse-btn").addEventListener("click", () => ($("sse-feed").innerHTML = ""));
  $("drawer-close-btn").addEventListener("click", closeTraceDrawer);
  $("trace-drawer").addEventListener("click", (e) => {
    if (e.target === $("trace-drawer")) closeTraceDrawer();
  });

  $("auth-submit-btn").addEventListener("click", async () => {
    authToken = $("auth-token-input").value.trim();
    localStorage.setItem("agent_console_token", authToken);
    try {
      await api("/api/app/info");
      $("auth-modal").classList.add("hidden");
      $("auth-error").textContent = "";
      connectSse();
      await refreshCurrentTab();
    } catch {
      $("auth-error").textContent = "Token 校验失败";
    }
  });

  // Inbound filters & export
  $("inbound-search-btn").addEventListener("click", () => void refreshInbound());
  $("inbound-verdict").addEventListener("change", () => void refreshInbound());
  $("export-inbound-jsonl").addEventListener("click", () => void downloadExport("/api/chat/audit/export?format=jsonl", "audit-inbound.jsonl"));
  $("export-inbound-csv").addEventListener("click", () => void downloadExport("/api/chat/audit/export?format=csv", "audit-inbound.csv"));

  // Actions filters & export
  $("actions-search-btn").addEventListener("click", () => void refreshActions());
  $("actions-category").addEventListener("change", () => void refreshActions());
  $("actions-outcome").addEventListener("change", () => void refreshActions());
  $("export-actions-jsonl").addEventListener("click", () => void downloadExport("/api/audit/export?table=actions&format=jsonl", "audit-actions.jsonl"));
  $("export-actions-csv").addEventListener("click", () => void downloadExport("/api/audit/export?table=actions&format=csv", "audit-actions.csv"));
  $("export-turns-jsonl").addEventListener("click", () => void downloadExport("/api/audit/export?table=turns&format=jsonl", "audit-turns.jsonl"));
  $("export-turns-csv").addEventListener("click", () => void downloadExport("/api/audit/export?table=turns&format=csv", "audit-turns.csv"));

  // Sessions filter & past attach
  $("session-filter-q").addEventListener("input", renderSessionsList);
  $("load-past-btn").addEventListener("click", async () => {
    const workerId = $("attach-agent").value.trim();
    if (!workerId) return;
    const data = await api(`/api/sessions/past?workerId=${encodeURIComponent(workerId)}`);
    $("past-sessions-list").innerHTML = (data.sessions || []).length
      ? data.sessions
          .map(
            (s) =>
              `<div class="item-box small" style="cursor:pointer;" data-pick-acp="${esc(s.acpSessionId)}"><div class="mono">${esc(s.acpSessionId)}</div><div class="muted">${esc(s.title || s.cwd || "")}</div></div>`
          )
          .join("")
      : `<div class="muted small">无历史会话</div>`;
    $("past-sessions-list").querySelectorAll("[data-pick-acp]").forEach((el) => {
      el.addEventListener("click", () => ($("attach-acp-id").value = el.dataset.pickAcp));
    });
  });
  $("attach-btn").addEventListener("click", async () => {
    try {
      await api("/api/sessions/attach", {
        method: "POST",
        body: JSON.stringify({
          agent: $("attach-agent").value.trim(),
          sessionKey: $("attach-session-key").value.trim(),
          acpSessionId: $("attach-acp-id").value.trim(),
        }),
      });
      $("attach-msg").textContent = "挂载成功";
      await refreshSessions();
    } catch (err) {
      $("attach-msg").textContent = `失败: ${err.message}`;
    }
  });

  // Capabilities
  $("cap-rescan-btn").addEventListener("click", () => void refreshCapabilities(true));
  $("cap-skill-q").addEventListener("input", renderSkillsTable);

  // Approvals
  $("draft-status-filter").addEventListener("change", () => void refreshApprovals());
  $("owner-test-card-btn").addEventListener("click", async () => {
    $("owner-test-msg").textContent = "发送中...";
    try {
      const res = await api("/api/owner/test-card", { method: "POST", body: "{}" });
      $("owner-test-msg").textContent = `已发送到手机飞书 (${res.cardMsgId || "ok"})`;
      await refreshApprovals();
    } catch (err) {
      $("owner-test-msg").textContent = `发送失败: ${err.message}`;
    }
  });

  // Policy simulator & save
  $("sim-run-btn").addEventListener("click", async () => {
    const chatType = $("sim-chat-type").value;
    const res = await api("/api/chat/policy/simulate", {
      method: "POST",
      body: JSON.stringify({
        topicPresence: $("sim-topic").checked,
        event: {
          type: "message.received",
          seq: 1,
          traceId: "sim",
          source: "live",
          accountId: "sim",
          eventTimeMs: Date.now(),
          message: {
            msgId: "sim_1",
            chatId: $("sim-chat").value.trim(),
            chatType,
            scope: "chat",
            anchor: "main",
            msgType: "text",
            content: $("sim-content").value,
          },
          sender: {
            id: $("sim-sender").value.trim(),
            isSelfAccount: false,
            isBot: false,
            isExternal: false,
          },
          conversation: { isExternal: false, isSelfChat: chatType === "self" },
          flags: { atMe: $("sim-atme").checked, isGatewayEcho: false },
        },
      }),
    });
    $("sim-output").textContent = JSON.stringify(res, null, 2);
  });

  $("policy-save-btn").addEventListener("click", async () => {
    try {
      const cfg = JSON.parse($("policy-editor").value);
      const res = await api("/api/chat/policy", { method: "PUT", body: JSON.stringify({ config: cfg }) });
      $("policy-save-msg").textContent = `已热更新 (rev: ${res.revision})，变更已记入敏感操作台账`;
      $("rev-pill").textContent = `rev: ${res.revision}`;
    } catch (err) {
      $("policy-save-msg").textContent = `热更新失败: ${err.message}`;
    }
  });

  // Dev sandbox
  $("dev-send-btn").addEventListener("click", async () => {
    await api("/api/dev/inbound", {
      method: "POST",
      body: JSON.stringify({
        chatId: $("dev-chat").value.trim(),
        chatType: $("dev-chat-type").value,
        senderId: $("dev-sender").value.trim(),
        content: $("dev-content").value,
        atMe: $("dev-atme").checked,
        isSelfChat: $("dev-self").checked,
      }),
    });
    $("dev-status").textContent = "已投递模拟消息";
    setTimeout(() => void refreshSandbox(), 300);
  });

  $("dev-owner-reply-btn").addEventListener("click", async () => {
    await api("/api/dev/owner-reply", {
      method: "POST",
      body: JSON.stringify({ chatId: $("dev-chat").value.trim(), content: "主人亲自回复了" }),
    });
    $("dev-status").textContent = "已模拟主人插话（OwnerYield）";
    setTimeout(() => void refreshSandbox(), 300);
  });

  $("dev-refresh-btn").addEventListener("click", () => void refreshSandbox());

  // -------------------- Module 7: Cognitive 4-Block Studio --------------------

  const cogState = {
    activeTab: "inbox",
    inbox: [],
    tasks: [],
    memories: [],
    wiki: [],
    retrievals: [],
    selectedWikiSlug: "",
    selectedMemIds: new Set(),
    selectedWikiSlugs: new Set(),
    pages: { inbox: 1, tasks: 1, memories: 1, wiki: 1 },
    pageSize: { inbox: 10, tasks: 10, memories: 10, wiki: 12 },
  };

  function switchCogTab(tab) {
    cogState.activeTab = tab;
    document.querySelectorAll(".cog-subtab").forEach((b) => {
      b.classList.toggle("active", b.dataset.cogTab === tab);
    });
    ["inbox", "tasks", "memories", "wiki", "recall"].forEach((k) => {
      $(`cog-pane-${k}`)?.classList.toggle("hidden", k !== tab);
    });
  }

  document.querySelectorAll(".cog-subtab").forEach((btn) => {
    btn.addEventListener("click", () => switchCogTab(btn.dataset.cogTab));
  });
  document.querySelectorAll("[data-cog-jump]").forEach((card) => {
    card.addEventListener("click", () => switchCogTab(card.dataset.cogJump));
  });

  function renderPager(elId, total, page, pageSize, onPage) {
    const el = $(elId);
    if (!el) return;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    el.innerHTML = `
      <span>共 <strong>${total}</strong> 条 · 第 ${safePage} / ${totalPages} 页（每页 ${pageSize} 条）</span>
      <div class="row">
        <button class="btn small" data-pg-prev ${safePage <= 1 ? "disabled" : ""}>上一页</button>
        <button class="btn small" data-pg-next ${safePage >= totalPages ? "disabled" : ""}>下一页</button>
      </div>
    `;
    el.querySelector("[data-pg-prev]")?.addEventListener("click", () => onPage(Math.max(1, safePage - 1)));
    el.querySelector("[data-pg-next]")?.addEventListener("click", () => onPage(Math.min(totalPages, safePage + 1)));
  }

  function renderCogInbox() {
    const q = ($("cog-inbox-search")?.value || "").trim().toLowerCase();
    const filtered = cogState.inbox.filter((it) => {
      if (!q) return true;
      return `${it.title || ""} ${it.summary || ""} ${it.kind || ""}`.toLowerCase().includes(q);
    });
    const ps = cogState.pageSize.inbox;
    const totalPages = Math.max(1, Math.ceil(filtered.length / ps));
    cogState.pages.inbox = Math.min(cogState.pages.inbox, totalPages);
    const start = (cogState.pages.inbox - 1) * ps;
    const slice = filtered.slice(start, start + ps);

    $("cog-inbox-list").innerHTML = slice.length
      ? slice
          .map(
            (it) => `
            <div class="item-box">
              <div class="row between">
                <strong>${esc(it.title)}</strong>
                <div class="row">
                  <span class="tag warn">${esc(it.kind)}</span>
                  ${outcomeTag(it.status)}
                </div>
              </div>
              <div class="small mt" style="white-space:pre-wrap">${esc(it.summary)}</div>
              <div class="small muted mt">${fmtTime(it.createdAtMs)} · ${esc(it.id)}</div>
              ${it.status === "pending" ? `
              <div class="row mt">
                ${(it.options && it.options.length ? it.options : [{ id: "approve", label: "确认" }, { id: "dismiss", label: "忽略" }])
                  .map(
                    (o, idx) =>
                      `<button class="btn small ${idx === 0 ? "primary" : ""}" data-inbox-resolve="${esc(it.id)}" data-opt="${esc(o.id)}">${esc(o.label)}</button>`
                  )
                  .join("")}
              </div>` : ""}
            </div>`
          )
          .join("")
      : `<div class="muted small">当前筛选下无收件箱条目 🎉</div>`;

    document.querySelectorAll("[data-inbox-resolve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/cognitive/inbox/${encodeURIComponent(btn.dataset.inboxResolve)}/resolve`, {
          method: "POST",
          body: JSON.stringify({ chosenOptionId: btn.dataset.opt, respondedBy: "console" }),
        });
        await refreshCognitive();
      });
    });

    renderPager("cog-inbox-pager", filtered.length, cogState.pages.inbox, ps, (p) => {
      cogState.pages.inbox = p;
      renderCogInbox();
    });
  }

  function renderCogTasks() {
    const q = ($("cog-task-search")?.value || "").trim().toLowerCase();
    const st = $("cog-task-status")?.value || "";
    const filtered = cogState.tasks.filter((t) => {
      if (st === "active" && (t.status === "done" || t.status === "cancelled")) return false;
      if (st && st !== "active" && t.status !== st) return false;
      if (!q) return true;
      return `${t.title || ""} ${t.detail || ""} ${t.category || ""} ${t.project || ""}`.toLowerCase().includes(q);
    });
    const ps = cogState.pageSize.tasks;
    const totalPages = Math.max(1, Math.ceil(filtered.length / ps));
    cogState.pages.tasks = Math.min(cogState.pages.tasks, totalPages);
    const start = (cogState.pages.tasks - 1) * ps;
    const slice = filtered.slice(start, start + ps);

    $("cog-tasks-list").innerHTML = slice.length
      ? slice
          .map((t) => {
            const logs = Array.isArray(t.runLog) ? t.runLog.slice(-6).reverse() : [];
            return `
            <div class="item-box">
              <div class="row between">
                <strong>[${esc((t.priority || "p2").toUpperCase())}] ${esc(t.title)}</strong>
                <div class="row">
                  <span class="tag info">${esc(t.executor)}</span>
                  ${outcomeTag(t.status)}
                </div>
              </div>
              <div class="small muted mt">分类: ${esc(t.category)} · 策略: ${esc(t.strategy || "未路由")} · 环: ${esc(t.ring)} · 更新: ${fmtTime(t.updatedAtMs)}</div>
              ${t.detail ? `<div class="small mt" style="white-space:pre-wrap">${esc(t.detail)}</div>` : ""}
              ${logs.length ? `
              <div class="cog-task-log">
                <div class="muted" style="margin-bottom:4px">最近进度记录（${logs.length} 条）</div>
                ${logs
                  .map(
                    (l) =>
                      `<div class="cog-task-log-item"><span class="muted">${fmtTime(l.tsMs)}</span> [${esc(l.event)}] ${esc(l.detail || "")}</div>`
                  )
                  .join("")}
              </div>` : ""}
              ${t.status !== "done" && t.status !== "cancelled" ? `
              <div class="row mt">
                <button class="btn small primary" data-task-run="${esc(t.id)}">执行/路由</button>
                <button class="btn small" data-task-done="${esc(t.id)}">标为完成</button>
                <button class="btn small danger" data-task-cancel="${esc(t.id)}">取消</button>
              </div>` : ""}
            </div>`;
          })
          .join("")
      : `<div class="muted small">当前筛选下暂无工作待办</div>`;

    document.querySelectorAll("[data-task-run]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/cognitive/tasks/${encodeURIComponent(btn.dataset.taskRun)}/run`, {
          method: "POST",
          body: "{}",
        });
        await refreshCognitive();
      });
    });
    document.querySelectorAll("[data-task-done]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/cognitive/tasks/${encodeURIComponent(btn.dataset.taskDone)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "done", closeReason: "console_done" }),
        });
        await refreshCognitive();
      });
    });
    document.querySelectorAll("[data-task-cancel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/cognitive/tasks/${encodeURIComponent(btn.dataset.taskCancel)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "cancelled", closeReason: "console_cancelled" }),
        });
        await refreshCognitive();
      });
    });

    renderPager("cog-tasks-pager", filtered.length, cogState.pages.tasks, ps, (p) => {
      cogState.pages.tasks = p;
      renderCogTasks();
    });
  }

  function buildRingOptions(currentRing) {
    const opts = [
      { value: "owner_private", label: "仅自己 (owner_private)" },
      { value: "team_shared", label: "团队共享 (team_shared)" },
      { value: "external_safe", label: "对外可用 (external_safe)" },
    ];
    if (currentRing && !opts.some((o) => o.value === currentRing)) {
      opts.unshift({ value: currentRing, label: `当前会话 (${currentRing})` });
    }
    return opts
      .map(
        (o) =>
          `<option value="${esc(o.value)}" ${o.value === currentRing ? "selected" : ""}>${esc(o.label)}</option>`
      )
      .join("");
  }

  function updateBatchMemBtn() {
    const n = cogState.selectedMemIds.size;
    const retractBtn = $("cog-mem-batch-retract");
    const teamBtn = $("cog-mem-batch-team");
    const privBtn = $("cog-mem-batch-private");
    if (retractBtn) {
      retractBtn.classList.toggle("hidden", n === 0);
      retractBtn.textContent = `批量撤回 (${n})`;
    }
    if (teamBtn) {
      teamBtn.classList.toggle("hidden", n === 0);
      teamBtn.textContent = `批量设 team_shared (${n})`;
    }
    if (privBtn) {
      privBtn.classList.toggle("hidden", n === 0);
      privBtn.textContent = `批量降 owner_private (${n})`;
    }
  }

  function updateBatchWikiBtn() {
    const n = cogState.selectedWikiSlugs.size;
    const bar = $("cog-wiki-batch-bar");
    if (bar) bar.classList.toggle("hidden", n === 0);
    if ($("cog-wiki-batch-team")) $("cog-wiki-batch-team").textContent = `批量设 team_shared (${n})`;
    if ($("cog-wiki-batch-private")) $("cog-wiki-batch-private").textContent = `批量降 owner_private (${n})`;
  }

  function renderCogMemories() {
    const q = ($("cog-mem-search")?.value || "").trim().toLowerCase();
    const ringFilter = $("cog-mem-ring")?.value || "";
    const filtered = cogState.memories.filter((m) => {
      if (ringFilter === "chat_local" && !String(m.ring || "").startsWith("chat_local:")) return false;
      if (ringFilter && ringFilter !== "chat_local" && m.ring !== ringFilter) return false;
      if (!q) return true;
      return `${m.subject || ""} ${m.content || ""} ${m.sourceRef || ""}`.toLowerCase().includes(q);
    });
    const ps = cogState.pageSize.memories;
    const totalPages = Math.max(1, Math.ceil(filtered.length / ps));
    cogState.pages.memories = Math.min(cogState.pages.memories, totalPages);
    const start = (cogState.pages.memories - 1) * ps;
    const slice = filtered.slice(start, start + ps);

    $("cog-memories-list").innerHTML = slice.length
      ? slice
          .map(
            (m) => `
            <div class="item-box">
              <div class="row between">
                <label class="row" style="cursor:pointer;gap:8px">
                  ${m.status === "active" ? `<input type="checkbox" data-mem-chk="${esc(m.id)}" ${cogState.selectedMemIds.has(m.id) ? "checked" : ""} />` : ""}
                  <strong>${esc(m.subject || m.kind)}</strong>
                </label>
                <div class="row">
                  <span class="tag info">${esc(m.kind)}</span>
                  <span class="tag muted">${esc(m.ring)}</span>
                  ${outcomeTag(m.status)}
                </div>
              </div>
              <div class="mt">${esc(m.content)}</div>
              <div class="small muted mt">来源: ${esc(m.sourceRef)} · ${fmtTime(m.updatedAtMs)}</div>
              ${m.status === "active" ? `
              <div class="row mt">
                <select data-mem-ring-set="${esc(m.id)}" title="自由升级或降级使用范围">
                  ${buildRingOptions(m.ring)}
                </select>
                <button class="btn small danger" data-mem-retract="${esc(m.id)}">撤回/遗忘</button>
              </div>` : ""}
            </div>`
          )
          .join("")
      : `<div class="muted small">当前筛选下暂无记忆</div>`;

    document.querySelectorAll("[data-mem-chk]").forEach((chk) => {
      chk.addEventListener("change", () => {
        if (chk.checked) cogState.selectedMemIds.add(chk.dataset.memChk);
        else cogState.selectedMemIds.delete(chk.dataset.memChk);
        updateBatchMemBtn();
      });
    });
    document.querySelectorAll("[data-mem-retract]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/cognitive/memories/${encodeURIComponent(btn.dataset.memRetract)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "retracted" }),
        });
        cogState.selectedMemIds.delete(btn.dataset.memRetract);
        await refreshCognitive();
      });
    });
    document.querySelectorAll("[data-mem-ring-set]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        await api(`/api/cognitive/memories/${encodeURIComponent(sel.dataset.memRingSet)}`, {
          method: "PATCH",
          body: JSON.stringify({ promoteRing: sel.value, actorId: "console_owner" }),
        });
        await refreshCognitive();
      });
    });
    updateBatchMemBtn();

    renderPager("cog-memories-pager", filtered.length, cogState.pages.memories, ps, (p) => {
      cogState.pages.memories = p;
      renderCogMemories();
    });
  }

  function renderCogWiki() {
    const q = ($("cog-wiki-search")?.value || "").trim().toLowerCase();
    const ringFilter = $("cog-wiki-ring")?.value || "";
    const filtered = cogState.wiki.filter((p) => {
      if (ringFilter === "chat_local" && !String(p.ring || "").startsWith("chat_local:")) return false;
      if (ringFilter && ringFilter !== "chat_local" && p.ring !== ringFilter) return false;
      if (!q) return true;
      return `${p.title || ""} ${p.slug || ""} ${p.summary || ""}`.toLowerCase().includes(q);
    });
    const ps = cogState.pageSize.wiki;
    const totalPages = Math.max(1, Math.ceil(filtered.length / ps));
    cogState.pages.wiki = Math.min(cogState.pages.wiki, totalPages);
    const start = (cogState.pages.wiki - 1) * ps;
    const slice = filtered.slice(start, start + ps);

    $("cog-wiki-list").innerHTML = slice.length
      ? slice
          .map(
            (p) => `
            <div class="cog-wiki-row ${cogState.selectedWikiSlug === p.slug ? "selected" : ""}" data-wiki-open="${esc(p.slug)}">
              <div class="row between" style="gap:8px">
                <label class="row" style="gap:8px;cursor:pointer;flex:1;min-width:0">
                  <input type="checkbox" data-wiki-chk="${esc(p.slug)}" ${cogState.selectedWikiSlugs.has(p.slug) ? "checked" : ""} />
                  <strong class="small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.title)}</strong>
                </label>
                <div class="row" style="gap:6px;flex-shrink:0">
                  ${p.humanLocked ? `<span class="tag warn">🔒</span>` : ""}
                  <select data-wiki-ring-set="${esc(p.slug)}" style="font-size:11px;padding:3px 6px" title="直接升级或降级使用范围">
                    ${buildRingOptions(p.ring)}
                  </select>
                </div>
              </div>
              <div class="small mono muted" style="font-size:11px;margin-top:2px">${esc(p.slug)}</div>
            </div>`
          )
          .join("")
      : `<div class="muted small">当前筛选下无匹配 Wiki 文档</div>`;

    document.querySelectorAll("[data-wiki-chk]").forEach((chk) => {
      chk.addEventListener("click", (e) => e.stopPropagation());
      chk.addEventListener("change", () => {
        if (chk.checked) cogState.selectedWikiSlugs.add(chk.dataset.wikiChk);
        else cogState.selectedWikiSlugs.delete(chk.dataset.wikiChk);
        updateBatchWikiBtn();
      });
    });
    document.querySelectorAll("[data-wiki-ring-set]").forEach((sel) => {
      sel.addEventListener("click", (e) => e.stopPropagation());
      sel.addEventListener("change", async (e) => {
        e.stopPropagation();
        const slug = sel.dataset.wikiRingSet;
        const targetRing = sel.value;
        await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`, {
          method: "PATCH",
          body: JSON.stringify({ ring: targetRing, actorId: "console_owner" }),
        });
        $("cog-wiki-msg").textContent = `已将 ${slug} 使用范围切换为 ${targetRing}`;
        await refreshCognitive();
        if (cogState.selectedWikiSlug === slug) {
          const data = await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`);
          if (data.rawMarkdown) $("cog-wiki-editor").value = data.rawMarkdown;
          if ($("cog-wiki-editor-ring") && data.page?.ring) $("cog-wiki-editor-ring").value = data.page.ring;
        }
      });
    });
    document.querySelectorAll("[data-wiki-open]").forEach((el) => {
      el.addEventListener("click", async () => {
        const slug = el.dataset.wikiOpen;
        cogState.selectedWikiSlug = slug;
        renderCogWiki();
        const data = await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`);
        $("cog-wiki-slug").value = slug;
        $("cog-wiki-editor").value =
          data.rawMarkdown || (data.sections || []).map((x) => `## ${x.heading}\n${x.content}`).join("\n\n");
        if ($("cog-wiki-editor-ring") && data.page?.ring) {
          $("cog-wiki-editor-ring").innerHTML = buildRingOptions(data.page.ring);
        }
        $("cog-wiki-msg").textContent = `已加载 ${slug}`;
      });
    });
    updateBatchWikiBtn();

    renderPager("cog-wiki-pager", filtered.length, cogState.pages.wiki, ps, (p) => {
      cogState.pages.wiki = p;
      renderCogWiki();
    });
  }

  async function refreshCognitive() {
    const kind = $("cog-mem-kind")?.value || "";
    const memStatus = $("cog-mem-status")?.value || "";
    const inboxStatus = $("cog-inbox-status")?.value || "";
    const memQs = new URLSearchParams({ limit: "500" });
    if (kind) memQs.set("kind", kind);
    if (memStatus) memQs.set("status", memStatus);
    const inbQs = new URLSearchParams({ limit: "200" });
    if (inboxStatus) inbQs.set("status", inboxStatus);

    const [statsRes, inboxRes, tasksRes, memRes, wikiRes, retRes] = await Promise.all([
      api("/api/cognitive/stats"),
      api(`/api/cognitive/inbox?${inbQs.toString()}`),
      api("/api/cognitive/tasks?limit=200"),
      api(`/api/cognitive/memories?${memQs.toString()}`),
      api("/api/cognitive/wiki"),
      api("/api/audit/retrievals?limit=20"),
    ]);

    const s = statsRes.stats || {};
    $("cog-kpi-wiki").textContent = String(s.wiki?.pages ?? 0);
    $("cog-kpi-mem").textContent = String(s.memoriesByStatus?.active ?? 0);
    const activeTasks =
      (s.tasksByStatus?.open ?? 0) +
      (s.tasksByStatus?.in_progress ?? 0) +
      (s.tasksByStatus?.waiting_external ?? 0) +
      (s.tasksByStatus?.waiting_inbox ?? 0);
    $("cog-kpi-tasks").textContent = String(activeTasks);
    const pendingInboxCount = s.inboxByStatus?.pending ?? 0;
    $("cog-kpi-inbox").textContent = String(pendingInboxCount);
    const badge = $("badge-inbox");
    if (badge) {
      badge.textContent = String(pendingInboxCount);
      badge.classList.toggle("hidden", pendingInboxCount === 0);
    }

    cogState.inbox = inboxRes.items || [];
    cogState.tasks = tasksRes.tasks || [];
    cogState.memories = memRes.memories || [];
    cogState.wiki = wikiRes.pages || [];
    cogState.retrievals = retRes.retrievals || [];
    cogState.selectedMemIds.clear();
    cogState.selectedWikiSlugs.clear();

    renderCogInbox();
    renderCogTasks();
    renderCogMemories();
    renderCogWiki();

    const rets = cogState.retrievals;
    $("cog-retrievals-list").innerHTML = rets.length
      ? rets
          .map(
            (r) => `
            <div class="item-box small">
              <div class="row between">
                <strong>${esc(r.mode)} · ${esc(r.query || "(hot_context)")}</strong>
                <span class="muted">${r.durationMs}ms · 选中 ${r.selectedIds.length}/${r.candidateCount}</span>
              </div>
              <div class="muted mono">rings=[${esc((r.allowedScopes || []).join(","))}]${r.fallbackUsed ? " · fallback" : ""}</div>
            </div>`
          )
          .join("")
      : `<div class="muted small">暂无召回记录</div>`;
  }

  $("cog-refresh-btn")?.addEventListener("click", () => void refreshCognitive());
  $("cog-inbox-status")?.addEventListener("change", () => {
    cogState.pages.inbox = 1;
    void refreshCognitive();
  });
  $("cog-inbox-search")?.addEventListener("input", () => {
    cogState.pages.inbox = 1;
    renderCogInbox();
  });
  $("cog-task-status")?.addEventListener("change", () => {
    cogState.pages.tasks = 1;
    renderCogTasks();
  });
  $("cog-task-search")?.addEventListener("input", () => {
    cogState.pages.tasks = 1;
    renderCogTasks();
  });
  $("cog-mem-kind")?.addEventListener("change", () => {
    cogState.pages.memories = 1;
    void refreshCognitive();
  });
  $("cog-mem-status")?.addEventListener("change", () => {
    cogState.pages.memories = 1;
    void refreshCognitive();
  });
  $("cog-mem-ring")?.addEventListener("change", () => {
    cogState.pages.memories = 1;
    renderCogMemories();
  });
  $("cog-mem-search")?.addEventListener("input", () => {
    cogState.pages.memories = 1;
    renderCogMemories();
  });
  $("cog-mem-batch-retract")?.addEventListener("click", async () => {
    const ids = [...cogState.selectedMemIds];
    if (!ids.length) return;
    await Promise.all(
      ids.map((id) =>
        api(`/api/cognitive/memories/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "retracted" }),
        })
      )
    );
    cogState.selectedMemIds.clear();
    await refreshCognitive();
  });
  async function batchSetMemoryRing(targetRing) {
    const ids = [...cogState.selectedMemIds];
    if (!ids.length) return;
    await Promise.all(
      ids.map((id) =>
        api(`/api/cognitive/memories/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ promoteRing: targetRing, actorId: "console_owner" }),
        })
      )
    );
    cogState.selectedMemIds.clear();
    await refreshCognitive();
  }
  $("cog-mem-batch-team")?.addEventListener("click", () => void batchSetMemoryRing("team_shared"));
  $("cog-mem-batch-private")?.addEventListener("click", () => void batchSetMemoryRing("owner_private"));
  $("cog-wiki-search")?.addEventListener("input", () => {
    cogState.pages.wiki = 1;
    renderCogWiki();
  });
  $("cog-wiki-ring")?.addEventListener("change", () => {
    cogState.pages.wiki = 1;
    renderCogWiki();
  });
  async function batchSetWikiRing(targetRing) {
    const slugs = [...cogState.selectedWikiSlugs];
    if (!slugs.length) return;
    await Promise.all(
      slugs.map((slug) =>
        api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`, {
          method: "PATCH",
          body: JSON.stringify({ ring: targetRing, actorId: "console_owner" }),
        })
      )
    );
    cogState.selectedWikiSlugs.clear();
    $("cog-wiki-msg").textContent = `已批量将 ${slugs.length} 篇文档切换为 ${targetRing}`;
    await refreshCognitive();
  }
  $("cog-wiki-batch-team")?.addEventListener("click", () => void batchSetWikiRing("team_shared"));
  $("cog-wiki-batch-private")?.addEventListener("click", () => void batchSetWikiRing("owner_private"));
  $("cog-wiki-editor-ring")?.addEventListener("change", async () => {
    const slug = $("cog-wiki-slug").value.trim();
    const targetRing = $("cog-wiki-editor-ring").value;
    if (!slug || !targetRing) return;
    await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify({ ring: targetRing, actorId: "console_owner" }),
    });
    const data = await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`);
    if (data.rawMarkdown) $("cog-wiki-editor").value = data.rawMarkdown;
    $("cog-wiki-msg").textContent = `已将 ${slug} 使用范围切换为 ${targetRing}`;
    await refreshCognitive();
  });
  $("cog-wiki-delete-btn")?.addEventListener("click", async () => {
    const slug = $("cog-wiki-slug").value.trim();
    if (!slug) return;
    if (!window.confirm(`确认删除 Wiki 文档「${slug}」吗？`)) return;
    await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`, { method: "DELETE" });
    $("cog-wiki-slug").value = "";
    $("cog-wiki-editor").value = "";
    cogState.selectedWikiSlug = "";
    $("cog-wiki-msg").textContent = `已删除 ${slug}`;
    await refreshCognitive();
  });
  $("cog-run-next-btn")?.addEventListener("click", async () => {
    await api("/api/cognitive/tasks/run-next", { method: "POST", body: "{}" });
    await refreshCognitive();
  });
  $("cog-add-task-btn")?.addEventListener("click", async () => {
    const title = $("cog-new-task-title").value.trim();
    if (!title) return;
    await api("/api/cognitive/tasks", {
      method: "POST",
      body: JSON.stringify({
        title,
        priority: $("cog-new-task-pri").value,
        category: $("cog-new-task-cat").value.trim() || "general",
        ring: "owner_private",
      }),
    });
    $("cog-new-task-title").value = "";
    await refreshCognitive();
  });
  $("cog-cmd-run-btn")?.addEventListener("click", async () => {
    const text = $("cog-cmd-input").value.trim();
    if (!text) return;
    $("cog-cmd-msg").textContent = "执行中...";
    try {
      const res = await api("/api/cognitive/command", { method: "POST", body: JSON.stringify({ text }) });
      $("cog-cmd-msg").textContent = `执行成功: ${JSON.stringify(res.report)}`;
      $("cog-cmd-input").value = "";
      await refreshCognitive();
    } catch (err) {
      $("cog-cmd-msg").textContent = `失败: ${err.message}`;
    }
  });
  $("cog-sim-btn")?.addEventListener("click", async () => {
    const query = $("cog-sim-query").value.trim();
    if (!query) return;
    const res = await api("/api/cognitive/recall/simulate", {
      method: "POST",
      body: JSON.stringify({
        query,
        audience: $("cog-sim-audience").value,
        chatId: $("cog-sim-chat").value.trim() || undefined,
      }),
    });
    $("cog-sim-output").textContent = JSON.stringify(
      { allowedRings: res.scope?.allowedRings, items: res.items, dropped: res.funnel?.droppedIds },
      null,
      2
    );
    await refreshCognitive();
  });
  $("cog-wiki-save-btn")?.addEventListener("click", async () => {
    const slug = $("cog-wiki-slug").value.trim();
    const markdown = $("cog-wiki-editor").value;
    if (!slug || !markdown.trim()) return;
    const res = await api(`/api/cognitive/wiki/${encodeURIComponent(slug)}`, {
      method: "PUT",
      body: JSON.stringify({ markdown }),
    });
    $("cog-wiki-msg").textContent = `已保存 ${res.slug}（${res.sectionCount} 节${res.humanLocked ? " · human_locked" : ""}）`;
    await refreshCognitive();
  });

  // Boot
  connectSse();
  void refreshOverview();
})();
