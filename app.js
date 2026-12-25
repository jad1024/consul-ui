const state = {
  clusters: [],
  activeId: localStorage.getItem("consul_ui_active") || "",
  rows: [],
  stats: {},
  selected: new Set(),
  tab: "services",
  preview: null,
  editingId: null,
  regMode: "form",
  bmMode: "single",
  bmTrimMode: false,
  bmRules: [],
  bmMetaFilters: [{ key: "", mode: "exact", value: "" }],
  bmMetaSets: [{ key: "", value: "" }],
  confirmCb: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, method = "GET", body = null) {
  const opt = { method, headers: {} };
  if (body !== null) {
    opt.headers["Content-Type"] = "application/json";
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(path, opt);
  let data;
  try { data = await r.json(); } catch { data = {}; }
  if (!r.ok || data.error) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  $("toast").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function activeCluster() {
  return state.clusters.find((c) => c.id === state.activeId) || null;
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  ["services", "batch", "register", "backup"].forEach((t) => {
    $("tab-" + t).style.display = t === tab ? "" : "none";
  });
  if (tab === "backup") loadBackupsAndLogs();
}

/* ---------- clusters ---------- */
function renderClusters() {
  const box = $("clusterList");
  if (!state.clusters.length) {
    box.innerHTML = '<div class="empty" style="padding:16px">暂无集群，点击右上角新增</div>';
    return;
  }
  box.innerHTML = state.clusters.map((c) => `
    <div class="cluster-item ${c.id === state.activeId ? "active" : ""}" data-cid="${esc(c.id)}">
      <span class="dot" style="margin-top:5px"></span>
      <div style="min-width:0;flex:1">
        <div class="cname">${esc(c.name)}</div>
        <div class="curl">${esc(c.url)}</div>
      </div>
      <div class="cactions">
        <button class="icon-btn" data-edit-cluster="${esc(c.id)}" title="编辑">✎</button>
        <button class="icon-btn" data-del-cluster="${esc(c.id)}" title="删除">✕</button>
      </div>
    </div>`).join("");
  const cur = activeCluster();
  $("activePill").innerHTML = cur
    ? `<span class="dot"></span>${esc(cur.name)}`
    : '<span class="dot off"></span>未选择集群';
}

async function loadClusters() {
  const d = await api("/api/state");
  state.clusters = d.clusters;
  if (!state.clusters.some((c) => c.id === state.activeId)) {
    state.activeId = state.clusters.length ? state.clusters[0].id : "";
  }
  localStorage.setItem("consul_ui_active", state.activeId);
  renderClusters();
  if (state.activeId) await loadServices();
}

function openClusterModal(id) {
  const c = state.clusters.find((x) => x.id === id);
  $("clusterModalTitle").textContent = c ? "编辑 Consul 集群" : "添加 Consul 集群";
  $("cName").value = c ? c.name : "";
  $("cUrl").value = c ? c.url : "";
  $("cToken").value = c ? c.token || "" : "";
  $("cSave").dataset.editId = id || "";
  $("clusterModal").classList.add("show");
}

/* ---------- services ---------- */
async function loadServices() {
  if (!state.activeId) return;
  try {
    const d = await api("/api/services?cluster=" + encodeURIComponent(state.activeId));
    state.rows = d.services;
    state.stats = d.stats;
    state.selected.clear();
    renderStats();
    renderNameFilter();
    renderServiceGroups();
    renderServicePresets();
    renderTable();
    $("btnRefresh").disabled = false;
  } catch (e) {
    toast(e.message, "err");
    $("btnRefresh").disabled = false;
  }
}

function renderStats() {
  const s = state.stats;
  const items = [
    ["服务总数", s.total || 0, "info"],
    ["健康检查通过", s.passing || 0, "ok"],
    ["异常 critical", s.critical || 0, "bad"],
    ["warning / 无检查", `${s.warning || 0} / ${s.none || 0}`, ""],
    ["check 总数", s.checks || 0, ""],
  ];
  $("stats").innerHTML = items.map(([label, value, cls]) =>
    `<div class="stat ${cls}"><div class="label">${label}</div><div class="value">${value}</div></div>`).join("");
}

function serviceNames() {
  return [...new Set(state.rows.map((r) => r.Service))].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

function renderNameFilter() {
  const sel = $("fName");
  const cur = sel.value;
  const names = serviceNames();
  sel.innerHTML = '<option value="">全部服务名</option>' + names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
  if (names.includes(cur)) sel.value = cur;
}

function renderServiceGroups() {
  const counts = {};
  state.rows.forEach((r) => { counts[r.Service] = (counts[r.Service] || 0) + 1; });
  const names = serviceNames();
  $("serviceGroups").innerHTML = names.map((n) => `
    <button class="preset" style="padding:4px 10px;font-size:11.5px;${$("fName").value === n ? "border-color:var(--primary);color:var(--primary);background:var(--primary-soft)" : ""}"
      data-sgroup="${esc(n)}">${esc(n)} <b style="margin-left:4px">${counts[n]}</b></button>`).join("") || '<span style="color:var(--muted)">暂无服务</span>';
}

function renderServicePresets() {
  $("bmServicePresets").innerHTML = serviceNames().map((n) =>
    `<button class="preset" data-spat="${esc(n)}">${esc(n)}</button>`).join("");
}

function filteredRows() {
  const q = $("fSearch").value.trim().toLowerCase();
  const name = $("fName").value;
  const status = $("fStatus").value;
  return state.rows.filter((r) => {
    if (name && r.Service !== name) return false;
    if (status && r.check_status !== status) return false;
    if (q) {
      const hay = [r.ID, r.Service, r.Address, ...(r.Tags || []),
        ...Object.entries(r.Meta || {}).map(([k, v]) => `${k}=${v}`)].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderTable() {
  const rows = filteredRows();
  const body = $("svcBody");
  body.innerHTML = rows.map((r) => {
    const meta = Object.entries(r.Meta || {});
    const tags = (r.Tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("");
    const metaHtml = meta.map(([k, v]) =>
      `<span class="meta-pair">${esc(k)}=${esc(v)}</span>`).join("");
    const statusText = { passing: "passing", critical: "critical", warning: "warning", none: "无检查" }[r.check_status];
    return `<tr class="${state.selected.has(r.ID) ? "selected" : ""}" data-id="${esc(r.ID)}">
      <td><input type="checkbox" class="checkbox row-chk" data-id="${esc(r.ID)}" ${state.selected.has(r.ID) ? "checked" : ""}></td>
      <td class="id-cell mono">${esc(r.ID)}</td>
      <td>${esc(r.Service)}</td>
      <td class="addr-cell mono">${esc(r.Address || "-")}:${esc(r.Port || "-")}</td>
      <td>${tags || "-"}</td>
      <td>${metaHtml || "-"}</td>
      <td title="${esc(r.check_output || "")}"><span class="badge ${r.check_status}">${statusText}</span></td>
      <td>
        <div class="row-actions">
          <button class="btn sm" data-act="edit" data-id="${esc(r.ID)}">编辑</button>
          <button class="btn sm" data-act="detail" data-id="${esc(r.ID)}">JSON</button>
          <button class="btn sm danger" data-act="del" data-id="${esc(r.ID)}">删除</button>
        </div>
      </td>
    </tr>`;
  }).join("");
  $("showInfo").textContent = `显示 ${rows.length} / ${state.rows.length} 条`;
  $("selInfo").textContent = `已选 ${state.selected.size} 项`;
  $("btnBatchDelete").disabled = state.selected.size === 0;
  $("chkAll").checked = rows.length > 0 && rows.every((r) => state.selected.has(r.ID));
}

function confirmDialog(title, text, cb) {
  $("confirmTitle").textContent = title;
  $("confirmText").innerHTML = text;
  state.confirmCb = cb;
  $("confirmModal").classList.add("show");
}

/* ---------- register / edit ---------- */
function setRegMode(mode) {
  state.regMode = mode;
  $("regForm").style.display = mode === "form" ? "" : "none";
  $("regJson").style.display = mode === "json" ? "" : "none";
  $("modeFormBtn").classList.toggle("primary", mode === "form");
  $("modeJsonBtn").classList.toggle("primary", mode === "json");
}

function resetRegForm() {
  state.editingId = null;
  $("rId").value = ""; $("rName").value = ""; $("rAddress").value = "";
  $("rPort").value = ""; $("rTags").value = ""; $("rMeta").value = "";
  $("rHttp").value = ""; $("rInterval").value = "5s"; $("rTimeout").value = "";
  $("rOverride").value = "false";
  $("rSubmit").textContent = "注册服务";
}

function fillRegForm(row) {
  state.editingId = row.ID;
  $("rId").value = row.ID;
  $("rName").value = row.Service;
  $("rAddress").value = row.Address || "";
  $("rPort").value = row.Port || "";
  $("rTags").value = (row.Tags || []).join(", ");
  $("rMeta").value = Object.entries(row.Meta || {}).map(([k, v]) => `${k}=${v}`).join("\n");
  $("rOverride").value = row.EnableTagOverride ? "true" : "false";
  $("rHttp").value = ""; $("rInterval").value = "5s"; $("rTimeout").value = "";
  $("rSubmit").textContent = "保存修改";
  setRegMode("form");
  switchTab("register");
  toast("已载入 " + row.ID + "（提交时不传 checks，原有健康检查会保留）");
}

function parseMetaText(text) {
  const meta = {};
  text.split(/\r?\n/).forEach((line) => {
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    const i = t.indexOf("=");
    if (i < 1) throw new Error("Meta 行格式应为 key=value：" + t);
    meta[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  });
  return meta;
}

async function submitRegister(payload) {
  if (!activeCluster()) return toast("请先选择集群", "err");
  try {
    await api("/api/services/register", "POST", { cluster: state.activeId, service: payload });
    toast("注册成功: " + payload.ID, "ok");
    await loadServices();
    switchTab("services");
  } catch (e) { toast(e.message, "err"); }
}

function deleteServices(ids) {
  if (!activeCluster() || !ids.length) return;
  const html = `<p>即将从 <b>${esc(activeCluster().name)}</b> 注销 <b>${ids.length}</b> 个服务，同时会删除其关联健康检查：</p>
    <div class="result-box">${ids.map((i) => `<span class="mono">${esc(i)}</span>`).join("")}</div>
    <p style="color:var(--muted);font-size:11.5px;margin-top:10px">删除前会自动备份服务定义，可在「备份与操作日志」中恢复。</p>`;
  confirmDialog("确认注销服务", html, async () => {
    try {
      const d = await api("/api/services/deregister", "POST", { cluster: state.activeId, ids });
      toast(`已注销 ${d.deleted.length} 个服务，备份: ${d.backup}`, d.failed.length ? "err" : "ok");
      if (d.failed.length) console.error(d.failed);
      await loadServices();
    } catch (e) { toast(e.message, "err"); }
  });
}

/* ---------- batch meta ---------- */
function setBmMode(mode) {
  state.bmMode = mode;
  state.bmTrimMode = false;
  $("bmSingle").style.display = mode === "single" ? "" : "none";
  $("bmMulti").style.display = mode === "multi" ? "" : "none";
  $("bmMeta").style.display = mode === "meta" ? "" : "none";
  $("bmModeSingle").classList.toggle("primary", mode === "single");
  $("bmModeMulti").classList.toggle("primary", mode === "multi");
  $("bmModeMeta").classList.toggle("primary", mode === "meta");
  if (mode === "multi" && !state.bmRules.length) addRuleRow();
  if (mode === "meta") { renderMetaFilterRows(); renderMetaSetRows(); }
}

function addRuleRow(rule = {}) {
  state.bmRules.push({
    id_pattern: rule.id_pattern || "",
    service_pattern: rule.service_pattern || "",
    key: rule.key ?? "",
    value: rule.value ?? "",
  });
  renderRuleRows();
}

function renderRuleRows() {
  $("bmRuleRows").innerHTML = state.bmRules.map((r, i) => `
    <tr>
      <td><input class="input" style="width:100%" data-rule="${i}" data-field="id_pattern" value="${esc(r.id_pattern)}" placeholder="留空=不限"></td>
      <td><input class="input" style="width:100%" data-rule="${i}" data-field="service_pattern" value="${esc(r.service_pattern)}" placeholder="留空=不限"></td>
      <td><input class="input" style="width:100%" data-rule="${i}" data-field="key" value="${esc(r.key)}"></td>
      <td><input class="input" style="width:100%" data-rule="${i}" data-field="value" value="${esc(r.value)}"></td>
      <td><button class="icon-btn" data-del-rule="${i}" title="删除规则">✕</button></td>
    </tr>`).join("") || '<tr><td colspan="5" style="color:var(--muted);text-align:center">点击「＋ 添加规则」开始</td></tr>';
}

function collectRules() {
  if (state.bmMode === "single") {
    return [{
      id_pattern: $("bmPattern").value.trim(),
      service_pattern: $("bmServicePattern").value.trim(),
      key: $("bmKey").value.trim(),
      value: $("bmValue").value.trim(),
    }];
  }
  return state.bmRules.map((r) => ({
    ...r,
    key: (r.key || "").trim(),
    value: (r.value ?? "").trim(),
  }));
}

function genRulesByService() {
  const key = $("bmKey").value.trim();
  state.bmRules = serviceNames().map((n) => ({
    id_pattern: "",
    service_pattern: "^" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
    key,
    value: "",
  }));
  renderRuleRows();
  toast("已按 " + state.bmRules.length + " 个服务名生成规则，请补充各规则 Meta Key / Value");
}

function renderMetaFilterRows() {
  $("bmFilterRows").innerHTML = state.bmMetaFilters.map((f, i) => `
    <tr>
      <td><input class="input" style="width:100%" data-mf="${i}" data-field="key" value="${esc(f.key)}" placeholder="例如 env"></td>
      <td>
        <select class="select" style="width:100%" data-mf="${i}" data-field="mode">
          <option value="exact" ${f.mode === "exact" ? "selected" : ""}>精确 =</option>
          <option value="regex" ${f.mode === "regex" ? "selected" : ""}>正则 ~=</option>
          <option value="exists" ${f.mode === "exists" ? "selected" : ""}>仅存在</option>
        </select>
      </td>
      <td><input class="input" style="width:100%" data-mf="${i}" data-field="value" value="${esc(f.value)}" placeholder="例如 test" ${f.mode === "exists" ? "disabled" : ""}></td>
      <td><button class="icon-btn" data-del-mf="${i}" title="删除条件">✕</button></td>
    </tr>`).join("") || '<tr><td colspan="4" style="color:var(--muted);text-align:center">点击「＋ 添加筛选条件」开始</td></tr>';
}

function renderMetaSetRows() {
  $("bmSetRows").innerHTML = state.bmMetaSets.map((s, i) => `
    <tr>
      <td><input class="input" style="width:100%" data-ms="${i}" data-field="key" value="${esc(s.key)}" placeholder="例如 env 或 idc"></td>
      <td><input class="input" style="width:100%" data-ms="${i}" data-field="value" value="${esc(s.value)}" placeholder="新的值"></td>
      <td><button class="icon-btn" data-del-ms="${i}" title="删除修改项">✕</button></td>
    </tr>`).join("") || '<tr><td colspan="3" style="color:var(--muted);text-align:center">点击「＋ 添加修改项」开始</td></tr>';
}

function collectMetaFilters() {
  const filters = state.bmMetaFilters
    .filter((f) => f.key.trim())
    // 筛选值保留原样，便于定位已经带空格的异常值
    .map((f) => ({ key: f.key.trim(), mode: f.mode, value: f.mode === "exists" ? "" : f.value }));
  if (filters.some((f) => f.mode !== "exists" && f.value === "")) throw new Error("筛选条件的 Meta Value 不能为空");
  return filters;
}

function collectMetaMode() {
  const filters = collectMetaFilters();
  const sets = state.bmMetaSets
    .filter((s) => s.key.trim())
    .map((s) => ({ key: s.key.trim(), value: (s.value ?? "").trim() }));
  if (!filters.length) throw new Error("请至少填写一个 Meta 筛选条件（Key 不能为空）");
  if (!sets.length) throw new Error("请至少填写一项要修改的 Meta（Key 不能为空）");
  return {
    meta_filters: filters,
    meta_set: sets,
    id_pattern: $("bmMetaIdPat").value.trim(),
    service_pattern: $("bmMetaSvcPat").value.trim(),
  };
}

function collectTrimMode() {
  return {
    trim_existing: true,
    meta_filters: collectMetaFilters(),
    id_pattern: $("bmMetaIdPat").value.trim(),
    service_pattern: $("bmMetaSvcPat").value.trim(),
  };
}

function metaSummaryHtml(filters) {
  return filters.map((f) => {
    const sets = Object.entries(f.sets || {}).map(([k, v]) => `${esc(k)}=${esc(v)}`).join("；");
    const action = [sets, f.trim_existing ? "清理首尾空格" : ""].filter(Boolean).join("；") || "无";
    return `<span class="mono">筛选 ${esc((f.filters || []).join(" 且 ") || "全部")} → ${action}（命中 ${f.matched}，待改 ${f.changes}）</span>`;
  }).join("");
}

function ruleSummaryHtml(rules) {
  return rules.map((r) =>
    `<span class="mono">ID=${esc(r.id_pattern || "*")} · Service=${esc(r.service_pattern || "*")} → ${esc(r.key)}=${esc(r.value)}（命中 ${r.matched}，待改 ${r.changes}）</span>`
  ).join("");
}

async function previewBatch() {
  if (!activeCluster()) return toast("请先选择集群", "err");
  $("bmPreview").disabled = true;
  $("bmPreview").textContent = "查询中…";
  try {
    const payload = state.bmMode === "meta"
      ? (state.bmTrimMode ? collectTrimMode() : collectMetaMode())
      : { rules: collectRules() };
    const d = await api("/api/services/batch-meta", "POST", {
      cluster: state.activeId, ...payload, dry_run: true,
    });
    state.preview = d;
    $("bmExecute").disabled = d.to_change === 0;
    const rowMap = new Map(state.rows.map((r) => [r.ID, r]));
    const list = d.previews.map((p) => {
      const cur = rowMap.get(p.id) || {};
      const pairs = Object.entries(p.changes).map(([k, v]) => {
        const old = (cur.Meta || {})[k];
        return `${k}: ${old == null ? "∅" : esc(old)} → ${esc(v)}`;
      }).join("；");
      return `<span class="mono">${esc(p.id)} <span style="color:var(--muted)">(${esc(p.service)})</span> ${pairs}</span>`;
    }).join("");
    const summaryHtml = d.meta_mode ? metaSummaryHtml(d.filters || []) : ruleSummaryHtml(d.rules || []);
    $("bmResult").innerHTML = `<div class="notice">匹配 <b>${d.matched}</b> 个服务，其中 <b>${d.to_change}</b> 个需要变更（已跳过值相同的服务）。</div>
      <div class="result-box">${summaryHtml}</div>
      <div class="result-box">${list || '<span style="color:var(--muted)">无变更</span>'}${d.to_change > d.previews.length ? `<span class="mono">… 另有 ${d.to_change - d.previews.length} 条未展示</span>` : ""}</div>`;
  } catch (e) { toast(e.message, "err"); }
  finally {
    $("bmPreview").disabled = false;
    $("bmPreview").textContent = "预览匹配结果（不修改）";
  }
}

function executeBatch() {
  if (!state.preview || !state.preview.to_change) return;
  let payload;
  try {
    payload = state.bmMode === "meta"
      ? (state.bmTrimMode ? collectTrimMode() : collectMetaMode())
      : { rules: collectRules() };
  } catch (e) { return toast(e.message, "err"); }
  const summaryHtml = state.preview.meta_mode
    ? metaSummaryHtml(state.preview.filters || [])
    : ruleSummaryHtml(state.preview.rules || []);
  const tip = state.bmTrimMode && !collectMetaFilters().length
    ? "未填筛选条件，将扫描当前集群全部服务的 Meta 首尾空格。"
    : "执行前会自动备份，不传 checks，原有健康检查保持不变。";
  confirmDialog(state.bmTrimMode ? "确认清理 Meta 首尾空格" : "确认批量修改 Meta",
    `<p>将对 <b>${esc(activeCluster().name)}</b> 中 <b>${state.preview.matched}</b> 个服务应用以下修改：</p>
     <div class="result-box">${summaryHtml}</div>
     <p style="color:var(--muted);font-size:11.5px">${tip}</p>`,
    async () => {
      try {
        const d = await api("/api/services/batch-meta", "POST", {
          cluster: state.activeId, ...payload, dry_run: false,
        });
        toast(`完成：更新 ${d.updated}/${d.matched} 个服务，备份 ${d.backup}`, d.failed.length ? "err" : "ok");
        const doneSummary = d.meta_mode ? metaSummaryHtml(d.filters || []) : ruleSummaryHtml(d.rules || []);
        $("bmResult").innerHTML = `<div class="notice">已更新 <b>${d.updated}</b> / ${d.matched} 个服务。备份：<code>${esc(d.backup)}</code>${d.failed.length ? `<br>失败 ${d.failed.length} 个` : ""}</div>
          <div class="result-box">${doneSummary}</div>`;
        $("bmExecute").disabled = true;
        await loadServices();
      } catch (e) { toast(e.message, "err"); }
    });
}

/* ---------- backups & logs ---------- */
async function loadBackupsAndLogs() {
  try {
    const [b, l] = await Promise.all([api("/api/backups"), api("/api/logs")]);
    $("backupList").innerHTML = b.backups.length ? b.backups.map((x) => `
      <div class="log-line" style="align-items:center">
        <span class="mono" style="flex:1;word-break:break-all">${esc(x.name)}</span>
        <span style="color:var(--muted);font-size:10.5px">${(x.size / 1024).toFixed(1)} KB</span>
        <button class="btn sm" data-restore="${esc(x.name)}">恢复服务</button>
      </div>`).join("") : '<div class="empty">暂无备份</div>';
    $("logList").innerHTML = l.logs.length ? l.logs.map((x) => `
      <div class="log-line">
        <span class="t">${esc(x.time)}</span>
        <span class="a">${esc(x.action)}</span>
        <span style="flex:1;word-break:break-all">${esc(x.detail)}</span>
      </div>`).join("") : '<div class="empty">暂无操作日志</div>';
  } catch (e) { toast(e.message, "err"); }
}

function restoreBackup(name) {
  confirmDialog("从备份恢复服务定义",
    `<p>将备份 <code>${esc(name)}</code> 中的服务定义重新注册到 <b>${esc(activeCluster()?.name || "")}</b>。</p>
     <p style="color:var(--muted);font-size:11.5px">注意：仅恢复服务定义（ID/Name/Tags/Meta/Address/Port），已删除的健康检查不会自动重建，如需检查请重新注册时一并提交。</p>`,
    async () => {
      try {
        const d = await api("/api/restore", "POST", { cluster: state.activeId, backup: name });
        toast(`已恢复 ${d.restored} 个服务`, d.failed.length ? "err" : "ok");
        await loadServices();
      } catch (e) { toast(e.message, "err"); }
    });
}

async function manualBackup() {
  if (!activeCluster()) return toast("请先选择集群", "err");
  try {
    const d = await api("/api/backups", "POST", { cluster: state.activeId });
    toast("备份完成: " + d.name, "ok");
    if (state.tab === "backup") loadBackupsAndLogs();
  } catch (e) { toast(e.message, "err"); }
}

/* ---------- events ---------- */
document.addEventListener("click", (e) => {
  const close = e.target.closest("[data-close]");
  if (close) { $(close.dataset.close).classList.remove("show"); return; }
  const ov = e.target.closest(".overlay");
  if (ov && e.target === ov) { ov.classList.remove("show"); return; }

  const tabBtn = e.target.closest(".tab");
  if (tabBtn) { switchTab(tabBtn.dataset.tab); return; }

  const goto = e.target.closest("[data-goto]");
  if (goto) { switchTab(goto.dataset.goto); return; }

  const spat = e.target.closest("[data-spat]");
  if (spat) {
    const name = spat.dataset.spat;
    $("bmServicePattern").value = "^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
    return;
  }

  const sgroup = e.target.closest("[data-sgroup]");
  if (sgroup) {
    $("fName").value = $("fName").value === sgroup.dataset.sgroup ? "" : sgroup.dataset.sgroup;
    renderServiceGroups();
    renderTable();
    return;
  }

  const delRule = e.target.closest("[data-del-rule]");
  if (delRule) {
    state.bmRules.splice(Number(delRule.dataset.delRule), 1);
    renderRuleRows();
    return;
  }

  const delMf = e.target.closest("[data-del-mf]");
  if (delMf) {
    state.bmMetaFilters.splice(Number(delMf.dataset.delMf), 1);
    state.bmTrimMode = false;
    renderMetaFilterRows();
    return;
  }

  const delMs = e.target.closest("[data-del-ms]");
  if (delMs) {
    state.bmMetaSets.splice(Number(delMs.dataset.delMs), 1);
    state.bmTrimMode = false;
    renderMetaSetRows();
    return;
  }

  const editC = e.target.closest("[data-edit-cluster]");
  if (editC) { e.stopPropagation(); openClusterModal(editC.dataset.editCluster); return; }

  const delC = e.target.closest("[data-del-cluster]");
  if (delC) {
    e.stopPropagation();
    const c = state.clusters.find((x) => x.id === delC.dataset.delCluster);
    confirmDialog("删除集群配置", `<p>确认移除 <b>${esc(c?.name)}</b> 的配置？不会影响 Consul 上的实际服务。</p>`, async () => {
      const d = await api("/api/clusters/" + encodeURIComponent(delC.dataset.delCluster), "DELETE");
      state.clusters = d.clusters;
      state.activeId = state.clusters.length ? state.clusters[0].id : "";
      localStorage.setItem("consul_ui_active", state.activeId);
      renderClusters();
      await loadServices();
    });
    return;
  }

  const ci = e.target.closest(".cluster-item");
  if (ci) {
    state.activeId = ci.dataset.cid;
    localStorage.setItem("consul_ui_active", state.activeId);
    renderClusters();
    loadServices();
    return;
  }

  const restore = e.target.closest("[data-restore]");
  if (restore) { restoreBackup(restore.dataset.restore); return; }

  const act = e.target.closest("[data-act]");
  if (act) {
    const row = state.rows.find((r) => r.ID === act.dataset.id);
    if (!row) return;
    if (act.dataset.act === "edit") fillRegForm(row);
    else if (act.dataset.act === "del") deleteServices([row.ID]);
    else if (act.dataset.act === "detail") {
      $("detailTitle").textContent = row.ID + " · 服务定义";
      $("detailJson").value = JSON.stringify(row, null, 2);
      $("detailModal").classList.add("show");
    }
  }
});

$("btnAddCluster").onclick = () => openClusterModal();
$("cSave").onclick = async () => {
  try {
    const id = $("cSave").dataset.editId;
    const d = await api("/api/clusters", "POST", {
      id: id || undefined,
      name: $("cName").value.trim(),
      url: $("cUrl").value.trim(),
      token: $("cToken").value.trim(),
    });
    state.clusters = d.clusters;
    state.activeId = d.saved.id;
    localStorage.setItem("consul_ui_active", state.activeId);
    $("clusterModal").classList.remove("show");
    renderClusters();
    toast("集群已保存", "ok");
    await loadServices();
  } catch (e) { toast(e.message, "err"); }
};

$("btnRefresh").onclick = loadServices;
$("btnManualBackup").onclick = manualBackup;
$("btnBackup2").onclick = manualBackup;
$("confirmOk").onclick = () => {
  $("confirmModal").classList.remove("show");
  if (state.confirmCb) state.confirmCb();
  state.confirmCb = null;
};
$("btnCopyDetail").onclick = async () => {
  try { await navigator.clipboard.writeText($("detailJson").value); toast("已复制", "ok"); }
  catch { $("detailJson").select(); document.execCommand("copy"); toast("已复制", "ok"); }
};

["fSearch", "fName", "fStatus"].forEach((id) => {
  $(id).addEventListener("input", renderTable);
  $(id).addEventListener("change", renderTable);
});
$("chkAll").onchange = () => {
  const rows = filteredRows();
  if ($("chkAll").checked) rows.forEach((r) => state.selected.add(r.ID));
  else rows.forEach((r) => state.selected.delete(r.ID));
  renderTable();
};
$("svcBody").addEventListener("change", (e) => {
  if (!e.target.classList.contains("row-chk")) return;
  const id = e.target.dataset.id;
  if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
  renderTable();
});
$("btnBatchDelete").onclick = () => deleteServices([...state.selected]);

$("modeFormBtn").onclick = () => setRegMode("form");
$("modeJsonBtn").onclick = () => setRegMode("json");
$("rReset").onclick = resetRegForm;
$("rJsonFormat").onclick = () => {
  try { $("rJsonText").value = JSON.stringify(JSON.parse($("rJsonText").value), null, 2); toast("JSON 已格式化", "ok"); }
  catch (e) { toast("JSON 解析失败: " + e.message, "err"); }
};
$("rSubmit").onclick = async () => {
  if (!activeCluster()) return toast("请先选择集群", "err");
  try {
    const payload = {
      ID: $("rId").value.trim(), Name: $("rName").value.trim(),
      Address: $("rAddress").value.trim(), Port: Number($("rPort").value) || 0,
      Tags: $("rTags").value.split(",").map((s) => s.trim()).filter(Boolean),
      Meta: parseMetaText($("rMeta").value),
      EnableTagOverride: $("rOverride").value === "true",
    };
    if (!payload.ID || !payload.Name) throw new Error("服务 ID 和 Name 为必填项");
    if ($("rHttp").value.trim()) {
      const chk = { http: $("rHttp").value.trim(), interval: $("rInterval").value.trim() || "5s" };
      if ($("rTimeout").value.trim()) chk.timeout = $("rTimeout").value.trim();
      payload.Checks = [chk];
    }
    await submitRegister(payload);
    resetRegForm();
  } catch (e) { toast(e.message, "err"); }
};
$("rJsonSubmit").onclick = () => {
  try { submitRegister(JSON.parse($("rJsonText").value)); }
  catch (e) { toast("JSON 解析失败: " + e.message, "err"); }
};

$("bmModeSingle").onclick = () => setBmMode("single");
$("bmModeMulti").onclick = () => setBmMode("multi");
$("bmModeMeta").onclick = () => setBmMode("meta");
$("bmAddRule").onclick = () => addRuleRow();
$("bmGenByService").onclick = genRulesByService;
$("bmRuleRows").addEventListener("input", (e) => {
  const inp = e.target.closest("[data-rule]");
  if (!inp) return;
  state.bmRules[Number(inp.dataset.rule)][inp.dataset.field] = inp.value;
});
$("bmAddFilter").onclick = () => {
  state.bmMetaFilters.push({ key: "", mode: "exact", value: "" });
  state.bmTrimMode = false;
  renderMetaFilterRows();
};
$("bmAddSet").onclick = () => {
  state.bmMetaSets.push({ key: "", value: "" });
  state.bmTrimMode = false;
  renderMetaSetRows();
};
$("bmTrimSpaces").onclick = () => {
  state.bmTrimMode = true;
  previewBatch();
};
$("bmFilterRows").addEventListener("input", (e) => {
  const inp = e.target.closest("[data-mf]");
  if (!inp) return;
  state.bmMetaFilters[Number(inp.dataset.mf)][inp.dataset.field] = inp.value;
  state.bmTrimMode = false;
});
$("bmFilterRows").addEventListener("change", (e) => {
  const inp = e.target.closest("[data-mf]");
  if (!inp || inp.dataset.field !== "mode") return;
  state.bmMetaFilters[Number(inp.dataset.mf)].mode = inp.value;
  state.bmTrimMode = false;
  renderMetaFilterRows();
});
$("bmSetRows").addEventListener("input", (e) => {
  const inp = e.target.closest("[data-ms]");
  if (!inp) return;
  state.bmMetaSets[Number(inp.dataset.ms)][inp.dataset.field] = inp.value;
  state.bmTrimMode = false;
});
$("bmPreview").onclick = previewBatch;
$("bmExecute").onclick = executeBatch;

$("btnHelp").onclick = () => $("helpModal").classList.add("show");

loadClusters().catch((e) => toast(e.message, "err"));
