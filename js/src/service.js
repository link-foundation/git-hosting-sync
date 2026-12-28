import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Worker } from "node:worker_threads";

// Git invokes synchronous child processes. Keep the event loop available
// for health checks and reject overlapping triggers even during a long push.
function runWorker(config) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: config,
      execArgv: [],
    });
    worker.once("error", reject);
    worker.once("exit", (code) =>
      code
        ? reject(Error("Mirror worker exited with status " + code))
        : resolve(),
    );
  });
}

// The service only executes the operator's config. Never accept URLs, paths,
// Git arguments or credential names over HTTP.
export function createService(
  config,
  {
    token = process.env.SYNC_API_TOKEN,
    interval,
    run = runWorker,
    log = console.error,
  } = {},
) {
  if (!token || typeof token !== "string" || /\s/.test(token))
    throw Error("Set SYNC_API_TOKEN to a nonempty bearer token");
  if (
    interval !== undefined &&
    (!Number.isInteger(interval) || interval < 1 || interval > 2147483)
  )
    throw Error("Invalid polling interval in seconds");
  const secret = Buffer.from("Bearer " + token);
  const status = { state: "idle", runs: 0 };
  let timer,
    active,
    stopping = false;
  function start() {
    if (active || stopping) return false;
    clearTimeout(timer);
    status.state = "running";
    status.runs++;
    active = Promise.resolve()
      .then(() => run(config))
      .then(
        () => {
          status.state = "success";
        },
        (error) => {
          status.state = "failed";
          log(error.message);
        },
      )
      .finally(() => {
        active = undefined;
        if (interval && !stopping) timer = setTimeout(start, interval * 1000);
      });
    return true;
  }
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    (req, res) => {
      const reply = (code, data) => {
        res.writeHead(code, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(data));
      };
      if (req.method === "GET" && req.url === "/health")
        return reply(200, { ok: true });
      const auth = Buffer.from(req.headers.authorization ?? "");
      if (auth.length !== secret.length || !timingSafeEqual(secret, auth))
        return reply(401, { error: "Unauthorized" });
      if (req.method === "GET" && req.url === "/status")
        return reply(200, status);
      if (req.method === "POST" && req.url === "/sync") {
        if (
          req.headers["transfer-encoding"] ||
          Number(req.headers["content-length"] ?? 0) !== 0
        )
          return reply(400, { error: "Expected an empty body" });
        return reply(start() ? 202 : 409, status);
      }
      reply(404, { error: "Unknown route" });
    },
  );
  if (interval) server.once("listening", start);
  server.on("close", () => {
    stopping = true;
    clearTimeout(timer);
  });
  server.shutdown = async () => {
    stopping = true;
    clearTimeout(timer);
    await Promise.all([
      active,
      new Promise((resolve) => server.close(resolve)),
    ]);
  };
  return server;
}
