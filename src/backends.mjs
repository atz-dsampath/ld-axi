// LaunchDarkly backends: the ldcli CLI, or the hosted MCP server over OAuth.
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class AxiError extends Error {
  constructor(message, hints = []) { super(message); this.hints = hints; }
}

const MCP_URL = "https://mcp.launchdarkly.com/mcp";
const AUTH_BASE = "https://app.launchdarkly.com/trust/oauth";
const DIR = process.env.LD_AXI_HOME || join(homedir(), ".config", "ld-axi");
const AUTH_FILE = join(DIR, "mcp-auth.json");
const CONFIG_FILE = join(DIR, "config.json");

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } };
function writeJson(f, data) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(f, JSON.stringify(data, null, 2));
  chmodSync(f, 0o600);
}

export const config = {
  read: () => readJson(CONFIG_FILE) || {},
  write: (patch) => writeJson(CONFIG_FILE, { ...config.read(), ...patch }),
};

// ---------- ldcli ----------

function ldcli(args) {
  const r = spawnSync("ldcli", [...args, "--output", "json", "--analytics-opt-out"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === "ENOENT") throw new AxiError("LaunchDarkly CLI is not installed");
  const raw = `${r.stdout || ""}${r.stderr || ""}`.trim();
  let data;
  try { data = JSON.parse(r.stdout); } catch { data = undefined; }
  if (r.status !== 0 || (data && data.code && data.message && !data.key && !data.items)) throw translate(data?.message, raw);
  return data;
}

function translate(message, raw = message || "") {
  const msg = (message || raw.split("\n")[0] || "LaunchDarkly request failed").replace(/(not found[^.]*\.).*/is, "$1");
  if (/access-token|unauthorized|401|invalid.*token/i.test(raw)) return new AxiError("not logged in to LaunchDarkly", ["Run `ld-axi login`"]);
  if (/not found|unknown environment|404/i.test(raw)) return new AxiError(`not found: ${msg}`, ["Run `ld-axi projects`, `ld-axi envs` or `ld-axi flags --query <text>` to find the right key"]);
  if (/403|forbidden|denied/i.test(raw)) return new AxiError(`forbidden: ${msg}`, ["Your LaunchDarkly role lacks permission for this action"]);
  if (/409|conflict|already exists/i.test(raw)) return new AxiError(`conflict: ${msg}`);
  return new AxiError(msg.replace(/ldcli|get-flags|search-stale-flags/g, "ld-axi"));
}

function cliToken() {
  try { return Boolean(ldcli(["config", "--list"])?.["access-token"]); } catch { return false; }
}

const cli = {
  name: "cli",
  defaults() {
    try { const c = ldcli(["config", "--list"]) || {}; return { project: c.project, env: c.environment }; } catch { return {}; }
  },
  async projects({ limit }) {
    const r = ldcli(["projects", "list", "--limit", String(limit)]);
    return { items: (r?.items || []).map((p) => ({ key: p.key, name: p.name })), total: r?.totalCount };
  },
  async envs({ project }) {
    const r = ldcli(["environments", "list", "--project", project, "--limit", "100"]);
    return (r?.items || []).map((e) => ({ key: e.key, name: e.name, critical: Boolean(e.critical) }));
  },
  async flags({ project, env, limit, offset, tag, query }) {
    const call = ["flags", "list", "--project", project, "--limit", String(limit), "--sort", "-creationDate"];
    if (env) call.push("--env", env);
    if (offset) call.push("--offset", String(offset));
    if (tag) call.push("--tag", tag);
    call.push("--filter", ["state:live", query && `query:${query}`].filter(Boolean).join(","));
    const r = ldcli(call);
    return { items: r?.items || [], total: r?.totalCount };
  },
  async flag({ project, key, env }) {
    const call = ["flags", "get", "--project", project, "--flag", key];
    if (env) call.push("--env", env);
    return ldcli(call);
  },
  async toggle({ project, key, env, on, dryRun }) {
    const call = ["flags", on ? "toggle-on" : "toggle-off", "--project", project, "--flag", key, "--environment", env];
    if (dryRun) call.push("--dry-run");
    const r = ldcli(call);
    return r?.environments?.[env]?.on ?? on;
  },
  async create({ project, body }) {
    return ldcli(["flags", "create", "--project", project, "--data", JSON.stringify(body)]);
  },
  async segments({ project, env, limit }) {
    const r = ldcli(["segments", "list", "--project", project, "--environment", env, "--limit", String(limit)]);
    return { items: r?.items || [], total: r?.totalCount };
  },
};

// ---------- hosted MCP ----------

async function post(url, body, headers = {}) {
  let res;
  try {
    res = await fetch(url, { method: "POST", headers, body });
  } catch (e) {
    throw new AxiError(`cannot reach LaunchDarkly: ${e.cause?.code || e.message}`);
  }
  return res;
}

async function tokenRequest(params) {
  const res = await post(`${AUTH_BASE}/token`, new URLSearchParams(params), { "content-type": "application/x-www-form-urlencoded" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) return undefined;
  return { accessToken: data.access_token, refreshToken: data.refresh_token || params.refresh_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
}

async function accessToken() {
  const auth = readJson(AUTH_FILE);
  if (!auth?.tokens) throw new AxiError("not logged in to LaunchDarkly", ["Run `ld-axi login`"]);
  if (auth.tokens.expiresAt - 60_000 > Date.now()) return auth.tokens.accessToken;
  const tokens = auth.tokens.refreshToken && await tokenRequest({ grant_type: "refresh_token", refresh_token: auth.tokens.refreshToken, client_id: auth.clientId, resource: MCP_URL });
  if (!tokens) throw new AxiError("LaunchDarkly session expired", ["Run `ld-axi login`"]);
  writeJson(AUTH_FILE, { ...auth, tokens });
  return tokens.accessToken;
}

async function tool(name, args) {
  const token = await accessToken();
  const res = await post(MCP_URL, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), {
    authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
  });
  if (res.status === 401) throw new AxiError("LaunchDarkly session expired", ["Run `ld-axi login`"]);
  const text = await res.text();
  if (!res.ok) throw translate(`${res.status} ${text.slice(0, 200)}`);
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5);
  const msg = JSON.parse(line || "{}");
  if (msg.error) throw translate(msg.error.message);
  const r = msg.result || {};
  if (r.isError) throw translate(r.content?.map((c) => c.text).join(" "));
  if (r.structuredContent && Object.keys(r.structuredContent).length) return r.structuredContent;
  try { return JSON.parse(r.content?.[0]?.text); } catch { return {}; }
}

const mcp = {
  name: "mcp",
  defaults: () => ({}),
  async projects({ limit }) {
    const r = await tool("get-projects", { limit: Number(limit) });
    return { items: (r.projects || []).map((p) => ({ key: p.key, name: p.name })), total: r.totalCount };
  },
  async envs({ project }) {
    // The MCP has no environment list, so read the env keys off the newest flag.
    const first = (await tool("get-flags", { projectKey: project, limit: 1 })).items?.[0];
    if (!first) return [];
    const f = await tool("get-flags", { projectKey: project, flagKey: first.key });
    return Object.keys(f.environments || {}).map((key) => ({ key, name: key, critical: "" }));
  },
  async flags({ project, env, limit, offset, tag, query }) {
    const args = { projectKey: project, limit: Number(limit), sort: "-creationDate", state: "live" };
    if (env) args.env = env;
    if (offset) args.offset = Number(offset);
    if (tag) args.tags = [tag];
    if (query) args.query = query;
    const r = await tool("get-flags", args);
    return { items: env ? r.items || [] : (r.items || []).map((f) => ({ ...f, environments: undefined })), total: r.totalCount };
  },
  async flag({ project, key, env }) {
    const f = await tool("get-flags", { projectKey: project, flagKey: key });
    if (env && f.environments && !f.environments[env]) throw new AxiError(`not found: environment ${env}`, [`ld-axi envs --project ${project}`]);
    return f;
  },
  async toggle({ project, key, env, on, dryRun }) {
    const r = await tool("toggle-flag", { projectKey: project, flagKey: key, env, on, confirm: true, ...(dryRun ? { dryRun: true } : {}) });
    return r.on ?? on;
  },
  async create({ project, body }) {
    const r = await tool("create-flag", { projectKey: project, ...body });
    return r.flag || r;
  },
  async segments({ project, env, limit }) {
    const r = await tool("get-segments", { projectKey: project, environmentKey: env, limit: Number(limit) });
    return { items: r.segments || r.items || [], total: r.totalCount };
  },
};

// ---------- selection and login ----------

export function pick(prefer) {
  if (prefer === "cli") return cli;
  if (prefer === "mcp") return mcp;
  if (cliToken()) return cli;
  if (readJson(AUTH_FILE)?.tokens) return mcp;
  return undefined;
}

const b64url = (buf) => buf.toString("base64url");

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try { spawn(cmd, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref(); } catch { /* URL is printed too */ }
}

export async function mcpLogin({ timeoutMs = 300_000 } = {}) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  try {
    const reg = await post(`${AUTH_BASE}/register/dcr`, JSON.stringify({
      client_name: "ld-axi", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    }), { "content-type": "application/json" });
    const clientId = (await reg.json().catch(() => ({}))).client_id;
    if (!clientId) throw new AxiError("LaunchDarkly refused to register ld-axi for sign-in");
    const url = `${AUTH_BASE}/authorize?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirect, scope: "reader writer offline_access",
      code_challenge: challenge, code_challenge_method: "S256", state, resource: MCP_URL,
    })}`;
    process.stderr.write(`Approve ld-axi in your browser:\n${url}\n`);
    openBrowser(url);
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AxiError("sign-in timed out after 5 minutes", ["ld-axi login"])), timeoutMs);
      server.on("request", (req, res) => {
        const q = new URL(req.url, redirect).searchParams;
        if (!req.url.startsWith("/callback")) { res.writeHead(404).end(); return; }
        const ok = q.get("code") && q.get("state") === state;
        res.writeHead(200, { "content-type": "text/html" }).end(ok ? "ld-axi is signed in. You can close this tab." : "ld-axi sign-in failed. Check the terminal.");
        clearTimeout(timer);
        ok ? resolve(q.get("code")) : reject(new AxiError(`sign-in failed: ${q.get("error_description") || q.get("error") || "state mismatch"}`, ["ld-axi login"]));
      });
    });
    const tokens = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: MCP_URL });
    if (!tokens) throw new AxiError("LaunchDarkly did not issue a token", ["ld-axi login"]);
    writeJson(AUTH_FILE, { clientId, tokens });
  } finally {
    server.close();
  }
}

export function mcpLogout() {
  writeJson(AUTH_FILE, {});
}

export function cliLogin() {
  const r = spawnSync("ldcli", ["login"], { stdio: "inherit" });
  return r.status === 0 && cliToken();
}
