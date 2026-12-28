import { digest } from "./git.js";
import { pages } from "./graphql.js";

export async function readDiscussions(api, repo) {
  const threads = await pages(
    api,
    repo.node_id,
    "Repository",
    "discussions",
    "id url number title body author { login } category { name } closed createdAt updatedAt",
  );
  const selection =
    "id body author { login } isAnswer isMinimized createdAt updatedAt";
  const records = [];
  for (const raw of threads) {
    const comments = [];
    function append(row, parent) {
      comments.push({
        type: "comment",
        number: row.id,
        body: row.body,
        author: row.author?.login,
        raw: row,
        parent,
      });
    }
    for (const comment of await pages(
      api,
      raw.id,
      "Discussion",
      "comments",
      selection,
    )) {
      append(comment);
      for (const reply of await pages(
        api,
        comment.id,
        "DiscussionComment",
        "replies",
        selection,
      ))
        append(reply, comment.id);
    }
    records.push({
      type: "discussion",
      number: raw.number,
      title: "[Discussion] " + raw.title,
      body: raw.body,
      author: raw.author?.login,
      url: raw.url,
      state: raw.closed ? "closed" : "open",
      raw,
      comments,
    });
  }
  return records;
}

// Parent links can only be created once both managed destination records
// exist. Do not reparent a task, or resolve cross-repo numbers locally.
export async function linkTasks(api, data, { ledger, log, dryRun }) {
  if (api.dialect !== "github") return;
  const lookup = (number) =>
    ledger[digest([data.sourceId, "issue", String(number)])];
  const path = (number) => api.base + "/issues/" + encodeURIComponent(number);
  for (const record of data.records) {
    if (record.type !== "issue" || !record.children?.length) continue;
    const parent = lookup(record.number);
    if (!parent) continue;
    const route = path(parent.number) + "/sub_issues";
    const existing = await api.http.list(route);
    for (const child of record.children) {
      if (!data.repo.url || data.repo.url !== child.repository_url) continue;
      const mapped = lookup(child.number);
      if (!mapped) continue;
      const target = await api.http.call(path(mapped.number));
      if (!target.id) throw Error("Missing task identity");
      if (existing.some((item) => item.id === target.id)) continue;
      log("link sub-issue " + mapped.number + " to " + parent.number);
      if (!dryRun)
        await api.http.call(route, "POST", { sub_issue_id: target.id });
    }
  }
}
