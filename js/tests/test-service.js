import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createService, readConfig } from "../src/index.js";

test(
  "fixed-config service authenticates, rejects overlaps and hides errors",
  { timeout: 5000 },
  async (t) => {
    const config = readConfig("examples/backup.lino");
    assert.equal(config.source.repo, "git-hosting-sync");
    assert.equal(config.backup, true);
    assert.throws(() => createService(config, { token: "" }), /TOKEN/);
    const pending = Promise.withResolvers();
    const server = createService(config, {
      token: "fixture",
      run: async (actual) => {
        assert.equal(actual, config);
        await pending.promise;
      },
      log: () => {},
    });
    server.listen(0, "127.0.0.1");
    t.after(() => {
      pending.resolve();
      return server.shutdown();
    });
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port;
    const call = (path, method = "GET", body) =>
      fetch(url + path, {
        method,
        headers: { Authorization: "Bearer fixture" },
        body,
      });
    assert.equal((await fetch(url + "/health")).status, 200);
    assert.equal((await fetch(url + "/sync", { method: "POST" })).status, 401);
    assert.equal((await call("/sync", "POST", "{}")).status, 400);
    assert.equal((await call("/sync", "POST")).status, 202);
    assert.equal((await call("/sync", "POST")).status, 409);
    pending.reject(Error("private"));
    assert.deepEqual(await (await call("/status")).json(), {
      runs: 1,
      state: "failed",
    });
  },
);

test(
  "the scheduled service uses a real mirror worker and stops its timer",
  { timeout: 10000 },
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { setTimeout: sleep } = await import("node:timers/promises");
    const directory = mkdtempSync(join(tmpdir(), "service-"));
    const git = join(directory, "source");
    execFileSync("git", ["init", "--bare", "-q", git]);
    const server = createService(
      {
        source: { provider: "git", owner: "u", kind: "user", repo: "r", git },
        directory,
        backup: true,
      },
      { interval: 60, token: "fixture" },
    );
    t.after(async () => {
      await server.shutdown();
      rmSync(directory, { recursive: true, force: true });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (let i = 0; i < 80; i++) {
      const reply = await fetch(
        "http://127.0.0.1:" + server.address().port + "/status",
        { headers: { Authorization: "Bearer fixture" } },
      );
      const { state } = await reply.json();
      if (state !== "running") {
        assert.equal(state, "success");
        break;
      }
      await sleep(50);
    }
    assert.equal(readdirSync(join(directory, "repositories")).length, 1);
  },
);
