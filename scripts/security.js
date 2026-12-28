import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// A successful analysis step only means the query ran. Inspect its evidence.
export function verifyReport(report, log = console.error) {
  if (
    report.version !== "2.1.0" ||
    !Array.isArray(report.runs) ||
    !report.runs.length
  )
    throw Error("Missing CodeQL runs");
  for (const run of report.runs) {
    if (run.tool?.driver?.name !== "CodeQL" || !Array.isArray(run.results))
      throw Error("Incomplete CodeQL results");
    for (const invocation of run.invocations ?? []) {
      if (!invocation.executionSuccessful)
        throw Error("CodeQL invocation failed");
      for (const notice of [
        ...(invocation.toolExecutionNotifications ?? []),
        ...(invocation.toolConfigurationNotifications ?? []),
      ]) {
        if (!["note", "none"].includes(notice.level))
          throw Error("CodeQL diagnostic: " + notice.message?.text);
      }
    }
    for (const result of run.results) {
      const location = result.locations?.[0]?.physicalLocation;
      log(
        JSON.stringify([
          result.ruleId,
          location?.artifactLocation?.uri,
          location?.region?.startLine,
          result.message?.text,
        ]),
      );
    }
    if (run.results.length)
      throw Error(`${run.results.length} CodeQL findings`);
  }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2];
  const reports = readdirSync(directory).filter((file) =>
    /\.sarif(\.json)?$/.test(file),
  );
  if (!reports.length) throw Error("No SARIF reports");
  for (const file of reports)
    verifyReport(JSON.parse(readFileSync(join(directory, file), "utf8")));
}
