import {
  collectResources,
  validateResources,
  privateResources,
  applyResources,
  syncWiki,
  wikiPlan,
} from "./resources.js";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { endpoint, isPrivate, validPart } from "./providers.js";
import {
  personalSnippets,
  readSnippets,
  backupSnippetHistory,
} from "./snippets.js";
import {
  initializeBackup,
  digest,
  prepareMirror,
  readArchive,
  snapshot,
} from "./git.js";
import { applySettings } from "./settings.js";
import { reconcile } from "./reconcile.js";

function mappings(names, from, to, config) {
  const sources = new Set();
  const targets = new Set();
  const plans = [];
  if (config.target.repo && !config.source.repo)
    throw Error("A fixed target repo requires a single source repo");
  for (const name of names) {
    const mapped = Object.hasOwn(config.rename ?? {}, name)
      ? config.rename[name]
      : name;
    const dest = to.normalize(validPart(config.target.repo ?? mapped));
    const source = from.url(name),
      target = to.url(dest);
    const key = (url) => url.replace(/\.git\/?$/, "").toLowerCase();
    if (targets.has(key(target)) || sources.has(key(source)))
      throw Error("Repository mapping collision");
    if (from.apiKey) sources.add(key(from.apiKey(name)));
    if (to.apiKey) targets.add(key(to.apiKey(dest)));
    sources.add(key(source));
    targets.add(key(target));
    const plan = { name, dest, source, target };
    if (config.wiki ?? config.backup) {
      const wiki = wikiPlan(config, plan);
      if (targets.has(key(wiki.target)) || sources.has(key(wiki.source)))
        throw Error("Wiki mapping collision");
      sources.add(key(wiki.source));
      targets.add(key(wiki.target));
    }
    plans.push(plan);
  }
  for (const url of targets)
    if (sources.has(url))
      throw Error("Destination overlaps the source inventory");
  return plans;
}

async function once(config, from, to, plan, log) {
  const { name, dest, source, target } = plan;
  const { autoFix, dryRun, exact, lfs, extraRefs, archiveBranch } = config;
  const dir = resolve(
    config.directory ?? "data/git-hosting-sync",
    digest([source, target]),
  );
  const sourceRepo = await from.lookup(name);
  if (!sourceRepo) throw Error("Source repository not found");
  const sourceApi = from.tracker(name, sourceRepo);
  const sourceId = config.source.identity ?? source;
  const data = config.source.archiveBranch
    ? readArchive(dir, source, config.source.archiveBranch)
    : config.source.snapshot
      ? JSON.parse(readFileSync(config.source.snapshot, "utf8"))
      : {
          sourceId,
          repo: sourceRepo,
          ...(sourceApi ? await sourceApi.read() : { records: [], extra: {} }),
        };
  if (!data.sourceId || !data.repo || !Array.isArray(data.records))
    throw Error("Invalid metadata archive");
  if (!config.source.archiveBranch && !config.source.snapshot)
    await collectResources(from.resources?.(name), data, config, dir);
  const confidential = data.records.some(
    (item) =>
      item.raw?.confidential ||
      item.raw?.visibility === "private" ||
      item.comments?.some(
        (note) =>
          note.raw?.internal ||
          note.raw?.confidential ||
          note.raw?.is_published === false,
      ),
  );
  const restricted =
    confidential ||
    privateResources(data) ||
    isPrivate(data.repo) ||
    (!from.gitOnly && isPrivate(sourceRepo));
  let targetRepo = await to.lookup(dest);
  const created = !targetRepo;
  if (!targetRepo) {
    log("create repository " + dest);
    if (dryRun) return;
    targetRepo = await to.create(dest, {
      ...data.repo,
      private: restricted,
      description: config.settings?.includes("description")
        ? data.repo.description
        : undefined,
    });
    if (!targetRepo) throw Error("Creation returned no repository");
  }
  if (restricted && !isPrivate(targetRepo))
    throw Error("Refusing private to public sync");
  if (config.backup) initializeBackup(target);
  const git = prepareMirror({
    localBackup: config.backup,
    sourceArchiveBranch: config.source.archiveBranch,
    reviewRefs:
      sourceApi &&
      (from.dialect === "github"
        ? "pull"
        : from.dialect === "gitlab"
          ? "merge-requests"
          : undefined),
    dir,
    source,
    target,
    metadata: data,
    archiveBranch,
    exact,
    dryRun,
    lfs,
    extraRefs,
  });
  git.update();
  // Forgejo queues post-receive processing. Even after a successful push
  // its PR endpoints can still return 404 until the repository is indexed.
  if (
    !dryRun &&
    to.dialect === "forgejo" &&
    git.branches.length &&
    targetRepo.empty
  ) {
    for (let i = 0; i < 8 && targetRepo.empty; i++) {
      await sleep(Math.min(250 * 2 ** i, 2000));
      targetRepo = await to.lookup(dest);
      if (!targetRepo) throw Error("Destination disappeared after push");
    }
    if (targetRepo.empty)
      throw Error(
        "Forgejo has not indexed the pushed branches. Retry this sync.",
      );
  }
  const defaultBranch =
    data.repo.default_branch ??
    data.repo.defaultBranch ??
    data.repo.mainbranch?.name;
  if (
    !dryRun &&
    (created || exact) &&
    defaultBranch &&
    defaultBranch !==
      (targetRepo.default_branch ?? targetRepo.mainbranch?.name) &&
    git.branches.includes(defaultBranch)
  ) {
    await to.setDefaultBranch(dest, defaultBranch);
  }
  git.prune();
  log(`${name} → ${dest}: ${git.changes.length} ref changes (backup ${dir})`);
  if (config.backup) log("Local repository " + target);
  const resources = to.resources?.(dest);
  if (resources) await applySettings(resources, targetRepo, data, config, log);
  syncWiki(config, plan, data.repo, dir, log);
  const api = to.tracker(dest, targetRepo);
  if (!api) return;
  const state = join(dir, "identities.json");
  const ledger = existsSync(state)
    ? JSON.parse(readFileSync(state, "utf8"))
    : {};
  const persist = (next) => {
    writeFileSync(state + ".tmp", JSON.stringify(next), { mode: 0o600 });
    renameSync(state + ".tmp", state);
  };
  const context = {
    log,
    dryRun,
    ledger,
    save: (key, row) => {
      ledger[key] = row;
      persist(ledger);
    },
  };
  const actions =
    data.records.length || api.catalog
      ? await reconcile({
          api,
          records: data.records,
          extra: data.extra,
          sourceId: data.sourceId,
          branches: git.branches,
          autoFix,
          dryRun,
          ledger,
          persist,
        })
      : [];
  await applyResources(resources, targetRepo, data, config, context);
  for (const action of actions) log(`${dest}: ${action}`);
}

