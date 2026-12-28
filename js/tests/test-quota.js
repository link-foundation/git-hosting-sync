import test from "node:test";
import assert from "node:assert/strict";
import { quota } from "../src/quota.js";

function fixture(config, origin = "https://example.org") {
  let time = 1800000000000;
  const start = time;
  const clock = {
    now: () => time,
    wait: async (ms) => {
      time += ms;
    },
  };
  const calls = [];
  const transport = async (headers) => {
    calls.push(time - start);
    return Response.json({}, { headers });
  };
  const client = () => quota(config, origin, transport, clock);
  const call = (headers = {}, method = "GET", path) =>
    client()(method, () => transport(headers), path);
  return { call, calls };
}
test("separate clients and concurrent calls consume a shared rolling fifth", async () => {
  for (const [dialect, count, delay] of [
    ["github", 12, 3600000],
    ["gitlab", 100, 60000],
    ["forgejo", 20, 3600000],
  ]) {
    const { call, calls } = fixture({ dialect });
    await Promise.all(Array.from({ length: count + 1 }, () => call()));
    assert.equal(calls[count - 1], 0);
    assert.equal(calls[count], delay);
  }
});
test("GitHub secondary content windows apply even with a large primary limit", async () => {
  const { call, calls } = fixture({ dialect: "github", token: true });
  for (let i = 0; i < 101; i++) await call({}, "POST");
  assert.equal(calls[16], 60000);
  assert.equal(calls[100], 3600000);
});
test("advertised ceilings, reserve, reset times, HTTP dates and retry seconds", async () => {
  const { call, calls } = fixture({});
  await call({ "X-RateLimit-Limit": "10", "X-RateLimit-Reset": "1800000010" });
  await call();
  await call({
    "ratelimit-limit": "100",
    "ratelimit-remaining": "79",
    "ratelimit-reset": "5",
  });
  await call({ "retry-after": "2" });
  await call({ "retry-after": new Date(1800000020000).toUTCString() });
  await call();
  assert.deepEqual(calls, [0, 0, 10000, 15000, 17000, 20000]);
});
test("invalid and sub-request budgets fail closed", async () => {
  for (const rateLimit of [
    { fraction: 0 },
    { fraction: 2 },
    { limit: 4 },
    { seconds: -1 },
  ])
    await assert.rejects(async () => fixture({ rateLimit }).call(), /limit/);
});

test("separate workers recover the quota reservation across restarts", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const quotaDirectory = mkdtempSync(join(tmpdir(), "quota-"));
  t.after(() => rmSync(quotaDirectory, { recursive: true, force: true }));
  const cfg = { quotaDirectory, rateLimit: { limit: 5, seconds: 10 } };
  let now = 0;
  const clock = {
    now: () => now,
    wait: async (ms) => {
      now += ms;
    },
  };
  for (let i = 0; i < 2; i++)
    await quota(
      cfg,
      "https://example.org",
      {},
      clock,
    )("GET", async () => Response.json({}));
  assert.equal(now, 10000);
});

test("GitLab anonymous GraphQL reports a per-minute rate for an hourly allowance", async () => {
  const { calls, call } = fixture({
    dialect: "gitlab",
    rateLimit: { limit: 240, seconds: 3600 },
  });
  for (let i = 1; i <= 49; i++)
    await call({
      "ratelimit-name": "unauthenticated_graphql_traffic_per_ip",
      "ratelimit-limit": "4",
      "ratelimit-observed": String(i),
      "ratelimit-remaining": String(240 - i),
      "ratelimit-reset": "1800003600",
    });
  assert.equal(calls[47], 0);
  assert.equal(calls[48], 3600000);
});

test("GitLab.com sustained, burst and write limits apply before server hints", async () => {
  const origin = "https://gitlab.com";
  const project = "/api/v4/projects/team%2Fname";
  const anonymous = fixture({ dialect: "gitlab" }, origin);
  for (let i = 0; i < 12; i++) await anonymous.call({}, "GET", project);
  await anonymous.call({}, "GET", "/api/graphql");
  await anonymous.call({}, "GET", project);
  assert.deepEqual(anonymous.calls.slice(-3), [0, 0, 3600000]);

  const config = { dialect: "gitlab", token: true };
  const traffic = fixture(config, origin);
  for (let i = 0; i <= 1000; i++) await traffic.call({}, "GET", project);
  assert.equal(traffic.calls[19], 0);
  assert.equal(traffic.calls[20], 60000);
  assert.equal(traffic.calls[1000], 3600000);

  const notes = fixture(config, origin);
  for (let i = 0; i <= 12; i++)
    await notes.call({}, "POST", project + "/issues/" + i + "/notes");
  assert.equal(notes.calls[11], 0);
  assert.equal(notes.calls[12], 60000);

  const create = fixture(config, origin);
  for (let i = 0; i <= 40; i++)
    await create.call({}, "POST", "/api/v4/projects");
  assert.equal(create.calls[39], 60000);
  assert.equal(create.calls[40], 86400000);
});

test("GitLab.com hourly headers are converted only when the counters agree", async () => {
  const { call, calls } = fixture({ dialect: "gitlab" }, "https://gitlab.com");
  const headers = {
    "ratelimit-limit": "1",
    "ratelimit-observed": "1",
    "ratelimit-remaining": "59",
  };
  await call(headers);
  await call({ ...headers, "ratelimit-remaining": "1" });
  await assert.rejects(call(), /permits no request/);
  assert.deepEqual(calls, [0, 0]);
});
