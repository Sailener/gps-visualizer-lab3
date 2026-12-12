import { GpsTracker, STALE_MS, cartesianToCanvas, trailOpacity } from "./gps-core.js";

const byId = (id) => document.getElementById(id);
const tracker = new GpsTracker();
const state = { connected: false, lastReceived: performance.now(), history: [], showTrail: true,
  configuration: { objectSpeed: 300, messageFrequency: 1, receiverNoise: { enabled: true, sigma: 0.0003 } }, failure: null };
const canvases = [byId("plot"), byId("zoom")];
const sizes = new Map();
const colors = { analytical: "#f1bf6d", numerical: "#75d8ed", satellite: "#a4b5ff" };
let socket;
let retryTimer;
let retryDelay = 500;
let disposed = false;
let animation;
let lastUi = 0;

function connectionStatus(kind, text) {
  byId("status").dataset.state = kind;
  byId("status").textContent = text;
}

function currentSolution(now = performance.now()) {
  const current = tracker.current;
  return current && now - current.computedAt <= STALE_MS && current.skew <= tracker.maxSkewMs ? current : null;
}

function updateBudget() {
  const speed = state.configuration.objectSpeed;
  const movement = speed * tracker.maxSkewMs / 3600;
  const noise = state.configuration.receiverNoise;
  const sigma = noise?.enabled ? noise.sigma * 300000 : 0;
  byId("movement-budget").textContent = `За це вікно об'єкт проходить ${movement.toFixed(1)} м; шум дальності ≈ ${sigma.toFixed(0)} м.`;
}

async function loadConfiguration() {
  try {
    const response = await fetch("/gps/config", { signal: AbortSignal.timeout(6000) });
    if (!response.ok) return;
    const configuration = await response.json();
    if (Number.isFinite(configuration.objectSpeed) && configuration.objectSpeed >= 0
      && Number.isFinite(configuration.messageFrequency) && configuration.messageFrequency > 0) {
      state.configuration = configuration;
      updateBudget();
    }
  } catch {}
}

function connect() {
  clearTimeout(retryTimer);
  const old = socket;
  socket = null;
  old?.close();
  state.connected = false;
  connectionStatus("connecting", "Підключення…");
  const active = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/gps`);
  socket = active;
  active.onopen = () => {
    if (socket !== active) return;
    tracker.resetConnection();
    state.history = [];
    state.connected = true;
    state.lastReceived = performance.now();
    retryDelay = 500;
    connectionStatus("connected", "Наживо");
    loadConfiguration();
  };
  active.onmessage = ({ data }) => {
    if (socket !== active) return;
    state.lastReceived = performance.now();
    try {
      const result = tracker.process(data, performance.now());
      state.failure = result.reason ?? null;
      if (result.updated) {
        state.history.push({ created: result.solution.computedAt,
          analytical: result.solution.analytical?.position ?? null,
          numerical: result.solution.numerical.position });
        if (state.history.length > 5000) state.history.shift();
      }
    } catch { state.failure = "packet"; }
    updateUi();
  };
  active.onerror = () => {
    if (socket === active) connectionStatus("disconnected", "Емулятор недоступний");
  };
  active.onclose = () => {
    if (socket !== active || disposed) return;
    state.connected = false;
    connectionStatus("disconnected", "Немає зв'язку · повторюємо");
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(8000, retryDelay * 2);
  };
}

function updateUi(now = performance.now()) {
  const snapshot = tracker.store.snapshot(now, tracker.maxSkewMs);
  const current = currentSolution(now);
  byId("satellite-count").textContent = `${snapshot.measurements.length} / 3`;
  byId("time-spread").textContent = snapshot.skew === null ? "— мс" : `${snapshot.skew.toFixed(0)} мс`;
  byId("time-spread").style.color = snapshot.reason === "time" ? "#efc887" : "";
  const difference = current?.analytical ? Math.hypot(current.analytical.position.x - current.numerical.position.x,
    current.analytical.position.y - current.numerical.position.y) * 1000 : null;
  byId("method-difference").textContent = difference === null ? "— м" : `${difference.toFixed(1)} м`;
  byId("residual").textContent = current ? `${(current.numerical.residual * 1000).toFixed(1)} м` : "— м";
  for (const method of ["analytical", "numerical"]) {
    const result = current?.[method];
    byId(`${method}-position`).textContent = result ? `X ${result.position.x.toFixed(3)} · Y ${result.position.y.toFixed(3)} км` : "X — · Y —";
    byId(`${method}-residual`).textContent = result ? `Нев'язка: ${(result.residual * 1000).toFixed(1)} м${method === "numerical" ? ` · ітерацій: ${result.iterations}` : ""}` : "Нев'язка: —";
  }
  const status = byId("data-status");
  status.dataset.kind = "warning";
  if (!state.connected) status.textContent = "Немає нових даних. Застосунок автоматично відновлює з'єднання.";
  else if (snapshot.reason === "satellites") status.textContent = `Очікуємо свіжі вимірювання трьох супутників: ${snapshot.measurements.length} із 3.`;
  else if (snapshot.reason === "time") status.textContent = `Набір пропущено: часовий розкид ${snapshot.skew.toFixed(0)} мс перевищує ${tracker.maxSkewMs} мс.`;
  else if (state.failure === "packet") status.textContent = "Некоректний пакет вимірювань пропущено.";
  else if (state.failure === "geometry" || !current?.analytical) status.textContent = "Нестійка геометрія супутників. Очікуємо надійний аналітичний розрахунок.";
  else if (state.failure === "solver") status.textContent = "Чисельний метод не збігся; очікуємо наступний набір вимірювань.";
  else {
    const outside = [current.analytical.position, current.numerical.position].some((point) => point.x < 0 || point.x > 100 || point.y < 0 || point.y > 100);
    status.dataset.kind = outside ? "warning" : "ready";
    status.textContent = outside ? "Оцінка вийшла за межі ділянки через похибки або геометрію. Координати не обрізаються." : "Обидва методи використовують той самий узгоджений набір вимірювань.";
  }
  const rows = snapshot.measurements.map((point) => {
    const row = document.createElement("tr");
    row.title = point.id;
    for (const value of [point.id.slice(0, 8), point.x.toFixed(2), point.y.toFixed(2), point.distance.toFixed(2), Math.round(now - point.arrivedAt)]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  });
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "Очікуємо дані";
    cell.className = "muted";
    row.append(cell);
    rows.push(row);
  }
  byId("satellites").replaceChildren(...rows);
  byId("accepted-count").textContent = tracker.counters.accepted;
  byId("skipped-count").textContent = tracker.counters.skippedTime;
  byId("updated-at").textContent = tracker.current ? `Останній розрахунок: ${((now - tracker.current.computedAt) / 1000).toFixed(1)} с тому` : "Ще немає розрахунків";
  const statistics = tracker.stats.snapshot();
  byId("paired-count").textContent = statistics.samples;
  byId("stats-duration").textContent = (statistics.durationMs / 1000).toFixed(0);
  for (const [id, value] of [["step-analytical", statistics.analyticalStepRmsM], ["step-numerical", statistics.numericalStepRmsM],
    ["rms-analytical", statistics.analyticalResidualRmsM], ["rms-numerical", statistics.numericalResidualRmsM]]) {
    byId(id).textContent = value === null ? "—" : value.toFixed(1);
  }
}

