import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { sync, watch } from "../src/index.js";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "cache");
  const source = {
    provider: "git",
    kind: "user",
    owner: "dev",
    repo: "one",
    git: join(root, "{repo}"),
  };
  const target = { ...source, repo: "two" };
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "one");
  git(
    "-C",
    "one",
    "-c",
    "user.name=A",
    "-c",
    "user.email=a@example.org",
    "commit",
    "-qm",
    "first",
    "--allow-empty",
  );
  git("init", "-q", "--bare", "-b", "main", "two");
  return { root, git, config: { source, target, directory } };
}

test(
  "CLI, dry run and consecutive polling passes over renamed repositories",
  { timeout: 15000 },
  async (t) => {
    const { root, git, config } = setup(t);
    const path = join(root, "sync.json");
    writeFileSync(path, JSON.stringify(config));
    const run = (...args) =>
      execFileSync(
        process.execPath,
        ["js/src/cli.js", "--config", path, ...args],
        {
          encoding: "utf8",
        },
      );
    assert.match(run("--dry-run"), /1 ref changes/);
    assert.equal(git("-C", "two", "for-each-ref"), "");
    assert.match(run(), /1 ref changes/);
    assert.equal(
      git("-C", "two", "rev-parse", "HEAD"),
      git("-C", "one", "rev-parse", "HEAD"),
    );
    const controller = new AbortController();
    const messages = [];
    await watch(config, {
      signal: controller.signal,
      interval: 1,
      log: (line) => {
        messages.push(line);
        if (messages.length === 2) controller.abort();
      },
    });
    assert.equal(messages.length, 2);
    assert.match(messages[1], /0 ref changes/);
  },
);

test("reject alias collisions, source overlap and ambiguous destructive switches before any write", async () => {
  const source = {
    provider: "git",
    kind: "org",
    owner: "example",
    repositories: ["a.b", "a-b"],
    git: "/src/{repo}",
  };
  const target = { provider: "gitflic", kind: "org", owner: "new" };
  await assert.rejects(sync({ source, target }), /collision/);
  await assert.rejects(sync({ source, target: source }), /overlaps/);
  const same = { provider: "github", owner: "dev", repo: "one", kind: "user" };
  await assert.rejects(
    sync({
      source: same,
      target: { ...same, git: "git@github.com:dev/one.git" },
    }),
    /overlaps/,
  );
  await assert.rejects(sync({ source, target, exact: "false" }), /boolean/);
});

test("real Git and mocked GitHub to Forgejo sync creates once, records a snapshot and survives replay", async (t) => {
  const { config, git } = setup(t);
  config.source.provider = "github";
  config.source.extras = [];
  config.target.provider = "forgejo";
  config.target.web = "https://forge.example.org";
  config.target.kind = "org";
  config.archiveBranch = "backup";
  const issues = [],
    writes = [];
  let created = false,
    indexed = false;
  const transport = async (url, { method, body }) => {
    const route = url.pathname.replace("/api/v1", "");
    if (method === "POST") {
      writes.push(route);
      if (route === "/orgs/dev/repos") {
        created = true;
        return Response.json({ name: "two", private: true, empty: true });
      }
      if (route.endsWith("/issues")) {
        const row = {
          ...JSON.parse(body),
          number: 1,
          state: "open",
          user: { id: 5 },
        };
        issues.push(row);
        return Response.json(row);
      }
    }
    if (route === "/user") return Response.json({ id: 5 });
    if (route === "/repos/dev/one")
      return Response.json({ name: "one", private: true });
    if (route === "/repos/dev/two") {
      if (!created) return new Response(null, { status: 404 });
      indexed = true;
      return Response.json({ name: "two", private: true, empty: false });
    }
    if (route === "/repos/dev/two/pulls" && !indexed)
      return new Response(null, { status: 404 });
    if (route === "/repos/dev/one/issues")
      return Response.json([
        { title: "new", number: 3, state: "open", body: "text" },
      ]);
    if (route === "/repos/dev/two/issues") return Response.json(issues);
    if (
      route.endsWith("/branches") ||
      route.endsWith("/rulesets") ||
      route.endsWith("/pulls") ||
      route.endsWith("/comments")
    )
      return Response.json([]);
    throw Error("Unexpected route " + route);
  };
  await sync(config, { transport, log: () => {} });
  await sync(config, { transport, log: () => {} });
  assert.deepEqual(writes, ["/orgs/dev/repos", "/repos/dev/two/issues"]);
  const snapshot = JSON.parse(git("-C", "two", "show", "backup:snapshot.json"));
  assert.equal(snapshot.records[0].raw.number, 3);
  assert.equal(git("-C", "two", "rev-list", "--count", "backup"), "1");
});

