import test from "node:test";
import assert from "node:assert/strict";
import { parseMeasurement, MeasurementStore, GpsTracker, solveAnalytical, solveNumerical, lossAt,
  cartesianToCanvas, trailOpacity, ComparisonStats } from "../public/gps-core.js";

const raw = (id = "a", receivedAt = 1000.25) => ({ id, x: 10, y: 20, sentAt: 1000, receivedAt });
const anchors = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }];
const ranges = (position, stations = anchors) => stations.map((station, index) => ({
  ...station, id: String(index), receivedAt: 1000 + index,
  distance: Math.hypot(position.x - station.x, position.y - station.y),
}));

test("GPS timestamps are milliseconds: 0.25 ms means 75 km", () => {
  assert.equal(parseMeasurement(raw()).distance, 75);
});
test("GPS uses a one-way signal without division by two", () => {
  assert.equal(parseMeasurement(raw("a", 1001)).distance, 300);
});
test("JSON packets preserve satellite identity and position", () => {
  const measurement = parseMeasurement(JSON.stringify(raw()));
  assert.equal(measurement.id, "a");
  assert.equal(measurement.x, 10);
  assert.equal(measurement.y, 20);
});
test("Malformed packets and impossible measurements are rejected", () => {
  for (const data of [null, [], "{", {}, { ...raw(), id: "" }, { ...raw(), x: -1 },
    { ...raw(), y: 101 }, { ...raw(), receivedAt: 999 }, { ...raw(), sentAt: Infinity },
    { ...raw(), receivedAt: 1e308 }, { ...raw(), x: "10" }]) assert.throws(() => parseMeasurement(data));
});
test("The store keeps only the newest measurement of an id", () => {
  const store = new MeasurementStore();
  store.update(parseMeasurement(raw()), 0);
  store.update(parseMeasurement(raw("a", 1000.5)), 1);
  assert.equal(store.items.size, 1);
  assert.equal(store.items.get("a").distance, 150);
});
test("Out-of-order packets do not overwrite newer measurements", () => {
  const store = new MeasurementStore();
  store.update(parseMeasurement(raw("a", 1000.5)), 0);
  assert.equal(store.update(parseMeasurement(raw()), 5), false);
  assert.equal(store.items.get("a").receivedAt, 1000.5);
});
test("Stale satellites are removed using local receipt time", () => {
  const store = new MeasurementStore(2500);
  store.update(parseMeasurement(raw()), 10);
  store.prune(2511);
  assert.equal(store.items.size, 0);
});
test("A replacement id evicts the oldest of four satellites", () => {
  const store = new MeasurementStore();
  for (const [index, id] of ["a", "b", "c", "d"].entries()) {
    store.update({ ...parseMeasurement(raw(id)), receivedAt: 1000 + index }, index);
  }
  assert.deepEqual([...store.items.keys()], ["b", "c", "d"]);
});
test("A complete set at the 750 ms boundary is accepted", () => {
  const store = new MeasurementStore();
  for (const [index, id] of ["a", "b", "c"].entries()) {
    store.update({ ...parseMeasurement(raw(id)), receivedAt: 1000 + index * 375 }, 0);
  }
  const snapshot = store.snapshot(0, 750);
  assert.equal(snapshot.skew, 750);
  assert.equal(snapshot.valid, true);
});
test("A time spread above the selected limit is rejected", () => {
  const store = new MeasurementStore();
  for (const [index, id] of ["a", "b", "c"].entries()) {
    store.update({ ...parseMeasurement(raw(id)), receivedAt: 1000 + index * 400 }, 0);
  }
  assert.equal(store.snapshot(0, 750).reason, "time");
});
test("Two satellites are insufficient", () => {
  const store = new MeasurementStore();
  store.update(parseMeasurement(raw("a")), 0);
  store.update(parseMeasurement(raw("b")), 0);
  assert.equal(store.snapshot(0).reason, "satellites");
});
test("Analytical trilateration recovers a known ideal point", () => {
  const result = solveAnalytical(ranges({ x: 30, y: 40 }));
  assert.ok(Math.hypot(result.position.x - 30, result.position.y - 40) < 1e-10);
  assert.ok(result.loss < 1e-20);
});
test("Analytical trilateration works across the emulation zone", () => {
  for (let x = 0; x <= 100; x += 10) for (let y = 0; y <= 100; y += 10) {
    const result = solveAnalytical(ranges({ x, y }));
    assert.ok(Math.hypot(result.position.x - x, result.position.y - y) < 1e-9);
  }
});
test("Collinear satellites have no unique analytical solution", () => {
  assert.equal(solveAnalytical(ranges({ x: 30, y: 40 }, [
    { x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 },
  ])), null);
});
test("Coincident and nearly collinear stations are detected", () => {
  for (const thirdY of [0, 0.00001]) {
    const result = solveAnalytical(ranges({ x: 30, y: 40 }, [
      { x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: thirdY },
    ]));
    assert.equal(result, null);
  }
  assert.equal(solveAnalytical(ranges({ x: 1, y: 1 }, Array(3).fill({ x: 0, y: 0 }))), null);
});
test("The numerical solver converges from an independent starting point", () => {
  const result = solveNumerical(ranges({ x: 30, y: 40 }), { x: 50, y: 50 });
  assert.ok(result.converged);
  assert.ok(Math.hypot(result.position.x - 30, result.position.y - 40) < 1e-6);
});
test("The numerical solution does not increase noisy range residuals", () => {
  const points = ranges({ x: 30, y: 40 }).map((point, index) => ({ ...point, distance: point.distance + [0.09, -0.07, 0.04][index] }));
  const analytical = solveAnalytical(points);
  const numerical = solveNumerical(points, analytical.position);
  assert.ok(numerical.converged);
  assert.ok(numerical.loss <= analytical.loss + 1e-12);
});
test("A previous point provides a numerical fallback for collinear stations", () => {
  const points = ranges({ x: 30, y: 40 }, [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }]);
  const result = solveNumerical(points, { x: 29, y: 39 });
  assert.ok(result.converged);
  assert.ok(Math.hypot(result.position.x - 30, result.position.y - 40) < 1e-6);
});
test("Invalid seeds and insufficient data are rejected", () => {
  assert.equal(solveNumerical(ranges({ x: 1, y: 1 }), { x: NaN, y: 1 }), null);
  assert.equal(solveNumerical([], { x: 1, y: 1 }), null);
  assert.equal(solveAnalytical([]), null);
});
test("The iteration limit is respected", () => {
  const result = solveNumerical(ranges({ x: 30, y: 40 }), { x: 90, y: 90 }, 0);
  assert.equal(result.iterations, 0);
  assert.equal(result.converged, false);
});
test("The reported objective equals the direct residual sum", () => {
  const points = ranges({ x: 30, y: 40 });
  const position = { x: 30.1, y: 39.9 };
  const expected = points.map((point) => (Math.hypot(position.x - point.x, position.y - point.y) - point.distance) ** 2).reduce((a, b) => a + b);
  assert.equal(lossAt(points, position), expected);
});
test("Cartesian axes increase rightward and upward", () => {
  assert.deepEqual(cartesianToCanvas({ x: 0, y: 0 }, 10, 20, 200), { x: 10, y: 220 });
  assert.deepEqual(cartesianToCanvas({ x: 100, y: 100 }, 10, 20, 200), { x: 210, y: 20 });
});
test("Trail opacity decreases and expires", () => {
  assert.equal(trailOpacity(0, 0, 20000), 1);
  assert.equal(trailOpacity(0, 10000, 20000), 0.5);
  assert.equal(trailOpacity(0, 20000, 20000), 0);
  assert.equal(trailOpacity(0, 21000, 20000), 0);
});
test("Paired RMS steps are computed on the same measurement epochs", () => {
  const stats = new ComparisonStats();
  for (let index = 0; index < 3; index += 1) stats.add(
    { position: { x: index * 3, y: 0 }, loss: 0.03 },
    { position: { x: index * 2, y: 0 }, loss: 0.0075 }, 1000 + index * 1000,
  );
  const result = stats.snapshot();
  assert.equal(result.samples, 3);
  assert.equal(result.steps, 2);
  assert.equal(result.analyticalStepRmsM, 3000);
  assert.equal(result.numericalStepRmsM, 2000);
  assert.ok(Math.abs(result.analyticalResidualRmsM - 100) < 1e-10);
});
test("Duplicate epochs and long connection gaps do not add misleading steps", () => {
  const stats = new ComparisonStats();
  const result = { position: { x: 0, y: 0 }, loss: 0 };
  stats.add(result, result, 1000);
  stats.add(result, result, 1000);
  stats.add(result, result, 8000);
  assert.equal(stats.snapshot().samples, 2);
  assert.equal(stats.snapshot().steps, 0);
  stats.reset();
  assert.equal(stats.snapshot().samples, 0);
});

