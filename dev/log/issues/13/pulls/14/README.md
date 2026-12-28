# CI audit for [issue 13](https://github.com/link-foundation/git-hosting-sync/issues/13) and [PR 14](https://github.com/link-foundation/git-hosting-sync/pull/14)

## Evidence and sequence

The [issue snapshot](issue.json) contains the entire request. The initial API lists for issue comments, sub-issues, PR conversation, inline comments and reviews were empty. [The initial PR](pr-initial.json) was a draft at 410df7e. Its empty [run list](branch-runs.json) agrees with the intentional absence of an opened trigger. The previous [PR 12](https://github.com/link-foundation/git-hosting-sync/pull/12) introduced test.yml, the scripts and a transfer-dependent release.

The first four Tests-*.log.gz files contain the complete GitHub CLI logs for the last ready run and all three main runs on 9e1e6f2 in the [history](runs.json). Use `gzip -dc Tests-52324066430.log.gz | nl -ba | sed -n '2040,2060p'` in this directory. Times below are UTC. Line numbers refer to decompressed files.

| Date and time | Evidence | Interpretation |
| --- | --- | --- |
| Dec 23 2026, 13:43 | [51346882493](https://github.com/link-foundation/git-hosting-sync/actions/runs/51346882493), line 177 | PR credentials were deliberately absent. The merge check still emitted the same transfer warning on every PR without probing any state. |
| Dec 23, 14:03 | [51350933923](https://github.com/link-foundation/git-hosting-sync/actions/runs/51350933923), lines 352–359 | The main push had the wrong repository identity for the manifest and npm returned no package. Preflight stopped before tests. These were real bootstrap prerequisites. |
| Dec 28, 14:42 | [52317880537](https://github.com/link-foundation/git-hosting-sync/actions/runs/52317880537) | Scheduled tests passed at the same SHA. A scheduled run does not exercise publishing. |
| Dec 28, 15:17–15:21 | [52324066430](https://github.com/link-foundation/git-hosting-sync/actions/runs/52324066430), [job details](main-run.json) | The issue's green run was a manual dispatch. The audit found zero vulnerabilities at line 612. Both Node versions had zero failures and skips at lines 968–970 and 1832–1834. Git emitted the initial branch hint in all six checkouts (66, 247, 453, 709, 1076, 1940). No Actions error or warning annotation appeared. |
| Dec 28, 15:18:36–15:21:01 | Line 2053 and [release metadata](release.json) | The automated version commit bf574c9 followed the tested merge. Anonymous npm verification took 136185 ms. GitHub released v0.1.0 against bf574c9. The transfer and registry setup had succeeded by then. The exact time of each administrative change is unknown. |
| Dec 28, 15:28–15:30 | Issue and draft snapshots | The issue listed one successful run and the newer release SHA. No evidence points to a failed test in that run. |
| Dec 28, 15:39–15:43 | [52328056168](https://github.com/link-foundation/git-hosting-sync/actions/runs/52328056168), [job records](superseded.json) | A new synchronize event superseded an unassigned commit run. No steps executed. GitHub returned `log not found: 161839634093`. |

## Requirements, causes and verification

1. Review every CI false pass, false failure, warning and error, including success logs. The table separates actual failures from Git hints, expected failure-path tests and skipped publishers. Replace the transfer warning with a checks-only notice, set Git's initial branch before checkout, keep actionable preflight failures on main, and remove the issue-5 push trigger. The workflow policy test verifies triggers and permissions.
2. Compare the complete JavaScript template and reuse appropriate practices throughout this codebase, including shell. The inventories and mapping below cover the comparison. The design keeps the existing trusted workflow filename and npm lock. Adding independent release workflows would split the credential and revision checks.
3. Follow the linked guide. The controls below cover its 17 principles, including explicit reasons for checks that apply only to other products. Test PR commits separately from ready runs. Never publish on a PR, scheduled check or default manual dispatch.
4. Report common failures upstream. A stub returning HEAD for the successful-run query reproduced empty security scope in the template. [Template issue 409](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/409) includes the command, workaround and proposed change. The local detector also needed a fix. [Actionlint issue 657](https://github.com/rhysd/actionlint/issues/657) already tracks the queue schema gap.
5. Deliver the code, tests, changeset and investigation together in PR 14. The patch fragment prepares 0.1.1 from 0.1.0. All verification here uses local fixtures or read-only observations. The PR does not publish a package.

## Full tree comparison

[Repository paths](repository-files.txt) cover all 77 tracked files at 410df7e. [Template paths](template-files.txt) cover all 584 files in [454b633](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/454b633e495d842b9911106d26b712f3a43e50f6). The archive listing and recursive GitHub tree matched. The comparison includes all nine workflow files, composite actions, all 83 scripts, hooks, tool configurations, locks, tests and fixtures. See also [template PR 393](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/pull/393) and the [guide at a4a44e2](https://github.com/link-assistant/hive-mind/blob/a4a44e2ff492089cdc66e0ea5d4e885906d11a1a/docs/CI-CD-BEST-PRACTICES.md).

| Template area and guide principles | Local failure mode, decision and coverage |
| --- | --- |
| release.yml, detect-code-changes, pr-comparison, simulate-fresh-merge (1, 7) | Name-only rename detection lost deleted workflow and source paths. Blanket exclusions hid executable samples. NUL-delimited diffs with rename detection off expose both paths. The base must be present in the actual [merge preview](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request). Checking only the PR head would miss integration failures. A stale merge fails before downstream checkout. Successful push comparisons must precede the push and cannot equal HEAD. Unavailable history runs everything. |
| check-file-line-limits, lint, syntax, staged formatting, required docs, links.yml (2–4, 8, 12) | Trimming whitespace undercounted files. The old check ignored shell and alternate JS/YAML suffixes. Whole-file limits, ESLint, Prettier, LF attributes, Bash syntax, hooks and shell lint now cover these inputs. The issue-1 experiment also masked CLI failures with a successful echo and could continue after failed cd. Local Markdown targets and exact required headings are checked on every run. Pinned [lychee](https://github.com/lycheeverse/lychee) verifies public README and changelog links on ready, weekly and manual checks. Historical evidence URLs remain snapshots. |
| status gates, time budgets, runner recovery (5, 10, 17) | A skipped job alone can look green. The terminal check verifies expected successes and skips against event, tier and outputs. A test compares its dependencies with every job. Only synchronize cancels superseded work. Every other run gets its own group. Releases queue serially. The longest measured test leg took 48 seconds, so the existing matrix runs after fast validation without further sharding. Jobs have explicit limits up to 30 minutes. A missing runner has no test verdict. Inspect the job list before retrying. The template's privileged workflow_run writer is unnecessary for ordinary PR supersession. |
| changeset, version-lock, package-info, release-metadata, release-publication, push helpers (6, 9, 10) | PR version checks missed root lock drift. Production moves could bypass changesets. The retry allowlist permitted dependency edits inside package files. Compare both root versions and names, require a new fragment, and compare manifest and lock contents except generated versions before accepting a retry. Only validated commits or metadata descendants on main may publish. Ruleset denials remain hard failures. |
| npm registry, wait-for-npm, preflight, GitHub release state, tarball and smoke checks (9, 16, 17) | A truthy response could be a draft, wrong tag or malformed registry record. A 429 could send maintainers to change working credentials. Check identity, public stable release, integrity and returned evidence. Separate unknown status from denied permission. Keep bounded read retries, the 23-minute propagation window and staged-version handling. Validate every tracked runtime and example in the pack list and run the CLI and ESM import from the archive. Node 24 supports [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/). |
| workflows.yml, security.yml, npm-lock-audit.yml, scanner and workflow policy helpers (11, 14, 15) | Audit previously depended on the code flag while a main documentation push could still release. Every fast job audits the only installed npm lock. Scheduled runs catch later advisories. The legacy Yarn path is retained. Gitleaks scans compressed evidence as well as sources. [Actionlint](https://github.com/rhysd/actionlint) in Docker checks embedded shell. ShellCheck covers standalone files. [Zizmor](https://docs.zizmor.sh/) runs in auditor mode. Only the known queue diagnostic is excluded and the queue policy is tested separately. Actions, scanners and hosted OS are pinned. Read-only CodeQL evaluates JS and Actions and checks SARIF locally so fork checks need no upload credentials. Release requires security and full tests at the same revision. |
| example-app, javascript-first-example, javascript-first-gate, actions and platform helpers (13) | No Docker image, Pages site, desktop app, native generator, artifact exchange, monorepo, Bun or Deno distribution exists here. Those jobs would test unrelated template products. The package runs on Node with real Git and Git LFS. Keep test fixtures in experiments, scan shipped code, and exclude experiments from distribution. No extra registry credentials or bot write access are needed for validation. |

## Reproduction

Run `npm ci --ignore-scripts`, then `node --test --test-concurrency=1 experiments/test-ci.js experiments/test-release.js`. The first five cases [failed before the corrections](regressions-before.txt). The tests use disposable Git histories and mocked providers. Rename a workflow to Markdown, return the current SHA as a previous success, change an executable sample, or set only the root lock version to 9.0.0. Each formerly lost check is now selected or the invalid input is rejected. The offline release test uses a local bare remote, real packing and substitute npm publish and gh commands. It deletes the fixture release, recovers it once and verifies an untested dependency change is refused.

[Local full run](local-test.log) used Node 26.15.1 and Git LFS 3.8.1, with 110 tests plus 15 library cases and zero skips. [Fast checks](local-fast.log) and [package validation](local-check.log) include the subsequent placeholder diagnostics refinement. Run with `CI_VERBOSE=1` to inspect change detection without logging any credentials. The GitHub runs linked on the PR are authoritative for the Node 22 and 24 matrix, CodeQL and the final revision.

## Verification on the first ready revision

A second superseded run [52328887814](https://github.com/link-foundation/git-hosting-sync/actions/runs/52328887814) had no runner or steps before the next push at 15:49. GitHub returned `log not found: 161842520289`. See the [job records](superseded-2.json).

Both runs on eaee808 passed on Dec 28 at 16:38 UTC. The [commit log](Tests-52329919962.log.gz) shows 53 passing regressions and 15 library cases. The [ready log](Tests-52329989316.log.gz) shows 110 tests and 15 library cases on each of Node 22 and 24, with zero skips. The status job explained both publishing skips. The earlier transfer warning and Git hints were absent. The initial runner waits lasted 13–14 minutes before any steps started.

Each CodeQL job still emitted three warnings. See [commit run](https://github.com/link-foundation/git-hosting-sync/actions/runs/52329919962) lines 775–776, 1624, 2055–2056 and 2904 and [ready run](https://github.com/link-foundation/git-hosting-sync/actions/runs/52329989316) lines 687–688, 1536, 2673–2674 and 3522. With only contents access, the feature endpoint returned 403. The [pinned action](https://github.com/github/codeql-action/blob/536ab0cf61cdc964bbc218ac93b5274e7c297b2c/src/feature-flags.ts#L797-L808) used empty flags, fell back to its bundled CLI and [warned about PR coverage defaults](https://github.com/github/codeql-action/blob/536ab0cf61cdc964bbc218ac93b5274e7c297b2c/src/init.ts#L334-L369).

Grant only the scanning job `security-events: read`, select full queries and opt into PR coverage explicitly. Keep uploads disabled. The template already grants access. The [sixth regression](regressions-before.txt) reproduced the missing permission at eaee808. All [16 focused cases](local-ci.log) passed after the change. To verify on GitHub inspect both new logs for warning and error annotations and check the SARIF steps and pipeline status. The PR links the final runs.

## Whole-tree CodeQL regression

The first green scans were diff-informed. The commit job logged 117 diff ranges across 35 files. With full queries and read access at 6e09abe, the warnings disappeared and the JavaScript scan detected `js/polynomial-redos` at src/git.js line 18 outside the previous diff. Both [commit](https://github.com/link-foundation/git-hosting-sync/actions/runs/52339684513/job/161883675997) and [ready](https://github.com/link-foundation/git-hosting-sync/actions/runs/52339682753/job/161883898950) jobs completed analysis successfully. The SARIF check then failed as intended.

Two overlapping repetitions in the SCP-style pattern allowed each @ to cause another scan for a missing colon. Both archive reads and mirror preparation use that one parser. Use the first path component, find the first possible separator after the username, and look for a colon after at least one host character. This preserves URL schemes, local paths, credential checks and user names containing @.

Reproduce locally on 6e09abe and bd1c43c with the same short, finite inputs. Identical source and target cause an early return via an exception before filesystem or Git activity.

```sh
node --max-old-space-size=64 --stack-size=512 --input-type=module -e '
import {mirror} from "./src/git.js";
import assert from "node:assert/strict";
for (const count of [1000, 2000, 4000, 8000]) {
 const name = ".@".repeat(count);
 const start = performance.now();
 assert.throws(() => mirror({source:name, target:name}), /identical/);
 console.log(count, (performance.now()-start).toFixed(3), "ms");
}'
```

| Repetitions | Earlier ms | Revised ms |
| --- | --- | --- |
| 1000 | 2.603 | 0.735 |
| 2000 | 7.285 | 0.114 |
| 4000 | 28.320 | 0.229 |
| 8000 | 106.357 | 0.862 |

Timings are observations on Node 26.15.1. The CodeQL gate provides the regression check without a machine-dependent speed threshold. All 55,986 strings of length one through six over the six characters `a@:/ .` resolved identically. [Mirror tests](local-mirror.log) cover repeated separators, ordinary SSH remotes, credential rejection, real Git, LFS and snapshot recovery.

On Dec 28 both gates failed at 17:03 UTC. In the [commit log](Tests-52339684513.log.gz) the finding appears at 3846 and the failed gate at 4076. In the [ready log](Tests-52339682753.log.gz) see 4154 and 5337. Each Node version passed 111 tests and 15 library cases before this fix. The gate prevented those passing results from hiding the scanner finding.
