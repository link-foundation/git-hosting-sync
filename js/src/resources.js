import { branchRules } from "./branch-rules.js";
import { readDiscussions, linkTasks } from "./tasks.js";
import { join } from "node:path";
import { protections, settings } from "./settings.js";
import { projects, copyProjects } from "./projects.js";
import {
  readSnippets,
  copySnippets,
  backupSnippetHistory,
} from "./snippets.js";
import { mirror, initializeBackup, digest } from "./git.js";
import { attachments } from "./assets.js";

export function validateResources(config) {
  settings(config);
  for (const flag of ["wiki", "projects", "snippets", "assets", "discussions"])
    if (config[flag] !== undefined && typeof config[flag] !== "boolean")
      throw Error(flag + " must be boolean");
}

export async function collectResources(api, data, config, dir) {
  if (!api) return;
  const { dialect, owner, user } = api;
  const resources = { provider: dialect };
  if (
    dialect === "github" &&
    (config.discussions ?? (config.backup && data.repo.has_discussions))
  )
    data.records.push(...(await readDiscussions(api, data.repo)));
  if (settings(config).includes("branchProtection")) {
    resources.branches = await protections(api);
    if (dialect === "github" && api.authenticated && data.repo.node_id) {
      resources.origin = api.origin;
      resources.patterns = await branchRules(api, data.repo);
    }
  }
  if (
    config.projects ??
    (config.backup &&
      ((dialect === "github" && data.repo.has_projects && api.authenticated) ||
        (dialect === "gitlab" && data.repo.issues_enabled !== false)))
  )
    resources.projects = await projects(api, data.repo);
  if (
    config.snippets ??
    (config.backup &&
      ((dialect === "github" && user) ||
        (dialect === "gitlab" && data.repo.snippets_enabled !== false)))
  ) {
    resources.snippets = await readSnippets(api);
    if (config.backup)
      backupSnippetHistory(api, resources.snippets, dir, config.dryRun);
    if (dialect === "github")
      resources.snippetOwner = ["github", owner, api.origin];
  }
  if (config.assets ?? config.backup)
    resources.assets = await attachments(api, data, dir);
  data.resources = resources;
}

export function privateResources({ resources }) {
  return (
    resources?.snippets?.some(
      (s) => !s.public || s.comments?.some((n) => n.internal || n.confidential),
    ) ||
    resources?.projects?.some((p) => p.public === false) ||
    resources?.assets?.some((a) => a.private)
  );
}

export async function applyResources(api, repo, data, config, context) {
  if (!api) return;
  await linkTasks(api, data, context);
  if (config.snippets !== false) await copySnippets(api, data, context);
  if (config.projects !== false) await copyProjects(api, repo, data, context);
}

function wikiUrl(template, owner, name, git) {
  return template
    ? template
        .replaceAll("{owner}", () => owner)
        .replaceAll("{repo}", () => name)
    : git.replace(/\.git\/?$/, "") + ".wiki.git";
}
export function wikiPlan(config, plan) {
  const { source, target } = config;
  const from = wikiUrl(source.wikiGit, source.owner, plan.name, plan.source);
  const to = wikiUrl(target.wikiGit, target.owner, plan.dest, plan.target);
  return { source: from, target: to };
}

export function syncWiki(config, plan, repo, dir, log) {
  const enabled =
    config.wiki ?? (config.backup && (repo.has_wiki || repo.wiki_enabled));
  if (!enabled) return;
  const { source, target } = wikiPlan(config, plan);
  if (config.backup) initializeBackup(target);
  const result = mirror({
    wiki: true,
    localBackup: config.backup,
    source,
    target,
    dir: join(dir, "wiki-" + digest(source)),
    exact: config.exact,
    dryRun: config.dryRun,
    lfs: config.lfs,
  });
  log(plan.name + " wiki: " + result.changes.length + " ref changes");
}
