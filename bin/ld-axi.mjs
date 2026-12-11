#!/usr/bin/env node
// ld-axi: LaunchDarkly over the shell for agents. Uses ldcli, or the hosted MCP when ldcli has no token.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { encode } from "@toon-format/toon";
import { AxiError, config, pick, mcpLogin, mcpLogout, cliLogin } from "../src/backends.mjs";

const OK = 0, ERR = 1, USAGE = 2;
const GLOBAL = ["project", "env", "backend", "help"];

const COMMANDS = {
  home: { flags: [], usage: "ld-axi", about: "Auth state, default project and env, and the newest flags" },
  projects: { flags: ["limit"], usage: "ld-axi projects [--limit 50]", about: "List projects" },
  envs: { flags: [], usage: "ld-axi envs [--project <key>]", about: "List environments in a project" },
  flags: {
    flags: ["limit", "offset", "tag", "query", "fields"],
    usage: "ld-axi flags [--project <key>] [--env <key>] [--query <text>] [--tag <tag>] [--limit 100] [--offset 0] [--fields key,name,on,kind,tags,description]",
    about: "List live flags with on/off state in the env",
  },
  flag: { flags: ["full"], usage: "ld-axi flag <key> [--project <key>] [--env <key>] [--full]", about: "View one flag" },
  on: { flags: ["dry-run"], usage: "ld-axi on <key> --env <key> [--project <key>] [--dry-run]", about: "Turn a flag on (no-op if already on)" },
  off: { flags: ["dry-run"], usage: "ld-axi off <key> --env <key> [--project <key>] [--dry-run]", about: "Turn a flag off (no-op if already off)" },
  create: {
    flags: ["key", "name", "description", "tags", "temporary"],
    usage: 'ld-axi create --key <key> --name "<name>" [--description "..."] [--tags a,b] [--temporary] [--project <key>]',
    about: "Create a boolean flag (no-op if the key exists)",
  },
  segments: { flags: ["limit"], usage: "ld-axi segments --env <key> [--project <key>] [--limit 50]", about: "List segments" },
  use: { flags: [], usage: "ld-axi use [--project <key>] [--env <key>]", about: "Set the default project and env" },
  login: { flags: ["cli"], usage: "ld-axi login [--cli]", about: "Sign in through the browser (hosted MCP; --cli uses ldcli login)" },
  logout: { flags: [], usage: "ld-axi logout", about: "Forget the hosted MCP sign-in" },
};

