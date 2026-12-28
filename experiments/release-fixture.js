// Loaded only by the isolated release CLI test. No provider requests.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
globalThis.fetch = async (url) => {
  const { name, version } = JSON.parse(readFileSync("package.json"));
  const archive = readdirSync(".").find((file) => file.endsWith(".tgz"));
  if (
    url === `https://registry.npmjs.org/${name}/${version}` &&
    existsSync(".git/published")
  ) {
    const hash = createHash("sha512")
      .update(readFileSync(archive))
      .digest("base64");
    return Response.json({
      name,
      version,
      dist: { integrity: "sha512-" + hash },
    });
  }
  if (
    url ===
      `https://api.github.com/repos/test/fixture/releases/tags/v${version}` &&
    existsSync(".git/released")
  ) {
    return Response.json({
      id: 42,
      tag_name: "v" + version,
      draft: false,
      prerelease: false,
    });
  }
  return new Response(null, { status: 404 });
};