test("restore a private issue and reply from a Git-only backup without copying its archive branch", async (t) => {
  const { config, root, git } = setup(t);
  const snapshot = join(root, "issues.json");
  writeFileSync(
    snapshot,
    JSON.stringify({
      sourceId: "original",
      repo: { private: false, default_branch: "main" },
      records: [
        {
          type: "issue",
          number: 3,
          state: "open",
          title: "A",
          body: "B",
          raw: { confidential: true },
          comments: [{ number: 42, body: "reply" }],
        },
      ],
    }),
  );
  config.source.snapshot = snapshot;
  config.archiveBranch = "backup";
  await sync(config, { log: () => {} });
  git("init", "-q", "--bare", "-b", "main", "three");
  const restore = {
    directory: config.directory,
    source: { ...config.target, archiveBranch: "backup" },
    target: { ...config.target, provider: "github", repo: "three" },
    exact: true,
  };
  const writes = [];
  let privateRepo = false;
  const transport = async (url, { method, body }) => {
    if (method === "GET")
      return Response.json(
        url.pathname.endsWith("/three")
          ? { private: privateRepo, default_branch: "old" }
          : [],
      );
    const data = JSON.parse(body);
    writes.push([method, url.pathname, data]);
    return Response.json({ ...data, state: "open", id: 9, number: 8 });
  };
  await assert.rejects(sync(restore, { transport }), /private to public/);
  assert.equal(writes.length, 0);
  privateRepo = true;
  await sync(restore, { transport, log: () => {} });
  assert.deepEqual(
    writes.map(([method, path]) => [method, path]),
    [
      ["PATCH", "/repos/dev/three"],
      ["POST", "/repos/dev/three/issues"],
      ["POST", "/repos/dev/three/issues/8/comments"],
    ],
  );
  assert.equal(writes[0][2].default_branch, "main");
  assert.match(writes[2][2].body, /^reply/);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
});

test("SourceCraft private issues and unpublished comments cannot be restored publicly", async (t) => {
  const { config, root, git } = setup(t);
  config.source.snapshot = join(root, "backup.json");
  config.target.provider = "github";
  const transport = async (url, { method }) => {
    assert.equal(method, "GET");
    return Response.json({ private: false });
  };
  for (const record of [
    { raw: { visibility: "private" } },
    { comments: [{ raw: { is_published: false } }] },
  ]) {
    writeFileSync(
      config.source.snapshot,
      JSON.stringify({
        sourceId: "sourcecraft",
        repo: { visibility: "public" },
        records: [record],
      }),
    );
    await assert.rejects(sync(config, { transport }), /private to public/);
    assert.equal(git("-C", "two", "for-each-ref"), "");
  }
});

test("restore the snapshot ref set without unrelated backup branches, even in exact mode", async (t) => {
  const { config, root, git } = setup(t);
  config.archiveBranch = "metadata";
  const quiet = { log: () => {} };
  await sync(config, quiet);
  git("-C", "two", "branch", "backup-only");
  git("init", "--bare", "-q", "-b", "main", "three");
  const restore = {
    directory: join(root, "restore"),
    source: { ...config.target, archiveBranch: "metadata" },
    target: { ...config.target, repo: "three" },
    exact: true,
  };
  await sync(restore, quiet);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
  git(
    "-C",
    "two",
    "update-ref",
    "refs/heads/main",
    git("-C", "two", "rev-parse", "metadata"),
  );
  await assert.rejects(sync(restore, quiet), /snapshot.*refs\/heads\/main/i);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
});

