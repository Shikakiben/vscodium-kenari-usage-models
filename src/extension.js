const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const initSqlJs = require("sql.js");

const SECRET_KEY = "kenari.apiKey";
const DASHBOARD_URL = "https://kenari.id/usage";
const API_ORIGIN = "https://kenari.id";
const OPENCODE_CONSOLE_ORIGIN = "https://opencode.ai/console";

function detectLanguage() {
  const appLanguage = String(vscode.env?.language || "").trim().toLowerCase();
  if (appLanguage) return appLanguage;
  const systemLocale =
    process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    "en";
  return String(systemLocale).toLowerCase();
}

const IS_FRENCH = detectLanguage().startsWith("fr");
const FORMAT_LOCALE = IS_FRENCH ? "fr-FR" : "en-US";

function t(en, fr) {
  return IS_FRENCH ? fr : en;
}

function xdgBase(envName, fallbackParts) {
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ...fallbackParts);
}

function openCodeDataDir() {
  return path.join(xdgBase("XDG_DATA_HOME", [".local", "share"]), "opencode");
}

function openCodeConfigDirs() {
  const dirs = [];
  if (process.env.OPENCODE_CONFIG_DIR) dirs.push(process.env.OPENCODE_CONFIG_DIR);
  dirs.push(path.join(xdgBase("XDG_CONFIG_HOME", [".config"]), "opencode"));
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    dirs.push(path.join(appData, "opencode", "Config"));
    dirs.push(path.join(appData, "opencode"));
  } else if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Preferences", "opencode"));
  }
  return [...new Set(dirs)];
}

function openCodeDataDirCandidates() {
  const dirs = [openCodeDataDir()];
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    dirs.push(path.join(local, "opencode", "Data"), path.join(local, "opencode"));
  } else if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Application Support", "opencode"));
  }
  return [...new Set(dirs)];
}

