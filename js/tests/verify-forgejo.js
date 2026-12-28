// Run explicitly with FORGEJO=/path/to/forgejo node js/tests/verify-forgejo.js.
// A disposable SQLite instance listens only on loopback. No external account.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { sync } from "../src/index.js";
import { syncWiki } from "../src/resources.js";

test(
  process.env.VERIFY_ARCHIVE
    ? "Real hosting archive restored twice on private loopback Forgejo"
    : "Forgejo to Forgejo over HTTP with a private issue, native PR, replay and duplicate repair",
  { timeout: 90000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "local-forge-"));
    const forge = process.env.FORGEJO || "forgejo";
    const socket = createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    await new Promise((resolve) => socket.close(resolve));
    const web = "http://127.0.0.1:" + port;
    const ini = join(root, "app.ini");
    writeFileSync(
      ini,
      `RUN_USER = ${userInfo().username}
RUN_MODE = prod
[database]
DB_TYPE = sqlite3
PATH = ${root}/test.db
[security]
INSTALL_LOCK = true
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = ${web}/
DISABLE_SSH = true
[service]
DISABLE_REGISTRATION = true
[actions]
ENABLED = false
[log]
LEVEL = Error
`,
    );
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      USER: userInfo().username,
      GOMEMLIMIT: "128MiB",
      GOMAXPROCS: "1",
    };
    const opts = { cwd: root, env, encoding: "utf8" };
    const flags = ["--work-path", root, "--config", ini];
    const admin = (...args) =>
      execFileSync(forge, [...flags, ...args], opts).trim();
    let server;
    t.after(async () => {
      if (server?.exitCode === null && server.signalCode === null) {
        const ended = once(server, "exit");
        server.kill();
        await ended;
      }
      rmSync(root, { recursive: true, force: true });
    });
    admin("migrate");
    const owner = "tester";
    admin(
      "admin",
      "user",
      "create",
      "--username",
      owner,
      "--random-password",
      "--must-change-password=false",
      "--email",
      "tester@example.org",
      "--admin",
    );
    const token = admin(
      "admin",
      "user",
      "generate-access-token",
      "--username",
      owner,
      "--raw",
    );
    server = spawn(forge, [...flags, "web"], {
      ...opts,
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null)
        throw Error("Forgejo exited before startup");
      try {
        if ((await fetch(web + "/api/v1/version")).ok) break;
      } catch {
        /* starting */
      }
      await sleep(100);
    }
    async function api(path, body, method = body ? "POST" : "GET") {
      const response = await fetch(web + "/api/v1" + path, {
        method,
        headers: {
          Authorization: "token " + token,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      if (!response.ok)
        throw Error(
          method +
            " " +
            path +
            " HTTP " +
            response.status +
            " " +
            (await response.text()).slice(0, 200),
        );
      return response.json();
    }
    Object.assign(process.env, {
      HOME: root,
      GIT_CONFIG_GLOBAL: join(root, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      LOCAL_FORGE_TOKEN: token,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http." + web + "/.extraHeader",
      GIT_CONFIG_VALUE_0:
        "Authorization: Basic " +
        Buffer.from(owner + ":" + token).toString("base64"),
    });
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=A", "-c", "user.email=a@example.org", ...args],
        { cwd: root, encoding: "utf8" },
      );
    const base = {
      provider: "forgejo",
      web,
      owner,
      kind: "user",
      tokenEnv: "LOCAL_FORGE_TOKEN",
      rateLimit: { limit: 5000, seconds: 60 }, // Isolated loopback fixture.
    };
    if (process.env.VERIFY_ARCHIVE) {
      await verifyArchive(
        resolve(process.env.VERIFY_ARCHIVE),
        base,
        root,
        git,
        api,
      );
      return;
    }
    await api("/user/repos", { name: "source", private: true });
    git("init", "-q", "-b", "main", "work");
    git("-C", "work", "commit", "-qm", "first", "--allow-empty");
    git("-C", "work", "switch", "-qc", "topic");
    writeFileSync(join(root, "work", "change"), "hello");
    git("-C", "work", "add", "change");
    git("-C", "work", "commit", "-qm", "topic");
    git(
      "-C",
      "work",
      "push",
      "-q",
      web + "/tester/source.git",
      "main",
      "topic",
    );
    const src = "/repos/tester/source",
      dst = "/repos/tester/backup";
    const label = await api(src + "/labels", {
      name: "triage",
      color: "#123456",
    });
    const milestone = await api(src + "/milestones", {
      title: "First release",
    });
    const issue = await api(src + "/issues", {
      title: "Issue",
      body: "body",
      labels: [label.id],
      milestone: milestone.id,
    });
    const note = await api(src + "/issues/" + issue.number + "/comments", {
      body: "message",
    });
    for (let i = 0; i < 30 && (await api(src)).empty; i++) await sleep(250);
    assert.equal((await api(src)).empty, false);
    const pr = await api(src + "/pulls", {
      title: "Request",
      body: "text",
      labels: [label.id],
      milestone: milestone.id,
      head: "topic",
      base: "main",
    });
    await api(src + "/issues/" + pr.number + "/comments", {
      body: "discussion",
    });
    await api(src + "/branch_protections", {
      branch_name: "main",
      rule_name: "main",
      required_approvals: 1,
      enable_push: false,
    });
    const config = {
      source: { ...base, repo: "source" },
      target: { ...base, repo: "backup" },
      directory: join(root, "mirror"),
      autoFix: true,
    };
    await sync(config);
    for (const path of [src, dst]) {
      await api(path + "/wiki/new", {
        title: "Home",
        content_base64: Buffer.from(path).toString("base64"),
        message: "Initialize wiki",
      });
    }
    config.wiki = true;
    config.exact = true;
    await sync(config);
    const wikiHeads = (name) =>
      git("ls-remote", "--heads", web + "/tester/" + name + ".wiki.git");
    assert.ok(wikiHeads("source").trim());
    assert.equal(wikiHeads("source"), wikiHeads("backup"));
    const protections = await api(dst + "/branch_protections");
    assert.equal(protections.length, 1);
    assert.equal(protections[0].required_approvals, 1);
    assert.equal(protections[0].enable_push, false);
    const items = await api(dst + "/issues?type=issues&state=all");
    assert.equal(items.length, 1);
    const pulls = await api(dst + "/pulls");
    assert.equal(pulls.length, 1);
    assert.equal((await api(dst + "/labels")).length, 1);
    assert.equal((await api(dst + "/milestones")).length, 1);
    for (const item of [items[0], pulls[0]]) {
      assert.deepEqual(
        item.labels.map((row) => row.name),
        ["triage"],
      );
      assert.equal(item.milestone.title, "First release");
      assert.equal(
        (await api(dst + "/issues/" + item.number + "/comments")).length,
        1,
      );
    }
    const duplicate = { title: items[0].title, body: items[0].body };
    await api(dst + "/issues", duplicate);
    const retained = await api(dst + "/issues", duplicate);
    await api(dst + "/issues/" + retained.number + "/comments", {
      body: "local reply",
    });
    await sync(config);
    assert.deepEqual(
      (await api(dst + "/issues?type=issues&state=all"))
        .map((i) => i.number)
        .sort(),
      [items[0].number, retained.number].sort(),
    );
    await api(
      src + "/issues/" + issue.number,
      { title: "Changed", state: "closed" },
      "PATCH",
    );
    await api(
      src + "/issues/comments/" + note.id,
      { body: "new message" },
      "PATCH",
    );
    await sync(config);
    const messages = await api(
      dst + "/issues/" + items[0].number + "/comments",
    );
    assert.equal(messages.length, 1);
    assert.match(messages[0].body, /new message/);
    const edited = await api(dst + "/issues/" + items[0].number);
    assert.equal(edited.title, "Changed");
    assert.equal(edited.state, "closed");
  },
);

// Optional acceptance run against a real local archive from examples/backup.lino or examples/gitlab-backup.json.
// No hosted write credentials or remote repository creation are needed.
async function verifyArchive(archive, base, root, git, api) {
  const config = {
    source: {
      provider: "git",
      kind: "user",
      owner: "backup",
      repo: "sample",
      git: archive,
      archiveBranch: "backup/metadata",
    },
    target: { ...base, repo: "restored" },
    directory: join(root, "restore"),
    exact: true,
  };
  const manifest = JSON.parse(
    git("-C", archive, "show", "backup/metadata:snapshot.json"),
  );
  const dst = "/repos/tester/restored";
  const url = base.web + "/tester/restored.git";
  await api("/user/repos", { name: "restored", private: true });
  const log = [];
  for (let pass = 1; pass <= 2; pass++) {
    log.length = 0;
    await sync(config, { log: (line) => log.push(line) });
    const refs = git("ls-remote", "--refs", url, "refs/heads/*", "refs/tags/*")
      .trim()
      .split("\n");
    assert.deepEqual(
      Object.fromEntries(refs.map((line) => line.split("\t").reverse())),
      manifest.refs,
    );
    if (manifest.resources.provider === "gitlab") {
      const rules = await api(dst + "/branch_protections");
      assert.equal(rules.length, 1);
      assert.equal(rules[0].rule_name, "main");
      assert.equal(
        rules[0].enable_push,
        false,
        "Maintainer-only pushes must not become general writes",
      );
      console.log("Verified restricted direct pushes on main");
    }
    const issues = await api(dst + "/issues?type=issues&state=all&limit=50");
    const pulls = await api(dst + "/pulls?state=all&limit=50");
    const records = issues.concat(pulls);
    assert.equal(records.length, manifest.records.length);
    let replies = 0;
    for (const record of manifest.records) {
      const historical = record.type === "pull" && record.state === "closed";
      const item = records.find((r) =>
        r.body.includes("Mirrored from " + record.url + " "),
      );
      assert.ok(item, "Missing record " + record.number);
      assert.equal(item.title, (historical ? "[PR] " : "") + record.title);
      assert.equal(item.state, record.state);
      assert.equal(pulls.includes(item), record.type === "pull" && !historical);
      assert.deepEqual(
        item.labels.map((r) => r.name).sort(),
        record.raw.labels.map((r) => r.name ?? r).sort(),
      );
      const rows = await api(
        dst + "/issues/" + item.number + "/comments?limit=50",
      );
      assert.equal(rows.length, record.comments.length);
      for (const c of record.comments) {
        assert.ok(
          rows.some((r) => r.body.includes(c.body)),
          "Missing comment " + c.number,
        );
        replies++;
      }
    }
    if (pass === 2) {
      assert.ok(log.some((line) => line.includes("0 ref changes")));
      assert.deepEqual(
        log.filter((line) =>
          /restored: (create|update|remove|preserve)/.test(line),
        ),
        [],
      );
    }
    console.log(
      "Pass",
      pass,
      "verified",
      refs.length,
      "refs,",
      issues.length,
      "issues,",
      pulls.length,
      "native pull requests and",
      replies,
      "replies",
    );
  }
  if (process.env.VERIFY_GITHUB_WIKI === "1") {
    await api(dst + "/wiki/new", {
      title: "Home",
      content_base64: "SG9tZQ==",
      message: "Initialize wiki",
    });
    const source = "https://github.com/gollum/gollum.git";
    const target = join(root, "sample.git");
    const directory = join(root, "wiki");
    syncWiki(
      { ...config, backup: true, wiki: true },
      { source, target, name: "gollum" },
      {},
      directory,
      console.log,
    );
    const wiki = target.replace(/\.git$/, ".wiki.git");
    git("-C", wiki, "fsck", "--full");
    const heads = (remote) => git("ls-remote", "--heads", remote).trim();
    const expected = heads("https://github.com/gollum/gollum.wiki.git");
    assert.ok(expected);
    assert.equal(heads(wiki), expected);
    for (let pass = 1; pass <= 2; pass++)
      syncWiki(
        { ...config, wiki: true },
        { source: target, target: url, name: "restored" },
        {},
        join(root, "wiki-replay"),
        console.log,
      );
    const restored = base.web + "/tester/restored.wiki.git";
    const sourceHead = git("ls-remote", wiki, "HEAD").split("\t")[0];
    assert.equal(sourceHead, expected.split("\t")[0]);
    assert.equal(git("ls-remote", restored, "HEAD").split("\t")[0], sourceHead);
    for (const line of expected.split("\n"))
      assert.ok(heads(restored).split("\n").includes(line));
    console.log("Verified GitHub wiki history", expected);
  }
}
