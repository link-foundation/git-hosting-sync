import { digest } from "./git.js";
const enc = encodeURIComponent;

function routes(api) {
  if (api.dialect === "github")
    return { base: "/gists", notes: "/comments", gh: true };
  if (api.dialect === "gitlab")
    return { base: api.base + "/snippets", notes: "/notes", gh: false };
  throw Error("Gists require GitHub or GitLab snippets");
}

async function detail(api, id) {
  const { base, notes, gh } = routes(api);
  const { call, list, raw } = api.http;
  const path = base + "/" + enc(id);
  const row = await call(path);
  const files = [];
  if (gh) {
    if (row.truncated) throw Error("Gist file inventory truncated: " + id);
    for (const file of Object.values(row.files)) {
      let content = file.content;
      if (file.truncated) {
        // Never forward an API credential to an asset host.
        const url = new URL(file.raw_url);
        if (
          url.origin !== "https://gist.githubusercontent.com" ||
          url.username ||
          url.password
        )
          throw Error("Untrusted gist file URL");
        const response = await api.http.download(url);
        if (!response.ok)
          throw Error("Gist file returned HTTP " + response.status);
        content = await response.text();
      }
      if (typeof content !== "string" || file.encoding === "base64")
        throw Error("Unsupported gist file encoding");
      files.push({ name: file.filename, content });
    }
  } else {
    for (const file of row.files ?? []) {
      const name = file.path ?? file.file_path;
      files.push({
        name,
        content: await raw(path + "/files/HEAD/" + enc(name) + "/raw"),
      });
    }
    if (!files.length && row.file_name)
      files.push({ name: row.file_name, content: await raw(path + "/raw") });
  }
  if (!files.length) throw Error("Incomplete snippet " + id);
  return {
    id,
    raw: row,
    title: row.title ?? files[0].name,
    description: row.description ?? "",
    public: gh ? row.public : row.visibility === "public",
    files,
    comments: await list(path + notes),
  };
}

export async function readSnippets(api) {
  const { base, gh } = routes(api);
  const { call, list } = api.http;
  let path = base;
  if (gh) {
    if (!api.user) throw Error("GitHub gists require a user source");
    if (
      !api.authenticated ||
      (await call("/user")).login.toLowerCase() !== api.owner.toLowerCase()
    )
      path = "/users/" + enc(api.owner) + "/gists";
  }
  const results = [];
  for (const row of await list(path)) results.push(await detail(api, row.id));
  return results;
}

const fingerprint = (row) =>
  digest([
    row.description,
    row.files
      .map((f) => [f.name, f.content])
      .sort(([a], [b]) => a.localeCompare(b)),
  ]);

export async function copySnippets(api, data, { ledger, save, dryRun, log }) {
  if (!data.resources?.snippets?.length) return;
  const { base, notes, gh } = routes(api);
  const { call, list } = api.http;
  if (
    gh &&
    (!api.user ||
      (await call("/user")).login.toLowerCase() !== api.owner.toLowerCase())
  )
    throw Error("Gist target must be the authenticated user");
  const [, owner, origin] = data.resources.snippetOwner ?? [];
  if (
    gh &&
    origin === api.origin &&
    owner?.toLowerCase() === api.owner.toLowerCase()
  ) {
    log("preserve gists already owned by the destination account");
    return;
  }
  if (
    gh &&
    data.resources.provider === "gitlab" &&
    data.resources.snippets.some((s) => !s.public)
  )
    throw Error("A secret gist cannot enforce GitLab private snippet access");
  const inventory = await list(base);
  for (const source of data.resources.snippets) {
    const key = digest([
      "snippet",
      data.resources.snippetOwner ?? data.sourceId,
      source.id,
    ]);
    const mark = "[git-hosting-sync:" + key + "]";
    const description = source.description + " " + mark;
    const found = inventory.find(
      (r) => r.id === ledger[key]?.id || r.description?.endsWith(mark),
    );
    const old = found && (await detail(api, found.id));
    const hash = fingerprint({ ...source, description });
    let id = old?.id;
    if (!old || fingerprint(old) !== hash) {
      if (old && fingerprint(old) !== ledger[key]?.hash) {
        log("preserve edited snippet " + id);
      } else {
        log((old ? "update" : "create") + " snippet " + source.id);
        if (dryRun) continue;
        const files = source.files.map((f) => [f.name, { content: f.content }]);
        const removed = (old?.files ?? []).filter(
          (f) => !source.files.some((n) => n.name === f.name),
        );
        const payload = gh
          ? {
              description,
              ...(!old && { public: false }),
              files: Object.fromEntries([
                ...files,
                ...removed.map((f) => [f.name, null]),
              ]),
            }
          : {
              title: source.title,
              description,
              visibility: "private",
              files: [
                ...source.files.map((f) => ({
                  file_path: f.name,
                  content: f.content,
                  ...(old && {
                    action: old.files.some((o) => o.name === f.name)
                      ? "update"
                      : "create",
                  }),
                })),
                ...removed.map((f) => ({
                  file_path: f.name,
                  action: "delete",
                })),
              ],
            };
        const result = await call(
          old ? base + "/" + enc(id) : base,
          old ? (gh ? "PATCH" : "PUT") : "POST",
          payload,
        );
        if (!result?.id) throw Error("Missing snippet identity");
        id = result.id;
        save(key, { id, hash });
      }
    } else if (!dryRun) save(key, { id, hash });
    for (const note of source.comments) {
      const marker = digest([key, note.id]);
      const suffix = "\n\n<!-- git-hosting-sync:" + marker + " -->";
      const body =
        "**" +
        (note.user?.login ?? note.author?.username ?? "unknown") +
        "**\n\n" +
        note.body +
        suffix;
      const prior = old?.comments.find(
        (n) => n.body?.endsWith(suffix) || n.id === ledger[marker]?.id,
      );
      if (
        prior &&
        prior.body !== body &&
        digest(prior.body) !== ledger[marker]?.hash
      ) {
        log("preserve edited snippet reply");
        continue;
      }
      if (prior?.body === body || dryRun) continue;
      const path = base + "/" + enc(id) + notes;
      const saved = await call(
        prior ? path + "/" + enc(prior.id) : path,
        prior ? (gh ? "PATCH" : "PUT") : "POST",
        { body },
      );
      save(marker, { id: saved.id, hash: digest(body) });
    }
  }
}
