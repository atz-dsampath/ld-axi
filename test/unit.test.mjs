import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, run } from "../bin/ld-axi.mjs";

test("parses positional, valued and boolean flags", () => {
  assert.deepEqual(parse(["on", "my-flag", "--env", "prod", "--dry-run"]), { _: ["on", "my-flag"], env: "prod", "dry-run": true });
  assert.deepEqual(parse(["--limit=5"]), { _: [], limit: "5" });
});

test("rejects unknown flags with exit 2", async () => {
  const r = await run(["flags", "--stat", "x"]);
  assert.equal(r.exit, 2);
  assert.match(r.text, /unknown flag --stat/);
});

test("hints --env when --environment is used", async () => {
  assert.match((await run(["on", "x", "--environment", "prod"])).text, /spelled --env/);
});

test("toggle requires a key and an env", async () => {
  assert.equal((await run(["on"])).exit, 2);
  assert.match((await run(["off", "x"])).text, /--env is required/);
});

test("unknown command is a usage error", async () => {
  assert.equal((await run(["nope"])).exit, 2);
});

test("rejects an invalid --backend", async () => {
  assert.equal((await run(["projects", "--backend", "api"])).exit, 2);
});
