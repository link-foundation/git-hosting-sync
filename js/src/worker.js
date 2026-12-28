import { workerData } from "node:worker_threads";
import { sync } from "./sync.js";

await sync(workerData);
