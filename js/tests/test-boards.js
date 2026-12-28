import assert from "node:assert/strict";
import test from "node:test";
import { digest } from "../src/git.js";
import { projects, copyProjects } from "../src/projects.js";
import { relationships } from "../src/links.js";

function mapping() {
  const key = digest(["repo", "issue", "1"]);
  const ledger = { [key]: { number: 22, type: "issue" } };
  return { ledger, log: () => {}, save: (id, row) => (ledger[id] = row) };
}
const page = (nodes, next = null) => ({
  nodes,
  pageInfo: { endCursor: next, hasNextPage: !!next },
});
const conn = (field, nodes) => ({ data: { node: { [field]: page(nodes) } } });

test("GitLab board backup reads paged card membership and populates the linked GitHub Status field", async () => {
  const boardId = "gid://gitlab/Board/5";
  const listId = "gid://gitlab/List/2";
  const card = { id: "gid://gitlab/Issue/10", iid: "1", projectId: 15 };
  const source = {
    dialect: "gitlab",
    owner: "a",
    name: "b",
    base: "/projects/a%2Fb",
    origin: "https://gitlab.example",
    graphql: "/api/graphql",
    http: {
      list: async () => {
        throw Object.assign(Error("REST unavailable"), { status: 401 });
      },
      call: async (url) => {
        assert.equal(url.pathname, "/api/graphql");
        const query = url.searchParams.get("query");
        assert.match(query, /project\(fullPath: "a\/b"\)/);
        if (query.includes("boards("))
          return {
            data: {
              project: { boards: page([{ id: boardId, name: "Development" }]) },
            },
          };
        assert.ok(query.includes(boardId));
        if (query.includes("issues(")) {
          assert.ok(query.includes(listId));
          const issues = query.includes('"next"')
            ? page([card])
            : page([], "next");
          return {
            data: { project: { board: { lists: { nodes: [{ issues }] } } } },
          };
        }
        if (query.includes("labels("))
          return { data: { project: { board: { labels: page([]) } } } };
        return {
          data: {
            project: {
              board: {
                lists: page([
                  {
                    id: listId,
                    listType: "label",
                    title: "Ready",
                    label: { title: "Ready" },
                  },
                ]),
              },
            },
          },
        };
      },
    },
  };
  const repo = { id: 15, visibility: "public" };
  const boards = await projects(source, repo);
  const data = {
    repo,
    sourceId: "repo",
    resources: { provider: "gitlab", projects: boards },
  };
  assert.match(relationships(data), /issue\/1/);
  const state = mapping();
  const field = {
    name: "Status",
    dataType: "SINGLE_SELECT",
    id: "sf",
    options: [{ id: "local", name: "Custom", color: "GRAY", description: "" }],
  };
  const calls = [];
  let created = false;
  let githubStatus = "Ready";
  const api = {
    dialect: "github",
    base: "/repos/new/r",
    http: {
      call: async (path, method, payload) => {
        if (!method) {
          assert.equal(path, "/repos/new/r/issues/22");
          return { node_id: "newIssue" };
        }
        const {
          query,
          variables: { input },
        } = payload;
        if (query.includes("projectsV2("))
          return conn(
            "projectsV2",
            created
              ? [
                  {
                    id: "target",
                    title: "Development",
                    public: false,
                    closed: false,
                    readme: null,
                    shortDescription: null,
                  },
                ]
              : [],
          );
        if (query.includes("fields(")) return conn("fields", [field]);
        if (query.includes("items("))
          return conn("items", [
            {
              id: "item",
              isArchived: false,
              content: { id: "newIssue", __typename: "Issue" },
            },
          ]);
        if (query.includes("fieldValues("))
          return conn("fieldValues", [
            { field: { id: "sf", name: "Status" }, name: githubStatus },
          ]);
        const op = query.match(/\{ (\w+)\(input:/)[1];
        calls.push([op, input]);
        if (op === "createProjectV2") created = true;
        if (op === "updateProjectV2Field") {
          assert.equal(input.singleSelectOptions[0].id, "local");
          assert.equal(input.singleSelectOptions[1].name, "Ready");
          field.options.push({ id: "column", name: "Ready" });
        }
        return {
          data: {
            [op]: {
              projectV2: { id: "target" },
              projectV2Field: field,
              item: { id: "item" },
            },
          },
        };
      },
    },
  };
  const run = () =>
    copyProjects(
      api,
      { node_id: "dest", owner: { node_id: "o" } },
      data,
      state,
    );
  await run();
  assert.equal(
    calls.find(([op]) => op === "addProjectV2ItemById")[1].contentId,
    "newIssue",
  );
  assert.deepEqual(
    calls.find(([op]) => op === "updateProjectV2ItemFieldValue")[1].value,
    { singleSelectOptionId: "column" },
  );
  calls.length = 0;
  await run();
  assert.deepEqual(calls, []);
  githubStatus = "Custom";
  await run();
  assert.deepEqual(calls, []);
  boards[0].items[0].values = [];
  await run();
  assert.deepEqual(calls, []);
  githubStatus = "Ready";
  await run();
  assert.deepEqual(calls, [
    [
      "clearProjectV2ItemFieldValue",
      { projectId: "target", itemId: "item", fieldId: "sf" },
    ],
  ]);
});

test("GitHub Status cards move across GitLab lists without taking ownership of destination edits", async () => {
  const item = {
    id: "item",
    content: { __typename: "Issue", number: 1, repository: { id: "src" } },
    values: [{ field: { name: "Status" }, name: "Ready" }],
  };
  const board = {
    id: "p",
    title: "Plan",
    fields: [
      { name: "Status", options: [{ name: "Ready" }, { name: "Done" }] },
    ],
    items: [item],
  };
  const data = {
    sourceId: "repo",
    repo: { node_id: "src" },
    resources: { provider: "github", projects: [board] },
  };
  const state = mapping();
  state.save(digest(["project", "repo", "p"]), { id: 7 });
  const calls = [];
  const labels = new Set(["local"]);
  let description = "unrelated issue";
  const api = {
    dialect: "gitlab",
    base: "/projects/3",
    http: {
      list: async (path) =>
        path.endsWith("/boards")
          ? [{ id: 7, name: "Plan" }]
          : path.endsWith("/lists")
            ? [{ label: { name: "Ready" } }, { label: { name: "Done" } }]
            : [],
      call: async (path, method, payload) => {
        assert.equal(path, "/projects/3/issues/22");
        if (!method) return { labels: [...labels], description };
        assert.equal(method, "PUT");
        calls.push(payload);
        if (payload.add_labels) labels.add(payload.add_labels);
        if (payload.remove_labels) labels.delete(payload.remove_labels);
      },
    },
  };
  const run = () => copyProjects(api, {}, data, state);
  await run();
  assert.equal(calls.length, 0);
  description = `body\n\n<!-- git-hosting-sync:${digest(["repo", "issue", "1"])}:${digest(["body"])} -->`;
  await copyProjects(api, {}, data, { ...state, dryRun: true });
  assert.equal(calls.length, 0);
  await run();
  await run();
  assert.equal(calls.length, 1);
  assert.deepEqual([...labels], ["local", "Ready"]);
  item.values[0].name = "Done";
  await run();
  assert.deepEqual([...labels], ["local", "Done"]);
  item.isArchived = true;
  await run();
  assert.deepEqual([...labels], ["local"]);
  item.isArchived = false;
  await run();
  labels.delete("Done");
  await run();
  assert.equal(calls.length, 4);
  assert.deepEqual([...labels], ["local"]);
});

test("GitLab uses REST lists on hosts without GraphQL but rejects incomplete board reads", async () => {
  const api = {
    dialect: "gitlab",
    origin: "https://gitlab.example",
    graphql: "/api/graphql",
    base: "/projects/7",
    http: {
      list: async (path) =>
        path.endsWith("/boards") ? [{ id: 1, name: "Plan" }] : [{ id: 9 }],
      call: async () => {
        throw Object.assign(Error("Not found"), { status: 404 });
      },
    },
  };
  assert.deepEqual(await projects(api, { id: 7 }), [
    { id: 1, name: "Plan", lists: [{ id: 9 }] },
  ]);
  api.http.call = async () => ({
    errors: [{ message: "forbidden" }],
    data: { project: { boards: page([]) } },
  });
  await assert.rejects(projects(api, { id: 7 }), /Incomplete GitLab/);
});
