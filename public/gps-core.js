export const MAX_SKEW_MS = 750;
export const STALE_MS = 2500;
export const LIGHT_SPEED_KM_MS = 300;

export function parseMeasurement(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || typeof data !== "object" || typeof data.id !== "string" || !data.id.length
    || data.id.length > 128 || ![data.x, data.y, data.sentAt, data.receivedAt].every(Number.isFinite)
    || data.x < 0 || data.x > 100 || data.y < 0 || data.y > 100 || data.receivedAt < data.sentAt) {
    throw new Error("Некоректне GPS-вимірювання");
  }
  const distance = LIGHT_SPEED_KM_MS * (data.receivedAt - data.sentAt);
  if (!Number.isFinite(distance)) throw new Error("Некоректна дальність");
  return { id: data.id, x: data.x, y: data.y, sentAt: data.sentAt, receivedAt: data.receivedAt, distance };
}

export class MeasurementStore {
  constructor(staleMs = STALE_MS) {
    this.staleMs = staleMs;
    this.items = new Map();
  }

  update(measurement, now) {
    this.prune(now);
    const old = this.items.get(measurement.id);
    if (old && old.receivedAt >= measurement.receivedAt) return false;
    this.items.set(measurement.id, { ...measurement, arrivedAt: now });
    while (this.items.size > 3) {
      const oldest = [...this.items.values()].sort((a, b) => a.receivedAt - b.receivedAt)[0];
      this.items.delete(oldest.id);
    }
    return true;
  }

  prune(now) {
    for (const [id, point] of this.items) if (now - point.arrivedAt > this.staleMs) this.items.delete(id);
  }

  snapshot(now, maxSkewMs = MAX_SKEW_MS) {
    this.prune(now);
    const measurements = [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id));
    if (measurements.length !== 3) return { measurements, valid: false, reason: "satellites", skew: null };
    const times = measurements.map((point) => point.receivedAt);
    const skew = Math.max(...times) - Math.min(...times);
    return { measurements, skew, valid: skew <= maxSkewMs, reason: skew <= maxSkewMs ? "ready" : "time" };
  }

  clear() {
    this.items.clear();
  }
}

export function lossAt(measurements, position) {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return Infinity;
  return measurements.reduce((total, point) => {
    const residual = Math.hypot(position.x - point.x, position.y - point.y) - point.distance;
    return total + residual * residual;
  }, 0);
}

export function solveAnalytical(points) {
  if (points.length !== 3) return null;
  const [first, second, third] = points;
  const a = 2 * (second.x - first.x);
  const b = 2 * (second.y - first.y);
  const d = 2 * (third.x - second.x);
  const e = 2 * (third.y - second.y);
  const c = first.distance ** 2 - second.distance ** 2
    - first.x ** 2 + second.x ** 2 - first.y ** 2 + second.y ** 2;
  const f = second.distance ** 2 - third.distance ** 2
    - second.x ** 2 + third.x ** 2 - second.y ** 2 + third.y ** 2;
  const determinant = a * e - b * d;
  const scale = a * a + b * b + d * d + e * e;
  if (!Number.isFinite(scale) || scale === 0 || determinant === 0) return null;
  const condition = (scale + Math.sqrt(Math.max(0, scale * scale - 4 * determinant * determinant)))
    / (2 * Math.abs(determinant));
  if (condition > 1000) return null;
  const position = { x: (c * e - f * b) / determinant, y: (a * f - d * c) / determinant };
  const loss = lossAt(points, position);
  if (!Number.isFinite(loss)) return null;
  return { position, loss, residual: Math.sqrt(loss / points.length), condition };
}

export function solveNumerical(points, seed, maxIterations = 80) {
  if (points.length !== 3 || !seed || !Number.isFinite(seed.x) || !Number.isFinite(seed.y)) return null;
  let position = { x: seed.x, y: seed.y };
  let loss = lossAt(points, position);
  if (!Number.isFinite(loss)) return null;
  let damping = 0.001;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (loss < 1e-20) return { position, loss, residual: Math.sqrt(loss / 3), iterations: iteration, converged: true };
    let xx = 0;
    let xy = 0;
    let yy = 0;
    let gx = 0;
    let gy = 0;
    for (const point of points) {
      const dx = position.x - point.x;
      const dy = position.y - point.y;
      const distance = Math.hypot(dx, dy);
      const inverse = distance > 1e-12 ? 1 / distance : 0;
      const jx = dx * inverse;
      const jy = dy * inverse;
      const residual = distance - point.distance;
      xx += jx * jx;
      xy += jx * jy;
      yy += jy * jy;
      gx += jx * residual;
      gy += jy * residual;
    }
    if (Math.hypot(gx, gy) < 1e-9) {
      return { position, loss, residual: Math.sqrt(loss / 3), iterations: iteration, converged: true };
    }
    let accepted = false;
    for (let trial = 0; trial < 14; trial += 1) {
      const a = xx + damping;
      const d = yy + damping;
      const determinant = a * d - xy * xy;
      if (!(determinant > 0) || !Number.isFinite(determinant)) return null;
      const stepX = (-d * gx + xy * gy) / determinant;
      const stepY = (xy * gx - a * gy) / determinant;
      const candidate = { x: position.x + stepX, y: position.y + stepY };
      const candidateLoss = lossAt(points, candidate);
      if (candidateLoss <= loss) {
        const improvement = loss - candidateLoss;
        position = candidate;
        loss = candidateLoss;
        damping = Math.max(1e-12, damping * 0.3);
        accepted = true;
        if (Math.hypot(stepX, stepY) < 1e-8 || improvement < 1e-12 * (1 + loss)) {
          return { position, loss, residual: Math.sqrt(loss / 3), iterations: iteration + 1, converged: true };
        }
        break;
      }
      damping *= 10;
    }
    if (!accepted) return { position, loss, residual: Math.sqrt(loss / 3), iterations: iteration + 1, converged: false };
  }
  return { position, loss, residual: Math.sqrt(loss / 3), iterations: maxIterations, converged: false };
}

