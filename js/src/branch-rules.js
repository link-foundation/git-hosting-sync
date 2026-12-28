import { graph, pages } from "./graphql.js";

// REST exposes protection on a concrete branch. The GraphQL rule also
// covers branches that do not exist yet, including wildcard patterns.
const fields = `pattern allowsDeletions allowsForcePushes blocksCreations
  dismissesStaleReviews isAdminEnforced lockAllowsFetchAndMerge lockBranch
  requireLastPushApproval requiredApprovingReviewCount requiredDeploymentEnvironments
  requiresApprovingReviews requiresCodeOwnerReviews requiresCommitSignatures
  requiresConversationResolution requiresDeployments requiresLinearHistory
  requiresStatusChecks requiresStrictStatusChecks restrictsPushes restrictsReviewDismissals`;
const grants = {
  bypassForcePushAllowances: "bypassForcePushActorIds",
  bypassPullRequestAllowances: "bypassPullRequestActorIds",
  pushAllowances: "pushActorIds",
  reviewDismissalAllowances: "reviewDismissalActorIds",
};
const rules = (api, repo, selection) =>
  pages(api, repo.node_id, "Repository", "branchProtectionRules", selection);

export async function branchRules(api, repo) {
  const rows = await rules(
    api,
    repo,
    `id ${fields} requiredStatusChecks { context app { id } }`,
  );
  for (const row of rows) {
    for (const field of Object.keys(grants)) {
      row[field] = await pages(
        api,
        row.id,
        "BranchProtectionRule",
        field,
        "actor { ... on Node { id } }",
      );
    }
  }
  return rows;
}

export async function copyBranchRules(api, repo, data, config, log) {
  const existing = new Set(
    (await rules(api, repo, "pattern")).map((r) => r.pattern),
  );
  for (const row of data.resources.patterns) {
    if (existing.has(row.pattern)) {
      log("preserve destination protection " + row.pattern);
      continue;
    }
    const input = { repositoryId: repo.node_id };
    for (const name of fields.split(/\s+/)) {
      if (row[name] != null) input[name] = row[name];
    }
    for (const [field, key] of Object.entries(grants)) {
      if (!row[field]?.length) continue;
      if (
        !repo.owner?.node_id ||
        data.repo.owner?.node_id !== repo.owner.node_id ||
        data.resources.origin !== api.origin ||
        row[field].some((r) => !r.actor?.id)
      )
        throw Error(
          "Map branch protection actors before copying " + row.pattern,
        );
      input[key] = row[field].map((r) => r.actor.id);
    }
    if (row.requiresStatusChecks) {
      input.requiredStatusChecks = (row.requiredStatusChecks ?? []).map(
        ({ context, app }) => {
          if (app && data.resources.origin !== api.origin)
            throw Error("Map status check applications before changing hosts");
          return { context, appId: app?.id };
        },
      );
    }
    log("create protection " + row.pattern);
    if (config.dryRun) continue;
    const result = await graph(
      api,
      `mutation($input:CreateBranchProtectionRuleInput!){
      createBranchProtectionRule(input:$input){branchProtectionRule{id}}
    }`,
      { input },
    );
    if (!result.createBranchProtectionRule?.branchProtectionRule?.id)
      throw Error("Missing branch protection result");
    existing.add(row.pattern);
  }
}
