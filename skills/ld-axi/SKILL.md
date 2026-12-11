---
name: ld-axi
description: Use when reading or changing LaunchDarkly feature flags. List, view, toggle, create.
---

# ld-axi

Run `ld-axi` with no arguments first: it shows auth state, the default project and env, and the newest flags.
If it says not logged in, run `ld-axi login`; it opens a browser for the user to approve.
Install with `npm install -g ld-axi`. The LaunchDarkly CLI (`ldcli`) is optional.

## Commands

| Command | What it does |
| --- | --- |
| `ld-axi` | Auth state, default project and env, and the newest flags |
| `ld-axi projects` | List projects |
| `ld-axi envs [--project <key>]` | List environments |
| `ld-axi flags [--env <key>] [--query <text>] [--tag <tag>]` | List live flags with on/off state |
| `ld-axi flag <key> [--env <key>] [--full]` | View one flag, its variations and per-env state |
| `ld-axi on <key> --env <key> [--dry-run]` | Turn a flag on, no-op if already on |
| `ld-axi off <key> --env <key> [--dry-run]` | Turn a flag off, no-op if already off |
| `ld-axi create --key <key> --name "<name>"` | Create a boolean flag, no-op if it exists |
| `ld-axi segments --env <key>` | List segments |
| `ld-axi use --project <key> --env <key>` | Set the default project and env |
| `ld-axi login [--cli]` | Sign in through the browser, once |
| `ld-axi logout` | Forget the hosted MCP sign-in |

Every command takes `--project` and `--env`, and `--help` for its own reference.

## Backends

ld-axi uses `ldcli` when it has an access token.
Otherwise it falls back to LaunchDarkly's hosted MCP server, signed in with OAuth through `ld-axi login`.
The MCP route works for accounts that cannot create personal access tokens.
Force one with `--backend cli` or `--backend mcp`; the home view shows which one is active.
The sign-in and defaults live in `~/.config/ld-axi/`.

Toggles and creates are idempotent, so repeating one is safe.
Prefer `--dry-run` before toggling a flag in a critical environment.
