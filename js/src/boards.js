import { digest } from "./git.js";
import { keyOf } from "./reconcile.js";
import { publicReader } from "./gitlab.js";
const enc = encodeURIComponent;

// The REST board list excludes Open and Closed and has no card membership.
// Use GitLab's actual list connections, including custom board filters.
export async function readBoards(api, repo) {
  let boards;
  if (api.origin && api.graphql?.endsWith("/graphql")) {
    let receivedPage = false;
    const reader = publicReader(
      async (url) => {
        const page = await api.http.call(url);
        receivedPage = true;
        return page;
      },
      new URL(api.graphql, api.origin),
      api.owner + "/" + api.name,
    );
    try {
      boards = await reader.boards();
    } catch (error) {
      // Legacy hosts may have REST only. Never substitute a smaller
      // inventory after reading part of a GraphQL board.
      if (receivedPage || ![404, 405].includes(error.status)) throw error;
    }
  }
  if (!boards) {
    const rows = await api.http.list(api.base + "/boards");
    for (const row of rows)
      row.lists = await api.http.list(
        api.base + "/boards/" + enc(row.id) + "/lists",
      );
    return rows;
  }
  return boards.map((board) => {
    const id = board.id?.match(/^gid:\/\/gitlab\/Board\/(\d+)$/)?.[1];
    if (!id || !board.name) throw Error("Incomplete GitLab board");
    const options = new Set();
    const items = new Map();
    for (const list of board.lists) {
      if (
        (list.listType === "backlog" && board.hideBacklogList) ||
        (list.listType === "closed" && board.hideClosedList)
      )
        continue;
      const name = list.label?.name ?? list.title;
      if (!name) throw Error("Missing GitLab board column");
      options.add(name);
      for (const issue of list.issues) {
        if (!issue?.id || !issue.iid || !issue.projectId)
          throw Error("Incomplete GitLab board issue");
        // One GitHub Status can represent only one of several memberships.
        if (items.has(issue.id) || issue.projectId !== repo.id) continue;
        items.set(issue.id, {
          id: issue.id,
          content: {
            __typename: "Issue",
            id: issue.id,
            number: issue.iid,
            repository: { id: issue.projectId },
          },
          values: [{ field: { name: "Status" }, name }],
        });
      }
    }
    return {
      ...board,
      globalId: board.id,
      id: Number(id),
      title: board.name,
      items: [...items.values()],
      fields: options.size
        ? [
            {
              name: "Status",
              dataType: "SINGLE_SELECT",
              options: [...options].map((name) => ({
                name,
                color: "GRAY",
                description: "",
              })),
            },
          ]
        : [],
    };
  });
}

export async function copyBoard(api, board, data, context, key) {
  const { save, ledger, log, dryRun } = context;
  const {
    http: { list, call },
    base,
  } = api;
  const path = base + "/boards";
  const all = await list(path);
  const name = board.name ?? board.title;
  let target = all.find((b) => b.id === ledger[key]?.id);
  if (!target) {
    if (all.some((b) => b.name === name))
      throw Error("Unmanaged GitLab board " + name);
    log("create board " + name);
    if (dryRun) return;
    target = await call(path, "POST", { name });
    save(key, { id: target.id });
  }
  const endpoint = path + "/" + enc(target.id) + "/lists";
  const existing = await list(endpoint);
  const labels = await list(base + "/labels");
  const columns =
    board.lists?.map((l) => l.label?.name) ??
    board.fields
      ?.find((f) => f.name === "Status")
      ?.options?.map((o) => o.name) ??
    [];
  for (const name of columns) {
    if (!name || existing.some((l) => l.label?.name === name)) continue;
    log("create board column " + name);
    if (dryRun) continue;
    const label =
      labels.find((l) => l.name === name) ??
      (await call(base + "/labels", "POST", { name, color: "#808080" }));
    await call(endpoint, "POST", { label_id: label.id });
  }
  if (data.resources.provider === "github")
    await placeCards(api, board, data, context, columns, key);
}

// A GitLab issue can carry unrelated labels. Change only a status that
// this mirror assigned and leave locally moved or removed cards alone.
async function placeCards(
  api,
  board,
  data,
  { ledger, log, save, dryRun },
  columns,
  projectKey,
) {
  for (const item of board.items ?? []) {
    const content = item.content;
    if (!data.repo.node_id || content?.repository?.id !== data.repo.node_id)
      continue;
    const type = content.__typename === "Issue" ? "issue" : "pull";
    const sourceKey = digest([data.sourceId, type, String(content.number)]);
    const record = ledger[sourceKey];
    if (record?.type !== "issue") continue;
    const key = digest(["board-card", projectKey, item.id, record.number]);
    const previous = ledger[key]?.label;
    const next = item.isArchived
      ? undefined
      : item.values.find((value) => value.field?.name === "Status")?.name;
    if (!previous && !next) continue;
    if (
      next &&
      (!columns.includes(next) || next.includes(",") || next.includes("::"))
    )
      throw Error("Cannot safely assign GitLab status label " + next);
    const path = api.base + "/issues/" + enc(record.number);
    const { labels, description } = await api.http.call(path);
    if (keyOf({ body: description ?? "" }) !== sourceKey) {
      log("preserve unmarked GitLab issue " + record.number);
      continue;
    }
    if (!Array.isArray(labels)) throw Error("Missing GitLab issue labels");
    if (next === previous && labels.includes(next)) continue;
    if (
      (previous && !labels.includes(previous)) ||
      labels.some((label) => label !== previous && columns.includes(label))
    ) {
      log("preserve local board position for issue " + record.number);
      continue;
    }
    const remove = previous && !record.catalog?.labels?.includes(previous);
    log("update board position for issue " + record.number);
    if (dryRun) continue;
    if (remove || next)
      await api.http.call(path, "PUT", {
        ...(remove && { remove_labels: previous }),
        ...(next && { add_labels: next }),
      });
    save(key, { label: next });
  }
}