test("resuming with a fresh cache appends to the same archive and rejects a different source", async (t) => {
  const { config, root, git } = setup(t);
  const quiet = { log: () => {} };
  config.archiveBranch = "metadata";
  await sync(config, quiet);
  const original = git("-C", "two", "rev-parse", "metadata");
  git("-C", "one", "branch", "new");
  config.directory = join(root, "fresh");
  await sync(config, quiet);
  assert.equal(git("-C", "two", "rev-parse", "metadata^"), original);
  const latest = git("-C", "two", "rev-parse", "metadata");
  // Return to the older cache after the other worker has published.
  config.directory = join(root, "cache");
  await sync(config, quiet);
  assert.equal(git("-C", "two", "rev-parse", "metadata"), latest);
  config.source.identity = "something else";
  config.directory = join(root, "foreign");
  await assert.rejects(sync(config, quiet), /archive.*source/i);
  assert.equal(git("-C", "two", "rev-parse", "metadata"), latest);
});

test(
  "target-free backup can be restored after replay, with portable links",
  { timeout: 15000 },
  async (t) => {
    const { config, git } = setup(t);
    const { target, ...backup } = config;
    backup.backup = true;
    backup.lfs = false;
    const messages = [];
    const log = (m) => messages.push(m);
    await sync(backup, { log });
    await sync(backup, { log });
    const path = messages
      .find((m) => m.startsWith("Local repository "))
      .slice(17);
    assert.equal(
      git("-C", path, "rev-parse", "HEAD"),
      git("-C", "one", "rev-parse", "HEAD"),
    );
    assert.equal(
      git("-C", path, "rev-list", "--count", "backup/metadata"),
      "1",
    );
    assert.match(
      git("-C", path, "show", "backup/metadata:links.lino"),
      /refs\/heads\/main/,
    );
    await sync(
      {
        ...config,
        source: {
          ...config.source,
          git: path,
          archiveBranch: "backup/metadata",
        },
        target,
      },
      { log },
    );
    assert.equal(git("-C", "two", "show-ref"), git("-C", "one", "show-ref"));
  },
);

test(
  "wiki mirroring copies independent history and rejects cross-repository collisions",
  { timeout: 10000 },
  async (t) => {
    const { config, git, root } = setup(t);
    git("clone", "-q", "--bare", "one", "one.wiki.git");
    git("init", "-q", "--bare", "two.wiki.git");
    config.wiki = true;
    const quiet = { log: () => {} };
    await sync(config, quiet);
    assert.equal(
      git("-C", "two.wiki.git", "show-ref"),
      git("-C", "one.wiki.git", "show-ref"),
    );
    config.target.wikiGit = join(root, "one");
    await assert.rejects(sync(config, quiet), /overlap/);
  },
);

test(
  "an account with no repositories retains gist history, binary contents and replies on replay",
  { timeout: 10000 },
  async (t) => {
    const {
      root,
      git,
      config: { directory },
    } = setup(t);
    git("clone", "-q", "--bare", "one", "123.git");
    const env = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + root + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://gist.github.com/",
    };
    for (const [key, value] of Object.entries(env)) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (old == null) delete process.env[key];
        else process.env[key] = old;
      });
    }
    const config = {
      backup: true,
      source: { provider: "github", kind: "user", owner: "dev" },
      directory,
    };
    let archive,
      origin = "https://gist.github.com";
    const options = {
      log: (line) => {
        archive = line.replace("Local gist archive ", "");
      },
      transport: async (url) =>
        Response.json(
          {
            "/users/dev/repos": [],
            "/users/dev/gists": [{ id: "123" }],
            "/gists/123": {
              git_pull_url: origin + "/123.git",
              files: {
                x: { filename: "x", content: "AP8=", encoding: "base64" },
              },
            },
            "/gists/123/comments": [{ id: 3, body: "test" }],
          }[url.pathname],
        ),
    };
    await sync(config, options);
    await sync(config, options);
    const ref = "refs/git-hosting-sync/archive";
    assert.equal(git("-C", archive, "rev-list", "--count", ref), "1");
    const data = JSON.parse(git("-C", archive, "show", ref + ":snapshot.json"));
    const [gist] = data.resources.snippets;
    assert.equal(gist.comments[0].body, "test");
    assert.equal(gist.files[0].encoding, "base64");
    assert.equal(
      git("-C", join(archive, gist.history), "rev-parse", "main"),
      git("-C", "one", "rev-parse", "main"),
    );
    origin = "https://unexpected.example";
    await assert.rejects(
      sync(config, {
        ...options,
        transport: (...args) => options.transport(...args),
      }),
      /Untrusted snippet/,
    );
  },
);

