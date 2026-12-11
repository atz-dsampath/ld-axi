#!/usr/bin/env node
// ld-axi: LaunchDarkly over the shell for agents. Wraps ldcli, prints TOON on stdout.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { encode } from "@toon-format/toon";

const OK = 0, ERR = 1, USAGE = 2;
const GLOBAL = ["project", "env", "help"];

const COMMANDS = {
  home: { flags: [], usage: "ld-axi", about: "Auth state, default project and env, and its flags" },
  projects: { flags: ["limit"], usage: "ld-axi projects [--limit 50]", about: "List projects" },
  envs: { flags: [], usage: "ld-axi envs [--project <key>]", about: "List environments in a project" },
  flags: {
    flags: ["limit", "offset", "tag", "query", "fields"],
    usage: "ld-axi flags [--project <key>] [--env <key>] [--query <text>] [--tag <tag>] [--limit 100] [--offset 0] [--fields key,name,on,kind,tags,description]",
    about: "List flags with on/off state in the env",
  },
  flag: { flags: ["full"], usage: "ld-axi flag <key> [--project <key>] [--env <key>] [--full]", about: "View one flag" },
  on: { flags: ["dry-run"], usage: "ld-axi on <key> --env <key> [--project <key>] [--dry-run]", about: "Turn a flag on (no-op if already on)" },
  off: { flags: ["dry-run"], usage: "ld-axi off <key> --env <key> [--project <key>] [--dry-run]", about: "Turn a flag off (no-op if already off)" },
  create: {
    flags: ["key", "name", "description", "tags", "temporary"],
    usage: 'ld-axi create --key <key> --name "<name>" [--description "..."] [--tags a,b] [--temporary] [--project <key>]',
    about: "Create a boolean flag (no-op if the key exists)",
  },
  segments: { flags: ["limit"], usage: "ld-axi segments --env <key> [--project <key>] [--limit 100]", about: "List segments" },
  use: { flags: [], usage: "ld-axi use [--project <key>] [--env <key>]", about: "Set the default project and env" },
  login: { flags: [], usage: "ld-axi login", about: "Log in via the browser (one time)" },
};

const out = (obj) => (typeof obj === "string" ? obj : encode(obj));
const help = (lines) => (lines.length ? encode({ help: lines }) : "");
const done = (exit, ...parts) => ({ exit, text: parts.filter(Boolean).join("\n") });
const fail = (message, hints = [], exit = ERR) => done(exit, `error: ${message}`, help(hints));

function binPath() {
  try {
    const real = realpathSync(process.argv[1]);
    return real.startsWith(homedir()) ? `~${real.slice(homedir().length)}` : real;
  } catch {
    return "ld-axi";
  }
}

export function parse(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { args._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const next = argv[i + 1];
    if (inline !== undefined) args[k] = inline;
    else if (next !== undefined && !next.startsWith("--")) { args[k] = next; i++; }
    else args[k] = true;
  }
  return args;
}

