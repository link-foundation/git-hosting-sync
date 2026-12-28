import { quota } from "./quota.js";
import { digest } from "./git.js";
import { setTimeout as sleep } from "node:timers/promises";

export function client(
  { api, tokenEnv, dialect, debug, auth, rateLimit, quotaDirectory },
  transport = fetch,
) {
  const root = new URL(api);
  if (root.username || root.password || root.search || root.hash)
    throw Error("Invalid API base URL");
  const token = tokenEnv && process.env[tokenEnv];
  if (tokenEnv && !token) throw Error(`Missing ${tokenEnv}`);
  if (
    token &&
    root.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(root.hostname)
  )
    throw Error("Use HTTPS for authenticated API requests");
  const run = quota(
    { dialect, token, rateLimit, debug, quotaDirectory },
    root.origin,
    transport,
  );
  // GitLab.com meters anonymous GraphQL reads separately from REST.
  const graphql =
    dialect === "gitlab" && !token
      ? quota(
          {
            dialect,
            rateLimit: { limit: 240, seconds: 3600, ...rateLimit },
            debug,
            quotaDirectory,
          },
          root.origin + "/graphql",
          transport,
        )
      : undefined;
  // GraphQL also consumes the shared API allowance. Only the inner
  // (host-wide) reservation runs immediately before network dispatch.
  const graphRequest = (method, send, path) =>
    graphql(method, async () => {
      const { response } = await run(
        method,
        async () => ({
          response: await send(),
        }),
        path,
      );
      return response;
    });
  const headers = {
    Accept:
      dialect === "gitverse"
        ? "application/vnd.gitverse.object+json;version=1"
        : "application/json",
  };
  if (token) {
    const scheme =
      auth ??
      (["forgejo", "gitflic", "gitee"].includes(dialect) ? "token" : "Bearer");
    headers.Authorization = `${scheme} ${token}`;
  }
  async function request(path, method = "GET", data, raw = false) {
    const url =
      path instanceof URL ? path : new URL(api.replace(/\/$/, "") + path);
    if (url.origin !== root.origin)
      throw Error("Cross-origin API pagination refused");
    for (let attempt = 0; ; attempt++) {
      if (debug) console.error(method, url.pathname);
      let response,
        dispatched = false;
      try {
        const admit =
          graphql && url.pathname.endsWith("/graphql") ? graphRequest : run;
        response = await admit(
          method,
          () => {
            dispatched = true;
            return transport(url, {
              method,
              headers: data
                ? { ...headers, "Content-Type": "application/json" }
                : headers,
              redirect: "error",
              signal: AbortSignal.timeout(60000),
              body: data && JSON.stringify(data),
            });
          },
          url.pathname,
        );
        if (response.ok) {
          if (raw === "bytes") return { data: await response.arrayBuffer() };
          const content = await response.text();
          return {
            data: raw ? content : content ? JSON.parse(content) : null,
            headers: response.headers,
            nullSlice: content.trim() === "null",
          };
        }
        await response.body?.cancel();
        throw Object.assign(
          Error(`${method} ${url.pathname} returned HTTP ${response.status}`),
          { status: response.status },
        );
      } catch (error) {
        if (
          !dispatched ||
          method !== "GET" ||
          attempt >= 2 ||
          (error.status && error.status < 500 && error.status !== 429)
        )
          throw error;
        const seconds = Number(response?.headers.get("retry-after"));
        if (seconds > 60) throw error;
        await sleep(1000 * (seconds || 2 ** attempt));
      }
    }
  }
  async function list(path, query = {}) {
    const flic = dialect === "gitflic",
      bb = dialect === "bitbucket";
    const limit = 50;
    let url = new URL(api.replace(/\/$/, "") + path);
    const params =
      dialect === "radicle"
        ? { perPage: limit, page: 0 }
        : flic
          ? { size: limit, page: 0 }
          : bb
            ? { pagelen: limit }
            : {
                [dialect === "forgejo" ? "limit" : "per_page"]: limit,
                page: 1,
              };
    for (const [k, v] of Object.entries({ ...params, ...query }))
      url.searchParams.set(k, v);
    const seen = new Set();
    const rows = [];
    const pages = new Set();
    while (url) {
      if (seen.has(url.href)) throw Error(`Pagination loop at ${path}`);
      seen.add(url.href);
      const { data, headers, nullSlice } = await request(url);
      // Forgejo returns a JSON null slice when there are no reactions.
      if (
        dialect === "forgejo" &&
        path.endsWith("/reactions") &&
        nullSlice &&
        headers.get("content-type")?.includes("application/json")
      )
        break;
      const page = Array.isArray(data)
        ? data
        : bb
          ? data.values
          : flic
            ? (Object.values(data._embedded ?? {}).find(Array.isArray) ??
              (data.page?.totalElements === 0 ? [] : null))
            : null;
      if (!Array.isArray(page))
        throw Error(`Unexpected list response at ${path}`);
      // Some installations ignore the page parameter. Never treat a
      // repeating response as a complete inventory or grow without bound.
      const hash = digest(page);
      if (pages.has(hash)) throw Error(`Repeated page at ${path}`);
      pages.add(hash);
      rows.push(...page);
      const next =
        headers.get("link")?.match(/<([^>]+)>;\s*rel="?next"?/)?.[1] ??
        data.next;
      if (next) url = new URL(next, url);
      else if (bb || headers.has("link")) break;
      else {
        const number = Number(url.searchParams.get("page")) + 1;
        if (
          flic && data.page
            ? number >= data.page.totalPages
            : page.length < limit
        )
          break;
        url.searchParams.set("page", number);
      }
    }
    return rows;
  }
  async function download(path) {
    let url =
      path instanceof URL ? path : new URL(api.replace(/\/$/, "") + path);
    for (let i = 0; i < 4; i++) {
      const local = url.origin === root.origin;
      const allowed = [
        "github.com",
        "release-assets.githubusercontent.com",
        "objects.githubusercontent.com",
        "private-user-images.githubusercontent.com",
        "user-images.githubusercontent.com",
        "gist.githubusercontent.com",
      ];
      if (
        !local &&
        (url.protocol !== "https:" ||
          !allowed.includes(url.host) ||
          url.username ||
          url.password)
      )
        throw Error("Untrusted attachment origin");
      const response = await run("GET", () =>
        transport(url, {
          method: "GET",
          headers: local
            ? { ...headers, Accept: "application/octet-stream" }
            : {},
          redirect: "manual",
          signal: AbortSignal.timeout(300000),
        }),
      );
      if (response.ok) return response;
      await response.body?.cancel();
      if (
        ![301, 302, 303, 307, 308].includes(response.status) ||
        !response.headers.get("location")
      )
        throw Error("Attachment returned HTTP " + response.status);
      url = new URL(response.headers.get("location"), url);
    }
    throw Error("Attachment redirect loop");
  }
  return {
    list,
    download,
    bytes: async (path) =>
      (await request(path, "GET", undefined, "bytes")).data,
    raw: async (path) => (await request(path, "GET", undefined, true)).data,
    call: async (...args) => (await request(...args)).data,
  };
}