test(
  "exact wikis retain source refs and populate a different host default branch",
  { timeout: 15000 },
  async (t) => {
    const { config, git } = setup(t);
    git("clone", "-q", "--bare", "one", "one.wiki.git");
    git("clone", "-q", "--bare", "one", "two.wiki.git");
    git("-C", "one.wiki.git", "branch", "-m", "main", "master");
    git("-C", "two.wiki.git", "config", "receive.denyDeleteCurrent", "refuse");
    config.wiki = true;
    config.exact = true;
    const log = [];
    const run = () => sync(config, { log: (line) => log.push(line) });
    await run();
    const expected = git("-C", "one.wiki.git", "rev-parse", "HEAD");
    for (const ref of ["HEAD", "main", "master"])
      assert.equal(git("-C", "two.wiki.git", "rev-parse", ref), expected);
    await run();
    assert.equal(log.at(-1), "one wiki: 0 ref changes");
    git("-C", "one.wiki.git", "branch", "main");
    git(
      "-C",
      "one",
      "-c",
      "user.name=A",
      "-c",
      "user.email=a@example.org",
      "commit",
      "--allow-empty",
      "-qm",
      "new wiki page",
      "--author=A <a@example.org>",
      "--no-gpg-sign",
    );
    git("-C", "one", "push", "-q", "../one.wiki.git", "main:main");
    await assert.rejects(run(), /wiki default branch conflicts/i);
    assert.equal(git("-C", "two.wiki.git", "rev-parse", "HEAD"), expected);
  },
);

test(
  "GitLab user backup keeps personal snippets without repositories and pages replies",
  { timeout: 10000 },
  async (t) => {
    const {
      git,
      config: { directory },
    } = setup(t);
    const config = {
      backup: true,
      directory,
      source: { provider: "gitlab", kind: "user", owner: "dev" },
    };
    let archive;
    let author = "dev";
    const page = (nodes, more = false) => ({
      nodes,
      pageInfo: { hasNextPage: more, endCursor: "next" },
    });
    const options = {
      log: (line) => {
        archive = line.replace("Local snippet archive ", "");
      },
      transport: async (url) => {
        if (url.pathname === "/api/v4/users")
          return Response.json([{ id: 7, username: "dev" }]);
        if (url.pathname === "/api/v4/users/7/projects")
          return Response.json([]);
        if (url.pathname === "/api/v4/snippets/23/files/HEAD/a/raw")
          return new Response("hello");
        if (url.pathname === "/api/v4/snippets/23/files/HEAD/b/raw")
          return new Response(new Uint8Array([255]));
        assert.equal(url.pathname, "/api/graphql");
        const query = url.searchParams.get("query");
        const id = "gid://gitlab/PersonalSnippet/23";
        if (query.includes("authorId")) {
          assert.match(query, /gid:\/\/gitlab\/User\/7/);
          assert.match(query, /type:\s*personal/);
          return Response.json({
            data: {
              snippets: page([
                {
                  id,
                  author: { username: author },
                  visibilityLevel: "private",
                  title: "sample",
                  blobs: page([{ path: "a" }, { path: "b" }]),
                },
              ]),
            },
          });
        }
        assert.ok(query.includes(id));
        const next = query.includes('"next"');
        const notes = page(
          [
            {
              id: "gid://gitlab/Note/" + (next ? 1 : 2),
              body: next ? "root" : "reply",
              discussion: { id: "d" },
            },
          ],
          !next,
        );
        return Response.json({ data: { snippets: page([{ id, notes }]) } });
      },
    };
    await sync(config, options);
    await sync(config, options);
    const ref = "refs/git-hosting-sync/archive";
    assert.equal(git("-C", archive, "rev-list", "--count", ref), "1");
    const data = JSON.parse(git("-C", archive, "show", ref + ":snapshot.json"));
    const [snippet] = data.resources.snippets;
    assert.equal(snippet.public, false);
    assert.equal(snippet.files[1].encoding, "base64");
    assert.equal(snippet.comments[1].parent, "1");
    assert.equal(snippet.comments[0].body, "root");
    author = "other";
    await assert.rejects(sync(config, options), /Unexpected personal snippet/);
  },
);
