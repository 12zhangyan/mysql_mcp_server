"use strict";

const $ = (id) => document.getElementById(id);
const svg = {
  db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 10A8 8 0 1 0 19 16M20 4v6h-6"/>',
  pulse: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  diff: '<path d="M5 3h14v18H5zM9 8h6M12 5v6M9 16h6"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M5 16H3V3h12v2"/>',
  x: '<path d="M6 6l12 12M6 18L18 6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v-.1"/>',
  target:
    '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/>',
  shield: '<path d="m12 2 8 3v7q-1 6-8 10-7-4-8-10V5zM8 12l3 3 5-6"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  route:
    '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 6h6a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6"/>',
};
const icon = (k) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24">' + svg[k] + "</svg>";
document
  .querySelectorAll("[data-icon]")
  .forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
const e = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const token =
  location.hash.slice(1) || sessionStorage.getItem("studio-session");
history.replaceState(null, "", "/");
if (token) sessionStorage.setItem("studio-session", token);

let state,
  draft,
  key,
  tab = 0,
  validationTimer,
  version = 0,
  toastTimer,
  monitorTimer,
  restore,
  clientText,
  activeRoute;
let diagnostic = null,
  validation = "",
  monitoring = false;
const has = (obj, k) => Object.hasOwn(obj, k);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const current = () => draft.connections[key];
const dirty = () => !same(state.config, draft);
const locked = () => state.locked.includes(key);
const core = ["连接设置", "访问与脱敏", "查询限制", "SSH 隧道", "审计"];
const obj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const button = (action, label, cls = "") =>
  '<button type="button" class="' +
  cls +
  '" data-act="' +
  action +
  '">' +
  label +
  "</button>";