export function cartesianToCanvas(position, left, top, size, minimumX = 0, minimumY = 0, range = 100) {
  return { x: left + (position.x - minimumX) / range * size,
    y: top + (1 - (position.y - minimumY) / range) * size };
}

export function trailOpacity(created, now, lifetime) {
  if (!(lifetime > 0)) return 0;
  return Math.max(0, Math.min(1, 1 - (now - created) / lifetime));
}

export class ComparisonStats {
  constructor() { this.reset(); }

  reset() {
    this.samples = 0;
    this.steps = 0;
    this.stepAnalytical = 0;
    this.stepNumerical = 0;
    this.lossAnalytical = 0;
    this.lossNumerical = 0;
    this.last = null;
    this.firstTimestamp = null;
  }

  add(analytical, numerical, timestamp) {
    if (!analytical || !numerical || !Number.isFinite(timestamp)) return;
    if (this.last && timestamp <= this.last.timestamp) return;
    this.firstTimestamp ??= timestamp;
    this.samples += 1;
    this.lossAnalytical += analytical.loss;
    this.lossNumerical += numerical.loss;
    if (this.last && timestamp - this.last.timestamp < 5000) {
      this.steps += 1;
      this.stepAnalytical += (analytical.position.x - this.last.analytical.x) ** 2
        + (analytical.position.y - this.last.analytical.y) ** 2;
      this.stepNumerical += (numerical.position.x - this.last.numerical.x) ** 2
        + (numerical.position.y - this.last.numerical.y) ** 2;
    }
    this.last = { timestamp, analytical: { ...analytical.position }, numerical: { ...numerical.position } };
  }

  snapshot() {
    return {
      samples: this.samples, steps: this.steps,
      durationMs: this.last ? this.last.timestamp - this.firstTimestamp : 0,
      analyticalStepRmsM: this.steps ? Math.sqrt(this.stepAnalytical / this.steps) * 1000 : null,
      numericalStepRmsM: this.steps ? Math.sqrt(this.stepNumerical / this.steps) * 1000 : null,
      analyticalResidualRmsM: this.samples ? Math.sqrt(this.lossAnalytical / (this.samples * 3)) * 1000 : null,
      numericalResidualRmsM: this.samples ? Math.sqrt(this.lossNumerical / (this.samples * 3)) * 1000 : null,
    };
  }
}

export class GpsTracker {
  constructor(maxSkewMs = MAX_SKEW_MS) {
    this.maxSkewMs = maxSkewMs;
    this.store = new MeasurementStore();
    this.stats = new ComparisonStats();
    this.current = null;
    this.previousNumerical = null;
    this.signature = null;
    this.counters = { received: 0, accepted: 0, skippedTime: 0, geometry: 0, failed: 0, invalid: 0 };
  }

  resetConnection() {
    this.store.clear();
    this.current = null;
    this.previousNumerical = null;
    this.signature = null;
    this.stats.last = null;
  }

  process(raw, now) {
    let measurement;
    try { measurement = parseMeasurement(raw); }
    catch (error) { this.counters.invalid += 1; throw error; }
    this.counters.received += 1;
    if (!this.store.update(measurement, now)) return { updated: false, snapshot: this.store.snapshot(now, this.maxSkewMs) };
    const snapshot = this.store.snapshot(now, this.maxSkewMs);
    if (!snapshot.valid) {
      if (snapshot.reason === "time") this.counters.skippedTime += 1;
      return { updated: false, snapshot };
    }
    const signature = snapshot.measurements.map((point) => `${point.id}:${point.receivedAt}`).join("|");
    if (signature === this.signature) return { updated: false, snapshot };
    const analytical = solveAnalytical(snapshot.measurements);
    if (!analytical) this.counters.geometry += 1;
    const numerical = solveNumerical(snapshot.measurements, analytical?.position ?? this.previousNumerical);
    if (!numerical || !numerical.converged) {
      this.counters.failed += 1;
      return { updated: false, snapshot, reason: analytical ? "solver" : "geometry" };
    }
    this.signature = signature;
    this.previousNumerical = { ...numerical.position };
    const receivedAt = Math.max(...snapshot.measurements.map((point) => point.receivedAt));
    this.current = { analytical, numerical, receivedAt, computedAt: now, skew: snapshot.skew };
    this.counters.accepted += 1;
    this.stats.add(analytical, numerical, receivedAt);
    return { updated: true, snapshot, solution: this.current };
  }
}
