import { Octokit } from "@octokit/rest";
import { quota } from "./quota.js";

export function githubClient(token) {
  const client = new Octokit({ auth: token });
  const run = quota(
    { dialect: "github", token, quotaDirectory: "data/git-hosting-sync" },
    "https://api.github.com",
    fetch,
  );
  client.hook.wrap("request", (request, options) =>
    run(options.method, () => request(options)),
  );
  return client;
}
