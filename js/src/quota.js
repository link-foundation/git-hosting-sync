import { quotaStore } from "./quota-store.js";
import { setTimeout as sleep } from "node:timers/promises";

const hour = 3600000;
const minute = 60000;
const pools = new WeakMap();

function windowLimit(limit, duration, fraction) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(duration) ||
    duration < 1
  )
    throw Error("Invalid rate limit or window");
  return { limit: Math.floor(limit * fraction), duration };
}

// Account before dispatch, including failed requests and retries. Serialize
// admission with the response headers so concurrent callers see a new reset.
export function quota(
  { dialect, token, rateLimit = {}, debug, quotaDirectory },
  origin,
  transport,
  { now = Date.now, wait = sleep } = {},
) {
  const storage = quotaStore(quotaDirectory, origin);
  const github = dialect === "github";
  const {
    fraction = 0.2,
    limit = github ? (token ? 5000 : 60) : dialect === "gitlab" ? 500 : 100,
    seconds = dialect === "gitlab" ? 60 : 3600,
  } = rateLimit;
  if (!(typeof fraction === "number" && fraction > 0 && fraction <= 1))
    throw Error("Invalid rate limit fraction");
  const primary = windowLimit(limit, seconds * 1000, fraction);
  if (!pools.has(transport)) pools.set(transport, new Map());
  const pool = pools.get(transport);
  // Count different credentials on one host together. Tokens can belong
  // to the same principal and anonymous requests share an IP budget.
  if (!pool.has(origin))
    pool.set(origin, { queue: Promise.resolve(), events: [], until: 0 });
  const state = pool.get(origin);
  function observe(response) {
    const header = (key) =>
      response?.headers?.get?.(key) ?? response?.headers?.[key];
    const rate = (key) =>
      header("x-ratelimit-" + key) ?? header("ratelimit-" + key);
    const reported = parseInt(rate("limit"), 10);
    const remaining = parseInt(rate("remaining"), 10);
    // GitLab reports the per-minute equivalent (4) for a 240/hour
    // bucket. Confirm the actual window from its observed + remaining.
    const advertised =
      dialect === "gitlab" &&
      rate("name") === "unauthenticated_graphql_traffic_per_ip" &&
      reported === 4 &&
      Number(rate("observed")) + remaining === 240
        ? 240
        : reported;
    if (debug && advertised > 0)
      console.error("API quota", origin, remaining, "remaining of", advertised);
    const reset = Number(rate("reset"));
    const time = now();
    const resetTime = reset > 1e9 ? reset * 1000 : time + reset * 1000;
    const end =
      Number.isFinite(resetTime) && resetTime > time
        ? resetTime
        : time + primary.duration;
    if (advertised > 0) {
      const cap = Math.floor(advertised * fraction);
      if (!state.server || state.server.end <= time)
        state.server = { cap, end, count: 1 };
      else state.server.cap = Math.min(cap, state.server.cap);
    }
    if (
      remaining === 0 ||
      (advertised > 0 &&
        remaining <= advertised - Math.floor(advertised * fraction))
    )
      state.until = Math.max(state.until, end);
    const retry = header("retry-after");
    const retryTime = Number.isFinite(Number(retry))
      ? time + Number(retry) * 1000
      : Date.parse(retry);
    if (retry && Number.isFinite(retryTime))
      state.until = Math.max(state.until, retryTime);
    else if (response?.status === 429)
      state.until = Math.max(state.until, time + minute);
  }
  function reserve(method) {
    const write = !["GET", "HEAD"].includes(method);
    const points = write ? 5 : 1;
    const time = now();
    state.events = state.events.filter(
      (e) => e.at > time - Math.max(hour, primary.duration),
    );
    let until = state.until;
    function check({ limit, duration }, cost, weight) {
      if (limit < cost) throw Error("Rate limit fraction permits no request");
      let total = cost;
      for (let i = state.events.length - 1; i >= 0; i--) {
        const event = state.events[i];
        if (event.at <= time - duration) break;
        total += weight(event);
        if (total > limit) {
          until = Math.max(until, event.at + duration);
          break;
        }
      }
    }
    check(primary, 1, () => 1);
    if (state.server?.end > time) {
      if (!state.server.cap)
        throw Error("Provider rate limit fraction permits no request");
      if (state.server.count >= state.server.cap)
        until = Math.max(until, state.server.end);
    }
    if (github) {
      check(windowLimit(900, minute, fraction), points, (e) => e.points);
      if (write)
        for (const [count, duration] of [
          [80, minute],
          [500, hour],
        ])
          check(windowLimit(count, duration, fraction), 1, (e) =>
            Number(e.write),
          );
    }
    if (until <= time) {
      if (state.server?.end > time) state.server.count++;
      state.events.push({ at: time, points, write });
      return 0;
    }
    if (debug)
      console.error("Waiting for API quota", origin, until - time, "ms");
    return Math.min(until - time, 2147483647);
  }
  return (method, send) => {
    const task = state.queue.then(async () => {
      for (;;) {
        storage?.acquire(state);
        let delay;
        try {
          delay = reserve(method);
          if (!delay) {
            storage?.persist(state);
            try {
              const response = await send();
              observe(response);
              return response;
            } catch (error) {
              observe(error.response);
              throw error;
            } finally {
              storage?.persist(state);
            }
          }
        } finally {
          storage?.release();
        }
        await wait(delay);
      }
    });
    state.queue = task.catch(() => {});
    return task;
  };
}
