import { pathToFileURL } from "node:url";

export function verify(results, event, action, publish) {
  const { code, full, workflow } = results.detect.outputs;
  const pr = event === "pull_request";
  const commit = pr && action === "synchronize";
  if (
    ![code, full, workflow].every((flag) => ["true", "false"].includes(flag)) ||
    full !== String(!commit) ||
    (!pr && code !== "true")
  )
    throw Error("Missing or contradictory change detection outputs");
  const expected = {
    detect: true,
    fast: true,
    security: code === "true",
    image: !commit && code === "true",
    full: !commit && code === "true",
    preflight: publish,
    release: publish,
  };
  const errors = [];
  for (const [name, required] of Object.entries(expected)) {
    const result = results[name]?.result;
    const wanted = required ? "success" : "skipped";
    if (result !== wanted)
      errors.push(`${name} was ${result}, expected ${wanted}`);
  }
  if (errors.length) throw Error(errors.join("\n"));
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  verify(
    JSON.parse(process.env.RESULTS),
    process.env.GITHUB_EVENT_NAME,
    process.env.ACTION,
    process.env.PUBLISH === "true",
  );
  if (process.env.PUBLISH !== "true")
    console.log(
      "::notice::Checks only. Publishing and credential preflight were skipped.",
    );
}
