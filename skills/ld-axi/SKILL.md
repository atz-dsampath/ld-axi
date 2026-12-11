---
name: ld-axi
description: Use when reading or changing LaunchDarkly feature flags. List, view, toggle, create.
---

# ld-axi

Run `ld-axi` with no arguments first: it shows auth state, the default project and env, and the newest flags.
If it says not logged in, ask the user to run `ld-axi login` in a terminal, since login opens a browser.
Install with `npm install -g ld-axi`; it needs the LaunchDarkly CLI (`brew install ldcli`).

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
| `ld-axi login` | Log in through the browser, once |

Every command takes `--project` and `--env`, and `--help` for its own reference.

Toggles and creates are idempotent, so repeating one is safe.
Prefer `--dry-run` before toggling a flag in a critical environment.
