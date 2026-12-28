import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  renameSync,
  cpSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/test.yml", "utf8"));
function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ci-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  write(".github/workflows/old.yml", "name: old\n");
  write("index.js", "export default 0;\n");

  writeFileSync(join(cwd, "gh"), '#!/bin/sh\nprintf "%s\\n" "$GREENS"\n', {
    mode: 0o755,
  });
  const base = commit();
  git("update-ref", "refs/remotes/origin/main", base);
  const detect = (options = {}) => {
    const output = join(cwd, ".git", "output");
    write(".git/output", "");
    execFileSync("bash", [resolve("scripts/changes.sh")], {
      cwd,
      env: {
        ...process.env,
        PATH: cwd + ":" + process.env.PATH,
        GITHUB_EVENT_NAME: "pull_request",
        BASE_BRANCH: "main",
        ACTION: "synchronize",
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "a/b",
        ...options,
      },
    });
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
  };
  return { cwd, write, commit, base, detect, git };
}
test("a workflow renamed to documentation still runs workflow and code checks", (t) => {
  const { cwd, commit, detect } = repository(t);
  renameSync(join(cwd, ".github/workflows/old.yml"), join(cwd, "old.md"));
  commit();
  const result = detect();
  assert.equal(result.workflow, "true");
  assert.equal(result.code, "true");
  assert.equal(result.full, "false");
});
test("production pushes skip same-SHA greens and always audit and test", (t) => {
  const { base, write, commit, detect } = repository(t);
  write("README.md", "# Docs");

  const before = commit();
  write("README.md", "# More docs");
  const head = commit();
  const options = {
    GITHUB_EVENT_NAME: "push",
    BEFORE: before,
    GREENS: head + "\n" + base,
  };
  const result = detect(options);
  assert.equal(result.base, base);
  assert.equal(result.code, "true");
  assert.equal(result.full, "true");
  assert.equal(detect({ ...options, GREENS: "" }).workflow, "true");
});
test("markdown-only ready checks remain cheap, shell and sample scripts are executable inputs", (t) => {
  const { write, commit, detect, cwd } = repository(t);

  write("README.md", "docs");
  commit();
  assert.equal(detect({ ACTION: "ready_for_review" }).code, "false");
  write(
    ".gitkeep",
    "# .gitkeep file auto-generated at 2026-12-28T15:29:43.861Z for PR creation at branch work for issue https://github.com/test/repo/issues/13",
  );
  commit();
  assert.equal(detect().code, "false");
  mkdirSync(join(cwd, "js/tests"), { recursive: true });
  write("js/tests/sample-test.js", "bad syntax");
  commit();
  assert.equal(detect().code, "true");
  write("check.sh", "exit 1");
  commit();
  assert.equal(detect().workflow, "true");
});
test("an executable placeholder never bypasses validation", (t) => {
  const { write, commit, detect, git } = repository(t);
  write(".gitkeep", "");
  commit();
  assert.equal(detect().code, "false");
  git("update-index", "--chmod=+x", ".gitkeep");
  git("commit", "-qm", "executable marker");
  assert.equal(detect().code, "true");
});
test("workflow runs on main and PRs receive no unconditional credential warnings", () => {
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.doesNotMatch(
    JSON.stringify(workflow),
    /::warning::Verify the transfer/,
  );
  const audit = workflow.jobs.fast.steps.find((step) =>
    step.run?.includes("npm audit"),
  );
  assert.ok(audit && !audit.if);
});
test("quality rejects inconsistent lock metadata, shell overflow and moved production files without a fragment", (t) => {
  const { cwd, write, commit, git } = repository(t);
  git("rm", "-q", ".github/workflows/old.yml");
  for (const path of [
    "js/src/scripts",
    "package.json",
    "package-lock.json",
    "CHANGELOG.md",
  ])
    cpSync(path, join(cwd, path), { recursive: true });
  write(
    "README.md",
    "## Installation\n## Synchronization\n## Tests\n## Publishing\n",
  );
  symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "dir");
  const base = commit();
  const quality = () =>
    spawnSync(process.execPath, ["js/src/scripts/quality.js"], {
      cwd,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        COMPARE_BASE: base,
      },
      encoding: "utf8",
    });
  const clean = quality();
  assert.equal(clean.status, 0, clean.stderr);
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  lock.packages[""].version = "9.0.0";
  write("package-lock.json", JSON.stringify(lock));
  assert.match(quality().stderr, /lock metadata/i);
  git("restore", "package-lock.json");
  write("long.sh", "echo ok\n" + "\n".repeat(1000));
  git("add", "long.sh");
  assert.match(quality().stderr, /Oversize long.sh/);
  git("rm", "-qf", "long.sh");
  git("mv", "index.js", "archive.md");
  commit();
  assert.match(quality().stderr, /Add a new .changeset/);
});

