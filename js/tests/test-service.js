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
