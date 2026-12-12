import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { GpsTracker, MAX_SKEW_MS } from "../public/gps-core.js";

const seconds = Number(process.argv[2] ?? 180);
if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600) throw new Error("Duration must be between 10 and 3600 seconds");
const endpoint = new URL(process.env.GPS_WS ?? "ws://127.0.0.1:21701");
const configEndpoint = new URL("/config", endpoint);
configEndpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
const configResponse = await fetch(configEndpoint, { signal: AbortSignal.timeout(5000) });
if (!configResponse.ok) throw new Error("The emulator configuration is unavailable");
const configuration = await configResponse.json();
const tracker = new GpsTracker();
const observations = [];
const samples = [];
const socket = new WebSocket(endpoint);
let started;
let timer;
let progress;
let finishing = false;
const completed = new Promise((resolve, reject) => {
  socket.onopen = () => {
    started = performance.now();
    console.log(`Recording real emulator measurements for ${seconds} seconds; skew limit ${MAX_SKEW_MS} ms.`);
    timer = setTimeout(() => finish(resolve), seconds * 1000);
    progress = setInterval(() => console.log(`${Math.round((performance.now() - started) / 1000)} s: ${tracker.counters.received} packets, ${tracker.stats.samples} paired solutions`), 30000);
  };
  socket.onmessage = ({ data }) => {
    try {
      const raw = JSON.parse(String(data));
      if (samples.length < 12) samples.push(raw);
      const result = tracker.process(raw, performance.now());
      if (result.updated && result.solution.analytical) observations.push({
        receivedAt: result.solution.receivedAt, skew: result.solution.skew,
        measurements: result.snapshot.measurements.map(({ arrivedAt, ...point }) => point),
        analytical: result.solution.analytical, numerical: result.solution.numerical,
      });
    } catch {}
  };
  socket.onerror = () => {
    clearTimeout(timer);
    clearInterval(progress);
    reject(new Error("The emulator WebSocket connection failed"));
    socket.close();
  };
  socket.onclose = () => {
    if (!finishing) {
      clearTimeout(timer);
      clearInterval(progress);
      reject(new Error("The connection closed before the observation period finished"));
    }
  };
});

async function finish(resolve) {
  if (finishing) return;
  finishing = true;
  clearInterval(progress);
  socket.close();
  const result = {
    recordedAt: new Date().toISOString(), durationSeconds: (performance.now() - started) / 1000,
    maxSkewMs: MAX_SKEW_MS, configuration, counters: tracker.counters, statistics: tracker.stats.snapshot(),
    methods: { analytical: "linearized circle equations", numerical: "damped Gauss-Newton / Levenberg-Marquardt" },
    sampleMeasurements: samples,
  };
  const output = path.join(path.dirname(fileURLToPath(import.meta.url)), "../results");
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, "comparison.json"), JSON.stringify(result, null, 2));
  await writeFile(path.join(output, "observations.ndjson"), observations.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const rows = ["receivedAt,skewMs,analyticalX,analyticalY,numericalX,numericalY,analyticalResidualM,numericalResidualM"];
  for (const row of observations) rows.push([row.receivedAt, row.skew, row.analytical.position.x,
    row.analytical.position.y, row.numerical.position.x, row.numerical.position.y,
    row.analytical.residual * 1000, row.numerical.residual * 1000].join(","));
  await writeFile(path.join(output, "comparison.csv"), rows.join("\n") + "\n");
  console.log(JSON.stringify(result.statistics, null, 2));
  resolve();
}

await completed;