function existingOpenCodeDb() {
  const candidates = [];
  if (process.env.OPENCODE_DB && process.env.OPENCODE_DB !== ":memory:") {
    candidates.push(path.resolve(process.env.OPENCODE_DB));
  }
  for (const dir of openCodeDataDirCandidates()) candidates.push(path.join(dir, "opencode.db"));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function existingOpenCodeConfig() {
  const dirs = openCodeConfigDirs();
  for (const dir of dirs) {
    for (const name of ["opencode.jsonc", "opencode.json"]) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return path.join(dirs[0], "opencode.json");
}

function providerKeyFile() {
  return path.join(path.dirname(existingOpenCodeConfig()), "kenari.key");
}

const WINDOW_LABELS = {
  five_hour: t("5 hours", "5 heures"),
  week: t("Week", "Semaine"),
  month: t("Month", "Mois"),
};
const WINDOW_ORDER = ["five_hour", "week", "month"];

let context;
let statusBar;
let output;
let panel = null;
let latest = null;
let cachedKey = null;
let keySource = null;
let sqlPromise = null;
let timer = null;
let refreshing = false;
let usdIdrRate = null;

function log(...args) {
  output?.appendLine(`[${new Date().toISOString()}] ${args.join(" ")}`);
}

function getRefreshInterval() {
  const value = vscode.workspace.getConfiguration("kenariUsage").get("refreshInterval", 60);
  return Math.max(30, Number(value) || 60) * 1000;
}

function getStatusBarMode() {
  return vscode.workspace.getConfiguration("kenariUsage").get("statusBarMode", "both");
}

function validUsdIdrRate(value) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function formatIdrWhole(value) {
  return new Intl.NumberFormat(FORMAT_LOCALE, {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(Number(value) || 0);
}

function formatIdrCompactWhole(value) {
  return new Intl.NumberFormat(FORMAT_LOCALE, {
    notation: "compact",
    maximumFractionDigits: 0,
  }).format(Number(value) || 0);
}

function formatIdrCompactMicro(micro) {
  return formatIdrCompactWhole((Number(micro) || 0) / 1_000_000);
}

function formatIdrMicro(micro) {
  return formatIdrWhole((Number(micro) || 0) / 1_000_000);
}

function formatUsdMicro(micro, rate) {
  const r = validUsdIdrRate(rate);
  if (!r) return "";
  return new Intl.NumberFormat(FORMAT_LOCALE, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format((Number(micro) || 0) / 1_000_000 / r);
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(FORMAT_LOCALE, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(date);
}

function formatDateShort(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(FORMAT_LOCALE, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatTime(value) {
  return new Intl.DateTimeFormat(FORMAT_LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function usageBar(percent) {
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const full = Math.floor(pct / 10);
  const rest = pct - full * 10;
  let partial = "";
  if (rest > 0) {
    if (rest >= 8.75) partial = "▉";
    else if (rest >= 7.5) partial = "▊";
    else if (rest >= 6.25) partial = "▋";
    else if (rest >= 5) partial = "▌";
    else if (rest >= 3.75) partial = "▍";
    else if (rest >= 2.5) partial = "▎";
    else partial = "▏";
  }
  const empty = Math.max(0, 10 - full - (partial ? 1 : 0));
  return "█".repeat(full) + partial + "░".repeat(empty);
}

function paygTotals(summary) {
  if (!summary || !Array.isArray(summary.data)) return null;
  const rows = summary.data.filter((row) => row.billing_kind === "payg");
  const cost = rows.reduce((sum, row) => sum + (Number(row.cost_micro_idr) || 0), 0);
  const requests = rows.reduce((sum, row) => sum + (Number(row.requests) || 0), 0);
  return { cost, requests };
}

function formatUsdDollars(value) {
  return new Intl.NumberFormat(FORMAT_LOCALE, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(Number(value) || 0);
}

function formatUsdFromIdr(idr, rate) {
  const r = validUsdIdrRate(rate);
  if (!r) return "";
  return formatUsdDollars((Number(idr) || 0) / r);
}

function withUsdMicro(idrText, micro, rate) {
  const usd = formatUsdMicro(micro, rate);
  return usd ? `${idrText} (≈ ${usd})` : idrText;
}

function withUsdWhole(idrText, idr, rate) {
  const usd = formatUsdFromIdr(idr, rate);
  return usd ? `${idrText} (≈ ${usd})` : idrText;
}

function openCodeBalanceUsd(status) {
  if (!status) return null;
  const micro = Number(status.availableMicroCents ?? status.balanceMicroCents);
  return Number.isFinite(micro) ? micro / 1e8 : null;
}

function getSql() {
  if (!sqlPromise) {
    sqlPromise = initSqlJs({
      locateFile: (file) => path.join(context.extensionPath, "dist", file),
    });
  }
  return sqlPromise;
}

async function readKeyFromOpenCode() {
  const dbPath = existingOpenCodeDb();
  if (!dbPath) return null;
  const SQL = await getSql();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  try {
    const stmt = db.prepare(
      "select value from credential where integration_id = 'kenari' and active = 1 limit 1",
    );
    try {
      if (!stmt.step()) return null;
      const raw = stmt.getAsObject().value;
      if (typeof raw !== "string") return null;
      const parsed = JSON.parse(raw);
      return typeof parsed?.key === "string" && parsed.key.startsWith("kn-") ? parsed.key : null;
    } finally {
      stmt.free();
    }
  } finally {
    db.close();
  }
}

function readKeyFromOpenCodeConfig() {
  try {
    const configPath = existingOpenCodeConfig();
    if (fs.existsSync(configPath)) {
      const parsed = parseJsonc(fs.readFileSync(configPath, "utf8"));
      const providers = parsed?.provider && typeof parsed.provider === "object" ? parsed.provider : {};
      for (const provider of Object.values(providers)) {
        const apiKey = provider?.options?.apiKey;
        if (typeof apiKey !== "string") continue;
        const trimmed = apiKey.trim();
        if (trimmed.startsWith("kn-")) return trimmed;
        const match = /^\{file:(.+)\}$/.exec(trimmed);
        if (match) {
          try {
            const content = fs.readFileSync(match[1], "utf8").trim();
            if (content.startsWith("kn-")) return content;
          } catch {
            /* fichier absent */
          }
        }
      }
    }
    const keyFile = providerKeyFile();
    if (fs.existsSync(keyFile)) {
      const content = fs.readFileSync(keyFile, "utf8").trim();
      if (content.startsWith("kn-")) return content;
    }
  } catch (error) {
    log(`${t("Unable to read OpenCode config key", "Lecture clé fichier OpenCode impossible")}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return null;
}

function syncProviderKeyFile(key) {
  try {
    if (!key || !key.startsWith("kn-")) return;
    if (vscode.workspace.getConfiguration("kenariUsage").get("syncProviderKeyFile", true) === false) return;
    const keyFile = providerKeyFile();
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    let current = null;
    try {
      current = fs.readFileSync(keyFile, "utf8");
    } catch {
      /* absent */
    }
    if (current === key) return;
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      /* Windows */
    }
  } catch (error) {
    log(`${t("Unable to write key file", "Écriture du fichier clé impossible")}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readOpenCodeCredential() {
  const dbPath = existingOpenCodeDb();
  if (!dbPath) return null;
  const SQL = await getSql();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  try {
    const stmt = db.prepare(
      "select value from credential where integration_id = 'opencode' and active = 1 limit 1",
    );
    try {
      if (!stmt.step()) return null;
      const raw = stmt.getAsObject().value;
      if (typeof raw !== "string") return null;
      const parsed = JSON.parse(raw);
      const token = typeof parsed?.access === "string" ? parsed.access : null;
      const orgID = typeof parsed?.metadata?.orgID === "string" ? parsed.metadata.orgID : null;
      if (!token || !orgID) return null;
      return { token, orgID, expires: Number(parsed?.expires) || null };
    } finally {
      stmt.free();
    }
  } finally {
    db.close();
  }
}

async function fetchOpenCodeConsole(pathname, cred) {
  const response = await fetch(`${OPENCODE_CONSOLE_ORIGIN}${pathname}`, {
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "x-org-id": cred.orgID,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OpenCode Console ${pathname} → ${response.status}`);
  return JSON.parse(text);
}

async function loadOpenCodeConsole() {
  try {
    const cred = await readOpenCodeCredential();
    if (!cred) return { status: null, budgets: null, error: t("No OpenCode account in opencode.db.", "Aucun compte OpenCode dans opencode.db.") };
    if (cred.expires && cred.expires < Date.now()) {
      return { status: null, budgets: null, error: t("OpenCode session expired (sign in again in OpenCode).", "Session OpenCode expirée (reconnecte-toi dans OpenCode).") };
    }
    const [status, budgets] = await Promise.all([
      fetchOpenCodeConsole("/api/billing/status", cred),
      fetchOpenCodeConsole("/api/policies/current-budgets", cred).catch(() => null),
    ]);
    return { status, budgets, error: null };
  } catch (error) {
    log(`${t("OpenCode Console unreadable", "OpenCode Console illisible")}: ${error instanceof Error ? error.message : String(error)}`);
    return { status: null, budgets: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function resolveKey(force = false) {
  if (!force && cachedKey) return cachedKey;
  cachedKey = null;
  keySource = null;

  const secret = await context.secrets.get(SECRET_KEY);
  if (secret) {
    cachedKey = secret;
    keySource = "secret";
    syncProviderKeyFile(cachedKey);
    return cachedKey;
  }

  try {
    const dbKey = await readKeyFromOpenCode();
    if (dbKey) {
      cachedKey = dbKey;
      keySource = "opencode";
      syncProviderKeyFile(cachedKey);
      return cachedKey;
    }
  } catch (error) {
    log(`${t("Unable to read opencode.db", "Lecture opencode.db impossible")}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const fileKey = readKeyFromOpenCodeConfig();
  if (fileKey) {
    cachedKey = fileKey;
    keySource = "file";
    return cachedKey;
  }

  const envKey = process.env.KENARI_API_KEY;
  if (envKey && envKey.startsWith("kn-")) {
    cachedKey = envKey;
    keySource = "env";
    syncProviderKeyFile(cachedKey);
    return cachedKey;
  }

  return null;
}

async function fetchJson(pathname, key) {
  const response = await fetch(`${API_ORIGIN}${pathname}`, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    let code = "";
    try {
      code = JSON.parse(text)?.code || "";
    } catch {
      // ignore
    }
    if (response.status === 401) {
      throw new Error(t("Invalid or expired Kenari key (401).", "Clé Kenari invalide ou expirée (401)."));
    }
    if (response.status === 403 && code === "restricted_key_not_allowed") {
      throw new Error(
        t(
          "This key is restricted. Use an unrestricted key to read balance and quota.",
          "Cette clé est restreinte. Utilise une clé non restreinte pour lire le solde et le quota.",
        ),
      );
    }
    if (response.status === 403 && code === "shared_key_not_allowed") {
      throw new Error(t("A shared key cannot read balance or quota.", "Une clé partagée ne peut pas lire le solde ni le quota."));
    }
    throw new Error(`${t("Kenari responded", "Kenari a répondu")} ${response.status}${code ? ` (${code})` : ""}.`);
  }
  return JSON.parse(text);
}

function maxUsedPercent(quota) {
  const windows = quota?.plan?.windows;
  if (!windows) return null;
  const values = Object.values(windows)
    .map((w) => Number(w?.used_frac))
    .filter((n) => Number.isFinite(n));
  if (!values.length) return null;
  return Math.min(100, Math.max(0, Math.max(...values) * 100));
}

function updateStatusBar() {
  if (!statusBar) return;
  if (!latest) {
    statusBar.text = `$(credit-card) Kenari: ${t("configure", "configurer")}`;
    statusBar.tooltip = t(
      'Click to open Kenari, or run "Kenari: Set API key".',
      "Clique pour ouvrir Kenari, ou lance “Kenari: Définir la clé API”.",
    );
    statusBar.command = "kenariUsage.show";
    statusBar.show();
    return;
  }

  const available = latest.balance?.available_micro_idr ?? 0;
  const rate = latest.usdIdrRate ?? usdIdrRate;
  const maxUsed = maxUsedPercent(latest.quota);
  const mode = getStatusBarMode();
  let text = "$(credit-card) Kenari";
  if (mode !== "quota") {
    if (Number(available) > 0) text += `: ${withUsdMicro(formatIdrMicro(available), available, rate)}`;
    else if (latest.quota?.plan?.name) text += `: ${latest.quota.plan.name}`;
    else text += `: ${withUsdMicro(formatIdrMicro(available), available, rate)}`;
  }
  if (mode !== "balance" && maxUsed !== null) text += ` · ${Math.round(maxUsed)}%`;
  statusBar.text = text;
  statusBar.command = "kenariUsage.show";

  const tooltip = new vscode.MarkdownString();
  tooltip.isTrusted = true;
  const plan = latest.quota?.plan ?? null;
  const windows = plan?.windows ?? {};
  tooltip.appendMarkdown(`**Kenari**${plan?.name ? ` · ${plan.name}` : ""}\n\n`);
  tooltip.appendMarkdown(`${t("Balance: ", "Solde : ")}**${withUsdMicro(formatIdrMicro(available), available, rate)}**\n\n`);
  const keys = [...WINDOW_ORDER.filter((k) => windows[k]), ...Object.keys(windows).filter((k) => !WINDOW_ORDER.includes(k))];
  if (keys.length) {
    tooltip.appendMarkdown(
      t(
        "| Window | Used | Remaining | Reset |\n| --- | ---: | ---: | --- |\n",
        "| Fenêtre | Utilisé | Restant | Reset |\n| --- | ---: | ---: | --- |\n",
      ),
    );
    for (const key of keys) {
      const w = windows[key];
      const pct = Math.round(Number(w.used_frac) * 100);
      tooltip.appendMarkdown(
        `| ${WINDOW_LABELS[key] || key} | \`${usageBar(pct)}\` ${pct}% | ${withUsdWhole(formatIdrCompactWhole(w.remaining_rp) + " IDR", w.remaining_rp, rate)} | ${formatDateShort(w.resets_at)} |\n`,
      );
    }
    tooltip.appendMarkdown("\n");
  }
  if (latest.quota?.coupon) {
    const c = latest.quota.coupon;
    tooltip.appendMarkdown(
      `${t("Coupon: ", "Coupon : ")}${c.name} · ${c.remaining_rp == null ? t("unlimited", "illimité") : withUsdWhole(`${formatIdrCompactWhole(c.remaining_rp)} IDR ${t("remaining", "restants")}`, c.remaining_rp, rate)}\n\n`,
    );
  }
  if (latest.usage?.total) {
    tooltip.appendMarkdown(
      `${t("Today: ", "Aujourd'hui : ")}${latest.usage.total.requests} ${t("requests", "requêtes")} · ${withUsdMicro(formatIdrMicro(latest.usage.total.cost_micro_idr), latest.usage.total.cost_micro_idr, rate)} · ${withUsdMicro(formatIdrMicro(latest.usage.total.catalog_micro_idr), latest.usage.total.catalog_micro_idr, rate)} ${t("catalog value", "catalogue")}\n\n`,
    );
  }
  const payg24 = paygTotals(latest.usage24h);
  const payg30 = paygTotals(latest.usage30d);
  if (payg24 || payg30) {
    tooltip.appendMarkdown(
      `${t("PAYG: 24 h ", "PAYG : 24 h ")}${payg24 ? withUsdMicro(formatIdrMicro(payg24.cost), payg24.cost, rate) : "?"}${t(" · 30 d ", " · 30 j ")}${payg30 ? withUsdMicro(formatIdrMicro(payg30.cost), payg30.cost, rate) : "?"}\n\n`,
    );
  }
  const alertPct = Number(latest.quota?.alert_pct) || 80;
  const over = keys.map((k) => [k, windows[k]]).find(([, w]) => Number(w.used_frac) * 100 >= alertPct);
  if (over) {
    tooltip.appendMarkdown(`⚠ ${WINDOW_LABELS[over[0]] || over[0]}${t(": alert threshold reached.", " : seuil d'alerte atteint.")}\n\n`);
  }
  const ocUsd = openCodeBalanceUsd(latest.opencode?.status);
  const ocBudgets = Array.isArray(latest.opencode?.budgets) ? latest.opencode.budgets : [];
  if (ocUsd !== null || ocBudgets.length) {
    tooltip.appendMarkdown("---\n\n");
    tooltip.appendMarkdown("**OpenCode Console**\n\n");
    if (ocUsd !== null) tooltip.appendMarkdown(`${t("Balance: ", "Solde : ")}**${formatUsdDollars(ocUsd)}**\n\n`);
    for (const b of ocBudgets) {
      const limit = Number(b.limitDollars) || 0;
      const spent = Number(b.spentDollars) || 0;
      const pct = limit > 0 ? Math.max(0, Math.min(100, (spent / limit) * 100)) : 0;
      const label = b.period === "month"
        ? t("Monthly budget", "Budget mensuel")
        : `${t("Budget", "Budget")} ${b.period || t("monthly", "mensuel")}`;
      tooltip.appendMarkdown(
        `${label}${t(": ", " : ")}\`${usageBar(pct)}\` ${Math.round(pct)} % · ${formatUsdDollars(spent)} / ${formatUsdDollars(limit)}\n\n`,
      );
      if (b.resetsAt) tooltip.appendMarkdown(`${t("Reset: ", "Reset : ")}${formatDateShort(b.resetsAt)}\n\n`);
    }
  }
  tooltip.appendMarkdown("---\n\n");
  tooltip.appendMarkdown(
    t(
      "[Refresh](command:kenariUsage.refresh) · [Open Kenari](command:kenariUsage.openDashboard) · [Set key](command:kenariUsage.setApiKey)\n\n",
      "[Rafraîchir](command:kenariUsage.refresh) · [Ouvrir Kenari](command:kenariUsage.openDashboard) · [Définir la clé](command:kenariUsage.setApiKey)\n\n",
    ),
  );
  tooltip.appendMarkdown(
    `_${t("Updated", "Actualisé")} ${t("at", "à")} ${formatTime(latest.fetchedAt)} · ${t("key", "clé")} ${latest.keySource === "opencode" ? "OpenCode" : latest.keySource === "secret" ? "VS Code" : latest.keySource === "file" ? t("from kenari.key file", "fichier kenari.key") : "env"}${rate ? ` · ${t("rate", "taux")} ${formatIdrWhole(rate)}/USD` : ""}_`,
  );
  statusBar.tooltip = tooltip;
  statusBar.show();
}

function updateStatusError(message) {
  if (!statusBar) return;
  statusBar.text = `$(warning) Kenari: ${t("error", "erreur")}`;
  statusBar.tooltip = message;
  statusBar.command = "kenariUsage.show";
  statusBar.show();
}

function post(message) {
  panel?.webview.postMessage(message);
}

async function refresh(forceKey = false) {
  if (refreshing) return;
  refreshing = true;
  post({ type: "loading" });
  try {
    const key = await resolveKey(forceKey);
    if (!key) {
      latest = null;
      updateStatusBar();
      post({
        type: "error",
        message:
          t(
            'No Kenari key found. Add a key in OpenCode/OpenChamber, or run "Kenari: Set API key".',
            "Aucune clé Kenari trouvée. Ajoute une clé dans OpenCode/OpenChamber, ou lance “Kenari: Définir la clé API”.",
          ),
      });
      return;
    }

    const results = await Promise.allSettled([
      fetchJson("/v1/account/quota", key),
      fetchJson("/v1/account/balance", key),
      fetchJson("/v1/usage?range=today", key),
      fetchJson("/v1/usage?range=24h", key),
      fetchJson("/v1/usage?range=30d", key),
      fetchJson("/api/public/pricing", key),
    ]);
    const opencode = await loadOpenCodeConsole();

    const quota = results[0].status === "fulfilled" ? results[0].value : null;
    const balance = results[1].status === "fulfilled" ? results[1].value : null;
    const usage = results[2].status === "fulfilled" ? results[2].value : null;
    const usage24h = results[3].status === "fulfilled" ? results[3].value : null;
    const usage30d = results[4].status === "fulfilled" ? results[4].value : null;
    const pricing = results[5].status === "fulfilled" ? results[5].value : null;
    const fetchedRate = validUsdIdrRate(pricing?.usd_idr_rate);
    if (fetchedRate) usdIdrRate = fetchedRate;

    if (!quota && !balance) {
      const errors = results
        .filter((r) => r.status === "rejected")
        .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
      throw new Error(errors[0] || t("Unable to read the Kenari account.", "Impossible de lire le compte Kenari."));
    }

    latest = {
      quota,
      balance,
      usage,
      usage24h,
      usage30d,
      opencode,
      usdIdrRate,
      fetchedAt: Date.now(),
      keySource,
      partial: !usage,
    };
    updateStatusBar();
    post({ type: "data", data: latest });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`${t("Error", "Erreur")}: ${message}`);
    updateStatusError(message);
    post({ type: "error", message });
  } finally {
    refreshing = false;
  }
}

function schedule() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    if (!panel && !statusBar) return;
    void refresh();
  }, getRefreshInterval());
}

async function setApiKey() {
  const value = await vscode.window.showInputBox({
    title: t("Kenari API key", "Clé API Kenari"),
    prompt: t(
      "Paste an unrestricted key (kn-...). It will be stored in VS Code SecretStorage.",
      "Colle une clé non restreinte (kn-...). Elle sera stockée dans le SecretStorage de VS Code.",
    ),
    password: true,
    ignoreFocusOut: true,
    validateInput: (input) =>
      input.trim().startsWith("kn-") ? null : t("The key must start with kn-.", "La clé doit commencer par kn-."),
  });
  if (!value) return;
  await context.secrets.store(SECRET_KEY, value.trim());
  cachedKey = null;
  await refresh(true);
  vscode.window.showInformationMessage(t("Kenari key saved.", "Clé Kenari enregistrée."));
}

async function clearApiKey() {
  await context.secrets.delete(SECRET_KEY);
  cachedKey = null;
  keySource = null;
  try {
    fs.unlinkSync(providerKeyFile());
  } catch {
    /* absent */
  }
  await refresh(true);
  vscode.window.showInformationMessage(t("Kenari key cleared. The OpenCode key will be used if present.", "Clé Kenari effacée. La clé OpenCode sera utilisée si présente."));
}

async function reloadKey() {
  cachedKey = null;
  keySource = null;
  await refresh(true);
  vscode.window.showInformationMessage(t("Kenari key reloaded.", "Clé Kenari rechargée."));
}


/* ------------------------------------------------------------------ */
/* Kenari catalog → plan / free / payant providers                     */
/* ------------------------------------------------------------------ */

function resolveOpencodeConfig() {
  return existingOpenCodeConfig();
}

const KENARI_PROVIDERS = {
  plan: {
    id: "kenari-plan",
    name: t("Kenari — Plan", "Kenari — Plan"),
    description: t("Covered by your plan", "Couvert par votre plan"),
  },
  free: {
    id: "kenari-free",
    name: t("Kenari — Free", "Kenari — Gratuit"),
    description: t("Free models", "Modèles gratuits"),
  },
  payant: {
    id: "kenari-payant",
    name: t("Kenari — Out of plan", "Kenari — Hors forfait"),
    description: t("Paid models not covered by your plan", "Payants non couverts"),
  },
};
const KENARI_PROVIDER_IDS = Object.values(KENARI_PROVIDERS).map((p) => p.id);

const isFreeModel = (model) =>
  Boolean(model) && (String(model.id || "").endsWith(":free") || model.pricing?.free === true);

const isChatModel = (model) => Array.isArray(model?.endpoints) && model.endpoints.includes("chat");

function classifyModels(models, scopeIds) {
  const scope = scopeIds instanceof Set ? scopeIds : new Set(scopeIds || []);
  const groups = { plan: [], free: [], payant: [] };
  for (const model of models || []) {
    if (!isChatModel(model) || !model.id) continue;
    if (scope.has(model.id)) groups.plan.push(model);
    else if (isFreeModel(model)) groups.free.push(model);
    else groups.payant.push(model);
  }
  for (const key of Object.keys(groups)) groups[key].sort((a, b) => a.id.localeCompare(b.id));
  return groups;
}

function num(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function microIdrToUsd(microIdr, rate) {
  const n = num(microIdr);
  const r = num(rate);
  if (n === null || !r || r <= 0) return undefined;
  return Math.round((n / 1_000_000 / r) * 1e6) / 1e6;
}

function toOpenCodeModel(model, rate) {
  const pricing = model.pricing || {};
  const inputModalities = model.modalities?.input || [];
  const entry = {
    name: model.name || model.id,
    tool_call: model.tool_call === true,
    reasoning: model.reasoning === true,
    attachment: inputModalities.some((m) => m === "image" || m === "pdf" || m === "file"),
    limit: {
      context: num(model.context_length) || 128_000,
      output: num(model.max_output_tokens) || 32_000,
    },
  };
  const cost = {};
  const input = microIdrToUsd(pricing.input, rate);
  const output = microIdrToUsd(pricing.output, rate);
  const cacheRead = microIdrToUsd(pricing.cache_read, rate);
  if (input !== undefined) cost.input = input;
  if (output !== undefined) cost.output = output;
  if (cacheRead !== undefined) cost.cache_read = cacheRead;
  if (cost.input !== undefined && cost.output !== undefined) entry.cost = cost;
  return entry;
}

function buildKenariProviders(groups, rate) {
  const out = {};
  for (const [key, meta] of Object.entries(KENARI_PROVIDERS)) {
    const models = {};
    for (const model of groups[key] || []) models[model.id] = toOpenCodeModel(model, rate);
    if (!Object.keys(models).length) continue;
    out[meta.id] = {
      npm: "@ai-sdk/openai-compatible",
      name: meta.name,
      options: { baseURL: "https://kenari.id/v1", apiKey: `{file:${providerKeyFile()}}` },
      models,
    };
  }
  return out;
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
}

function diffKenariProviders(wanted, current) {
  const result = {};
  const ids = new Set([
    ...Object.keys(wanted || {}),
    ...Object.keys(current || {}).filter((id) => KENARI_PROVIDER_IDS.includes(id)),
  ]);
  for (const providerId of ids) {
    const want = wanted?.[providerId];
    const have = current?.[providerId];
    const wantModels = new Set(Object.keys(want?.models || {}));
    const haveModels = new Set(Object.keys(have?.models || {}));
    const added = [...wantModels].filter((id) => !haveModels.has(id)).sort();
    const removed = [...haveModels].filter((id) => !wantModels.has(id)).sort();
    const changed = [...wantModels]
      .filter((id) => haveModels.has(id))
      .filter((id) => stableJson(want.models[id]) !== stableJson(have.models[id]))
      .sort();
    if (added.length || removed.length || changed.length || !have) {
      result[providerId] = { added, removed, changed, missing: !have };
    }
  }
  return result;
}

const kenariHasChanges = (diff) =>
  Object.values(diff || {}).some((d) => d.missing || d.added.length || d.removed.length || d.changed.length);

function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inString = false;
  let quote = "";
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inString = false;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseJsonc(text) {
  const stripped = stripJsonc(text).trim();
  return stripped ? JSON.parse(stripped) : {};
}

function findProviderRange(text) {
  let i = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let keyEnd = -1;
  const skipWs = (from) => {
    let j = from;
    while (j < text.length) {
      const c = text[j];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") j += 1;
      else if (c === "/" && text[j + 1] === "/") {
        while (j < text.length && text[j] !== "\n") j += 1;
      } else if (c === "/" && text[j + 1] === "*") {
        j += 2;
        while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j += 1;
        j += 2;
      } else break;
    }
    return j;
  };
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let key = "";
      let esc = false;
      while (j < text.length) {
        const c = text[j];
        if (esc) { key += c; esc = false; j += 1; continue; }
        if (c === "\\") { esc = true; j += 1; continue; }
        if (c === '"') break;
        key += c;
        j += 1;
      }
      const after = skipWs(j + 1);
      if (depth === 1 && key === "provider" && text[after] === ":") {
        keyEnd = after + 1;
        break;
      }
      i = j + 1;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
    i += 1;
  }
  if (keyEnd < 0) return null;
  const start = skipWs(keyEnd);
  if (text[start] !== "{") return null;
  let d = 0;
  let j = start;
  let str = false;
  let esc2 = false;
  while (j < text.length) {
    const c = text[j];
    if (str) {
      if (esc2) esc2 = false;
      else if (c === "\\") esc2 = true;
      else if (c === '"') str = false;
      j += 1;
      continue;
    }
    if (c === '"') { str = true; j += 1; continue; }
    if (c === "{") d += 1;
    else if (c === "}") {
      d -= 1;
      if (d === 0) return { start, end: j + 1 };
    }
    j += 1;
  }
  return null;
}

async function kenariGet(pathname, key) {
  const headers = { Accept: "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(`https://kenari.id${pathname}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Kenari ${pathname} → ${response.status}`);
  return response.json();
}

async function loadKenariCatalog() {
  const key = await resolveKey();
  const [modelsRaw, plans, pricing] = await Promise.all([
    kenariGet("/v1/models", key),
    kenariGet("/api/plans", key),
    kenariGet("/api/public/pricing", key),
  ]);
  let quota = null;
  try {
    quota = key ? await kenariGet("/v1/account/quota", key) : null;
  } catch {
    quota = null;
  }

  const models = Array.isArray(modelsRaw?.data) ? modelsRaw.data : [];
  const pricingRate = validUsdIdrRate(pricing?.usd_idr_rate);
  if (pricingRate) usdIdrRate = pricingRate;
  const rate = pricingRate || usdIdrRate;
  const activePlanName = quota?.plan?.name || "";
  const plan =
    plans.find((p) => p.name === activePlanName) ||
    plans.find((p) => Number(p.budget_month_micro_idr) > 0) ||
    plans[0];

  const groups = classifyModels(models, plan?.scope_models || []);
  const providers = buildKenariProviders(groups, rate);
  const configPath = resolveOpencodeConfig();

  let current = {};
  try {
    current = parseJsonc(await fs.promises.readFile(configPath, "utf8"))?.provider || {};
  } catch {
    current = {};
  }

  return {
    models,
    groups,
    providers,
    rate,
    planName: plan?.name || "",
    counts: { plan: groups.plan.length, free: groups.free.length, payant: groups.payant.length },
    diff: diffKenariProviders(providers, current),
    configPath,
  };
}

async function applyKenariProviders(catalog) {
  const configPath = catalog?.configPath || resolveOpencodeConfig();
  let text;
  let exists = true;
  try {
    text = await fs.promises.readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    text = "{}\n";
    exists = false;
  }
  const existing = parseJsonc(text)?.provider || {};
  const merged = { ...existing, ...catalog.providers };
  delete merged.kenari;

  const block = JSON.stringify(merged, null, 2)
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")
    .replace(/^ {2}/, "");

  const range = findProviderRange(text);
  let next;
  if (range) {
    next = `${text.slice(0, range.start)}${block}${text.slice(range.end)}`;
  } else {
    const close = text.lastIndexOf("}");
    if (close < 0) throw new Error(`${configPath} ${t("unreadable", "illisible")}`);
    const head = text.slice(0, close).replace(/\s*$/, "");
    const separator = head.trim().endsWith("{") ? "\n" : ",\n";
    next = `${head}${separator}  "provider": ${block.replace(/\n/g, "\n  ")}\n${text.slice(close)}`;
  }

  // Validate before writing.
  parseJsonc(next);

  let backup = null;
  if (exists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backup = `${configPath}.bak-${stamp}`;
    await fs.promises.writeFile(backup, text, "utf8");
  } else {
    await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
  }
  await fs.promises.writeFile(configPath, next, "utf8");

  return {
    diff: diffKenariProviders(catalog.providers, merged),
    backup,
    configPath,
  };
}

let kenariCatalog = null;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function webviewHtml(webview) {
  const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
  return `<!doctype html>
<html lang="${IS_FRENCH ? "fr" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 18px 20px 28px;
    font-family: var(--vscode-font-family);
    font-size: 13px;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  #app { max-width: 760px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0; font-weight: 650; }
  .muted { color: var(--vscode-descriptionForeground); }
  .header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  .card {
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.25));
    border-radius: 8px;
    padding: 14px 16px;
    margin: 0 0 12px;
    background: var(--vscode-sideBar-background, transparent);
  }
  .balance { font-size: 26px; font-weight: 700; line-height: 1.15; }
  .row { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
  .window { margin-top: 12px; }
  .bar { height: 8px; border-radius: 999px; background: var(--vscode-progressBar-background, rgba(127,127,127,.25)); overflow: hidden; margin: 6px 0 4px; }
  .fill { height: 100%; border-radius: 999px; background: var(--vscode-progressBar-background); }
  .fill.green { background: var(--vscode-testing-iconPassed, #2ea043); }
  .fill.orange { background: var(--vscode-editorWarning-foreground, #d29922); }
  .fill.red { background: var(--vscode-errorForeground, #f85149); }
  .banner { border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; background: color-mix(in srgb, var(--vscode-inputValidation-errorBackground, #5a1d1d) 70%, transparent); border: 1px solid var(--vscode-inputValidation-errorBorder, #f85149); }
  .banner.warn { background: color-mix(in srgb, var(--vscode-inputValidation-warningBackground, #5a451d) 70%, transparent); border-color: var(--vscode-inputValidation-warningBorder, #d29922); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
  button {
    font: inherit;
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 1px solid var(--vscode-button-border, transparent);
    border-radius: 4px;
    padding: 6px 12px;
    cursor: pointer;
  }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 620px) { .grid { grid-template-columns: 1fr; } }
  .spinner { width: 16px; height: 16px; border: 2px solid var(--vscode-progressBar-background); border-top-color: var(--vscode-foreground); border-radius: 50%; animation: spin 0.8s linear infinite; display: inline-block; vertical-align: -3px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  a { color: var(--vscode-textLink-foreground); }
  code { font-family: var(--vscode-editor-font-family); }
  .tabs { display: flex; gap: 4px; margin-bottom: 16px; }
  .tab {
    flex: 1;
    font: inherit;
    padding: 6px 10px;
    border-radius: 6px;
    cursor: pointer;
    color: var(--vscode-foreground);
    background: transparent;
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.3));
  }
  .tab.active {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border-color: var(--vscode-button-background);
  }
  .counts { display: flex; gap: 10px; flex-wrap: wrap; margin: 6px 0 12px; }
  .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--vscode-panel-border, rgba(127,127,127,.3)); }
  .model-row { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; padding: 2px 0; }
  .model-id { font-family: var(--vscode-editor-font-family); opacity: .85; }
  .provider-card { margin-bottom: 14px; }
  .provider-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none; }
  .provider-head:hover .provider-name { text-decoration: underline; }
  .provider-head-right { display: flex; align-items: center; gap: 8px; }
  .chevron { display: inline-block; width: 10px; opacity: .7; transition: transform .12s ease; }
  .provider-card.open .chevron { transform: rotate(90deg); }
  .provider-name { font-weight: 650; font-size: 13px; }
  .provider-body { margin-top: 8px; }
  .provider-body.hidden { display: none; }
</style>
</head>
<body>
<div id="app">
  <div class="header">
    <div>
      <h1 id="title">Kenari</h1>
      <div class="muted" id="subtitle">${t("Loading…", "Chargement…")}</div>
    </div>
    <div class="muted" id="updated"></div>
  </div>
  <div class="tabs">
    <button id="tabUsage" class="tab active">Usage</button>
    <button id="tabModels" class="tab">${t("Models", "Modèles")}</button>
  </div>
  <div id="content"></div>
  <div class="actions">
    <button id="refresh">${t("Refresh", "Rafraîchir")}</button>
    <button id="dashboard" class="secondary">${t("Open Kenari", "Ouvrir Kenari")}</button>
    <button id="setKey" class="secondary">${t("Set key", "Définir la clé")}</button>
  </div>
</div>
<script nonce="${nonce}">
const I18N_FR = ${IS_FRENCH ? "true" : "false"};
const LOCALE = '${FORMAT_LOCALE}';
function t(en, fr) { return I18N_FR ? fr : en; }
const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
const content = document.getElementById('content');
const title = document.getElementById('title');
const subtitle = document.getElementById('subtitle');
const updated = document.getElementById('updated');

const WINDOW_LABELS = { five_hour: t('5 hours', '5 heures'), week: t('Week', 'Semaine'), month: t('Month', 'Mois') };
const WINDOW_ORDER = ['five_hour', 'week', 'month'];

function rpWhole(value) {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(value) || 0);
}
function rpMicro(micro) {
  return rpWhole((Number(micro) || 0) / 1e6);
}
function validRate(rate) {
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function usdMicro(micro, rate) {
  const r = validRate(rate);
  if (!r) return '';
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(((Number(micro) || 0) / 1e6) / r);
}
function usdFromIdr(idr, rate) {
  const r = validRate(rate);
  if (!r) return '';
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format((Number(idr) || 0) / r);
}
function withUsdMicro(text, micro, rate) {
  const usd = usdMicro(micro, rate);
  return usd ? text + ' (≈ ' + usd + ')' : text;
}
function withUsdWhole(text, idr, rate) {
  const usd = usdFromIdr(idr, rate);
  return usd ? text + ' (≈ ' + usd + ')' : text;
}
function paygTotals(summary) {
  if (!summary || !Array.isArray(summary.data)) return null;
  const rows = summary.data.filter((row) => row.billing_kind === 'payg');
  const cost = rows.reduce((sum, row) => sum + (Number(row.cost_micro_idr) || 0), 0);
  const requests = rows.reduce((sum, row) => sum + (Number(row.requests) || 0), 0);
  return { cost, requests };
}
function date(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat(LOCALE, { dateStyle: 'short', timeStyle: 'short' }).format(d);
}
function usdDollars(value) {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(Number(value) || 0);
}
function openCodeBalanceUsd(status) {
  if (!status) return null;
  const micro = Number(status.availableMicroCents ?? status.balanceMicroCents);
  return Number.isFinite(micro) ? micro / 1e8 : null;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function row(left, right) {
  const r = el('div', 'row');
  r.appendChild(el('div', '', left));
  r.appendChild(el('div', 'muted', right));
  return r;
}
function clear() { content.replaceChildren(); }
function banner(message, warn) {
  const b = el('div', warn ? 'banner warn' : 'banner', message);
  content.appendChild(b);
}
function card() {
  const c = el('div', 'card');
  content.appendChild(c);
  return c;
}
function renderLoading() {
  clear();
  const c = card();
  const s = el('div');
  s.appendChild(el('span', 'spinner'));
  s.appendChild(document.createTextNode(t('  Reading the Kenari account…', '  Lecture du compte Kenari…')));
  c.appendChild(s);
}
function renderError(message) {
  clear();
  banner(message, false);
  subtitle.textContent = t('Error', 'Erreur');
  updated.textContent = '';
}
function renderData(data) {
  clear();
  const quota = data.quota || {};
  const balance = data.balance || {};
  const usage = data.usage || {};
  const plan = quota.plan || null;
  const windows = plan?.windows || {};
  const alertPct = Number(quota.alert_pct) || 80;

  title.textContent = plan ? 'Kenari — ' + plan.name : 'Kenari — PAYG';
  subtitle.textContent = data.keySource === 'opencode' ? t('Key read from OpenCode', 'Clé lue depuis OpenCode') : data.keySource === 'secret' ? t('VS Code key', 'Clé VS Code') : data.keySource === 'file' ? t('Key read from kenari.key', 'Clé lue depuis kenari.key') : t('Environment variable key', 'Clé variable d’environnement');
  updated.textContent = t('Updated ', 'Actualisé ') + new Date(data.fetchedAt).toLocaleTimeString(LOCALE);

  const rate = data.usdIdrRate;
  const balanceCard = card();
  balanceCard.appendChild(el('div', 'muted', t('Available balance', 'Solde disponible')));
  balanceCard.appendChild(el('div', 'balance', withUsdMicro(rpMicro(balance.available_micro_idr), balance.available_micro_idr, rate)));
  balanceCard.appendChild(el('div', 'muted', t('reserved ', 'réservé ') + withUsdMicro(rpMicro(balance.reserved_micro_idr), balance.reserved_micro_idr, rate) + (rate ? ' · ' + t('rate ', 'taux ') + rpWhole(rate) + '/USD' : '')));

  if (plan) {
    const qc = card();
    qc.appendChild(el('div', 'muted', t('Plan quota', 'Quota du plan')));
    const keys = [...WINDOW_ORDER.filter(k => windows[k]), ...Object.keys(windows).filter(k => !WINDOW_ORDER.includes(k))];
    for (const key of keys) {
      const w = windows[key];
      const pct = Math.max(0, Math.min(100, Number(w.used_frac) * 100));
      const tone = pct >= alertPct ? 'red' : pct >= 50 ? 'orange' : 'green';
      const block = el('div', 'window');
      block.appendChild(row(WINDOW_LABELS[key] || key, withUsdWhole(rpWhole(w.remaining_rp), w.remaining_rp, rate) + t(' remaining / ', ' restants / ') + withUsdWhole(rpWhole(w.budget_rp), w.budget_rp, rate)));
      const bar = el('div', 'bar');
      const fill = el('div', 'fill ' + tone);
      fill.style.width = pct.toFixed(1) + '%';
      bar.appendChild(fill);
      block.appendChild(bar);
      block.appendChild(el('div', 'muted', Math.round(pct) + t('% used · reset ', '% utilisé · reset ') + date(w.resets_at)));
      qc.appendChild(block);
    }
  }

  if (quota.coupon) {
    const c = card();
    c.appendChild(el('div', 'muted', t('Coupon', 'Coupon')));
    c.appendChild(el('div', '', quota.coupon.name));
    c.appendChild(el('div', 'muted', (quota.coupon.remaining_rp == null ? t('unlimited', 'illimité') : withUsdWhole(rpWhole(quota.coupon.remaining_rp) + t(' remaining', ' restants'), quota.coupon.remaining_rp, rate)) + t(' · expires ', ' · expire ') + date(quota.coupon.expires_at)));
  }

  const uc = card();
  uc.appendChild(el('div', 'muted', t('Today', 'Aujourd’hui')));
  if (usage.total) {
    uc.appendChild(row(usage.total.requests + t(' requests', ' requêtes'), withUsdMicro(rpMicro(usage.total.cost_micro_idr), usage.total.cost_micro_idr, rate) + t(' debited', ' débités')));
    uc.appendChild(el('div', 'muted', withUsdMicro(rpMicro(usage.total.catalog_micro_idr), usage.total.catalog_micro_idr, rate) + t(' catalog value', ' de valeur catalogue')));
  } else {
    uc.appendChild(el('div', 'muted', t('No usage data today.', 'Pas de données d’usage aujourd’hui.')));
  }

  const payg24 = paygTotals(data.usage24h);
  const payg30 = paygTotals(data.usage30d);
  if (payg24 || payg30) {
    const pc = card();
    pc.appendChild(el('div', 'muted', t('PAYG spend (debited from balance)', 'Dépenses PAYG (débitées du solde)')));
    if (payg24) pc.appendChild(row(t('Last 24 hours', '24 dernières heures'), withUsdMicro(rpMicro(payg24.cost), payg24.cost, rate) + ' · ' + payg24.requests + t(' requests', ' requêtes')));
    if (payg30) pc.appendChild(row(t('Last 30 days', '30 derniers jours'), withUsdMicro(rpMicro(payg30.cost), payg30.cost, rate) + ' · ' + payg30.requests + t(' requests', ' requêtes')));
    pc.appendChild(el('div', 'muted', t('Plan quota and free models excluded.', 'Quota du plan et modèles gratuits exclus.')));
  }

  const oc = data.opencode || {};
  const ocStatus = oc.status || null;
  const ocBudgets = Array.isArray(oc.budgets) ? oc.budgets : [];
  const ocUsd = openCodeBalanceUsd(ocStatus);
  if (ocUsd !== null || ocBudgets.length) {
    const cc = card();
    cc.appendChild(el('div', 'muted', 'OpenCode Console'));
    if (ocUsd !== null) {
      cc.appendChild(row(t('Available balance', 'Solde disponible'), usdDollars(ocUsd)));
    }
    for (const b of ocBudgets) {
      const limit = Number(b.limitDollars) || 0;
      const spent = Number(b.spentDollars) || 0;
      const pct = limit > 0 ? Math.max(0, Math.min(100, (spent / limit) * 100)) : 0;
      const tone = pct >= alertPct ? 'red' : pct >= 50 ? 'orange' : 'green';
      const block = el('div', 'window');
      const label = b.period === 'month' ? t('Monthly cap', 'Plafond mensuel') : t('Cap ', 'Plafond ') + (b.period || t('monthly', 'mensuel'));
      block.appendChild(row(label, usdDollars(spent) + t(' spent / ', ' dépensés / ') + usdDollars(limit)));
      const bar = el('div', 'bar');
      const fill = el('div', 'fill ' + tone);
      fill.style.width = pct.toFixed(1) + '%';
      bar.appendChild(fill);
      block.appendChild(bar);
      block.appendChild(el('div', 'muted', Math.round(pct) + t('% used · reset ', '% utilisé · reset ') + date(b.resetsAt)));
      cc.appendChild(block);
    }
    if (oc.error) cc.appendChild(el('div', 'muted', oc.error));
  } else if (oc.error) {
    const cc = card();
    cc.appendChild(el('div', 'muted', 'OpenCode Console'));
    cc.appendChild(el('div', 'muted', oc.error));
  }

  const over = Object.entries(windows).find(([, w]) => Number(w.used_frac) * 100 >= alertPct);
  if (over) {
    const [key, w] = over;
    banner(t('Alert threshold reached on ', 'Seuil d’alerte atteint sur ') + (WINDOW_LABELS[key] || key) + t(': ', ' : ') + Math.round(Number(w.used_frac) * 100) + t('% used, ', ' % utilisé, ') + withUsdWhole(rpWhole(w.remaining_rp), w.remaining_rp, rate) + t(' remaining.', ' restants.'), true);
  }
  if (data.partial) {
    banner(t('Today’s usage could not be read, but balance and quota are up to date.', 'L’usage du jour n’a pas pu être lu, mais le solde et le quota sont à jour.'), true);
  }
}

let activeTab = 'usage';
const tabUsage = document.getElementById('tabUsage');
const tabModels = document.getElementById('tabModels');
const actionsBar = document.querySelector('.actions');

function setTab(next) {
  activeTab = next;
  tabUsage.classList.toggle('active', next === 'usage');
  tabModels.classList.toggle('active', next === 'models');
  actionsBar.style.display = next === 'usage' ? 'flex' : 'none';
  if (next === 'models') vscode.postMessage({ type: 'loadModels' });
  else vscode.postMessage({ type: 'refresh' });
}
tabUsage.addEventListener('click', () => setTab('usage'));
tabModels.addEventListener('click', () => setTab('models'));

function providerCard(title, description, list, rate, startOpen) {
  const c = el('div', 'card provider-card' + (startOpen ? ' open' : ''));
  const head = el('div', 'provider-head');
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', startOpen ? 'true' : 'false');
  head.title = t('Click to expand / collapse', 'Cliquer pour déplier / replier');
  const headLeft = el('div', 'provider-head-right');
  const chevron = el('span', 'chevron', '▸');
  headLeft.appendChild(chevron);
  headLeft.appendChild(el('span', 'provider-name', title));
  head.appendChild(headLeft);
  head.appendChild(el('div', 'muted', list.length + (list.length > 1 ? t(' models', ' modèles') : t(' model', ' modèle'))));
  c.appendChild(head);
  c.appendChild(el('div', 'muted', description));

  const body = el('div', 'provider-body' + (startOpen ? '' : ' hidden'));
  for (const model of list) {
    const r = el('div', 'model-row');
    r.appendChild(el('span', 'model-id', model.id));
    const hasPrice = model.pricing && model.pricing.output != null;
    const out = hasPrice && rate ? model.pricing.output / 1e6 / rate : null;
    r.appendChild(el('span', 'muted', !hasPrice ? t('free', 'gratuit') : out == null ? '—' : new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(out) + '/M'));
    body.appendChild(r);
  }
  if (!list.length) body.appendChild(el('div', 'muted', t('No models.', 'Aucun modèle.')));
  c.appendChild(body);

  const toggle = () => {
    const open = !c.classList.contains('open');
    c.classList.toggle('open', open);
    body.classList.toggle('hidden', !open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  return c;
}

function renderModels(catalog) {
  clear();
  title.textContent = t('Kenari models', 'Catalogue Kenari');
  subtitle.textContent = catalog.planName ? t('Detected plan: ', 'Plan détecté : ') + catalog.planName : t('No plan', 'Sans plan');
  updated.textContent = '';

  const counts = el('div', 'counts');
  counts.appendChild(el('span', 'pill', t('plan ', 'plan ') + catalog.counts.plan));
  counts.appendChild(el('span', 'pill', t('free ', 'gratuit ') + catalog.counts.free));
  counts.appendChild(el('span', 'pill', t('out of plan ', 'hors forfait ') + catalog.counts.payant));
  content.appendChild(counts);

  const dirty = catalog.diff && Object.keys(catalog.diff).length > 0;
  if (dirty) {
    const bits = [];
    for (const [id, d] of Object.entries(catalog.diff)) {
      const parts = [];
      if (d.missing) parts.push(t('to create', 'à créer'));
      if (d.added.length) parts.push('+' + d.added.length);
      if (d.removed.length) parts.push('−' + d.removed.length);
      if (d.changed.length) parts.push('~' + d.changed.length);
      bits.push(id + t(': ', ' : ') + parts.join(' '));
    }
    banner(t('Configuration out of date — ', 'Configuration à mettre à jour — ') + bits.join(' · '), true);
  } else {
    const ok = el('div', 'card');
    ok.appendChild(el('div', '', t('Configuration up to date', 'Configuration à jour')));
    ok.appendChild(el('div', 'muted', t('The three providers match the catalog.', 'Les trois providers correspondent au catalogue.')));
    content.appendChild(ok);
  }

  content.appendChild(providerCard(t('Kenari — Plan', 'Kenari — Plan'), t('Covered by your plan', 'Couvert par votre plan'), catalog.groups.plan, catalog.rate));
  content.appendChild(providerCard(t('Kenari — Free', 'Kenari — Gratuit'), t('Free models', 'Modèles gratuits'), catalog.groups.free, catalog.rate));
  content.appendChild(providerCard(t('Kenari — Out of plan', 'Kenari — Hors forfait'), t('Paid models not covered', 'Payants non couverts'), catalog.groups.payant, catalog.rate));

  const row = el('div', 'actions');
  const apply = el('button', '', t('Apply', 'Appliquer'));
  apply.disabled = !dirty;
  apply.addEventListener('click', () => vscode.postMessage({ type: 'applyProviders' }));
  const sync = el('button', 'secondary', t('Sync', 'Synchroniser'));
  sync.addEventListener('click', () => vscode.postMessage({ type: 'loadModels' }));
  row.appendChild(apply);
  row.appendChild(sync);
  content.appendChild(row);

  content.appendChild(el('div', 'muted', t('File: ', 'Fichier : ') + catalog.configPath));
}

window.addEventListener('message', (event) => {
  const message = event.data;
  if (message.type === 'loading') renderLoading();
  else if (message.type === 'data') renderData(message.data);
  else if (message.type === 'error') renderError(message.message);
  else if (message.type === 'models') renderModels(message.catalog);
  else if (message.type === 'modelsError') { clear(); banner(message.message, false); subtitle.textContent = t('Error', 'Erreur'); }
  else if (message.type === 'applied') { clear(); banner(message.message, false); subtitle.textContent = t('Applied', 'Appliqué'); }
});

document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
document.getElementById('dashboard').addEventListener('click', () => vscode.postMessage({ type: 'openDashboard' }));
document.getElementById('setKey').addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));

vscode.postMessage({ type: 'ready' });
renderLoading();
</script>
</body>
</html>`;
}

function showPanel() {
  if (panel) {
    panel.reveal();
    void refresh();
    return;
  }
  panel = vscode.window.createWebviewPanel(
    "kenariUsage",
    "Kenari Usage & Models",
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true },
  );
  panel.webview.html = webviewHtml(panel.webview);
  panel.onDidDispose(() => {
    panel = null;
  });
  panel.webview.onDidReceiveMessage(async (message) => {
    if (message?.type === "ready") {
      if (latest) post({ type: "data", data: latest });
      else if (!refreshing) void refresh();
      return;
    }
    if (message?.type === "refresh") await refresh();
    if (message?.type === "openDashboard") await vscode.env.openExternal(vscode.Uri.parse(DASHBOARD_URL));
    if (message?.type === "setKey") await setApiKey();
    if (message?.type === "loadModels") {
      try {
        kenariCatalog = await loadKenariCatalog();
        post({ type: "models", catalog: kenariCatalog });
      } catch (error) {
        post({ type: "modelsError", message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (message?.type === "applyProviders") {
      try {
        if (!kenariCatalog) kenariCatalog = await loadKenariCatalog();
        const result = await applyKenariProviders(kenariCatalog);
        kenariCatalog = { ...kenariCatalog, diff: result.diff, configPath: result.configPath };
        const saved = result.backup
          ? ` ${t("Backup: ", "Sauvegarde : ")}${result.backup}.`
          : ` ${t("File created.", "Fichier créé.")}`;
        post({
          type: "applied",
          message: `${t("Applied to", "Appliqué dans")} ${result.configPath}.${saved} ${t(
            "Restart OpenCode to see the new providers.",
            "Redémarre OpenCode pour voir les nouveaux providers.",
          )}`,
        });
      } catch (error) {
        post({ type: "modelsError", message: error instanceof Error ? error.message : String(error) });
      }
    }
  });
  void refresh();
}

function activate(ctx) {
  context = ctx;
  output = vscode.window.createOutputChannel("Kenari Usage");
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "kenariUsage.show";
  statusBar.text = "$(credit-card) Kenari: …";
  statusBar.show();

  ctx.subscriptions.push(
    vscode.commands.registerCommand("kenariUsage.show", () => {
      showPanel();
      void refresh();
    }),
    vscode.commands.registerCommand("kenariUsage.refresh", () => refresh()),
    vscode.commands.registerCommand("kenariUsage.openDashboard", () =>
      vscode.env.openExternal(vscode.Uri.parse(DASHBOARD_URL)),
    ),
    vscode.commands.registerCommand("kenariUsage.setApiKey", () => setApiKey()),
    vscode.commands.registerCommand("kenariUsage.models", () => {
      showPanel();
      post({ type: "loadModels" });
    }),
    vscode.commands.registerCommand("kenariUsage.clearApiKey", () => clearApiKey()),
    vscode.commands.registerCommand("kenariUsage.reloadKey", () => reloadKey()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("kenariUsage.refreshInterval")) schedule();
      if (event.affectsConfiguration("kenariUsage.statusBarMode")) updateStatusBar();
    }),
    { dispose: () => statusBar?.dispose() },
    { dispose: () => output?.dispose() },
    { dispose: () => { if (timer) clearInterval(timer); } },
  );

  void refresh().finally(() => schedule());
  log(t("Extension activated.", "Extension activée."));
}

function deactivate() {
  if (timer) clearInterval(timer);
  statusBar?.dispose();
  output?.dispose();
}

module.exports = { activate, deactivate };
