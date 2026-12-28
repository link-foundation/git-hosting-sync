import { gitlabNotes, gitlabComment, publicReader } from "./gitlab.js";
import { join } from "node:path";
import { digest, initializeBackup, mirror } from "./git.js";
const enc = encodeURIComponent;

function routes(api) {
  if (api.dialect === "github")
    return { base: "/gists", notes: "/comments", gh: true };
  if (api.dialect === "gitlab")
    return { base: api.base + "/snippets", notes: "/notes", gh: false };
  throw Error("Gists require GitHub or GitLab snippets");
}

function contents(bytes) {
  try {
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    if (!content.includes("\0")) return { content };
  } catch {
    // Binary data remains available for backup even on text-only targets.
  }
  return { content: Buffer.from(bytes).toString("base64"), encoding: "base64" };
}

async function detail(api, id, personal) {
  const { base, notes, gh } = routes(api);
  const { call, list, raw } = api.http;
  const path = (personal ? "/snippets" : base) + "/" + enc(id);
  const row = personal?.row ?? (await call(path));
  const files = [];
  if (gh) {
    if (row.truncated) throw Error("Gist file inventory truncated: " + id);
    for (const file of Object.values(row.files)) {
      const { content, encoding } = file;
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
        files.push({
          name: file.filename,
          ...contents(await response.arrayBuffer()),
        });
        continue;
      }
      if (
        typeof content !== "string" ||
        (encoding && !["utf-8", "base64"].includes(encoding))
      )
        throw Error("Unsupported gist file encoding");
      files.push({ name: file.filename, content, encoding });
    }
  } else {
    const fileContents = async (path) =>
      api.http.bytes
        ? contents(await api.http.bytes(path))
        : { content: await raw(path) };
    for (const file of row.files ?? row.blobs?.nodes ?? []) {
      const name = file.path ?? file.file_path;
      files.push({
        name,
        ...(await fileContents(path + "/files/HEAD/" + enc(name) + "/raw")),
      });
    }
    if (!files.length && row.file_name)
      files.push({
        name: row.file_name,
        ...(await fileContents(path + "/raw")),
      });
  }
  if (!files.length) throw Error("Incomplete snippet " + id);
  return {
    id,
    raw: row,
    title: row.title ?? files[0].name,
    description: row.description ?? "",
    public: gh
      ? row.public
      : (row.visibility ?? row.visibilityLevel) === "public",
    files,
    comments: personal
      ? personal.comments
      : gh
        ? await list(path + notes)
        : await gitlabNotes(list, path),
  };
}

// GitLab's project endpoints exclude personal snippets. GraphQL exposes
// the complete file inventory and threads even for accounts without projects.
export async function personalSnippets(api) {
  const reader = publicReader(api.http.call, new URL(api.graphql, api.origin));
  const rows = await reader.personalSnippets(api.userId);
  const results = [];
  for (const row of rows) {
    const id = row?.id?.match(/^gid:\/\/gitlab\/PersonalSnippet\/(\d+)$/)?.[1];
    if (
      !id ||
      row.author?.username !== api.owner ||
      row.blobs?.pageInfo?.hasNextPage !== false ||
      !row.blobs.nodes?.length ||
      row.blobs.nodes.some((file) => !file?.path)
    )
      throw Error("Unexpected personal snippet or incomplete file inventory");
    const notes = await reader.notes({ type: "snippet", id: row.id });
    const comments = notes.map((note) => ({ ...note.raw, id: note.number }));
    results.push(await detail(api, id, { row, comments }));
  }
  return results;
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

// Use the separate Git remote for revision history and binary contents.
// Reject absolute paths, remote helpers and unexpected origins from the API.
export function backupSnippetHistory(api, snippets, dir, dryRun) {
  for (const item of snippets) {
    const source =
      item.raw.git_pull_url ??
      item.raw.http_url_to_repo ??
      item.raw.httpUrlToRepo;
    if (!source) continue;
    const url = new URL(source);
    const expected =
      api.dialect === "github" && api.origin === "https://api.github.com"
        ? "https://gist.github.com"
        : api.origin;
    if (
      url.origin !== expected ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.endsWith("/" + item.id + ".git")
    )
      throw Error("Untrusted snippet repository");
    const name = digest([api.origin, item.id]);
    item.history = "snippets/" + name + ".git";
    const target = join(dir, item.history);
    initializeBackup(target);
    mirror({
      localBackup: true,
      source: url.href,
      target,
      dir: join(dir, "snippets", name + ".cache"),
      exact: true,
      dryRun,
    });
  }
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
    data.resources.snippets.some(
      (s) => !s.public || s.comments.some((n) => n.internal || n.confidential),
    )
  )
    throw Error("A secret gist cannot enforce GitLab private snippet access");
  if (
    data.resources.snippets.some((s) =>
      s.files.some((f) => f.encoding === "base64"),
    )
  )
    throw Error("Binary snippets require Git restoration");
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
    const threads = new Map();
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
      if (note.thread && prior?.thread) threads.set(note.thread, prior.thread);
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
      const saved = gh
        ? await call(
            prior ? path + "/" + enc(prior.id) : path,
            prior ? "PATCH" : "POST",
            { body },
          )
        : await gitlabComment(
            call,
            base + "/" + enc(id),
            body,
            prior,
            note,
            threads,
          );
      if (note.thread && saved.thread) threads.set(note.thread, saved.thread);
      save(marker, { id: saved.id, hash: digest(body) });
    }
  }
}