function resize() {
  for (const canvas of canvases) {
    const rectangle = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(rectangle.width * ratio);
    const height = Math.round(rectangle.height * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    sizes.set(canvas, { width: rectangle.width, height: rectangle.height });
  }
}

function marker(context, point, method, size = 1, opacity = 1) {
  context.globalAlpha = opacity;
  context.strokeStyle = colors[method];
  context.fillStyle = colors[method];
  context.lineWidth = 2;
  context.beginPath();
  if (method === "analytical") {
    context.moveTo(point.x, point.y - 8 * size);
    context.lineTo(point.x + 8 * size, point.y);
    context.lineTo(point.x, point.y + 8 * size);
    context.lineTo(point.x - 8 * size, point.y);
    context.closePath();
    context.stroke();
  } else {
    context.arc(point.x, point.y, 4.5 * size, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
}

function drawGrid(context, width, height, zoom, center, half) {
  const size = Math.max(1, Math.min(width - (zoom ? 66 : 88), height - (zoom ? 50 : 72)));
  const left = (width - size) / 2;
  const top = zoom ? 12 : 22;
  const range = zoom ? half * 2 : 100;
  const minX = zoom ? center.x - half : 0;
  const minY = zoom ? center.y - half : 0;
  const divisions = zoom ? 2 : 10;
  context.fillStyle = "#0b1725";
  context.fillRect(left, top, size, size);
  context.lineWidth = 1;
  context.strokeStyle = "#24394d";
  for (let index = 0; index <= divisions; index += 1) {
    const offset = size * index / divisions;
    context.beginPath();
    context.moveTo(left + offset, top);
    context.lineTo(left + offset, top + size);
    context.moveTo(left, top + offset);
    context.lineTo(left + size, top + offset);
    context.stroke();
  }
  context.fillStyle = "#8ea8be";
  context.font = `${zoom ? 12 : 14}px Segoe UI, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  for (let index = 0; index <= divisions; index += 1) {
    const value = minX + range * index / divisions;
    context.fillText(zoom ? value.toFixed(1) : value.toFixed(0), left + size * index / divisions, top + size + 17);
    context.textAlign = "right";
    context.fillText(zoom ? (minY + range * index / divisions).toFixed(1) : (range * index / divisions).toFixed(0), left - 8, top + size - size * index / divisions);
    context.textAlign = "center";
  }
  if (!zoom) {
    context.fillText("X, км", left + size - 2, top + size + 40);
    context.fillText("Y, км", left - 12, top - 12);
  }
  return { left, top, size, minX, minY, range };
}

function renderCanvas(canvas, zoom, now) {
  const context = canvas.getContext("2d");
  const { width, height } = sizes.get(canvas);
  context.clearRect(0, 0, width, height);
  const current = currentSolution(now);
  if (zoom && !current) {
    context.fillStyle = "#91a5b8";
    context.font = "14px Segoe UI, sans-serif";
    context.textAlign = "center";
    context.fillText("Очікуємо узгоджений набір", width / 2, height / 2);
    return;
  }
  const first = current?.analytical?.position ?? current?.numerical.position ?? { x: 50, y: 50 };
  const second = current?.numerical.position ?? first;
  const center = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
  const half = Math.max(0.5, Math.abs(first.x - second.x), Math.abs(first.y - second.y));
  if (zoom) {
    const label = `Вікно ${(half * 2).toFixed(1)} × ${(half * 2).toFixed(1)} км`;
    if (byId("zoom-range").textContent !== label) byId("zoom-range").textContent = label;
  }
  const grid = drawGrid(context, width, height, zoom, center, half);
  const convert = (position) => cartesianToCanvas(position, grid.left, grid.top, grid.size, grid.minX, grid.minY, grid.range);
  context.save();
  context.beginPath();
  context.rect(grid.left, grid.top, grid.size, grid.size);
  context.clip();
  if (state.showTrail) for (const sample of state.history) {
    const opacity = trailOpacity(sample.created, now, 20000) * 0.45;
    for (const method of ["analytical", "numerical"]) if (sample[method]) marker(context, convert(sample[method]), method, 0.35, opacity);
  }
  if (!zoom) {
    const measurements = [...tracker.store.items.values()];
    if (measurements.length === 3) {
      context.strokeStyle = "#a4b5ff38";
      context.setLineDash([5, 6]);
      context.beginPath();
      for (const [index, satellite] of measurements.entries()) {
        const point = convert(satellite);
        if (index) context.lineTo(point.x, point.y); else context.moveTo(point.x, point.y);
      }
      context.closePath();
      context.stroke();
      context.setLineDash([]);
    }
    for (const satellite of measurements) {
      const point = convert(satellite);
      context.fillStyle = colors.satellite;
      context.fillRect(point.x - 4, point.y - 4, 8, 8);
    }
  }
  if (current?.analytical) marker(context, convert(current.analytical.position), "analytical");
  if (current?.numerical) marker(context, convert(current.numerical.position), "numerical");
  context.restore();
  if (!zoom) {
    context.font = "13px Consolas, monospace";
    context.fillStyle = colors.satellite;
    context.textAlign = "left";
    for (const satellite of tracker.store.items.values()) {
      const point = convert(satellite);
      const x = Math.max(grid.left + 4, Math.min(point.x + 9, grid.left + grid.size - 42));
      const y = Math.max(grid.top + 13, Math.min(point.y - 9, grid.top + grid.size - 4));
      context.fillText(satellite.id.slice(0, 4), x, y);
    }
  }
}

function draw(now) {
  tracker.store.prune(now);
  state.history = state.history.filter((sample) => now - sample.created < 20000);
  for (const canvas of canvases) renderCanvas(canvas, canvas.id === "zoom", now);
  if (now - lastUi > 200) { updateUi(now); lastUi = now; }
  animation = requestAnimationFrame(draw);
}

byId("reconnect").addEventListener("click", connect);
byId("clear-trail").addEventListener("click", () => { state.history = []; });
byId("trail-toggle").addEventListener("change", (event) => { state.showTrail = event.target.checked; });
byId("reset-stats").addEventListener("click", () => { tracker.stats.reset(); updateUi(); });
byId("skew-limit").addEventListener("input", (event) => {
  tracker.maxSkewMs = Number(event.target.value);
  byId("skew-value").textContent = `${tracker.maxSkewMs} мс`;
  updateBudget();
  updateUi();
});
const observer = new ResizeObserver(resize);
for (const canvas of canvases) observer.observe(canvas);
const healthTimer = setInterval(() => {
  const expected = 1000 / state.configuration.messageFrequency;
  if (state.connected && performance.now() - state.lastReceived > Math.max(5000, expected * 3)) connect();
}, 1000);
window.addEventListener("pagehide", () => {
  disposed = true;
  clearTimeout(retryTimer);
  clearInterval(healthTimer);
  cancelAnimationFrame(animation);
  observer.disconnect();
  socket?.close();
});
resize();
updateBudget();
connect();
animation = requestAnimationFrame(draw);
