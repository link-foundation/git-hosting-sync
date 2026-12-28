import { copyBranchRules } from "./branch-rules.js";
const enc = encodeURIComponent;
const enabled = (value) => value?.enabled ?? value ?? false;
const fields = [
  "description",
  "homepage",
  "has_issues",
  "has_projects",
  "has_wiki",
  "allow_squash_merge",
  "allow_merge_commit",
  "allow_rebase_merge",
  "delete_branch_on_merge",
];

export function settings(config) {
  const selected = config.settings ?? ["branchProtection"];
  if (
    !Array.isArray(selected) ||
    selected.some((key) => !["branchProtection", ...fields].includes(key))
  )
    throw Error("Unknown or unsafe repository setting");
  return selected;
}

export async function protections({ dialect, http: { list, call }, base }) {
  if (dialect === "gitlab") return list(base + "/protected_branches");
  if (dialect === "forgejo") return list(base + "/branch_protections");
  if (dialect === "bitbucket") return list(base + "/branch-restrictions");
  if (dialect !== "github") return [];
  const result = [];
  for (const { name } of await list(base + "/branches", { protected: true })) {
    try {
      const raw = await call(base + "/branches/" + enc(name) + "/protection");
      result.push({ ...raw, name });
    } catch (error) {
      // Ruleset-only branches have no classic protection object.
      if (error.status !== 404) throw error;
    }
  }
  for (const row of await list(base + "/rulesets", {
    includes_parents: false,
  })) {
    if (row.target === "branch")
      result.push({
        ruleset: await call(base + "/rulesets/" + enc(row.id)),
        name: row.name,
      });
  }
  return result;
}

function actors(value) {
  if (!value) return null;
  return {
    users: (value.users ?? []).map((u) => u.login),
    teams: (value.teams ?? []).map((t) => t.slug),
    apps: (value.apps ?? []).map((a) => a.slug),
  };
}

// Only GitLab's Developer role permits ordinary writers to push. A
// maintainer-only grant has no portable equivalent. When translating it
// prefer a PR-only branch over granting direct access to every writer.
function directPush(row, dialect) {
  if (dialect === "gitlab") return gitlab(row).push_access_level === 30;
  if (dialect === "forgejo")
    return !!row.enable_push && !row.enable_push_whitelist;
  return (
    !row.required_pull_request_reviews &&
    !row.restrictions &&
    !enabled(row.lock_branch)
  );
}

function github(row, dialect) {
  const checks = row.required_status_checks;
  const reviews = row.required_pull_request_reviews;
  const common = {
    required_status_checks: checks
      ? { strict: checks.strict, contexts: checks.contexts ?? [] }
      : null,
    enforce_admins: enabled(row.enforce_admins),
    required_pull_request_reviews: reviews
      ? {
          dismiss_stale_reviews: reviews.dismiss_stale_reviews,
          require_code_owner_reviews: reviews.require_code_owner_reviews,
          required_approving_review_count:
            reviews.required_approving_review_count,
          require_last_push_approval: reviews.require_last_push_approval,
          dismissal_restrictions:
            actors(reviews.dismissal_restrictions) ?? undefined,
          bypass_pull_request_allowances:
            actors(reviews.bypass_pull_request_allowances) ?? undefined,
        }
      : null,
    restrictions: actors(row.restrictions),
  };
  for (const key of [
    "required_linear_history",
    "allow_force_pushes",
    "allow_deletions",
    "block_creations",
    "required_conversation_resolution",
    "lock_branch",
    "allow_fork_syncing",
  ])
    if (row[key] != null) common[key] = enabled(row[key]);
  if (dialect === "forgejo") {
    common.allow_force_pushes = !!row.enable_force_push;
    if (row.required_approvals)
      common.required_pull_request_reviews = {
        required_approving_review_count: row.required_approvals,
      };
    if (row.enable_status_check)
      common.required_status_checks = {
        strict: true,
        contexts: row.status_check_contexts,
      };
  }
  if (dialect === "gitlab" || dialect === "forgejo") {
    if (!directPush(row, dialect)) {
      common.required_pull_request_reviews ??= {
        required_approving_review_count: 0,
      };
      common.enforce_admins = true;
      common.allow_force_pushes = false;
    }
    if (dialect === "gitlab" && row.code_owner_approval_required) {
      common.required_pull_request_reviews = {
        required_approving_review_count: 1,
        require_code_owner_reviews: true,
      };
    }
  }
  return common;
}

