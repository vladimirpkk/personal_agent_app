(() => {
  const state = {
    token: localStorage.getItem("agent_console_token") || "",
    activeTab: "overview",
    appInfo: null,
    sse: null,
    sseLines: [],
  };

  const $ = (id) => document.getElementById(id);

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) h["Authorization"] = `Bearer ${state.token}`;
    return h;
  }

  async function api(path, opts = {}) {
    const resp = await fetch(path, {
      ...opts,
      headers: authHeaders(opts.headers || {}),
    });
    if (resp.status === 401) {
      $("auth-modal").classList.remove("hidden");
      throw new Error("unauthorized");
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(ms) {
    if (!ms) return "-";
    return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
  }

  function setTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".nav-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.tab === tab);
    });
    document.querySelectorAll(".tab-panel").forEach((el) => {
      el.classList.toggle("hidden", el.id !== `tab-${tab}`);
    });
    const titles = {
      overview: ["实时大盘", "ACP Workers · 多泳道调度 · 实时事件流"],
      approvals: ["审批与求助", "草稿审批 · 人工求助 (ask_human) · 权限审批"],
      sessions: ["会话与历史挂载", "acp_sessions 持久化 · 跨进程 session/load 挂载"],
      policy: ["规则与试算", "Default-Deny 规则试算 · 热更新安全校验"],
      sandbox: ["消息联调", "LocalDevGateway 交互调试与 OwnerYield 验证"],
    };
    const [t, sub] = titles[tab] || titles.overview;
    $("page-title").textContent = t;
    $("page-subtitle").textContent = sub;
    void refreshAll();
  }

  function connectSse() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
    const es = new EventSource(`/api/events${qs}`);
    state.sse = es;

    const dot = $("sse-dot");
    const label = $("sse-label");

    es.addEventListener("connected", () => {
      dot.className = "status-dot ok";
      label.textContent = "SSE 实时已连接";
    });

    const eventKinds = [
      "turn_lifecycle",
      "route_selected",
      "delegation_started",
      "delegation_completed",
      "tool_start",
      "tool_update",
      "message_chunk",
      "permission_requested",
      "escalation_requested",
      "escalation_resolved",
      "usage",
    ];
    for (const kind of eventKinds) {
      es.addEventListener(kind, (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          appendSseLine(kind, payload);
          if (
            kind === "turn_lifecycle" ||
            kind === "permission_requested" ||
            kind === "escalation_requested" ||
            kind === "escalation_resolved"
          ) {
            void refreshAll();
          }
        } catch {
          // Ignore malformed event
        }
      });
    }

    es.onerror = () => {
      dot.className = "status-dot err";
      label.textContent = "SSE 重连中...";
    };
  }

  function appendSseLine(kind, ev) {
    const detail =
      kind === "tool_start"
        ? `tool=${ev.title}`
        : kind === "route_selected"
          ? `route(${ev.strategy}) -> ${ev.agent}${ev.reason ? ` (${ev.reason})` : ""}`
          : kind === "delegation_started"
            ? `delegate -> ${ev.targetAgent}: ${ev.taskPreview}`
            : kind === "delegation_completed"
              ? `delegate done ${ev.targetAgent} (${ev.status}, ${ev.durationMs}ms)`
              : kind === "turn_lifecycle"
                ? `phase=${ev.phase}`
                : kind === "message_chunk"
                  ? ev.text.slice(0, 80)
                  : kind === "escalation_requested"
                    ? `ask_human: ${ev.question}`
                    : kind === "permission_requested"
                      ? `perm(${ev.decision}): ${ev.title}`
                      : JSON.stringify(ev).slice(0, 100);
    const line = `[${fmtTime(ev.ts)}] [${kind}] (${ev.agent || "-"}) ${detail}`;
    state.sseLines.push(line);
    if (state.sseLines.length > 200) state.sseLines.shift();
    const box = $("sse-feed");
    if (box) {
      box.innerHTML = state.sseLines.map((l) => `<div>${esc(l)}</div>`).join("");
      box.scrollTop = box.scrollHeight;
    }
  }

  async function refreshAll() {
    try {
      const [info, snap, results, escalations, perms] = await Promise.all([
        api("/api/app/info"),
        api("/api/chat/snapshot"),
        api("/api/results?limit=15"),
        api("/api/escalations"),
        api("/api/permissions/pending"),
      ]);

      state.appInfo = info;
      $("rev-pill").textContent = `rev: ${snap.policyRevision}`;
      $("sidebar-meta").textContent = `Gateway: ${info.gatewayProvider} · OwnerBot: ${
        info.ownerBotFeishuEnabled ? "Feishu WS" : "Console"
      }`;
      $("nav-sandbox").classList.toggle("hidden", info.gatewayMode !== "local-dev");

      const pendingCount =
        (snap.pendingDrafts || 0) +
        (escalations.pending?.length || 0) +
        (perms.pendingIds?.length || 0);
      const badge = $("badge-approvals");
      badge.textContent = String(pendingCount);
      badge.classList.toggle("hidden", pendingCount === 0);

      // Overview KPIs
      $("kpi-active").textContent = String(snap.activeTurns?.length || 0);
      $("kpi-drafts").textContent = String(snap.pendingDrafts || 0);
      $("kpi-escalations").textContent = String(
        (escalations.pending?.length || 0) + (perms.pendingIds?.length || 0)
      );
      $("kpi-sessions").textContent = String(snap.persistedSessions || 0);

      renderWorkers(snap.workers || []);
      renderLanes(snap.lanes || {});
      renderActiveTurns(snap.activeTurns || []);
      renderRecentResults(results.results || []);

      if (state.activeTab === "approvals") {
        await refreshApprovals(escalations.pending || [], perms.pendingIds || []);
      } else if (state.activeTab === "sessions") {
        await refreshSessions();
      } else if (state.activeTab === "policy") {
        await refreshPolicy();
      } else if (state.activeTab === "sandbox" && info.gatewayMode === "local-dev") {
        await refreshDevMessages();
      }
    } catch (err) {
      if (err.message !== "unauthorized") {
        console.error("refreshAll error:", err);
      }
    }
  }

  function renderWorkers(workers) {
    const el = $("workers-list");
    if (!workers.length) {
      el.innerHTML = `<div class="muted small">暂无已配置的 ACP Worker</div>`;
      return;
    }
    el.innerHTML = workers
      .map(
        (w) => `
      <div class="item-box row between">
        <div>
          <strong>${esc(w.id)}</strong>
          <span class="muted small">${esc(w.agentName || "")} ${esc(w.agentVersion || "")}</span>
          <div class="muted small mono">
            prompt=${esc(w.systemPromptCapability || "-")} · loadSession=${w.loadSessionSupported} · sessions=${w.activeSessions}
          </div>
        </div>
        <span class="pill ${w.running ? "ok" : ""}">${w.running ? `RUNNING (pid ${w.pid})` : "IDLE"}</span>
      </div>`
      )
      .join("");
  }

  function renderLanes(lanes) {
    const entries = Object.entries(lanes);
    $("lanes-list").innerHTML = entries
      .map(([name, m]) => {
        const pct = m.limit > 0 ? Math.min(100, Math.round((m.active / m.limit) * 100)) : 0;
        return `
        <div class="item-box">
          <div class="row between">
            <strong>${esc(name)}</strong>
            <span class="mono muted">${m.active} / ${m.limit} active · ${m.queued} queued</span>
          </div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        </div>`;
      })
      .join("");
  }

  function renderActiveTurns(turns) {
    const el = $("active-turns-list");
    if (!turns.length) {
      el.innerHTML = `<div class="muted small">当前无正在执行的 Turn</div>`;
      return;
    }
    el.innerHTML = turns
      .map(
        (t) => `
      <div class="item-box row between">
        <div>
          <span class="pill ok">${esc(t.agent)}</span>
          <span class="pill">${esc(t.lane)}</span>
          <span class="mono">${esc(t.traceId)}</span>
          <div class="muted small mono">${esc(t.sessionKey)} ${t.lastTool ? `· lastTool: ${esc(t.lastTool)}` : ""}</div>
        </div>
        <button class="btn danger small" data-break="${esc(t.traceId)}">打断</button>
      </div>`
      )
      .join("");

    el.querySelectorAll("[data-break]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/turns/${encodeURIComponent(btn.dataset.break)}/break`, { method: "POST" });
        await refreshAll();
      });
    });
  }

  function renderRecentResults(results) {
    const el = $("recent-results");
    if (!results.length) {
      el.innerHTML = `<div class="muted small">尚无已完成的 Turn</div>`;
      return;
    }
    el.innerHTML = results
      .map(
        (r) => `
      <div class="item-box">
        <div class="row between">
          <div>
            <span class="pill ${r.status === "completed" ? "ok" : r.status === "failed" ? "danger" : "warn"}">${esc(r.status)}</span>
            <strong>${esc(r.agent)}</strong>
            <span class="mono muted">${esc(r.traceId)}</span>
          </div>
          <span class="mono muted">${r.durationMs}ms</span>
        </div>
        <div class="muted small mono">${esc(r.sessionKey)}</div>
      </div>`
      )
      .join("");
  }

  async function refreshApprovals(escalations, permIds) {
    // 1. Escalations
    const escEl = $("escalations-list");
    if (!escalations.length) {
      escEl.innerHTML = `<div class="muted small">暂无待回复的人工求助</div>`;
    } else {
      escEl.innerHTML = escalations
        .map(
          (e) => `
        <div class="item-box">
          <div class="row between">
            <strong>${esc(e.question)}</strong>
            <span class="mono muted">${esc(e.escalationId)}</span>
          </div>
          ${e.context ? `<div class="muted small mt">${esc(e.context)}</div>` : ""}
          <div class="row mt">
            <input id="esc-ans-${esc(e.escalationId)}" placeholder="输入给代理的指示..." />
            <button class="btn primary small" data-esc-send="${esc(e.escalationId)}">提交指示</button>
          </div>
        </div>`
        )
        .join("");
      escEl.querySelectorAll("[data-esc-send]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.escSend;
          const answer = $(`esc-ans-${id}`).value.trim();
          if (!answer) return;
          await api(`/api/escalations/${encodeURIComponent(id)}/respond`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ answer }),
          });
          await refreshAll();
        });
      });
    }

    // 2. Permissions
    const permEl = $("permissions-list");
    if (!permIds.length) {
      permEl.innerHTML = `<div class="muted small">暂无待审批的高危权限请求</div>`;
    } else {
      permEl.innerHTML = permIds
        .map(
          (id) => `
        <div class="item-box row between">
          <span class="mono">${esc(id)}</span>
          <div class="row">
            <button class="btn primary small" data-perm="${esc(id)}" data-dec="allow">允许</button>
            <button class="btn danger small" data-perm="${esc(id)}" data-dec="deny">拒绝</button>
          </div>
        </div>`
        )
        .join("");
      permEl.querySelectorAll("[data-perm]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/permissions/${encodeURIComponent(btn.dataset.perm)}/respond`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: btn.dataset.dec }),
          });
          await refreshAll();
        });
      });
    }

    // 3. Drafts
    const statusFilter = $("draft-status-filter").value;
    const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : "";
    const { drafts } = await api(`/api/chat/drafts${qs}`);
    const draftEl = $("drafts-list");
    if (!drafts.length) {
      draftEl.innerHTML = `<div class="muted small">当前筛选下无草稿</div>`;
    } else {
      draftEl.innerHTML = drafts
        .map(
          (d) => `
        <div class="item-box">
          <div class="row between">
            <div>
              <span class="pill ${d.status === "sent" ? "ok" : d.status === "pending" ? "warn" : ""}">${esc(d.status)}</span>
              <strong class="mono">${esc(d.chatId)}</strong>
              <span class="muted small">${esc(d.reason || "")}</span>
            </div>
            <span class="mono muted">${esc(d.draftId)}</span>
          </div>
          <textarea id="draft-txt-${esc(d.draftId)}" rows="2" class="mt">${esc(d.text)}</textarea>
          ${
            d.status === "pending" || d.status === "failed_retryable"
              ? `<div class="row mt">
                  <button class="btn primary small" data-draft-act="approve" data-draft-id="${esc(d.draftId)}">直接发送</button>
                  <button class="btn small" data-draft-act="edit" data-draft-id="${esc(d.draftId)}">按修改后发送</button>
                  <button class="btn danger small" data-draft-act="reject" data-draft-id="${esc(d.draftId)}">丢弃</button>
                </div>`
              : ""
          }
        </div>`
        )
        .join("");
      draftEl.querySelectorAll("[data-draft-act]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.dataset.draftId;
          const act = btn.dataset.draftAct;
          const text = $(`draft-txt-${id}`).value;
          await api(`/api/chat/drafts/${encodeURIComponent(id)}/${act}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(act === "edit" ? { text } : {}),
          });
          await refreshAll();
        });
      });
    }

    // 4. Owner notifications
    const { notifications } = await api("/api/owner/notifications?limit=20");
    const notifEl = $("owner-notifs-list");
    if (!notifications.length) {
      notifEl.innerHTML = `<div class="muted small">暂无通知记录</div>`;
    } else {
      notifEl.innerHTML = notifications
        .map(
          (n) => `
        <div class="item-box">
          <div class="row between">
            <strong>[${esc(n.notification.kind)}] ${esc(n.notification.title)}</strong>
            <span class="muted small">${fmtTime(n.createdAtMs)}</span>
          </div>
          <div class="muted small mt">${esc(n.notification.body)}</div>
          ${n.statusText ? `<div class="pill ok mt">${esc(n.statusText)}</div>` : ""}
        </div>`
        )
        .join("");
    }
  }

  async function refreshSessions() {
    const { sessions } = await api("/api/sessions?limit=50");
    const el = $("sessions-table");
    if (!sessions.length) {
      el.innerHTML = `<div class="muted small">暂无持久化会话</div>`;
      return;
    }
    el.innerHTML = sessions
      .map(
        (s) => `
      <div class="item-box">
        <div class="row between">
          <div>
            <span class="pill ok">${esc(s.agent)}</span>
            <span class="mono">${esc(s.sessionKey)}</span>
          </div>
          <span class="muted small">${fmtTime(s.updatedAtMs)}</span>
        </div>
        <div class="muted small mono mt">acpSessionId: ${esc(s.acpSessionId)} · rev: ${esc(s.revision || "-")}</div>
      </div>`
      )
      .join("");
  }

  let policyLoadedOnce = false;
  async function refreshPolicy() {
    if (policyLoadedOnce) return;
    const { config } = await api("/api/chat/policy");
    $("policy-editor").value = JSON.stringify(config, null, 2);
    policyLoadedOnce = true;
  }

  async function refreshDevMessages() {
    const { messages } = await api("/api/dev/messages?limit=50");
    const el = $("dev-messages");
    if (!messages.length) {
      el.innerHTML = `<div class="muted small">暂无消息，在左侧发送一条试试</div>`;
      return;
    }
    el.innerHTML = messages
      .map(
        (m) => `
      <div class="item-box">
        <div class="row between">
          <div>
            <span class="pill ${m.direction === "outbound" ? "ok" : ""}">${m.direction === "outbound" ? "Agent" : esc(m.senderName || m.senderId)}</span>
            <span class="mono muted">${esc(m.chatId)}</span>
          </div>
          <span class="muted small">${fmtTime(m.timestampMs)} ${m.reactions?.length ? `· ${esc(m.reactions.join(" "))}` : ""}</span>
        </div>
        <div class="mt">${esc(m.text)}</div>
      </div>`
      )
      .join("");
  }

  // Event bindings
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
  });

  $("refresh-btn").addEventListener("click", () => {
    policyLoadedOnce = false;
    void refreshAll();
  });

  $("clear-sse-btn").addEventListener("click", () => {
    state.sseLines = [];
    $("sse-feed").innerHTML = "";
  });

  $("draft-status-filter").addEventListener("change", () => void refreshAll());

  $("auth-submit-btn").addEventListener("click", async () => {
    state.token = $("auth-token-input").value.trim();
    localStorage.setItem("agent_console_token", state.token);
    $("auth-error").textContent = "";
    try {
      await api("/api/app/info");
      $("auth-modal").classList.add("hidden");
      connectSse();
      await refreshAll();
    } catch {
      $("auth-error").textContent = "Token 无效，请重新输入";
    }
  });

  $("load-past-btn").addEventListener("click", async () => {
    const workerId = $("attach-agent").value.trim();
    $("attach-msg").textContent = "正在拉取历史会话...";
    try {
      const { sessions } = await api(`/api/sessions/past?workerId=${encodeURIComponent(workerId)}`);
      $("attach-msg").textContent = `找到 ${sessions.length} 条历史会话`;
      const el = $("past-sessions-list");
      el.innerHTML = sessions.length
        ? sessions
            .map(
              (s) => `
            <div class="item-box row between">
              <div>
                <div class="mono">${esc(s.acpSessionId)}</div>
                <div class="muted small">${esc(s.title || "(无标题)")} · ${esc(s.cwd || "")}</div>
              </div>
              <button class="btn small" data-pick-acp="${esc(s.acpSessionId)}">填入</button>
            </div>`
            )
            .join("")
        : `<div class="muted small">该 Worker 暂无可列出的历史会话</div>`;
      el.querySelectorAll("[data-pick-acp]").forEach((btn) => {
        btn.addEventListener("click", () => {
          $("attach-acp-id").value = btn.dataset.pickAcp;
        });
      });
    } catch (err) {
      $("attach-msg").textContent = `拉取失败: ${err.message}`;
    }
  });

  $("attach-btn").addEventListener("click", async () => {
    const agent = $("attach-agent").value.trim();
    const sessionKey = $("attach-session-key").value.trim();
    const acpSessionId = $("attach-acp-id").value.trim();
    try {
      await api("/api/sessions/attach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, sessionKey, acpSessionId }),
      });
      $("attach-msg").textContent = "挂载成功！下一轮将通过 session/load 恢复。";
      await refreshSessions();
    } catch (err) {
      $("attach-msg").textContent = `挂载失败: ${err.message}`;
    }
  });

  $("sim-run-btn").addEventListener("click", async () => {
    const chatType = $("sim-chat-type").value;
    const event = {
      type: "message.received",
      seq: 1,
      traceId: "sim_1",
      source: "live",
      accountId: "local",
      eventTimeMs: Date.now(),
      message: {
        msgId: "sim_msg",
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
      conversation: {
        isExternal: false,
        isSelfChat: chatType === "self",
      },
      flags: {
        atMe: $("sim-atme").checked,
        isGatewayEcho: false,
      },
    };
    try {
      const res = await api("/api/chat/policy/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event, topicPresence: $("sim-topic").checked }),
      });
      $("sim-output").textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      $("sim-output").textContent = `试算失败: ${err.message}`;
    }
  });

  $("policy-save-btn").addEventListener("click", async () => {
    try {
      const parsed = JSON.parse($("policy-editor").value);
      const res = await api("/api/chat/policy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: parsed }),
      });
      $("policy-save-msg").textContent = `✅ 热更新成功，新版本 rev=${res.revision}`;
      await refreshAll();
    } catch (err) {
      $("policy-save-msg").textContent = `❌ 校验或更新失败（已保持旧配置）: ${err.message}`;
    }
  });

  $("dev-send-btn").addEventListener("click", async () => {
    const chatType = $("dev-chat-type").value;
    try {
      await api("/api/dev/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chatId: $("dev-chat").value.trim(),
          chatType,
          isSelfChat: chatType === "self",
          senderId: $("dev-sender").value.trim(),
          isSelfAccount: $("dev-self-account").checked,
          atMe: $("dev-atme").checked,
          content: $("dev-content").value,
        }),
      });
      $("dev-status").textContent = "已投递入站消息";
      $("dev-content").value = "";
      setTimeout(() => void refreshAll(), 300);
    } catch (err) {
      $("dev-status").textContent = `发送失败: ${err.message}`;
    }
  });

  $("dev-owner-yield-btn").addEventListener("click", async () => {
    try {
      await api("/api/dev/owner-reply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chatId: $("dev-chat").value.trim(),
          content: "主人手动回复了此会话",
        }),
      });
      $("dev-status").textContent = "已触发 OwnerYield";
      setTimeout(() => void refreshAll(), 200);
    } catch (err) {
      $("dev-status").textContent = `触发失败: ${err.message}`;
    }
  });

  $("dev-refresh-btn").addEventListener("click", () => void refreshDevMessages());

  // Boot
  connectSse();
  void refreshAll();
  setInterval(() => void refreshAll(), 5000);
})();
