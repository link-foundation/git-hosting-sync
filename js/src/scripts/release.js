import { isDeepStrictEqual } from "node:util";
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const read = (file) => readFileSync(file, "utf8");
const manifest = () => JSON.parse(read("package.json"));
const registry = "https://registry.npmjs.org";
const run = (bin, ...args) =>
  execFileSync(bin, args, { encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);
const levels = ["major", "minor", "patch"];

export function validatePackage() {
  const pkg = manifest();
  const lock = JSON.parse(read("package-lock.json"));
  if (
    pkg.name !== "git-hosting-sync" ||
    !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
    ![2, 3].includes(lock.lockfileVersion) ||
    [lock, lock.packages?.[""]].some(
      (value) => value?.name !== pkg.name || value.version !== pkg.version,
    )
  )
    throw Error("Inconsistent package and lock metadata");
  return pkg;
}

export function changes() {
  if (!existsSync(".changeset")) return [];
  return readdirSync(".changeset")
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((name) => {
      if (!/^[\w-]+\.md$/.test(name)) throw Error("Invalid changeset filename");
      const file = ".changeset/" + name;
      const match = read(file).match(
        /^---\r?\n"git-hosting-sync": (patch|minor|major)\r?\n---\r?\n([\s\S]+)/,
      );
      if (!match?.[2].trim()) throw Error("Invalid changeset " + file);
      return { file, level: match[1], summary: match[2].trim() };
    });
}

export function bump(version, entries) {
  if (!entries.length) return version;
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw Error("Expected major.minor.patch");
  const level = Math.min(...entries.map((e) => levels.indexOf(e.level)));
  return version
    .split(".")
    .map((n, i) => (i === level ? Number(n) + 1 : i > level ? 0 : n))
    .join(".");
}

export function pack(dry = true) {
  const [tar] = JSON.parse(
    run(
      "npm",
      "pack",
      "--ignore-scripts",
      "--json",
      ...(dry ? ["--dry-run"] : []),
    ),
  );
  const pkg = validatePackage();
  if (
    tar.name !== pkg.name ||
    tar.version !== pkg.version ||
    !Number.isSafeInteger(tar.size) ||
    tar.size <= 0 ||
    !tar.integrity?.startsWith("sha512-")
  )
    throw Error("Incomplete npm pack evidence");
  const paths = tar.files.map((f) => f.path);
  console.log(
    `Tarball ${tar.size} bytes. Largest files`,
    tar.files.sort((a, b) => b.size - a.size).slice(0, 3),
  );
  if (
    tar.size > 10 * 1024 * 1024 ||
    paths.some((p) =>
      /(^|\/)\.env|^(data|dev|experiments|scripts|js\/tests|js\/src\/scripts)\//.test(
        p,
      ),
    )
  )
    throw Error("Unsafe npm archive");
  for (const file of [
    pkg.main,
    ...Object.values(pkg.bin),
    ...git(
      "ls-files",
      "-z",
      "--",
      ":(glob)js/src/*.js",
      "examples/*.json",
      "examples/*.lino",
    )
      .split("\0")
      .filter(Boolean),
  ]) {
    if (!paths.includes(file)) throw Error("Missing packaged file " + file);
  }
  return tar;
}

