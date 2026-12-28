import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { applySettings, protections, settings } from "../src/settings.js";
import { readSnippets, copySnippets } from "../src/snippets.js";
import { projects, copyProjects } from "../src/projects.js";
import { privateResources } from "../src/resources.js";
import { client } from "../src/http.js";
import { attachments } from "../src/assets.js";

const quiet = () => {};
const context = () => {
  const ledger = {};
  return { ledger, save: (key, value) => (ledger[key] = value), log: quiet };
};
test("default settings migrate missing branch protection only and replay preserves existing rules", async () => {
  const calls = [];
  const source = {
    name: "feature/x",
    required_status_checks: { strict: true, contexts: ["ci"] },
    required_signatures: { enabled: true },
    enforce_admins: { enabled: true },
  };
  const data = {
    repo: { description: "incoming", has_wiki: true },
    resources: { branches: [source], provider: "github" },
  };
  const repo = { description: "local", has_wiki: false };
  const api = {
    dialect: "github",
    base: "/repos/o/r",
    http: {
      list: async (path) =>
        calls.length && path.endsWith("/branches") ? [source] : [],
      call: async (path, method, body) => {
        if (!method) return source;
        calls.push({ path, method, body });
      },
    },
  };
  await applySettings(api, repo, data, { dryRun: true }, quiet);
  assert.equal(calls.length, 0);
  await applySettings(api, repo, data, {}, quiet);
  await applySettings(api, repo, data, {}, quiet);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["PUT", "POST"],
  );
  assert.equal(calls[0].path, "/repos/o/r/branches/feature%2Fx/protection");
  assert.equal(calls[0].body.enforce_admins, true);
  assert.equal(calls[0].body.description, undefined);
  await applySettings(api, repo, data, { settings: ["description"] }, quiet);
  assert.deepEqual(calls.at(-1).body, { description: "incoming" });
  assert.throws(() => settings({ settings: ["private"] }));
});
test("rulesets remain distinct from classic protection, GitLab identity grants fail closed", async () => {
  const api = {
    dialect: "github",
    base: "/repos/o/r",
    http: {
      list: async (path) =>
        path.endsWith("rulesets")
          ? [{ name: "main", id: 5, target: "branch" }]
          : [],
      call: async () => ({ id: 5, name: "main" }),
    },
  };
  assert.deepEqual(await protections(api), [
    { name: "main", ruleset: { name: "main", id: 5 } },
  ]);
  const rule = { name: "main", push_access_levels: [{ user_id: 123 }] };
  const data = {
    repo: {},
    resources: { provider: "gitlab", branches: [rule] },
  };
  await assert.rejects(
    applySettings({ ...api, dialect: "gitlab" }, {}, data, {}, quiet),
    /principals/,
  );
});
test("GitHub gist files and replies become private GitLab snippets and replay without duplicate writes", async () => {
  const snippets = await readSnippets({
    dialect: "github",
    user: true,
    owner: "alice",
    http: {
      list: async (path) =>
        path.endsWith("comments")
          ? [{ id: 1, user: { login: "a" }, body: "hi" }]
          : [{ id: "g" }],
      call: async () => ({
        public: false,
        files: { a: { filename: "a", content: "text" } },
      }),
    },
  });
  const data = { sourceId: "source", resources: { snippets } };
  assert.ok(privateResources(data));
  const writes = [],
    rows = [],
    notes = [];
  const api = {
    dialect: "gitlab",
    base: "/projects/1",
    http: {
      raw: async (path) => {
        assert.match(path, /files\/HEAD\/a\/raw$/);
        return "text";
      },
      list: async (path) =>
        path.endsWith("/discussions")
          ? []
          : path.endsWith("/notes")
            ? notes
            : rows,
      call: async (path, method, payload) => {
        if (!method) return rows[0];
        writes.push(payload);
        const row = { id: 2, ...payload };
        (path.endsWith("/notes") ? notes : rows).push(row);
        return row;
      },
    },
  };
  const state = context();
  await copySnippets(api, data, { ...state, dryRun: true });
  assert.equal(writes.length, 0);
  await copySnippets(api, data, state);
  await copySnippets(api, data, state);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].visibility, "private");
  assert.match(writes[1].body, /hi/);
  snippets[0].comments[0].body = "edit";
  await copySnippets(api, data, state);
  assert.match(writes[2].body, /edit/);
});
test("GitHub project pages include drafts and custom field values, reject partial results and create private copies", async () => {
  const conn = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
  const calls = [];
  const api = {
    dialect: "github",
    graphql: "/graphql",
    http: {
      call: async (path, method, { query, variables }) => {
        assert.equal(path, "/graphql");
        const result = (key, value) => ({ data: { node: { [key]: value } } });
        if (query.includes("projectsV2("))
          return result(
            "projectsV2",
            variables.id === "target"
              ? conn([])
              : variables.after
                ? conn([{ id: "p", title: "roadmap", public: false }])
                : {
                    nodes: [],
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                  },
          );
        if (query.includes("fields("))
          return result(
            "fields",
            conn([{ id: "f", name: "Score", dataType: "NUMBER" }]),
          );
        if (query.includes("items("))
          return result(
            "items",
            conn([
              { id: "a", content: { __typename: "DraftIssue", title: "plan" } },
            ]),
          );
        if (query.includes("fieldValues("))
          return result(
            "fieldValues",
            conn([{ field: { name: "Score" }, number: 0 }]),
          );
        const op = query.match(/\{ (\w+)\(input:/)[1];
        calls.push([op, variables.input]);
        return {
          data: {
            [op]: {
              projectV2: { id: "created" },
              projectItem: { id: "draft" },
            },
          },
        };
      },
    },
  };
  const boards = await projects(api, { node_id: "src" });
  assert.equal(boards[0].items[0].values[0].number, 0);
  const data = { sourceId: "s", resources: { projects: boards } };
  assert.ok(privateResources(data));
  await copyProjects(
    api,
    { node_id: "target", owner: { node_id: "owner" } },
    data,
    context(),
  );
  assert.deepEqual(
    calls.map(([op]) => op),
    [
      "createProjectV2",
      "addProjectV2DraftIssue",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2",
    ],
  );
  assert.deepEqual(calls[2][1].value, { number: 0 });
  assert.equal(calls[3][1].public, false);
  api.http.call = async () => ({ errors: [{}], data: {} });
  await assert.rejects(projects(api, {}), /Incomplete/);
});
test("asset transfer verifies bytes and refuses untrusted redirect hosts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "assets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = { dialect: "github", base: "/repos/a/b" };
  const data = { records: [], extra: { releases: [{ id: 1 }] } };
  let size = 3;
  api.http = client({ api: "https://api.github.com" }, async (url) =>
    url.pathname.endsWith("/assets")
      ? Response.json([{ name: "../evil", size, id: 2 }])
      : new Response("abc"),
  );
  const [asset] = await attachments(api, data, root);
  assert.equal(readFileSync(join(root, "assets", asset.sha256), "utf8"), "abc");
  size = 4;
  await assert.rejects(attachments(api, data, root), /Incomplete attachment/);
  const http = client({ api: "https://example.org" }, async () =>
    Response.redirect("https://invalid.test/secret"),
  );
  await assert.rejects(http.download("/test"), /Untrusted/);
});

test("sub-issues map repository-local destination IDs and never reparent foreign tasks", async () => {
  const { linkTasks } = await import("../src/tasks.js");
  const { digest } = await import("../src/git.js");
  const state = context();
  for (const number of [1, 2, 3])
    state.save(digest(["origin", "issue", String(number)]), {
      number: number + 10,
    });
  const data = {
    sourceId: "origin",
    repo: { url: "source" },
    records: [
      {
        type: "issue",
        number: 1,
        children: [
          { number: 2, repository_url: "source" },
          { number: 3, repository_url: "other" },
        ],
      },
    ],
  };
  const existing = [],
    writes = [];
  const api = {
    dialect: "github",
    base: "/repos/o/r",
    http: {
      list: async () => existing,
      call: async (path, method, body) => {
        if (!method) {
          assert.match(path, /issues\/12$/);
          return { id: 234 };
        }
        writes.push(body);
        existing.push({ id: body.sub_issue_id });
      },
    },
  };
  await linkTasks(api, data, state);
  await linkTasks(api, data, state);
  assert.deepEqual(writes, [{ sub_issue_id: 234 }]);
});

test("GitHub discussions preserve answer and reply relationships", async () => {
  const { readDiscussions } = await import("../src/tasks.js");
  const api = {
    http: {
      call: async (_, method, { query }) => {
        const field = query.match(/(discussions|comments|replies)\(first/)[1];
        const row = { id: field, body: "text", isAnswer: field === "comments" };
        return {
          data: {
            node: {
              [field]: { nodes: [row], pageInfo: { hasNextPage: false } },
            },
          },
        };
      },
    },
  };
  const [thread] = await readDiscussions(api, { node_id: "src" });
  assert.equal(thread.comments[0].raw.isAnswer, true);
  assert.equal(thread.comments[1].parent, "comments");
});
test("same-account mirroring cannot recursively copy its own gists or expose private snippets", async () => {
  const api = {
    dialect: "github",
    user: true,
    owner: "Alice",
    origin: "https://api.github.com",
    http: {
      call: async (path) => {
        assert.equal(path, "/user");
        return { login: "alice" };
      },
    },
  };
  const resources = {
    provider: "github",
    snippetOwner: ["github", "alice", api.origin],
    snippets: [{ public: false }],
  };
  await copySnippets(api, { resources }, context());
  delete resources.snippetOwner;
  resources.provider = "gitlab";
  await assert.rejects(
    copySnippets(api, { resources }, context()),
    /secret gist/,
  );
});

test("GitHub branch patterns without matching refs retain checks and reject unmapped actors", async () => {
  const { branchRules } = await import("../src/branch-rules.js");
  const source = { node_id: "s", owner: { node_id: "org" } };
  const row = {
    id: "r",
    pattern: "releases/*",
    requiresStatusChecks: true,
    requiredStatusChecks: [{ context: "build", app: { id: "a" } }],
  };
  const writes = [];
  const api = {
    origin: "https://api.github.com",
    graphql: "/graphql",
    dialect: "github",
    http: {
      call: async (path, method, { query, variables }) => {
        if (variables.input) {
          writes.push(variables.input);
          return {
            data: {
              createBranchProtectionRule: {
                branchProtectionRule: { id: "copy" },
              },
            },
          };
        }
        const field = query.match(/(\w+)\(first:50/)[1];
        const nodes =
          field === "branchProtectionRules" && variables.id === "s"
            ? [row]
            : [];
        return {
          data: {
            node: { [field]: { nodes, pageInfo: { hasNextPage: false } } },
          },
        };
      },
    },
  };
  const data = {
    repo: source,
    resources: { origin: api.origin, patterns: await branchRules(api, source) },
  };
  const target = { ...source, node_id: "t" };
  await applySettings(api, target, data, {}, quiet);
  assert.equal(writes[0].pattern, "releases/*");
  assert.deepEqual(writes[0].requiredStatusChecks, [
    { context: "build", appId: "a" },
  ]);
  row.pushAllowances = [{ actor: { id: "u" } }];
  await assert.rejects(
    applySettings(api, { ...target, owner: {} }, data, {}, quiet),
    /actors/,
  );
});

test("managed projects preserve local choices and map iterations, multi-select and draft edits on replay", async () => {
  const { digest } = await import("../src/git.js");
  const state = context();
  state.save(digest(["project", "repo", "source"]), { id: "dest" });
  state.save(digest(["project-item", "dest", "s"]), {
    id: "d",
    hash: digest(["old", "body"]),
  });
  const period = { title: "Week", startDate: "2026-12-28", duration: 7 };
  const column = { name: "Teams", dataType: "MULTI_SELECT" };
  const source = {
    id: "source",
    title: "Roadmap",
    fields: [
      {
        ...column,
        id: "a",
        multiSelectOptions: [{ id: "src", name: "Red", color: "RED" }],
      },
      {
        id: "b",
        dataType: "ITERATION",
        name: "Sprint",
        configuration: {
          duration: 7,
          iterations: [{ ...period, id: "srcweek" }],
        },
      },
    ],
    items: [
      {
        id: "s",
        content: { __typename: "DraftIssue", title: "updated", body: "body" },
        values: [
          { field: { name: "Teams", id: "a" }, options: [{ name: "Red" }] },
          { field: { name: "Sprint", id: "b" }, iterationId: "srcweek" },
        ],
      },
    ],
  };
  const rows = {
    projectsV2: [{ id: "dest", title: "Roadmap" }],
    fields: [
      {
        ...column,
        id: "x",
        multiSelectOptions: [
          { id: "local", name: "Blue", color: "BLUE", description: "" },
        ],
      },
    ],
    items: [
      {
        id: "d",
        isArchived: true,
        content: {
          id: "draft",
          __typename: "DraftIssue",
          title: "old",
          body: "body",
        },
      },
    ],
    fieldValues: [],
  };
  const calls = [];
  const api = {
    dialect: "github",
    http: {
      call: async (path, method, { query, variables: { input } }) => {
        if (!input) {
          const field = query.match(/(\w+)\(first:50/)[1];
          return {
            data: {
              node: {
                [field]: {
                  nodes: rows[field],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          };
        }
        const op = query.match(/\{ (\w+)\(input:/)[1];
        calls.push({ op, input });
        const projectV2Field = input.multiSelectOptions
          ? {
              multiSelectOptions: [
                input.multiSelectOptions[0],
                { name: "Red", id: "new" },
              ],
            }
          : {
              name: "Sprint",
              id: "y",
              configuration: { iterations: [{ ...period, id: "week" }] },
            };
        return { data: { [op]: { projectV2Field } } };
      },
    },
  };
  await copyProjects(
    api,
    { node_id: "r" },
    { sourceId: "repo", resources: { projects: [source] } },
    state,
  );
  assert.deepEqual(
    calls.map((c) => c.op),
    [
      "updateProjectV2Field",
      "createProjectV2Field",
      "unarchiveProjectV2Item",
      "updateProjectV2DraftIssue",
      "updateProjectV2ItemFieldValue",
      "updateProjectV2ItemFieldValue",
    ],
  );
  assert.equal(calls[0].input.multiSelectOptions[0].id, "local");
  assert.equal(
    calls[1].input.iterationConfiguration.startDate,
    period.startDate,
  );
  assert.deepEqual(calls[4].input.value, { multiSelectOptionIds: ["new"] });
  assert.deepEqual(calls[5].input.value, { iterationId: "week" });
});

test("release replay verifies published digests, reuses intact files and refuses same-size corruption", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const file = {
    id: 2,
    size: 3,
    digest:
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  };
  const api = {
    dialect: "github",
    base: "/repos/a/b",
    http: {
      list: async () => [file],
      download: async () => new Response(++calls === 1 ? "abc" : "bad"),
    },
  };
  const data = { records: [], extra: { releases: [{ id: 1 }] } };
  const first = await attachments(api, data, root);
  assert.deepEqual(await attachments(api, data, root), first);
  assert.equal(calls, 1);
  rmSync(join(root, "assets", first[0].sha256));
  await assert.rejects(attachments(api, data, root), /digest mismatch/);
});

test("GitLab boards reuse matching labels and preserve unmanaged boards", async () => {
  const boards = [],
    lists = [],
    calls = [];
  const api = {
    dialect: "gitlab",
    base: "/projects/x",
    http: {
      list: async (path) =>
        path.endsWith("/labels")
          ? [{ id: 4, name: "Ready" }]
          : path.endsWith("/lists")
            ? lists
            : boards,
      call: async (path, method, payload) => {
        calls.push(payload);
        if (path.endsWith("/boards")) {
          const board = { id: 2, ...payload };
          boards.push(board);
          return board;
        }
        lists.push({ label: { name: "Ready" } });
        return { id: 8 };
      },
    },
  };
  const data = {
    sourceId: "source",
    resources: {
      projects: [
        { id: 7, name: "Work", lists: [{ label: { name: "Ready" } }] },
      ],
    },
  };
  const state = context();
  await copyProjects(api, {}, data, state);
  await copyProjects(api, {}, data, state);
  assert.deepEqual(calls, [{ name: "Work" }, { label_id: 4 }]);
  await assert.rejects(copyProjects(api, {}, data, context()), /Unmanaged/);
});

test("GitLab project snippet discussions retain parentage and fail on incomplete replies", async () => {
  const thread = {
    id: "discussion",
    individual_note: false,
    notes: [
      { id: 1, body: "first" },
      { id: 2, body: "second" },
    ],
  };
  const api = {
    dialect: "gitlab",
    base: "/projects/1",
    http: {
      call: async () => ({ id: 3, file_name: "story", visibility: "private" }),
      raw: async () => "text",
      list: async (path) =>
        path.endsWith("/notes")
          ? []
          : path.endsWith("/discussions")
            ? [thread]
            : [{ id: 3 }],
    },
  };
  const [snippet] = await readSnippets(api);
  assert.equal(snippet.comments[1].parent, 1);
  thread.notes[1].body = null;
  await assert.rejects(readSnippets(api), /Incomplete GitLab discussion/);
});

test("cross-host protection never expands restricted pushes to all writers", async () => {
  async function translate(provider, dialect, rule) {
    let payload;
    await applySettings(
      {
        dialect,
        base: "/r",
        http: {
          list: async () => [],
          call: async (_, method, body) => {
            assert.ok(method);
            payload = body;
          },
        },
      },
      {},
      {
        repo: {},
        resources: { provider, branches: [{ name: "main", ...rule }] },
      },
      {},
      quiet,
    );
    return payload;
  }
  for (const level of [40, 0, undefined]) {
    const rule = {
      push_access_levels: level == null ? [] : [{ access_level: level }],
      allow_force_push: true,
    };
    const forge = await translate("gitlab", "forgejo", rule);
    assert.equal(forge.enable_push, false);
    assert.equal(forge.enable_force_push, false);
    const hub = await translate("gitlab", "github", rule);
    assert.equal(
      hub.required_pull_request_reviews.required_approving_review_count,
      0,
    );
    assert.equal(hub.enforce_admins, true);
    assert.equal(hub.allow_force_pushes, false);
  }
  const codeOwners = await translate("gitlab", "github", {
    push_access_levels: [{ access_level: 40 }],
    code_owner_approval_required: true,
  });
  assert.deepEqual(codeOwners.required_pull_request_reviews, {
    require_code_owner_reviews: true,
    required_approving_review_count: 1,
  });
  const ordinary = await translate("gitlab", "forgejo", {
    push_access_levels: [{ access_level: 30 }],
  });
  assert.equal(ordinary.enable_push, true);
  for (const target of ["github", "forgejo"])
    await assert.rejects(
      translate("gitlab", target, {
        push_access_levels: [{ user_id: 1, access_level: 30 }],
      }),
      /principals/,
    );
  const zero = await translate("github", "forgejo", {
    required_pull_request_reviews: { required_approving_review_count: 0 },
  });
  assert.equal(zero.enable_push, false);
  const protectedBranch = await translate("forgejo", "github", {
    enable_push: true,
    enable_push_whitelist: true,
  });
  assert.ok(protectedBranch.required_pull_request_reviews);
  assert.equal(protectedBranch.enforce_admins, true);
});

test("ruleset bypass actors require a known matching GitHub host and owner", async () => {
  const origin = "https://api.github.com";
  const repo = { owner: { node_id: "owner" } };
  const ruleset = {
    name: "main",
    target: "branch",
    bypass_actors: [
      { actor_id: 123, actor_type: "Team", bypass_mode: "always" },
    ],
  };
  const resources = {
    provider: "github",
    origin,
    branches: [{ name: "main", ruleset }],
  };
  const calls = [];
  const api = {
    dialect: "github",
    origin,
    base: "/repos/o/r",
    http: { list: async () => [], call: async (...args) => calls.push(args) },
  };
  for (const [target, source, host] of [
    [{}, {}, origin],
    [repo, repo, "https://other.example"],
    [repo, repo, undefined],
  ]) {
    await assert.rejects(
      applySettings(
        api,
        target,
        { repo: source, resources: { ...resources, origin: host } },
        {},
        quiet,
      ),
      /bypass actors/,
    );
  }
  assert.equal(calls.length, 0);
  await applySettings(api, repo, { repo, resources }, {}, quiet);
  assert.deepEqual(calls[0][2].bypass_actors, ruleset.bypass_actors);
});
