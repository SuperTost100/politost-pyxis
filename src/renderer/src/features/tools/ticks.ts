/**
 * Round values for an axis between `min` and `max`, both included when round: about five of them, 1, 2 or 5 times a power
 * of ten apart, so 0 is among them whenever the axis crosses it.
 */
export function roundTicks(min: number, max: number): number[] {
  const rough = (max - min) / 5;
  if (!(rough > 0) || !Number.isFinite(rough)) return [];
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((times) => times * power).find((size) => size >= rough * 0.999) ?? 10 * power;
  const first = Math.ceil(min / step - 1e-9);
  // So far from zero that adding one step, or half of one, gives the same number: there are no values to tell apart.
  if (Math.abs(first) > 2 ** 50) return [];
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const ticks: number[] = [];
  for (let at = first; at * step <= max + step * 1e-9; at += 1)
    // Free of the binary dust of 3 * 0.1, and of -0. `toFixed` takes 100 decimals at most.
    ticks.push((decimals > 100 ? at * step : Number((at * step).toFixed(decimals))) || 0);
  return ticks;
}
