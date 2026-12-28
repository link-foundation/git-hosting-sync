// Some GitLab installations require authentication for REST collections,
// even when the GraphQL API publishes them for anonymous readers.
export function publicReader(call, endpoint, project) {
  async function connection(field, selection, parent = [], args = "") {
    const scopePath = project
      ? ["project(fullPath: " + JSON.stringify(project) + ")", ...parent]
      : parent;
    const seen = new Set();
    const rows = [];
    let after = null;
    do {
      const url = new URL(endpoint);
      const query = `query {
          ${scopePath.map((key) => key + " {").join(" ")}
          ${field}(${args}first: 50, after: ${JSON.stringify(after)}) {
            nodes { ${selection} }
            pageInfo { endCursor hasNextPage }
          }
          ${"}".repeat(scopePath.length)}
      }`;
      url.searchParams.set("query", query);
      const result = await call(url);
      let scope = result?.data;
      for (const key of scopePath) {
        scope = scope?.[key.split("(")[0]];
        if (key === "nodes") {
          if (scope?.length !== 1)
            throw Error("Missing GitLab connection node");
          scope = scope[0];
        }
      }
      const page = scope?.[field];
      if (
        result?.errors?.length ||
        !Array.isArray(page?.nodes) ||
        typeof page.pageInfo?.hasNextPage !== "boolean"
      )
        throw Error("Incomplete GitLab public " + field);
      rows.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
      if (!after || seen.has(after))
        throw Error("Invalid GitLab " + field + " cursor");
      seen.add(after);
    } while (after);
    return rows;
  }
  return {
    async boards() {
      const rows = await connection(
        "boards",
        `id name webUrl hideBacklogList hideClosedList weight
        milestone { id title } assignee { id username } iteration { id title }`,
      );
      for (const board of rows) {
        const scope = ["board(id: " + JSON.stringify(board.id) + ")"];
        board.labels = await connection("labels", "id title color", scope);
        board.lists = await connection(
          "lists",
          `id listType position title label { id name: title color }
          milestone { id title } assignee { id username } iteration { id title }
          maxIssueCount maxIssueWeight limitMetric`,
          scope,
        );
        for (const list of board.lists) {
          list.issues = await connection("issues", "id iid projectId", [
            ...scope,
            "lists(id: " + JSON.stringify(list.id) + ")",
            "nodes",
          ]);
        }
      }
      return rows;
    },
    personalSnippets: (id) =>
      connection(
        "snippets",
        `id title description visibilityLevel webUrl httpUrlToRepo createdAt updatedAt
       author { username } blobs(first: 50) { nodes { path } pageInfo { hasNextPage } }`,
        [],
        "authorId: " +
          JSON.stringify("gid://gitlab/User/" + id) +
          ", type: personal, ",
      ),
    async notes(item) {
      const field = item.type === "issue" ? "issue" : "mergeRequest";
      const nodes = await connection(
        "notes",
        `
        id body createdAt updatedAt system internal url resolved resolvable
        author { id username name webUrl }
        discussion { id }
        position { newPath newLine oldPath oldLine }
      `,
        item.type === "snippet"
          ? ["snippets(ids: [" + JSON.stringify(item.id) + "])", "nodes"]
          : [field + "(iid: " + JSON.stringify(String(item.number)) + ")"],
      );
      const comments = nodes.map((raw) => {
        // Keep the GraphQL record for restoration, but key the mirror by the
        // REST note ID so introducing a token later won't duplicate comments.
        const number = raw?.id?.match(/^gid:\/\/gitlab\/\w*Note\/(\d+)$/)?.[1];
        if (!number || typeof raw.body !== "string")
          throw Error("Invalid GitLab public notes");
        return {
          type: "comment",
          number,
          raw,
          body: raw.body,
          author: raw.author?.username,
        };
      });
      // GitLab's public connection can be newest first. Use the oldest
      // visible note in a shared discussion as the portable thread root.
      const roots = new Map();
      for (const note of comments) {
        const id = note.raw.discussion?.id;
        if (!id) continue;
        const root = roots.get(id);
        if (!root || BigInt(note.number) < BigInt(root.number))
          roots.set(id, note);
      }
      for (const note of comments) {
        const id = note.raw.discussion?.id;
        const root = roots.get(id);
        if (!root || root === note) continue;
        root.raw.thread = note.raw.thread = id;
        note.parent = note.raw.parent = root.number;
      }
      return rootsFirst(comments);
    },
    labels: () => connection("labels", "id title color description textColor"),
    milestones: () =>
      connection(
        "milestones",
        "id iid title description dueDate state startDate createdAt updatedAt",
      ),
    async releases() {
      const releases = await connection(
        "releases",
        "id name tagName description createdAt releasedAt author { username } assets { count }",
      );
      for (const row of releases) {
        const scope = [
          "release(tagName: " + JSON.stringify(row.tagName) + ")",
          "assets",
        ];
        row.assets.links = await connection(
          "links",
          "id name url directAssetUrl linkType",
          scope,
        );
        row.assets.sources = await connection("sources", "format url", scope);
      }
      return releases;
    },
  };
}

// The Notes endpoint omits DiscussionNotes. Discussions can also include
// ordinary notes, so fold both paginated collections by the stable note ID.
export async function gitlabNotes(list, path) {
  const rows = new Map();
  const add = (note, thread, parent) => {
    if (note?.id == null || typeof note.body !== "string")
      throw Error("Incomplete GitLab discussion note");
    const key = String(note.id);
    rows.set(key, {
      ...rows.get(key),
      ...note,
      ...(thread && { thread, parent }),
    });
  };
  for (const note of await list(path + "/notes")) add(note);
  for (const group of await list(path + "/discussions")) {
    if (!group?.id || !Array.isArray(group.notes) || !group.notes.length)
      throw Error("Incomplete GitLab discussion");
    const thread = !group.individual_note && group.id;
    for (const [index, note] of group.notes.entries())
      add(note, thread, index && thread ? group.notes[0].id : undefined);
  }
  // Notes may arrive newest first. Emit roots before any linked replies.
  return rootsFirst([...rows.values()]);
}

function rootsFirst(rows) {
  return rows.sort(
    (a, b) => Number(a.parent != null) - Number(b.parent != null),
  );
}

// Resolve source threads to destination IDs, including after a restart.
// An existing flat copy from an older mirror must not be recreated.
export async function gitlabComment(call, path, body, old, source, threads) {
  const base = path + "/discussions";
  const thread = old ? old.thread : threads?.get(source?.thread);
  const data = { body };
  if (!old && (source?.internal || source?.confidential)) data.internal = true;
  if (!old && source?.thread && !thread && source.parent == null) {
    const result = await call(base, "POST", data);
    const root = result?.notes?.[0];
    if (!result?.id || !root?.id) throw Error("Missing GitLab thread identity");
    return { ...root, thread: result.id };
  }
  const prefix = thread ? base + "/" + encodeURIComponent(thread) : path;
  const route =
    prefix + "/notes" + (old ? "/" + encodeURIComponent(old.id) : "");
  const result = await call(route, old ? "PUT" : "POST", data);
  if (!result?.id) throw Error("Missing GitLab note identity");
  return { ...result, thread };
}