function tip(s, warn = false) {
  return (
    '<div class="tip ' +
    (warn ? "yellow" : "") +
    '">' +
    icon("info") +
    "<div>" +
    e(s) +
    "</div></div>"
  );
}
function toast(msg) {
  clearTimeout(toastTimer);
  $("toast").textContent = msg;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4200);
}
function report(err) {
  const msg = err.message || String(err);
  if ($("dlg").open) $("err").textContent = msg;
  else toast(msg);
}
async function api(action, payload = {}) {
  const response = await fetch("/api/" + action, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({
      revision: state?.revision,
      connection: key,
      ...payload,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求失败");
  return data;
}
function dialog(title, body, confirm = "", action = "") {
  monitoring = false;
  clearInterval(monitorTimer);
  $("dlgtitle").textContent = title;
  $("dlgbody").innerHTML = body;
  $("err").textContent = "";
  $("dlgactions").innerHTML =
    button("close", confirm ? "取消" : "关闭") +
    (confirm ? button(action, confirm, "primary") : "");
  if (!$("dlg").open) $("dlg").showModal();
}
$("dlg").addEventListener("close", () => {
  monitoring = false;
  clearInterval(monitorTimer);
  $("dlgbody").replaceChildren();
  restore = null;
});
function changeList(a, b, path = []) {
  if (same(a, b)) return [];
  if (obj(a) && obj(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      changeList(a[k], b[k], [...path, k]),
    );
  return [[path.join(" / "), a, b]];
}
function diffHTML(before, after) {
  return changeList(before, after)
    .map(
      ([label, a, b]) =>
        '<div class="diff"><div class="name">' +
        e(label) +
        "</div>" +
        (a === undefined
          ? ""
          : '<div class="remove">− ' +
            e(JSON.stringify(a, null, 2)) +
            "</div>") +
        (b === undefined
          ? ""
          : '<div class="add">+ ' + e(JSON.stringify(b, null, 2)) + "</div>") +
        "</div>",
    )
    .join("");
}
function selectConnection(k) {
  key = k;
  tab = 0;
  diagnostic = null;
  render();
}
function adopt(data) {
  clearTimeout(validationTimer);
  version++;
  state = data;
  draft = structuredClone(data.config);
  const k =
    key && has(draft.connections, key)
      ? key
      : has(draft.connections, state.override)
        ? state.override
        : has(draft.connections, draft.default)
          ? draft.default
          : Object.keys(draft.connections)[0];
  $("source").textContent = state.path;
  $("source").title = state.path;
  $("warning").innerHTML = state.override
    ? tip(
        "环境变量 MYSQL_DEFAULT_CONNECTION 指定了 " +
          state.override +
          "，优先于文件默认值。",
        true,
      )
    : "";
  validation = state.errors.join("。");
  if (state.recovery)
    $("warning").innerHTML = tip(
      validation + " 请修复原文件后重读，或从历史备份恢复。",
      true,
    );
  selectConnection(k);
}
function profiles() {
  const entries = Object.entries(draft.connections);
  $("count").textContent = entries.length + " 个";
  $("profiles").innerHTML = entries
    .map(
      ([k, p]) =>
        '<button class="profile ' +
        (k === key ? "active" : "") +
        '" data-choose="' +
        e(k) +
        '" aria-pressed="' +
        (k === key) +
        '"><span class="icon">' +
        icon("db") +
        '</span><span class="grow"><b>' +
        e(p.description || k) +
        '</b><small class="mono">' +
        e(k) +
        (!same(p, state.config.connections[k]) ? " •" : "") +
        "</small></span>" +
        (k === (state.override || draft.default)
          ? '<span class="pill">默认</span>'
          : "") +
        "</button>",
    )
    .join("");
}
function drawStatus() {
  const p = current();
  const n = changeList(state.config, draft).length;
  $("total").textContent = n ? "(" + n + ")" : "";
  $("dirty").textContent = n ? "有 " + n + " 项待保存" : "暂无变更";
  $("review").disabled = !n;
  $("test").disabled = !p || !!n || !!validation;
  $("edits").hidden = !p;
  $("name").textContent = p ? p.description || key : "创建第一个数据库连接";
  $("id").textContent = key || "";
  $("desc").textContent = p
    ? n
      ? "修改尚未保存。保存后可测试连接。"
      : "诊断仅使用已保存的配置。"
    : "文件将在首次保存时创建。";
  if (state.recovery) {
    $("name").textContent = "修复配置文件";
    $("desc").textContent = state.path;
  }
  const target = (a, b) =>
    '<div class="step"><span class="pin"></span><div><small>' +
    a +
    '</small><b class="mono">' +
    e(b) +
    "</b></div></div>";
  const row = (a, b, c) =>
    '<div class="between"><span>' +
    a +
    '</span><span class="' +
    c +
    '">' +
    e(b) +
    "</span></div>";
  const assessment = diagnostic?.read_only_assessment;
  const account = assessment?.account_select_only;
  $("status").innerHTML = p
    ? '<div class="panel soft"><h2>' +
      icon("target") +
      '当前连接目标</h2><div class="path">' +
      target("连接名称", key) +
      target(
        p.ssh?.enabled ? "SSH 转发目标" : "MySQL 实例",
        p.ssh?.enabled
          ? (p.ssh.remote_host || "localhost") +
              ":" +
              (p.ssh.remote_port ?? 3306)
          : (p.host || "localhost") + ":" + (p.port ?? 3306),
      ) +
      target("默认数据库", p.database || "未指定") +
      '</div><p class="desc">' +
      (key === (state.override || draft.default)
        ? "省略连接名时将使用此连接。"
        : "显式指定此连接名时使用该目标。") +
      "</p></div>" +
      '<div class="panel"><h2>' +
      icon("pulse") +
      '连接诊断</h2><div class="checks">' +
      row(
        "配置校验",
        validation ? "待核对" : "通过",
        validation ? "warning" : "ok",
      ) +
      row(
        "网络连通性",
        diagnostic?.ok ? "连接成功" : diagnostic ? "未通过" : "未测试",
        diagnostic?.ok ? "ok" : diagnostic ? "bad" : "muted",
      ) +
      row(
        "账号权限",
        !assessment
          ? "未评估"
          : account == null
            ? "未知"
            : account
              ? "仅查询"
              : "含非只读或未知授权",
        account ? "ok" : assessment ? "warning" : "muted",
      ) +
      "</div>" +
      (validation
        ? tip(validation, true)
        : assessment && !assessment.assessment_complete
          ? tip("授权记录未取全，评估不完整。", true)
          : diagnostic?.ok
            ? '<p class="desc">耗时 ' +
              e(diagnostic.duration_ms) +
              " ms · " +
              e(diagnostic.grant_count) +
              " 条授权记录</p>"
            : "") +
      "</div>"
    : "";
  profiles();
}
function validateLater() {
  clearTimeout(validationTimer);
  const id = ++version;
  diagnostic = null;
  validation = "正在检查配置…";
  drawStatus();
  validationTimer = setTimeout(async () => {
    let message = "";
    try {
      await api("validate", { config: draft });
    } catch (err) {
      message = err.message;
    }
    if (id === version) {
      validation = message;
      drawStatus();
    }
  }, 350);
}
function field(k, title, options = {}) {
  const { choices, placeholder = "", hint = "", wide = false } = options;
  const ssh = k.startsWith("ssh."),
    name = ssh ? k.slice(4) : k;
  const limit = (ssh ? state.sshLimits : state.limits)[name];
  const val =
    (ssh ? current().ssh : current())?.[name] ??
    options.fallback ??
    limit?.[0] ??
    "";
  const attr = ' data-key="' + k + '"';
  if (options.flag)
    return (
      '<label class="checkbox wide"><input type="checkbox" ' +
      attr +
      (val ? " checked" : "") +
      ">" +
      title +
      "</label>"
    );
  let widget;
  if (choices)
    widget =
      "<select" +
      attr +
      ">" +
      choices
        .map(
          (v) =>
            "<option " +
            (v === val ? "selected" : "") +
            ">" +
            e(v) +
            "</option>",
        )
        .join("") +
      "</select>";
  else
    widget =
      '<input autocomplete="off" spellcheck="false" ' +
      attr +
      (limit
        ? ' type="number" min="' + limit[1] + '" max="' + limit[2] + '"'
        : options.number
          ? ' type="number" step="any"'
          : "") +
      (options.list ? ' data-list="true"' : "") +
      ' value="' +
      e(Array.isArray(val) ? val.join(", ") : val) +
      '" placeholder="' +
      e(placeholder) +
      '">';
  const helper = hint || (limit ? limit[1] + " 至 " + limit[2] : "");
  return (
    '<label class="' +
    (wide ? "wide" : "") +
    '">' +
    title +
    widget +
    (helper ? "<small>" + e(helper) + "</small>" : "") +
    "</label>"
  );
}
const group = (...fields) =>
  '<div class="fields">' + fields.join("") + "</div>";
const flag = (k, label, fallback = false) =>
  field(k, label, { flag: true, fallback });
const arr = (k, label, hint) =>
  field(k, label, { wide: true, hint, list: true });
function page() {
  const p = current(),
    ring = p.credential_provider === "keyring";
  if (tab === 0)
    return (
      "<h2>基本信息</h2>" +
      group(
        '<div class="host wide">' +
          field("host", "主机地址", { fallback: "localhost" }) +
          field("port", "端口") +
          "</div>",
        field("user", "用户名"),
        field("database", "默认数据库"),
        field("description", "连接描述", { wide: true }),
      ) +
      '<h2 class="separate">认证与传输</h2>' +
      group(
        locked()
          ? '<span class="wide">凭据由本地配置管理，内容已隐藏。</span>'
          : '<label>凭据来源<select id="provider"><option value="env">环境变量</option><option value="keyring" ' +
              (ring ? "selected" : "") +
              ">系统凭据库</option></select></label>" +
              (ring
                ? field("credential_ref", "凭据引用") +
                  field("credential_service", "凭据服务", {
                    fallback: "readonly-db-mcp",
                  }) +
                  field("credential_cache_seconds", "缓存秒数", {
                    number: true,
                    fallback: 0,
                  })
                : field("password_env", "密码环境变量名", {
                    hint: "只填写变量名，勿填密码。",
                  })),
        field("ssl_mode", "TLS 模式", {
          choices: ["REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY", "DISABLED"],
          fallback: "REQUIRED",
        }),
        field("ssl_ca", "CA 证书路径", { placeholder: "验证 CA 或身份时必填" }),
      ) +
      '<label class="checkbox"><input type="checkbox" id="default" ' +
      (key === draft.default ? "checked disabled" : "") +
      ">设为文件默认连接</label>"
    );
  if (tab === 1)
    return (
      "<h2>访问范围</h2>" +
      group(
        arr(
          "allowed_databases",
          "允许访问的数据库",
          "用逗号分隔。留空将取消库名白名单限制。",
        ),
        arr(
          "allowed_functions",
          "允许的自定义函数",
          "只填写已审查的只读函数名。",
        ),
        flag("allow_system_databases", "允许访问系统库"),
      ) +
      '<h2 class="separate">结果脱敏</h2>' +
      group(
        arr(
          "mask_columns",
          "脱敏字段",
          "支持逗号分隔的字段名、通配符和限定名，例如 users.phone, *token*",
        ),
      ) +
      tip("清空脱敏列表将允许原值出现在结果中。账号授权仍由 MySQL 管理。", true)
    );
  if (tab === 2)
    return (
      "<h2>查询与返回</h2>" +
      group(
        field("query_timeout_ms", "查询超时（毫秒）"),
        field("connect_timeout", "连接超时（秒）"),
        field("max_rows", "最多返回行数"),
        field("max_cell_length", "单元格长度上限"),
        field("max_response_bytes", "响应上限（字节）"),
        field("result_format", "返回格式", {
          choices: ["csv", "compact", "json"],
          fallback: "csv",
        }),
      ) +
      '<h2 class="separate">连接与并发</h2>' +
      group(
        field("pool_size", "连接池大小"),
        field("max_database_pools", "最多保留的数据库池"),
        field("max_concurrent_queries", "并发查询上限"),
        field("max_queued_queries", "排队上限"),
        field("queue_timeout_ms", "排队超时（毫秒）"),
      )
    );
  if (tab === 3)
    return (
      "<h2>SSH 跳板机</h2>" +
      group(
        flag("ssh.enabled", "启用 SSH 隧道"),
        field("ssh.host", "跳板机地址"),
        field("ssh.port", "SSH 端口"),
        field("ssh.user", "SSH 用户"),
        field("ssh.local_port", "本地端口", { hint: "0 为自动分配" }),
        field("ssh.key_path", "本机私钥路径", {
          wide: true,
          hint: "使用本机 ssh 读取现有文件，不上传私钥内容。",
        }),
        field("ssh.remote_host", "转发目标主机", { fallback: "localhost" }),
        field("ssh.remote_port", "转发目标端口"),
        field("ssh.startup_timeout", "启动超时（秒）", {
          fallback: 5,
          number: true,
        }),
      ) +
      tip("隧道测试只验证 SSH 转发能否启动。验证数据库访问请使用测试连接。")
    );
  return (
    "<h2>审计策略</h2>" +
    group(
      flag("audit_enabled", "启用审计", true),
      field("audit_log_file", "审计文件的绝对路径", {
        wide: true,
        hint: "使用专用 .jsonl 文件。启用轮转会替换同名历史日志。",
      }),
      field("audit_log_max_bytes", "轮转大小（字节）"),
      field("audit_log_backup_count", "备份数"),
      field("audit_hmac_key_env", "签名密钥环境变量名", { wide: true }),
      arr(
        "audit_required_context",
        "必填上下文",
        "可选 actor, purpose, ticket_id",
      ),
      flag("audit_fail_closed", "审计失败时拒绝访问"),
      flag("audit_fsync", "同步写入审计文件"),
    )
  );
}
function render() {
  $("tabs").innerHTML = current()
    ? core
        .map(
          (t, i) =>
            '<button class="' +
            (tab === i ? "selected" : "") +
            '" data-tab="' +
            i +
            '">' +
            t +
            "</button>",
        )
        .join("")
    : "";
  $("form").innerHTML = state.recovery
    ? button("files", "查看历史备份", "primary")
    : current()
      ? (locked()
          ? tip(
              "已有明文或命令凭据已隐藏。此连接仅支持查看、诊断及删除。",
              true,
            )
          : "") +
        "<fieldset " +
        (locked() ? "disabled" : "") +
        ">" +
        page() +
        "</fieldset>" +
        (tab === 0
          ? '<div class="actions separate">' +
            button("creds", "检查凭据") +
            (current().credential_provider === "keyring"
              ? button("keyring", "管理系统凭据")
              : "") +
            "</div>"
          : tab === 3
            ? button("tunnel", "测试 SSH 隧道")
            : "")
      : '<div class="panel"><h2>开始配置</h2><p class="desc wrap">' +
        e(state.path) +
        '</p><div class="actions separate">' +
        button("new", "新建连接", "primary") +
        button("files", "从 TOML 导入") +
        "</div></div>";
  drawStatus();
}
function edit(t) {
  const k = t.dataset.key,
    p = current();
  if (!k) return;
  const ssh = k.startsWith("ssh."),
    name = ssh ? k.slice(4) : k;
  const target = ssh ? (p.ssh ??= {}) : p;
  if (t.type === "checkbox") target[name] = t.checked;
  else if (t.dataset.list)
    target[name] = t.value
      .split(/[,，]/)
      .map((v) => v.trim())
      .filter(Boolean);
  else if (t.type === "number")
    target[name] = t.value === "" ? null : Number(t.value);
  else if (!t.value) delete target[name];
  else target[name] = t.value;
  validateLater();
}
$("form").addEventListener("input", (ev) => edit(ev.target));
$("form").addEventListener("change", (ev) => {
  const t = ev.target;
  if (t.id === "default") {
    draft.default = key;
    render();
    validateLater();
  }
  if (t.id === "provider") {
    const p = current();
    delete p.password_env;
    for (const k of Object.keys(p))
      if (k.startsWith("credential_")) delete p[k];
    if (t.value === "keyring")
      Object.assign(p, { credential_provider: "keyring", credential_ref: key });
    else p.password_env = envName(key);
    render();
    validateLater();
  }
});

const envName = (name) =>
  "MYSQL_" + name.replace(/[^a-z0-9]/gi, "_").toUpperCase() + "_PASSWORD";
function create(copy) {
  if (copy && locked()) throw new Error("请先在原文件中迁移现有凭据。");
  dialog(
    copy ? "复制连接" : "新增连接",
    group(
      '<label class="wide">连接名称<input id="newkey" value="' +
        (copy ? e(key + "-copy") : "") +
        '" placeholder="例如 dev"></label>',
      '<label class="wide">连接描述<input id="newdesc" placeholder="例如 开发环境"></label>',
    ) +
      tip(
        copy
          ? "将创建独立的凭据引用。保存前请确认地址、SSH 和审计设置。"
          : "新连接默认使用密码环境变量。你也可以在连接设置中改用系统凭据库。",
      ),
    "添加到草稿",
    copy ? "makecopy" : "make",
  );
}
function make(copy) {
  const k = $("newkey").value.trim();
  if (
    !/^[a-zA-Z0-9_.-]+$/.test(k) ||
    has(draft.connections, k) ||
    state.locked.includes(k)
  )
    throw new Error("请填写未占用的英文连接名，可含数字、点、下划线和短横线。");
  const p = copy
    ? structuredClone(current())
    : {
        host: "127.0.0.1",
        port: 3306,
        user: "readonly_user",
        ssl_mode: "REQUIRED",
        result_format: "json",
      };
  p.description = $("newdesc").value.trim() || k;
  if (p.credential_provider === "keyring") p.credential_ref = k;
  else p.password_env = envName(k);
  draft.connections = { ...draft.connections, [k]: p };
  if (!draft.default) draft.default = k;
  $("dlg").close();
  selectConnection(k);
  validateLater();
}
function review() {
  const cfg = draft.connections;
  let warnings = [];
  if (state.config.default !== draft.default)
    warnings.push("文件默认连接将变为 " + draft.default);
  for (const [k, p] of Object.entries(cfg)) {
    const old = state.config.connections[k] || {};
    if (old.allowed_databases?.length && !p.allowed_databases?.length)
      warnings.push(k + " 取消数据库白名单");
    if (old.mask_columns?.length && !p.mask_columns?.length)
      warnings.push(k + " 关闭字段脱敏");
    if (p.ssl_mode === "DISABLED" && p.ssl_mode !== old.ssl_mode)
      warnings.push(k + " 将停用 TLS");
    if (p.allow_system_databases && !old.allow_system_databases)
      warnings.push(k + " 开放系统库");
    if (p.audit_enabled === false && old.audit_enabled !== false)
      warnings.push(k + " 将关闭审计");
    if (old.host && old.host !== p.host)
      warnings.push(k + " 的数据库主机发生变化，请确认使用该凭据的目标。");
  }
  dialog(
    "确认配置变更",
    '<p class="desc wrap">' +
      e(state.path) +
      "</p>" +
      tip(
        "请核对目标与权限。保存将备份原文件，使用该文件的 MCP 在下次加载时生效。",
      ) +
      warnings.map((m) => tip(m, true)).join("") +
      diffHTML(state.config, draft),
    "备份并保存",
    "save",
  );
}
function files() {
  const list = state.backups
    .map(
      (name) =>
        '<option value="' +
        e(name) +
        '">' +
        e(new Date(Number(name.slice(7, -5)) / 1e6).toLocaleString()) +
        " · " +
        e(name.slice(-10, -5)) +
        "</option>",
    )
    .join("");
  dialog(
    "导入与备份",
    '<p class="desc wrap">' +
      e(state.path) +
      "</p>" +
      (state.recovery
        ? ""
        : '<h2>导入 TOML</h2><p class="desc">仅导入可信文件。导入将替换整个草稿，保存前可查看差异。导入配置值，不迁移源文件注释。请勿选择含密码或凭据命令的文件。</p>' +
          group(
            '<label class="wide">本机文件<input type="file" accept=".toml" id="file"></label>',
          ) +
          button("import", "导入到草稿")) +
      '<h2 class="separate">历史备份</h2>' +
      (list
        ? group(
            '<label class="wide">保存时间<select id="backup">' +
              list +
              "</select></label>",
          ) + button("inspect", "预览恢复")
        : '<p class="muted">首次修改已有文件时自动备份。</p>'),
  );
}
const routeList = () =>
  Object.entries(draft.routes).flatMap(([group, m]) =>
    Object.entries(m).map(([alias, target]) => ({ group, alias, ...target })),
  );
function routes() {
  activeRoute = null;
  const names = Object.keys(draft.connections);
  const rows = routeList()
    .map(
      (r, i) =>
        "<tr><td>" +
        e(r.group) +
        " / " +
        e(r.alias) +
        "</td><td>" +
        e(r.connection) +
        " / " +
        e(r.database) +
        "</td><td>" +
        button("routeEdit", "编辑", "mini") +
        button("routeDelete", "移除", "plain mini") +
        "</td></tr>",
    )
    .join("");
  dialog(
    "环境路由",
    '<p class="desc">逻辑连接和库别名需同时匹配。草稿校验通过后可直接解析目标。</p>' +
      (rows
        ? '<table id="routeList"><thead><tr><th>逻辑连接 / 别名</th><th>物理连接 / 库</th><th>操作</th></tr></thead><tbody>' +
          rows +
          "</tbody></table>"
        : "") +
      group(
        '<label>逻辑连接<input id="logical" placeholder="shared-test"></label><label>库别名<input id="alias" placeholder="orders"></label>',
        '<label>物理连接<select id="physical">' +
          names
            .map(
              (n) =>
                "<option " +
                (key === n ? "selected" : "") +
                ">" +
                e(n) +
                "</option>",
            )
            .join("") +
          '</select></label><label>实际数据库<input id="physical_db" value="' +
          e(current()?.database) +
          '"></label>',
      ) +
      button("routeAdd", "添加路由", "primary") +
      '<h2 class="separate">解析预览</h2>' +
      group(
        '<label>请求连接<input id="request" placeholder="留空使用默认连接"></label><label>请求数据库<input id="request_db" placeholder="库名或别名"></label>',
      ) +
      button("resolve", "解析目标") +
      '<p class="wrap" id="resolved"></p><p class="muted">路由修改保存在草稿。关闭后点击「预览变更」写入文件。</p>',
  );
}
function routeRemove(r) {
  const group = draft.routes[r.group];
  delete group[r.alias];
  if (!Object.keys(group).length) delete draft.routes[r.group];
}
function routeAdd() {
  const group = $("logical").value.trim(),
    alias = $("alias").value.trim(),
    conn = $("physical").value,
    db = $("physical_db").value.trim();
  if (
    !/^[A-Za-z0-9_.-]+$/.test(group) ||
    !conn ||
    ![alias, db].every((s) => /^[A-Za-z0-9_$]+$/.test(s))
  )
    throw new Error("请填写有效的连接名、库别名和实际库名。");
  if (
    has(draft.routes, group) &&
    has(draft.routes[group], alias) &&
    !(activeRoute?.group === group && activeRoute.alias === alias)
  )
    throw new Error("该别名已存在，请编辑已有路由。");
  if (activeRoute) routeRemove(activeRoute);
  const entries = has(draft.routes, group) ? draft.routes[group] : {};
  draft.routes = {
    ...draft.routes,
    [group]: { ...entries, [alias]: { connection: conn, database: db } },
  };
  routes();
  $("request").value = group;
  $("request_db").value = alias;
  validateLater();
}
function clients() {
  dialog(
    "客户端配置",
    group(
      '<label>客户端<select id="client"><option>Codex</option><option>Claude Code</option><option>Claude Desktop</option><option>Cursor</option></select></label>',
      '<label>启动方式<select id="launcher"><option value="python">当前 Python 环境</option><option value="installed">已安装的 readonly-db-mcp</option><option value="npm">npm 已发布版本</option></select></label>',
      '<label class="checkbox wide"><input type="checkbox" id="metrics" checked>启用本机运行监控</label>',
    ) +
      '<p class="desc" id="where"></p><pre id="snippet"></pre>' +
      button("clipboard", "复制配置") +
      '<p class="desc" id="needs"></p>' +
      tip(
        "片段只引用已保存文件。将密码环境变量提供给 MCP 进程，或使用系统凭据库。客户端需安装支持 Studio 指标的版本。",
      ),
  );
  for (const name of ["client", "launcher", "metrics"])
    $(name).addEventListener("change", snippet);
  snippet();
}
function snippet() {
  const kind = $("client").value,
    launcher = $("launcher").value;
  let command = "readonly-db-mcp",
    args = [];
  if (launcher === "python") {
    command = state.python;
    args = ["-P", "-m", "mysql_mcp_server"];
  } else if (launcher === "npm") {
    command = state.windows ? "npx.cmd" : "npx";
    args = ["-y", "@yanzhang123/readonly-db-mcp"];
  }
  const env = { MYSQL_PROFILES_FILE: state.path };
  if ($("metrics").checked) env.MYSQL_MCP_STUDIO_METRICS = "1";
  clientText =
    kind === "Codex"
      ? "[mcp_servers.mysql_readonly]\ncommand = " +
        JSON.stringify(command) +
        "\nargs = " +
        JSON.stringify(args) +
        "\n\n[mcp_servers.mysql_readonly.env]\n" +
        Object.entries(env)
          .map(([k, v]) => k + " = " + JSON.stringify(v))
          .join("\n")
      : JSON.stringify(
          { mcpServers: { mysql_readonly: { command, args, env } } },
          null,
          2,
        );
  $("where").textContent =
    {
      Codex: "~/.codex/config.toml",
      "Claude Code": ".mcp.json",
      "Claude Desktop": "claude_desktop_config.json",
      Cursor: ".cursor/mcp.json",
    }[kind] + " · 合并到已有配置";
  $("snippet").textContent = clientText;
  const names = [
    ...new Set(
      Object.values(state.config.connections)
        .flatMap((p) => [p.password_env, p.audit_hmac_key_env])
        .filter(Boolean),
    ),
  ];
  $("needs").textContent = names.length
    ? "需要提供的环境变量名称　" + names.join("、")
    : "该片段不包含密码。";
}
async function refreshMetrics() {
  const selected = key,
    data = await api("monitor");
  if (!monitoring || selected !== key) return;
  const t = data.totals;
  const cards = [
    ["累计查询", t.queries],
    [
      "平均耗时",
      t.queries ? Math.round(t.duration_ms / t.queries) + " ms" : "—",
    ],
    ["失败 / 超时", t.failures + " / " + t.timeouts],
    ["执行 / 排队", t.active + " / " + t.queued],
    ["连接池", t.pools],
    ["已开 / 空闲", t.open + " / " + t.idle],
  ];
  $("runtime").innerHTML =
    (data.processes
      ? '<p class="desc">' +
        data.processes +
        ' 个 MCP 进程 · 当前进程启动以来的统计，每 3 秒刷新</p><div class="cards">' +
        cards
          .map(
            ([a, b]) => "<div><small>" + a + "</small><b>" + b + "</b></div>",
          )
          .join("") +
        "</div>"
      : tip(
          "未收到活跃的 MCP 指标。请在使用同一文件的 MCP 客户端中设置 MYSQL_MCP_STUDIO_METRICS=1 并重启客户端服务。",
        )) +
    '<h2 class="separate">审计记录</h2><p class="desc">' +
    e(data.audit) +
    "</p>" +
    (data.events.length
      ? "<table><thead><tr><th>时间</th><th>状态</th><th>耗时 ms</th><th>行数</th></tr></thead><tbody>" +
        data.events
          .map(
            (r) =>
              "<tr><td>" +
              e(new Date(r.timestamp).toLocaleString()) +
              "</td><td>" +
              e(r.status) +
              "</td><td>" +
              e(r.duration_ms) +
              "</td><td>" +
              e(r.row_count) +
              "</td></tr>",
          )
          .join("") +
        "</tbody></table>"
      : '<p class="empty muted">暂无该连接的审计事件</p>');
}
function requireSaved() {
  if (!current() || dirty())
    throw new Error("请先保存连接配置，再执行此操作。");
}
function probe() {
  requireSaved();
  const p = current();
  dialog(
    "只读连接测试",
    tip(
      key +
        " · " +
        (p.ssh?.enabled
          ? (p.ssh.remote_host || "localhost") + "（通过 SSH）"
          : p.host || "localhost") +
        " / " +
        (p.database || "默认库") +
        "。将使用本机凭据执行健康查询和授权检查。" +
        (p.credential_provider === "command"
          ? "此连接将运行已保存的外部凭据命令。"
          : ""),
    ) +
      (p.audit_required_context || [])
        .map(
          (k) => "<label>" + e(k) + '<input id="audit-' + e(k) + '"></label>',
        )
        .join("") +
      '<p id="testing" class="muted"></p>',
    "开始测试",
    "check",
  );
}
async function check() {
  const audit = {};
  for (const k of current().audit_required_context || []) {
    const value = $("audit-" + k).value.trim();
    if (!value) throw new Error("请填写审计信息 " + k);
    audit[k] = value;
  }
  const selected = key,
    snapshot = version;
  $("testing").textContent = "正在连接…";
  try {
    const result = await api("check", { audit });
    if (selected !== key || snapshot !== version) return;
    diagnostic = result;
    drawStatus();
    if (!$("testing")) return;
    const a = result.read_only_assessment;
    dialog(
      "连接成功",
      tip(
        a.assessment_complete
          ? a.account_select_only
            ? "账号仅有查询权限。"
            : "发现非只读或无法解析的授权。"
          : "授权记录未取全，权限未知，评估不完整。",
        !a.account_select_only,
      ) +
        "<p>MySQL " +
        e(result.server.version) +
        " · " +
        e(result.duration_ms) +
        " ms</p><p>已取得 " +
        e(result.grant_count) +
        " 条授权记录，服务端全局只读 " +
        (a.server_global_read_only ? "开启" : "关闭") +
        "</p>",
    );
  } catch (err) {
    if (selected === key && snapshot === version) {
      diagnostic = { ok: false };
      drawStatus();
    }
    if ($("testing")) $("testing").textContent = "";
    throw err;
  }
}

async function act(action, b) {
  if (action === "close") return $("dlg").close();
  if (!state) return adopt(await api("state"));
  if (
    state.recovery &&
    !["files", "inspect", "restore", "reload"].includes(action)
  )
    throw new Error("请先修复配置文件或恢复备份。");
  switch (action) {
    case "new":
    case "copy":
      return create(action === "copy");
    case "make":
    case "makecopy":
      return make(action === "makecopy");
    case "delete":
      return dialog(
        "删除连接",
        tip(
          "将从草稿移除 " +
            key +
            "。不会删除数据库或系统凭据。请同时调整引用此连接的路由和默认值。",
          true,
        ),
        "从草稿移除",
        "remove",
      );
    case "remove":
      delete draft.connections[key];
      if (key === draft.default) draft.default = "";
      $("dlg").close();
      selectConnection(Object.keys(draft.connections)[0]);
      validateLater();
      break;
    case "undo":
    case "reload":
      if (dirty())
        return dialog(
          "放弃全部未保存修改？",
          "重新读取当前配置文件。",
          "放弃并重读",
          "read",
        );
      adopt(await api("state"));
      break;
    case "read":
      $("dlg").close();
      adopt(await api("state"));
      break;
    case "review":
      return review();
    case "save":
    case "restore": {
      const params = action === "restore" ? restore : { config: draft };
      const result = await api(action, params);
      $("dlg").close();
      adopt(result);
      toast(action === "save" ? "已写入本机配置文件" : "已恢复备份");
      break;
    }
    case "files":
      return files();
    case "import": {
      const file = $("file").files[0];
      if (!file || file.size > 1048576)
        throw new Error("请选择不超过 1 MiB 的 TOML 文件。");
      const text = await file.text();
      if (/^\s*(?:password|credential_command)\s*=/im.test(text))
        throw new Error("请先从导入文件移除明文密码及外部命令。");
      const response = await api("import", { text });
      draft = response.config;
      $("dlg").close();
      selectConnection(draft.default);
      validateLater();
      toast("已加载到草稿，尚未写入");
      break;
    }
    case "inspect": {
      const backup = $("backup").value;
      const snap = await api("backup", { backup });
      restore = { backup, backupRevision: snap.backupRevision };
      dialog(
        "确认恢复备份",
        tip(
          "将替换完整文件（含隐藏的凭据和命令配置），并放弃未保存修改。当前文件将另行备份。以下仅展示可见配置的差异。",
          true,
        ) + diffHTML(state.config, snap.config),
        "备份当前文件并恢复",
        "restore",
      );
      break;
    }
    case "routes":
      return routes();
    case "routeEdit":
    case "routeDelete": {
      const r = routeList()[b.closest("tr").sectionRowIndex];
      if (action === "routeDelete") {
        routeRemove(r);
        routes();
        validateLater();
        break;
      }
      activeRoute = r;
      $("logical").value = r.group;
      $("alias").value = r.alias;
      $("physical").value = r.connection;
      $("physical_db").value = r.database;
      $("request").value = r.group;
      $("request_db").value = r.alias;
      $("dlg").querySelector('[data-act="routeAdd"]').textContent = "更新路由";
      break;
    }
    case "routeAdd":
      return routeAdd();
    case "resolve": {
      $("resolved").textContent = "";
      const r = await api("resolve", {
        config: draft,
        connection: $("request").value.trim(),
        database: $("request_db").value.trim(),
      });
      $("resolved").textContent =
        (r.routed ? "命中路由" : "直接连接") +
        " → " +
        r.connection +
        " / " +
        (r.database || "未指定") +
        " · " +
        r.host +
        ":" +
        r.port +
        (r.ssh ? "（SSH）" : "");
      break;
    }
    case "clients":
      return clients();
    case "clipboard":
      await navigator.clipboard.writeText(clientText);
      b.textContent = "已复制";
      break;
    case "monitor":
      requireSaved();
      dialog("运行监控 · " + key, '<div id="runtime">正在读取指标…</div>');
      monitoring = true;
      monitorTimer = setInterval(() => refreshMetrics().catch(report), 3000);
      return refreshMetrics();
    case "test":
      return probe();
    case "check":
      return check();
    case "creds":
      requireSaved();
      if (current().credential_provider === "command")
        return dialog(
          "执行已保存的凭据命令？",
          "只检查命令是否能获取凭据。",
          "继续",
          "command",
        );
      return act("command", b);
    case "command": {
      const r = await api("credentials");
      dialog(
        "凭据状态",
        tip(
          r.ready
            ? "凭据可用，未发起数据库连接。"
            : "无法获取凭据，请核对工作台进程的环境变量或系统凭据库。",
          !r.ready,
        ),
      );
      break;
    }
    case "tunnel": {
      requireSaved();
      const r = await api("ssh");
      dialog(
        "SSH 转发已启动",
        tip(
          "本地端口 " +
            r.port +
            " 可用。测试隧道已关闭，请通过连接测试核实数据库访问。",
        ),
      );
      break;
    }
    case "keyring":
      requireSaved();
      return dialog(
        "管理系统凭据",
        tip(
          "当前引用 " +
            current().credential_ref +
            "。保存会覆盖该引用的原密码，所有共用连接均受影响。密码仅发送到本机系统凭据库。",
          true,
        ) +
          group(
            '<label>新密码<input type="password" id="pass" autocomplete="new-password"></label><label>再次输入<input type="password" id="repeat" autocomplete="new-password"></label>',
          ) +
          button("erase", "删除已存凭据", "bad"),
        "更新密码",
        "set",
      );
    case "erase":
      return dialog(
        "确认删除系统凭据",
        tip("凭据无法通过配置备份恢复。请输入连接名 " + key + " 确认。", true) +
          '<label>连接名称<input id="confirm"></label>',
        "删除凭据",
        "eraseConfirmed",
      );
    case "eraseConfirmed":
    case "set": {
      const deleting = action === "eraseConfirmed";
      if (
        !deleting &&
        (!$("pass").value || $("pass").value !== $("repeat").value)
      )
        throw new Error("请填写两次相同的非空密码。");
      await api(
        "credentials",
        deleting
          ? { operation: "delete", confirm: $("confirm").value }
          : { operation: "set", secret: $("pass").value },
      );
      diagnostic = null;
      drawStatus();
      $("dlg").close();
      toast(deleting ? "已删除系统凭据" : "已更新系统凭据");
      break;
    }
  }
}
document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.dataset.choose) {
    selectConnection(b.dataset.choose);
    return;
  }
  if (b.dataset.tab) {
    tab = Number(b.dataset.tab);
    render();
    return;
  }
  if (!b.dataset.act) return;
  $("err").textContent = "";
  b.disabled = true;
  try {
    await act(b.dataset.act, b);
  } catch (err) {
    report(err);
  } finally {
    b.disabled = false;
    if (state) {
      $("review").disabled = !dirty();
      $("test").disabled = !current() || dirty() || !!validation;
    }
  }
});
window.addEventListener("beforeunload", (ev) => {
  if (state && dirty()) {
    ev.preventDefault();
    ev.returnValue = true;
  }
});
api("state")
  .then(adopt)
  .catch((err) => {
    $("name").textContent = "无法读取配置";
    $("warning").innerHTML = tip(err.message, true);
    $("form").innerHTML = button("reload", "重试");
  });