import { verify } from "../src/scripts/status.js";
import { verifyReport } from "../src/scripts/security.js";
test("pipeline status covers every job and rejects unexplained skips, failures and cancellations", () => {
  const jobs = workflow.jobs;
  const names = Object.keys(jobs).filter((name) => name !== "status");
  assert.deepEqual(jobs.status.needs.toSorted(), names.toSorted());
  const all = Object.fromEntries(
    names.map((name) => [name, { result: "success" }]),
  );
  all.detect.outputs = { code: "true", workflow: "false", full: "true" };
  verify(all, "push", "", true);
  for (const name of names) {
    for (const result of ["skipped", "failure", "cancelled"]) {
      assert.throws(() =>
        verify({ ...all, [name]: { ...all[name], result } }, "push", "", true),
      );
    }
  }
  all.preflight.result = all.release.result = "skipped";
  verify(all, "schedule", "", false);
  verify(all, "workflow_dispatch", "", false);
  all.image.result = all.full.result = "skipped";
  assert.throws(() => verify(all, "pull_request", "ready_for_review", false));
  all.detect.outputs.full = "false";
  verify(all, "pull_request", "synchronize", false);
  all.detect.outputs.code = "false";
  all.security.result = "skipped";
  verify(all, "pull_request", "synchronize", false);
  delete all.detect.outputs.code;
  assert.throws(() => verify(all, "pull_request", "synchronize", false));
});
test("CodeQL can read feature settings without write or upload permissions", () => {
  const job = workflow.jobs.security;
  assert.deepEqual(job.permissions, {
    contents: "read",
    "security-events": "read",
  });
  assert.equal(job.env.CODEQL_ACTION_FILE_COVERAGE_ON_PRS, "true");
  assert.equal(job.env.CODEQL_ACTION_DIFF_INFORMED_QUERIES, "false");
  const analyze = job.steps.find((step) =>
    step.uses?.startsWith("github/codeql-action/analyze@"),
  );
  assert.equal(analyze.with.upload, "never");
});
test("security gate rejects missing reports, unsuccessful analyses and findings", () => {
  const run = { tool: { driver: { name: "CodeQL" } }, results: [] };
  const report = { version: "2.1.0", runs: [run] };
  verifyReport(report);
  assert.throws(() => verifyReport({ ...report, runs: [] }));
  run.invocations = [{ executionSuccessful: false }];
  assert.throws(() => verifyReport(report));
  run.invocations[0].executionSuccessful = true;
  run.results.push({ ruleId: "fixture" });
  const findings = [];
  assert.throws(() => verifyReport(report, (line) => findings.push(line)));
  assert.match(findings[0], /fixture/);
});

test(
  "offline release publishes once, recovers a missing GitHub release and refuses unaudited dependencies",
  { timeout: 30000 },
  (t) => {
    const { cwd, git, write, commit } = repository(t);
    write(".gitignore", "*.tgz\n");
    for (const path of [
      "js/src/scripts",
      "package.json",
      "package-lock.json",
      "CHANGELOG.md",
    ])
      cpSync(path, join(cwd, path), { recursive: true });
    const pkg = JSON.parse(readFileSync("package.json"));
    write(pkg.main, "export default 0;");
    for (const path of Object.values(pkg.bin))
      write(path, "#!/usr/bin/env node\n");
    mkdirSync(join(cwd, ".changeset"));
    write(
      ".changeset/test.md",
      '---\n"git-hosting-sync": patch\n---\n\nTest.\n',
    );
    const start = commit();
    git("init", "--bare", "-q", "-b", "main", ".git/remote");
    git("remote", "add", "origin", join(cwd, ".git/remote"));
    git("push", "-q", "origin", "main");
    const bin = join(cwd, ".git/bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh
case "$1" in
pack) PATH="$ORIGINAL_PATH" exec npm "$@" ;;
publish) echo "$*" >> .git/published ;;
*) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "$*" >> .git/released\n', {
      mode: 0o755,
    });
    const run = (command, args = []) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          resolve("js/tests/release-fixture.js"),
          ...command,
          ...args,
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: bin + ":" + process.env.PATH,
            ORIGINAL_PATH: process.env.PATH,
            GITHUB_ACTIONS: "true",
            GITHUB_REF: "refs/heads/main",
            GITHUB_SHA: git("rev-parse", "HEAD"),
            GITHUB_REPOSITORY: "test/fixture",
            GITHUB_EVENT_NAME: "push",
            GH_TOKEN: "fixture",
          },
        },
      );
    const publish = () => {
      const result = run(["js/src/scripts/release.js", "publish"]);
      assert.equal(result.status, 0, result.stderr);
    };
    publish();
    const release = git("rev-parse", "HEAD");
    assert.notEqual(release, start);
    assert.equal(git("rev-parse", "origin/main"), release);
    rmSync(join(cwd, ".git/released"));
    publish();
    publish();
    const lines = (file) =>
      readFileSync(join(cwd, ".git", file), "utf8")
        .trim()
        .split("\n");
    assert.equal(lines("published").length, 1);
    assert.equal(lines("released").length, 1);
    assert.ok(lines("released")[0].includes("--target " + release));
    assert.equal(git("rev-parse", "HEAD"), release);
    write(
      "package.json",
      JSON.stringify({ ...pkg, dependencies: { newDependency: "1.0.0" } }),
    );
    commit();
    const result = run(
      [
        "--input-type=module",
        "-e",
        'import {verifyMetadata} from "./js/src/scripts/release.js";verifyMetadata(process.argv[1],"HEAD")',
      ],
      [start],
    );
    assert.match(result.stderr, /Unvalidated configuration in package.json/);
  },
);
