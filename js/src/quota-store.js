import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

// Reserve before dispatch. Processes sharing the cache cannot independently
// spend the same budget. Never put an API token, request URL or body on disk.
export function quotaStore(directory, origin) {
  if (!directory) return;
  const dir = join(directory, "quotas");
  const file = join(
    dir,
    createHash("sha256").update(origin).digest("hex") + ".json",
  );
  const lock = file + ".lock";
  return {
    acquire(state) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        mkdirSync(lock);
      } catch (error) {
        if (error.code === "EEXIST")
          throw Error("Quota is locked by another writer: " + lock, {
            cause: error,
          });
        throw error;
      }
      try {
        if (existsSync(file)) {
          const { events, until, server } = JSON.parse(
            readFileSync(file, "utf8"),
          );
          if (!Array.isArray(events) || !Number.isFinite(until))
            throw Error("Corrupt quota state");
          Object.assign(state, { events, until, server });
        }
      } catch (error) {
        rmdirSync(lock);
        throw error;
      }
    },
    persist({ events, until, server }) {
      writeFileSync(file + ".tmp", JSON.stringify({ events, until, server }), {
        mode: 0o600,
      });
      renameSync(file + ".tmp", file);
    },
    release() {
      rmdirSync(lock);
    },
  };
}