function ldcli(args, { inherit = false } = {}) {
  const r = spawnSync("ldcli", [...args, "--output", "json", "--analytics-opt-out"], {
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error?.code === "ENOENT") throw new AxiError("LaunchDarkly CLI (ldcli) is not installed", ["brew tap launchdarkly/homebrew-tap && brew install ldcli"]);
  if (inherit) return { ok: r.status === 0 };
  const raw = `${r.stdout || ""}${r.stderr || ""}`.trim();
  let data;
  try { data = JSON.parse(r.stdout); } catch { data = undefined; }
  if (r.status !== 0 || (data && data.code && data.message && !data.key && !data.items)) throw translate(data, raw);
  return data;
}

class AxiError extends Error {
  constructor(message, hints = []) { super(message); this.hints = hints; }
}

function translate(data, raw) {
  const msg = data?.message || raw.split("\n")[0] || "LaunchDarkly request failed";
  if (/access-token|unauthorized|401|invalid.*token/i.test(raw)) return new AxiError("not logged in to LaunchDarkly", ["Run `ld-axi login`"]);
  if (/not found|404/i.test(raw)) return new AxiError(`not found: ${msg}`, ["Run `ld-axi projects` or `ld-axi flags --query <text>` to find the right key"]);
  if (/403|forbidden/i.test(raw)) return new AxiError(`forbidden: ${msg}`, ["Your token lacks permission for this action"]);
  if (/409|conflict|already exists/i.test(raw)) return new AxiError(`conflict: ${msg}`);
  return new AxiError(msg.replace(/ldcli/g, "ld-axi"));
}

function defaults() {
  try {
    const cfg = ldcli(["config", "--list"]) || {};
    return { project: cfg.project, env: cfg.environment, token: Boolean(cfg["access-token"]) };
  } catch { return {}; }
}

function scope(args, { needEnv = false } = {}) {
  const d = defaults();
  const project = args.project || d.project;
  const env = args.env || d.env;
  if (!project) throw new AxiError("no project given and no default set", ["ld-axi projects", "ld-axi use --project <key> --env <key>"]);
  if (needEnv && !env) throw new AxiError("no env given and no default set", [`ld-axi envs --project ${project}`, "ld-axi use --env <key>"]);
  return { project, env };
}

const total = (r, n) => r?.totalCount ?? r?._totalCount ?? n;
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}... (truncated, ${s.length} chars total)` : s || "");

function flagRow(f, env, fields) {
  const e = env && f.environments?.[env];
  const all = {
    key: f.key,
    name: f.name,
    on: e ? e.on : "",
    kind: f.kind,
    tags: (f.tags || []).join(" "),
    description: clip(f.description, 80),
    temporary: f.temporary,
    archived: f.archived,
    created: f.creationDate ? new Date(f.creationDate).toISOString().slice(0, 10) : "",
  };
  return Object.fromEntries(fields.map((k) => [k, all[k] ?? ""]));
}

const cmds = {
  home(_args) {
    const d = defaults();
    const head = { bin: binPath(), description: "LaunchDarkly feature flags for agents: list, view, toggle and create flags" };
    if (!d.token) return done(OK, out(head), "auth: not logged in", help(["Run `ld-axi login`"]));
    const ctx = { project: d.project || "(none)", env: d.env || "(none)" };
    if (!d.project) {
      const p = cmds.projects({ limit: 20 });
      return done(p.exit, out({ ...head, ...ctx }), p.text);
    }
    const f = cmds.flags({ project: d.project, env: d.env, limit: 15 });
    return done(f.exit, out({ ...head, ...ctx }), f.text);
  },

  projects(args) {
    const limit = String(args.limit || 50);
    const r = ldcli(["projects", "list", "--limit", limit]);
    const items = r?.items || [];
    if (!items.length) return done(OK, "projects: 0 projects found in this account");
    const rows = items.map((p) => ({ key: p.key, name: p.name }));
    return done(OK, `count: ${rows.length} of ${total(r, rows.length)} total`, out({ projects: rows }),
      help(["ld-axi envs --project <key>", "ld-axi use --project <key> --env <key>"]));
  },

  envs(args) {
    const { project } = scope(args);
    const r = ldcli(["environments", "list", "--project", project, "--limit", "100"]);
    const items = r?.items || [];
    if (!items.length) return done(OK, `envs: 0 environments in project ${project}`);
    const rows = items.map((e) => ({ key: e.key, name: e.name, critical: Boolean(e.critical) }));
    return done(OK, `project: ${project}`, out({ envs: rows }), help([`ld-axi flags --project ${project} --env <key>`]));
  },

  flags(args) {
    const { project, env } = scope(args);
    const limit = String(args.limit || 100);
    const call = ["flags", "list", "--project", project, "--limit", limit, "--sort", "-creationDate"];
    if (env) call.push("--env", env);
    if (args.offset) call.push("--offset", String(args.offset));
    if (args.tag) call.push("--tag", args.tag);
    const filters = ["state:live"];
    if (args.query) filters.push(`query:${args.query}`);
    call.push("--filter", filters.join(","));
    const r = ldcli(call);
    const items = r?.items || [];
    const where = `project ${project}${args.query ? ` matching "${args.query}"` : ""}${args.tag ? ` tagged ${args.tag}` : ""}`;
    if (!items.length) return done(OK, `flags: 0 flags found in ${where}`, help([`ld-axi create --key <key> --name "<name>" --project ${project}`]));
    const fields = args.fields ? String(args.fields).split(",") : env ? ["key", "name", "on"] : ["key", "name", "kind"];
    const rows = items.map((f) => flagRow(f, env, fields));
    const n = total(r, rows.length);
    const hints = [`ld-axi flag <key>${args.project ? ` --project ${project}` : ""}${env ? ` --env ${env}` : ""}`];
    if (env) hints.push(`ld-axi on <key> --env ${env}`);
    if (n > rows.length) hints.push(`ld-axi flags --offset ${Number(args.offset || 0) + rows.length} for more of the ${n}`);
    return done(OK, `project: ${project}${env ? `\nenv: ${env}` : ""}`, `count: ${rows.length} of ${n} total`, out({ flags: rows }), help(hints));
  },

  flag(args) {
    const key = args._[0];
    if (!key) return fail("flag key is required", [COMMANDS.flag.usage], USAGE);
    const { project, env } = scope(args);
    const call = ["flags", "get", "--project", project, "--flag", key];
    if (env) call.push("--env", env);
    const f = ldcli(call);
    const variations = (f.variations || []).map((v, i) => ({ i, value: JSON.stringify(v.value), name: v.name || "" }));
    const view = {
      flag: {
        key: f.key, name: f.name, kind: f.kind,
        description: args.full ? f.description || "" : clip(f.description, 800),
        tags: (f.tags || []).join(" "),
        temporary: f.temporary, archived: f.archived,
        maintainer: f._maintainer?.email || "",
        created: f.creationDate ? new Date(f.creationDate).toISOString().slice(0, 10) : "",
      },
      variations,
    };
    const envRows = Object.entries(f.environments || {}).map(([k, e]) => ({
      env: k, on: e.on,
      rules: e.rules?.length ?? (e._summary?.rules ?? ""),
      targets: e.targets?.reduce((s, t) => s + (t.values?.length || 0), 0) ?? "",
      fallthrough: e.fallthrough?.variation ?? (e.fallthrough?.rollout ? "rollout" : ""),
      offVariation: e.offVariation ?? "",
      modified: e.lastModified ? new Date(e.lastModified).toISOString().slice(0, 10) : "",
    }));
    if (envRows.length) view.environments = envRows;
    const truncated = !args.full && (f.description || "").length > 800;
    return done(OK, out(view), help(truncated ? [`ld-axi flag ${key} --full`] : []));
  },

  on: (args) => toggle(args, true),
  off: (args) => toggle(args, false),

  create(args) {
    if (!args.key || !args.name) return fail("--key and --name are required", [COMMANDS.create.usage], USAGE);
    const { project } = scope(args);
    try {
      ldcli(["flags", "get", "--project", project, "--flag", args.key]);
      return done(OK, `flag: ${args.key} already exists in ${project} (no-op)`);
    } catch { /* absent, create it */ }
    const body = { key: args.key, name: args.name };
    if (args.description) body.description = args.description;
    if (args.tags) body.tags = String(args.tags).split(",");
    if (args.temporary) body.temporary = true;
    const f = ldcli(["flags", "create", "--project", project, "--data", JSON.stringify(body)]);
    return done(OK, out({ created: { key: f.key, name: f.name, kind: f.kind, project } }),
      help([`ld-axi on ${f.key} --env <key> --project ${project}`]));
  },

  segments(args) {
    const { project, env } = scope(args, { needEnv: true });
    const r = ldcli(["segments", "list", "--project", project, "--environment", env, "--limit", String(args.limit || 100)]);
    const items = r?.items || [];
    if (!items.length) return done(OK, `segments: 0 segments in ${project}/${env}`);
    const rows = items.map((s) => ({ key: s.key, name: s.name, included: s.included?.length || 0, rules: s.rules?.length || 0 }));
    return done(OK, `count: ${rows.length} of ${total(r, rows.length)} total`, out({ segments: rows }));
  },

  use(args) {
    if (!args.project && !args.env) return fail("pass --project and/or --env", [COMMANDS.use.usage], USAGE);
    if (args.project) ldcli(["config", "--set", "project", args.project]);
    if (args.env) ldcli(["config", "--set", "environment", args.env]);
    const d = defaults();
    return done(OK, out({ defaults: { project: d.project || "", env: d.env || "" } }));
  },

  login() {
    if (!process.stdin.isTTY) return fail("login needs an interactive terminal", ["Ask the user to run `ld-axi login` in their terminal"]);
    const r = ldcli(["login"], { inherit: true });
    return r.ok ? done(OK, "auth: logged in") : fail("login did not complete", ["ld-axi login"]);
  },
};

function toggle(args, wantOn) {
  const key = args._[0];
  const usage = wantOn ? COMMANDS.on.usage : COMMANDS.off.usage;
  if (!key) return fail("flag key is required", [usage], USAGE);
  if (!args.env) return fail("--env is required for a toggle", [usage], USAGE);
  const { project, env } = scope(args, { needEnv: true });
  const f = ldcli(["flags", "get", "--project", project, "--flag", key, "--env", env]);
  const state = wantOn ? "on" : "off";
  if (f.environments?.[env]?.on === wantOn) return done(OK, `flag: ${key} already ${state} in ${env} (no-op)`);
  const call = ["flags", wantOn ? "toggle-on" : "toggle-off", "--project", project, "--flag", key, "--environment", env];
  if (args["dry-run"]) call.push("--dry-run");
  const r = ldcli(call);
  const now = r?.environments?.[env]?.on;
  return done(OK, `flag: ${key} ${args["dry-run"] ? "would be" : "is now"} ${now === undefined ? state : now ? "on" : "off"} in ${env}`);
}

function usageFor(name) {
  const c = COMMANDS[name];
  return [`usage: ${c.usage}`, `about: ${c.about}`, `flags: ${[...c.flags, ...GLOBAL].map((f) => `--${f}`).join(", ")}`].join("\n");
}

function topHelp() {
  return out({ bin: binPath(), description: "LaunchDarkly feature flags for agents", commands: Object.entries(COMMANDS).map(([k, c]) => ({ command: c.usage, about: c.about })) });
}

export function run(argv) {
  const args = parse(argv);
  const name = args._.shift() || "home";
  if (name === "help" || (name === "home" && args.help)) return done(OK, topHelp());
  if (!COMMANDS[name]) return fail(`unknown command \`${name}\``, Object.keys(COMMANDS).map((k) => `ld-axi ${k === "home" ? "" : k}`.trim()), USAGE);
  if (args.help) return done(OK, usageFor(name));
  const allowed = new Set([...COMMANDS[name].flags, ...GLOBAL]);
  const unknown = Object.keys(args).filter((k) => k !== "_" && !allowed.has(k));
  if (unknown.length) {
    const hint = unknown.includes("environment") ? "--environment is spelled --env here" : null;
    return done(USAGE, `error: unknown flag --${unknown[0]} for \`${name}\``, hint ? `hint: ${hint}` : "", usageFor(name));
  }
  try {
    return cmds[name](args);
  } catch (e) {
    if (e instanceof AxiError) return fail(e.message, e.hints);
    return fail(String(e?.message || e).split("\n")[0]);
  }
}

if (import.meta.url === `file://${realpathSync(process.argv[1])}`) {
  const r = run(process.argv.slice(2));
  if (r.text) process.stdout.write(`${r.text}\n`);
  process.exit(r.exit);
}