export async function sync(config, { transport, log = console.log } = {}) {
  for (const key of ["dryRun", "autoFix", "exact", "lfs", "backup", "debug"]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean")
      throw Error(key + " must be boolean");
  }
  validateResources(config);
  if (config.source.snapshot && config.source.archiveBranch)
    throw Error("Choose a snapshot or an archive branch");
  if ((config.source.identity || config.source.snapshot) && !config.source.repo)
    throw Error(
      "An explicit source identity or snapshot requires one repository",
    );
  const defaults = {
    debug: config.debug,
    quotaDirectory: transport
      ? undefined
      : resolve(config.directory ?? "data/git-hosting-sync"),
  };
  const from = endpoint({ ...config.source, ...defaults }, transport);
  if (config.backup) {
    if (config.target) throw Error("Local backup cannot specify a target");
    config = {
      ...config,
      exact: true,
      lfs: config.lfs ?? true,
      archiveBranch: config.archiveBranch ?? "backup/metadata",
      target: { provider: "git", kind: "user", owner: "backup" },
    };
  } else if (!config.target) throw Error("Specify a target or enable backup");
  const to = endpoint({ ...config.target, ...defaults }, transport);
  if (config.backup)
    to.url = (name) =>
      resolve(
        config.directory ?? "data/git-hosting-sync",
        "repositories",
        digest([
          config.source.provider,
          config.source.web,
          config.source.owner,
          name,
        ]) + ".git",
      );
  if (to.dialect === "radicle")
    throw Error(
      "radicle-httpd is read-only. Use a radicle remote helper and archiveBranch as target",
    );
  const plans = mappings(await from.discover(), from, to, config);
  const failures = [];
  const root = resolve(config.directory ?? "data/git-hosting-sync");
  async function locked(target, run) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = join(root, digest(target) + ".lock");
    mkdirSync(lock);
    try {
      await run();
    } finally {
      rmSync(lock, { recursive: true });
    }
  }
  // User snippets exist even if the account has no repositories.
  const account =
    config.backup &&
    config.snippets !== false &&
    (from.dialect === "github" ||
      (from.dialect === "gitlab" &&
        !config.source.repo &&
        !config.source.repositories)) &&
    config.source.kind === "user" &&
    !config.source.snapshot &&
    !config.source.archiveBranch &&
    config.source.metadata !== false &&
    from.resources("gists");
  if (account) {
    const gists = from.dialect === "github";
    if (gists) config = { ...config, snippets: false };
    const snippetOwner = [from.dialect, account.owner, account.origin];
    const dir = join(root, "accounts", digest(snippetOwner) + ".git");
    try {
      await locked(dir, async () => {
        const snippets = gists
          ? await readSnippets(account)
          : await personalSnippets(account);
        initializeBackup(dir);
        backupSnippetHistory(account, snippets, dir, config.dryRun);
        snapshot(dir, {
          sourceId: account.origin + "/users/" + account.owner,
          repo: { private: true },
          records: [],
          resources: { provider: from.dialect, snippetOwner, snippets },
        });
        log((gists ? "Local gist archive " : "Local snippet archive ") + dir);
      });
    } catch (error) {
      failures.push(
        (gists ? "gists: " : "personal snippets: ") + error.message,
      );
    }
  }
  if (!account && !plans.length)
    throw Error("No source repositories discovered");
  for (const plan of plans) {
    try {
      await locked(plan.target, () => once(config, from, to, plan, log));
    } catch (error) {
      failures.push(`${plan.name}: ${error.message}`);
    }
  }
  if (failures.length) throw Error(failures.join("\n"));
}

export async function watch(
  config,
  { signal, interval = 300, ...options } = {},
) {
  if (!Number.isInteger(interval) || interval < 1 || interval > 2147483)
    throw Error("Invalid polling interval in seconds");
  while (!signal?.aborted) {
    try {
      await sync(config, options);
    } catch (error) {
      console.error(error.message);
    }
    try {
      await sleep(interval * 1000, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}
