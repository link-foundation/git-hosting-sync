import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { changes, validatePackage } from "./release.js";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const paths = (...args) =>
  git(...args)
    .split("\0")
    .filter(Boolean);
const files = new Set(paths("ls-files", "-z"));
const read = (file) => readFileSync(file, "utf8");
const check = (value, message) => {
  if (!value) throw Error(message);
};
const entries = changes();
const pkg = validatePackage();
for (const file of files) {
  const shell = file.endsWith(".sh") || file.startsWith(".githooks/");
  if (!shell && !/\.(?:[cm]?js|md|ya?ml)$/.test(file)) continue;
  const text = read(file);
  check(
    text.split("\n").length - Number(text.endsWith("\n")) <=
      (file.endsWith(".md") ? 2500 : 1000),
    "Oversize " + file,
  );
  if (shell) execFileSync("bash", ["-n", "--", file]);
  if (file.endsWith(".md")) {
    for (const [, target] of text.matchAll(/\]\(([^ )]+)\)/g)) {
      if (/^https?:/.test(target)) new URL(target);
      else
        check(
          existsSync(resolve(dirname(file), target.split("#")[0])),
          `Broken link ${target} in ${file}`,
        );
    }
  }
  if (file.startsWith(".github/workflows/") && /\.ya?ml$/.test(file)) {
    const workflow = parse(text);
    check(!workflow.concurrency?.queue, "Unexpected workflow queue");
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (job.concurrency?.queue !== undefined)
        check(
          name === "release" &&
            job.concurrency.queue === "max" &&
            job.concurrency["cancel-in-progress"] === false,
          "Invalid concurrency queue for " + name,
        );
      const minutes = job["timeout-minutes"];
      check(
        Number.isInteger(minutes) && minutes > 0 && minutes <= 30,
        "Missing or excessive timeout for " + name,
      );
      check(
        name === "image"
          ? job["runs-on"] === "${{ matrix.runner }}" &&
              job.strategy.matrix.runner.join(",") ===
                "ubuntu-24.04,ubuntu-24.04-arm"
          : job["runs-on"] === "ubuntu-24.04",
        "Pin the runner for " + name,
      );
      for (const step of job.steps) {
        if (!step.uses) continue;
        check(
          /(?:@[0-9a-f]{40}|@sha256:[0-9a-f]{64})$/.test(step.uses),
          "Pin " + step.uses,
        );
        if (step.uses.startsWith("actions/checkout@"))
          check(
            step.with?.["persist-credentials"] === false,
            "Disable persisted credentials",
          );
      }
    }
    for (const input of Object.values(
      workflow.on.workflow_dispatch?.inputs ?? {},
    ))
      check(
        !input.required || Object.hasOwn(input, "default"),
        "Missing dispatch default",
      );
  }
}
for (const section of [
  "Installation",
  "Synchronization",
  "Tests",
  "Publishing",
])
  check(
    read("README.md")
      .split(/\r?\n/)
      .includes("## " + section),
    "Missing " + section,
  );

if (process.env.GITHUB_EVENT_NAME === "pull_request") {
  const base = process.env.COMPARE_BASE;
  check(/^[a-f0-9]{40}$/.test(base), "Missing PR comparison base");
  git("merge-base", "--is-ancestor", base, "HEAD");
  check(
    JSON.parse(git("show", base + ":package.json")).version === pkg.version,
    "Use a changeset instead of editing version",
  );
  const changed = paths(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    "HEAD",
    "--",
  );
  if (
    changed.some(
      (p) =>
        !p.endsWith(".md") &&
        /^(?:js\/src\/|scripts\/|\.github\/workflows\/|\.githooks\/|Dockerfile$|compose\.yaml$|examples\/.*\.(?:json|lino)$|[^/]+\.[cm]?js$|package(-lock)?\.json$|yarn\.lock$)/.test(
          p,
        ),
    )
  ) {
    const added = paths(
      "diff",
      "--find-renames=100%",
      "--diff-filter=A",
      "--name-only",
      "-z",
      base,
      "HEAD",
      "--",
      ".changeset/",
    );
    check(
      entries.some((change) => added.includes(change.file)),
      "Add a new .changeset/*.md file",
    );
  }
}