test("The complete pipeline solves both methods on the same accepted snapshot", () => {
  const tracker = new GpsTracker();
  const point = { x: 30, y: 40 };
  let result;
  for (const [index, station] of anchors.entries()) {
    const receivedAt = 1000 + index * 10;
    result = tracker.process({ ...station, id: String(index), receivedAt,
      sentAt: receivedAt - Math.hypot(point.x - station.x, point.y - station.y) / 300 }, index);
  }
  assert.ok(result.updated);
  assert.ok(Math.hypot(result.solution.analytical.position.x - 30, result.solution.analytical.position.y - 40) < 1e-8);
  assert.ok(result.solution.numerical.loss <= result.solution.analytical.loss + 1e-12);
  assert.equal(tracker.stats.snapshot().samples, 1);
});
test("The pipeline does not calculate from asynchronous measurements", () => {
  const tracker = new GpsTracker(100);
  for (const [index, station] of anchors.entries()) {
    const receivedAt = 1000 + index * 200;
    tracker.process({ ...station, id: String(index), receivedAt, sentAt: receivedAt - 0.1 }, index);
  }
  assert.equal(tracker.current, null);
  assert.equal(tracker.counters.skippedTime, 1);
});
test("Reconnect discards old satellites and old solver seeds", () => {
  const tracker = new GpsTracker();
  tracker.process(raw(), 0);
  tracker.previousNumerical = { x: 30, y: 40 };
  tracker.resetConnection();
  assert.equal(tracker.store.items.size, 0);
  assert.equal(tracker.previousNumerical, null);
});