function gitlab(row) {
  const data = {
    name: row.name,
    allow_force_push: !!row.allow_force_push,
    code_owner_approval_required: row.code_owner_approval_required,
  };
  for (const action of ["push", "merge", "unprotect"]) {
    const rules = row[action + "_access_levels"];
    if (!rules?.length) continue;
    if (
      rules.some(
        (r) => r.user_id || r.group_id || r.deploy_key_id || r.member_role_id,
      )
    )
      throw Error("Map GitLab access principals before migrating " + row.name);
    data[action + "_access_level"] = Math.max(
      ...rules.map((r) => r.access_level),
    );
  }
  return data;
}

function forge(row, dialect) {
  if (dialect === "forgejo") {
    const { created_at, updated_at, ...body } = row;
    void created_at;
    void updated_at;
    return body;
  }
  const count =
    row.required_pull_request_reviews?.required_approving_review_count;
  const push = directPush(row, dialect);
  return {
    branch_name: row.name,
    rule_name: row.name,
    enable_push: push,
    enable_force_push:
      push && enabled(row.allow_force_pushes ?? row.allow_force_push),
    required_approvals: count ?? 0,
    enable_status_check: !!row.required_status_checks,
    status_check_contexts: row.required_status_checks?.contexts ?? [],
  };
}

function identity(row) {
  if (row.ruleset) return "ruleset/" + row.name;
  if (row.kind) return row.kind + "/" + (row.pattern ?? row.branch_type);
  return row.name ?? row.rule_name ?? row.branch_name;
}

export async function applySettings(api, repo, data, config, log) {
  const {
    base,
    dialect,
    http: { call },
  } = api;
  const selected = settings(config);
  const patch = {};
  for (const key of fields)
    if (
      selected.includes(key) &&
      data.repo[key] != null &&
      data.repo[key] !== repo[key] &&
      (key === "description" || ["github", "forgejo"].includes(dialect))
    )
      patch[key] = data.repo[key];
  if (Object.keys(patch).length) {
    log("settings " + Object.keys(patch).join(", "));
    if (!config.dryRun)
      await call(base, dialect === "gitlab" ? "PUT" : "PATCH", patch);
  }
  const { branches = [], provider } = data.resources ?? {};
  if (!selected.includes("branchProtection")) return;
  const nativePatterns =
    dialect === "github" && data.resources?.patterns?.length;
  if (nativePatterns) await copyBranchRules(api, repo, data, config, log);
  if (!branches.length) return;
  const existing = new Set((await protections(api)).map(identity));
  for (const row of branches) {
    if (nativePatterns && !row.ruleset) continue;
    const name = identity(row);
    if (!name) throw Error("Missing protection identity");
    if (existing.has(name)) {
      log("preserve destination protection " + name);
      continue;
    }
    let path,
      body,
      method = "POST";
    if (row.ruleset && dialect === "github") {
      path = "/rulesets";
      const { name, target, enforcement, bypass_actors, conditions, rules } =
        row.ruleset;
      if (
        bypass_actors?.length &&
        (!api.origin ||
          data.resources.origin !== api.origin ||
          !repo.owner?.node_id ||
          data.repo.owner?.node_id !== repo.owner.node_id)
      )
        throw Error(
          "Map ruleset bypass actors before changing hosts or owners",
        );
      body = { name, target, enforcement, bypass_actors, conditions, rules };
    } else if (row.ruleset || (row.kind && dialect !== "bitbucket")) {
      log("archive only protection " + name);
      continue;
    } else if (dialect === "github" && !name.includes("*")) {
      path = "/branches/" + enc(name) + "/protection";
      method = "PUT";
      body = github(row, provider);
    } else if (dialect === "gitlab") {
      path = "/protected_branches";
      body =
        provider === "gitlab"
          ? gitlab(row)
          : {
              name,
              allow_force_push: enabled(row.allow_force_pushes),
              push_access_level: 0,
              merge_access_level: 40,
            };
    } else if (dialect === "forgejo") {
      path = "/branch_protections";
      body = forge(row, provider);
    } else if (dialect === "bitbucket" && row.kind) {
      path = "/branch-restrictions";
      const {
        kind,
        pattern,
        branch_match_kind,
        branch_type,
        value,
        users,
        groups,
      } = row;
      body = {
        kind,
        pattern,
        branch_match_kind,
        branch_type,
        value,
        users,
        groups,
      };
    } else {
      log("archive only protection " + name);
      continue;
    }
    log("create protection " + name);
    if (!config.dryRun) {
      await call(base + path, method, body);
      if (method === "PUT" && enabled(row.required_signatures))
        await call(
          base + "/branches/" + enc(name) + "/protection/required_signatures",
          "POST",
        );
    }
    existing.add(name);
  }
}