async function lookup(url, headers = {}, request = fetch) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await request(url, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 404) return null;
      if (response.ok) {
        const value = await response.json();
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw Error("Unknown registry or release response");
        return value;
      }
      throw Object.assign(
        Error(
          `Registry or release state unknown. Lookup returned HTTP ${response.status}`,
        ),
        { status: response.status },
      );
    } catch (error) {
      if (
        attempt === 2 ||
        (error.status && error.status < 500 && error.status !== 429)
      )
        throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

export async function preflight(env = process.env, request = fetch) {
  const pkg = validatePackage();
  const problems = [];
  if (!pkg.repository.url.endsWith("/" + env.GITHUB_REPOSITORY + ".git"))
    problems.push(
      "Complete the transfer and match package.json repository to GITHUB_REPOSITORY",
    );
  try {
    const info = await lookup(registry + "/" + pkg.name, {}, request);
    if (info === null)
      problems.push(
        "Publish git-hosting-sync manually once, then configure npm trusted publishing for test.yml",
      );
    else if (info.name !== pkg.name)
      problems.push("npm package identity unknown");
  } catch (error) {
    problems.push("npm package availability unknown: " + error.message);
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    problems.push("Grant id-token: write");
  if (problems.length) throw Error(problems.join("\n"));
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", "npm:registry.npmjs.org");
  const token = await lookup(
    url,
    {
      Authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    },
    request,
  );
  if (!token?.value) throw Error("GitHub OIDC token unavailable");
  const check = await request(
    registry + "/-/npm/v1/oidc/token/exchange/package/" + pkg.name,
    {
      method: "POST",
      headers: { Authorization: "Bearer " + token.value },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    },
  );
  if (check.status === 429 || check.status >= 500)
    throw Error(
      "Trusted publishing status unknown (HTTP " + check.status + ")",
    );
  if (!check.ok || !(await check.json()).token)
    throw Error(
      "Configure npm trusted publishing for " +
        env.GITHUB_REPOSITORY +
        " and workflow test.yml (HTTP " +
        check.status +
        ")",
    );
}

export function validateArtifacts(published, release, version) {
  if (
    published !== null &&
    (published.name !== "git-hosting-sync" ||
      published.version !== version ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(published.dist?.integrity))
  )
    throw Error("Unknown npm version or integrity");
  if (
    release !== null &&
    (!Number.isSafeInteger(release.id) ||
      release.id <= 0 ||
      release.tag_name !== "v" + version ||
      release.draft !== false ||
      release.prerelease !== false)
  )
    throw Error("Expected a public GitHub release for v" + version);
}

// A filename allowlist alone would also accept new dependencies or scripts.
export function verifyMetadata(start, target) {
  git("merge-base", "--is-ancestor", start, target);
  const paths = git(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    start,
    target,
    "--",
  )
    .split("\0")
    .filter(Boolean);
  if (
    paths.some(
      (file) =>
        !/^((package(-lock)?\.json|CHANGELOG\.md)|\.changeset\/[\w-]+\.md)$/.test(
          file,
        ),
    )
  )
    throw Error("New source requires its own validated run");
  for (const file of ["package.json", "package-lock.json"]) {
    const withoutVersion = (ref) => {
      const data = JSON.parse(git("show", ref + ":" + file));
      delete data.version;
      if (file === "package-lock.json") delete data.packages[""].version;
      return data;
    };
    if (!isDeepStrictEqual(withoutVersion(start), withoutVersion(target)))
      throw Error("Unvalidated configuration in " + file);
  }
}

function prepare(entries, version) {
  if (!read("CHANGELOG.md").startsWith("# Changelog\n"))
    throw Error("Missing changelog heading");
  for (const file of ["package.json", "package-lock.json"]) {
    const data = JSON.parse(read(file));
    data.version = version;
    if (data.packages) data.packages[""].version = version;
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  }
  const notes = entries.map((e) => "- " + e.summary).join("\n");
  writeFileSync(
    "CHANGELOG.md",
    read("CHANGELOG.md").replace(
      "# Changelog",
      () => `# Changelog\n\n## ${version}\n\n${notes}`,
    ),
  );
  for (const e of entries) unlinkSync(e.file);
  const allowed = [
    "package.json",
    "package-lock.json",
    "CHANGELOG.md",
    ...entries.map((e) => e.file),
  ];
  git("add", "--", ...allowed);
  const staged = git("diff", "--cached", "--name-only").split("\n");
  if (
    staged.length !== allowed.length ||
    staged.some((path) => !allowed.includes(path))
  )
    throw Error("Unexpected release changes");
  git(
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    "Release v" + version,
  );
}

async function release() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const start = git("rev-parse", "HEAD");
  if (start !== process.env.GITHUB_SHA)
    throw Error("Release does not match the tested commit");
  git("diff", "--exit-code", "HEAD", "--");
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pkg = validatePackage(),
      entries = changes();
    const version = bump(pkg.version, entries),
      tag = "v" + version;
    const url = registry + "/" + pkg.name + "/" + version;
    const published = await lookup(url);
    const release = await lookup(
      "https://api.github.com/repos/" + repo + "/releases/tags/" + tag,
      { Authorization: "Bearer " + token },
    );
    validateArtifacts(published, release, version);
    if (published && release && !entries.length) {
      console.log("::notice::npm version and GitHub release already exist");
      return;
    }
    if (entries.length && (published || release))
      throw Error(
        "Planned version already exists. Reconcile release metadata before continuing.",
      );
    if (entries.length) {
      prepare(entries, version);
      verifyMetadata(start, "HEAD");
      validatePackage();
      const push = spawnSync(
        "git",
        ["push", "origin", "HEAD:refs/heads/main"],
        { encoding: "utf8" },
      );
      if (push.status !== 0) {
        const message = push.stderr ?? "";
        if (
          /GH006|GH013|rule violations/i.test(message) ||
          !/non-fast-forward|fetch first/.test(message) ||
          attempt === 3
        )
          throw Error(message);
        console.log(
          "::warning::Concurrent version push, recomputing from remote metadata",
        );
        await sleep(attempt * 1000);
        git("fetch", "origin", "main");
        verifyMetadata(start, "FETCH_HEAD");
        git("reset", "--hard", "FETCH_HEAD");
        continue;
      }
    }
    git("fetch", "origin", "main");
    git("merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD");
    git("diff", "--exit-code", "HEAD", "--");
    const tar = pack(false);
    if (!published) {
      const result = spawnSync(
        "npm",
        [
          "publish",
          tar.filename,
          "--provenance",
          "--access",
          "public",
          "--ignore-scripts",
        ],
        { encoding: "utf8" },
      );
      if (
        result.status !== 0 &&
        !/E409.*previously staged version/is.test(result.stderr)
      )
        throw Error(result.stderr);
    }
    const begin = Date.now();
    let visible = published;
    while (!visible && Date.now() - begin < 23 * 60 * 1000) {
      visible = await lookup(url);
      if (!visible) await sleep(15000);
    }
    if (!visible)
      throw Error(
        "npm visibility unknown after 23 minutes. Check registry before retrying.",
      );
    console.log(
      "Anonymous registry verification took",
      Date.now() - begin,
      "ms",
    );
    validateArtifacts(visible, release, version);
    if (visible.dist.integrity !== tar.integrity)
      throw Error("Published archive differs from the verified package");
    if (!release) {
      run(
        "gh",
        "release",
        "create",
        tag,
        "--target",
        git("rev-parse", "HEAD"),
        "--generate-notes",
      );
      const created = await lookup(
        "https://api.github.com/repos/" + repo + "/releases/tags/" + tag,
        { Authorization: "Bearer " + token },
      );
      if (!created) throw Error("GitHub release not visible after creation");
      validateArtifacts(visible, created, version);
    }
    return;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const action = process.argv[2];
  if (action === "pack") pack();
  else {
    if (
      process.env.GITHUB_ACTIONS !== "true" ||
      process.env.GITHUB_REF !== "refs/heads/main" ||
      !["push", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)
    )
      throw Error("Release requires main in GitHub Actions");
    if (action === "preflight") await preflight();
    else if (action === "publish") await release();
    else throw Error("Unknown release command");
  }
}
