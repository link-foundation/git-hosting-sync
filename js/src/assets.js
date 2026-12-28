import { createWriteStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { digest } from "./git.js";

// Stream to a private, content-addressed file. A failed transfer cannot
// replace the previous backup or publish a partial manifest.
async function store(root, source, response, size) {
  const temp = join(root, digest(source) + ".part");
  let bytes = 0;
  const hash = createHash("sha256");
  try {
    await pipeline(
      response.body,
      new Transform({
        transform(chunk, _, done) {
          bytes += chunk.length;
          hash.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(temp, { mode: 0o600 }),
    );
    if (size != null && size !== bytes) throw Error("Incomplete attachment");
    const sha256 = hash.digest("hex");
    renameSync(temp, join(root, sha256));
    return { source, bytes, sha256 };
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function attachments(api, data, dir) {
  const assets = [];
  const root = join(dir, "assets");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { http, base, dialect } = api;
  if (dialect === "github" || dialect === "forgejo") {
    for (const release of data.extra?.releases ?? []) {
      const path =
        base + "/releases/" + encodeURIComponent(release.id) + "/assets";
      const files = await http.list(path);
      for (const file of files) {
        const url =
          (dialect === "github" ? base + "/releases/assets" : path) +
          "/" +
          encodeURIComponent(file.id);
        const response = await http.download(url);
        assets.push({
          ...(await store(root, url, response, file.size)),
          name: file.name,
          private: !!release.draft,
        });
      }
    }
  }
  if (dialect === "gitlab") {
    for (const file of await http.list(base + "/uploads")) {
      const path = base + "/uploads/" + encodeURIComponent(file.id);
      assets.push({
        ...(await store(root, path, await http.download(path), file.size)),
        name: file.filename,
      });
    }
  }
  if (dialect === "github") {
    const links = new Set();
    for (const item of data.records) {
      for (const entry of [
        item,
        ...item.comments,
        ...(item.reviews ?? []),
        ...(item.inline ?? []),
      ]) {
        for (const match of (entry.body ?? "").matchAll(
          /https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[\w.-]+(?:\/[\w.%+-]+)?/g,
        ))
          links.add(match[0]);
      }
    }
    for (const link of links)
      assets.push(await store(root, link, await http.download(new URL(link))));
  }
  return assets;
}