const out = (obj) => encode(obj);
const help = (lines) => (lines.length ? encode({ help: lines }) : "");
const done = (exit, ...parts) => ({ exit, text: parts.filter(Boolean).join("\n") });
const fail = (message, hints = [], exit = ERR) => done(exit, `error: ${message}`, help(hints));
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}... (truncated, ${s.length} chars total)` : s || "");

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

function backend(args) {
  const b = pick(args.backend);
  if (!b) throw new AxiError("not logged in to LaunchDarkly", ["Run `ld-axi login`"]);
  return b;
}

function scope(b, args, { needEnv = false } = {}) {
  const d = { ...b.defaults(), ...config.read() };
  const project = args.project || d.project;
  const env = args.env || d.env;
  if (!project) throw new AxiError("no project given and no default set", ["ld-axi projects", "ld-axi use --project <key> --env <key>"]);
  if (needEnv && !env) throw new AxiError("no env given and no default set", [`ld-axi envs --project ${project}`, "ld-axi use --env <key>"]);
  return { project, env };
}

function flagRow(f, env, fields) {
  const e = env && f.environments?.[env];
  const all = {
    key: f.key, name: f.name, on: e ? e.on : "", kind: f.kind,
    tags: (f.tags || []).join(" "), description: clip(f.description, 80),
    temporary: f.temporary, archived: f.archived, created: day(f.creationDate),
  };
  return Object.fromEntries(fields.map((k) => [k, all[k] ?? ""]));
}

const cmds = {
  async home(args) {
    const head = { bin: binPath(), description: "LaunchDarkly feature flags for agents: list, view, toggle and create flags" };
    const b = pick(args.backend);
    if (!b) return done(OK, out(head), "auth: not logged in", help(["Run `ld-axi login`"]));
    const d = { ...b.defaults(), ...config.read() };
    const ctx = { backend: b.name };
    if (!d.project) return done(OK, out({ ...head, ...ctx }), (await cmds.projects({ ...args, limit: 20 })).text);
    const body = await cmds.flags({ ...args, _: [], limit: 15 });
    return done(body.exit, out({ ...head, ...ctx }), body.text);
  },

  async projects(args) {
    const r = await backend(args).projects({ limit: args.limit || 50 });
    if (!r.items.length) return done(OK, "projects: 0 projects found in this account");
    return done(OK, `count: ${r.items.length} of ${r.total ?? r.items.length} total`, out({ projects: r.items }),
      help(["ld-axi envs --project <key>", "ld-axi use --project <key> --env <key>"]));
  },

  async envs(args) {
    const b = backend(args);
    const { project } = scope(b, args);
    const rows = await b.envs({ project });
    if (!rows.length) return done(OK, `envs: 0 environments found in project ${project}`);
    return done(OK, `project: ${project}`, out({ envs: rows }), help([`ld-axi flags --project ${project} --env <key>`]));
  },

  async flags(args) {
    const b = backend(args);
    const { project, env } = scope(b, args);
    const r = await b.flags({ project, env, limit: args.limit || 100, offset: args.offset, tag: args.tag, query: args.query });
    const where = `project ${project}${args.query ? ` matching "${args.query}"` : ""}${args.tag ? ` tagged ${args.tag}` : ""}`;
    if (!r.items.length) return done(OK, `flags: 0 live flags found in ${where}`, help([`ld-axi create --key <key> --name "<name>" --project ${project}`]));
    const fields = args.fields ? String(args.fields).split(",") : env ? ["key", "name", "on"] : ["key", "name", "kind"];
    const rows = r.items.map((f) => flagRow(f, env, fields));
    const n = r.total ?? rows.length;
    const hints = [`ld-axi flag <key>${env ? ` --env ${env}` : ""}`];
    if (env) hints.push(`ld-axi on <key> --env ${env}`);
    if (n > rows.length + Number(args.offset || 0)) hints.push(`ld-axi flags --offset ${Number(args.offset || 0) + rows.length} for more of the ${n}`);
    return done(OK, `project: ${project}${env ? `\nenv: ${env}` : ""}`, `count: ${rows.length} of ${n} total`, out({ flags: rows }), help(hints));
  },

  async flag(args) {
    const key = args._[0];
    if (!key) return fail("flag key is required", [COMMANDS.flag.usage], USAGE);
    const b = backend(args);
    const { project, env } = scope(b, args);
    const f = await b.flag({ project, key, env });
    const view = {
      flag: {
        key: f.key, name: f.name, kind: f.kind,
        description: args.full ? f.description || "" : clip(f.description, 800),
        tags: (f.tags || []).join(" "), temporary: f.temporary, archived: f.archived,
        maintainer: f._maintainer?.email || "", created: day(f.creationDate),
      },
      variations: (f.variations || []).map((v, i) => ({ i, value: JSON.stringify(v.value), name: v.name || "" })),
    };
    const envRows = Object.entries(f.environments || {})
      .filter(([k]) => !env || k === env)
      .map(([k, e]) => ({
        env: k, on: e.on,
        rules: e.rules?.length ?? "",
        targets: (e.targets || []).concat(e.contextTargets || []).reduce((s, t) => s + (t.values?.length || 0), 0),
        fallthrough: e.fallthrough?.variation ?? (e.fallthrough?.rollout ? "rollout" : ""),
        offVariation: e.offVariation ?? "",
        modified: day(e.lastModified),
      }));
    if (envRows.length) view.environments = envRows;
    const truncated = !args.full && (f.description || "").length > 800;
    return done(OK, out(view), help(truncated ? [`ld-axi flag ${key} --full`] : []));
  },

  on: (args) => toggle(args, true),
  off: (args) => toggle(args, false),

  async create(args) {
    if (!args.key || !args.name) return fail("--key and --name are required", [COMMANDS.create.usage], USAGE);
    const b = backend(args);
    const { project } = scope(b, args);
    try {
      await b.flag({ project, key: args.key });
      return done(OK, `flag: ${args.key} already exists in ${project} (no-op)`);
    } catch (e) {
      if (!/not found/i.test(e.message)) throw e;
    }
    const body = { key: args.key, name: args.name };
    if (args.description) body.description = args.description;
    if (args.tags) body.tags = String(args.tags).split(",");
    if (args.temporary) body.temporary = true;
    const f = await b.create({ project, body });
    return done(OK, out({ created: { key: f.key || args.key, name: f.name || args.name, kind: f.kind || "boolean", project } }),
      help([`ld-axi on ${args.key} --env <key> --project ${project}`]));
  },

  async segments(args) {
    const b = backend(args);
    const { project, env } = scope(b, args, { needEnv: true });
    const r = await b.segments({ project, env, limit: args.limit || 50 });
    if (!r.items.length) return done(OK, `segments: 0 segments found in ${project}/${env}`);
    const rows = r.items.map((s) => ({ key: s.key, name: s.name, included: s.included?.length || 0, rules: s.rules?.length || 0 }));
    return done(OK, `count: ${rows.length} of ${r.total ?? rows.length} total`, out({ segments: rows }));
  },

  async use(args) {
    if (!args.project && !args.env) return fail("pass --project and/or --env", [COMMANDS.use.usage], USAGE);
    config.write({ ...(args.project ? { project: args.project } : {}), ...(args.env ? { env: args.env } : {}) });
    const d = config.read();
    return done(OK, out({ defaults: { project: d.project || "", env: d.env || "" } }));
  },

  async login(args) {
    if (args.cli) {
      if (!process.stdin.isTTY) return fail("ldcli login needs an interactive terminal", ["ld-axi login"]);
      return cliLogin() ? done(OK, "auth: logged in (cli)") : fail("ldcli login did not complete", ["ld-axi login"]);
    }
    await mcpLogin();
    return done(OK, "auth: logged in (mcp)", help(["ld-axi projects"]));
  },

  async logout() {
    mcpLogout();
    return done(OK, "auth: hosted MCP sign-in removed");
  },
};

async function toggle(args, wantOn) {
  const key = args._[0];
  const usage = COMMANDS[wantOn ? "on" : "off"].usage;
  if (!key) return fail("flag key is required", [usage], USAGE);
  if (!args.env) return fail("--env is required for a toggle", [usage], USAGE);
  const b = backend(args);
  const { project, env } = scope(b, args, { needEnv: true });
  const state = wantOn ? "on" : "off";
  const f = await b.flag({ project, key, env });
  if (!f.environments?.[env]) throw new AxiError(`not found: environment ${env}`, [`ld-axi envs --project ${project}`]);
  if (f.environments[env].on === wantOn) return done(OK, `flag: ${key} already ${state} in ${env} (no-op)`);
  const now = await b.toggle({ project, key, env, on: wantOn, dryRun: Boolean(args["dry-run"]) });
  return done(OK, `flag: ${key} ${args["dry-run"] ? "would be" : "is now"} ${(now ?? wantOn) ? "on" : "off"} in ${env}`);
}

function usageFor(name) {
  const c = COMMANDS[name];
  return [`usage: ${c.usage}`, `about: ${c.about}`, `flags: ${[...c.flags, ...GLOBAL].map((f) => `--${f}`).join(", ")}`].join("\n");
}

function topHelp() {
  return out({
    bin: binPath(), description: "LaunchDarkly feature flags for agents",
    commands: Object.values(COMMANDS).map((c) => ({ command: c.usage, about: c.about })),
    globals: "--project <key>, --env <key>, --backend cli|mcp (default: cli when ldcli has a token, else mcp)",
  });
}

export async function run(argv) {
  const args = parse(argv);
  const name = args._.shift() || "home";
  if (name === "help" || (name === "home" && args.help)) return done(OK, topHelp());
  if (!COMMANDS[name]) return fail(`unknown command \`${name}\``, Object.keys(COMMANDS).map((k) => `ld-axi ${k === "home" ? "" : k}`.trim()), USAGE);
  if (args.help) return done(OK, usageFor(name));
  const allowed = new Set([...COMMANDS[name].flags, ...GLOBAL]);
  const unknown = Object.keys(args).filter((k) => k !== "_" && !allowed.has(k));
  if (unknown.length) {
    const hint = unknown.includes("environment") ? "hint: --environment is spelled --env here" : "";
    return done(USAGE, `error: unknown flag --${unknown[0]} for \`${name}\``, hint, usageFor(name));
  }
  if (args.backend && !["cli", "mcp"].includes(args.backend)) return fail("--backend must be cli or mcp", [usageFor(name)], USAGE);
  try {
    return await cmds[name](args);
  } catch (e) {
    if (e instanceof AxiError) return fail(e.message, e.hints);
    return fail(String(e?.message || e).split("\n")[0]);
  }
}

if (import.meta.url === `file://${realpathSync(process.argv[1])}`) {
  const r = await run(process.argv.slice(2));
  if (r.text) process.stdout.write(`${r.text}\n`);
  process.exit(r.exit);
}
