#!/usr/bin/env node
import "dotenv/config";

import { parseArgs } from "node:util";
import { createService, readConfig, sync, watch, providers } from "./index.js";

const help = `git-hosting-sync --config FILE [--dry-run] [--auto-fix] [--exact] [--watch SECONDS] [--debug]

Mirror a repository, user or organization from a .lino or JSON configuration.
--backup     Make a local backup without a remote target
--dry-run    Plan without writing to either remote
--auto-fix   Remove only verified, unmodified managed duplicates
--exact      Replace and prune destination Git refs, including target-only refs
--serve      Serve /health, /status and POST /sync on the specified port
--watch      Repeat after each completed cycle, in seconds
--debug      Trace API methods and paths without credentials

Providers: ${providers.join(", ")}
See README.md for endpoint configuration, backup and recovery.`;

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", short: "c" },
      help: { type: "boolean", short: "h" },
      "dry-run": { type: "boolean" },
      "auto-fix": { type: "boolean" },
      backup: { type: "boolean" },
      exact: { type: "boolean" },
      serve: { type: "string" },
      watch: { type: "string" },
      debug: { type: "boolean" },
    },
  });
  if (values.help) console.log(help);
  else {
    if (!values.config) throw Error(help);
    const config = readConfig(values.config);
    for (const [flag, key] of Object.entries({
      "dry-run": "dryRun",
      "auto-fix": "autoFix",
      backup: "backup",
      exact: "exact",
      debug: "debug",
    })) {
      if (values[flag]) config[key] = true;
    }
    if (values.serve !== undefined) {
      const port = Number(values.serve);
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw Error("Invalid port");
      const server = createService(config, {
        interval: values.watch === undefined ? undefined : Number(values.watch),
      });
      for (const event of ["SIGINT", "SIGTERM"])
        process.once(event, () => server.shutdown());
      server.listen(port, process.env.SYNC_BIND ?? "127.0.0.1");
    } else if (values.watch !== undefined) {
      const controller = new AbortController();
      for (const event of ["SIGINT", "SIGTERM"])
        process.once(event, () => controller.abort());
      await watch(config, {
        signal: controller.signal,
        interval: Number(values.watch),
      });
    } else await sync(config);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
