// The server supplies prices per "per" tokens. Keep full precision until display.
function rate(row, per) {
  if (
    !row ||
    ![row.input, row.output].every((n) => Number.isFinite(n) && n >= 0)
  )
    return null;
  const unit = 1000000 / per;
  return {
    input: row.input * unit,
    output: row.output * unit,
    cached: Number.isFinite(row.cached) ? row.cached * unit : null,
  };
}
export function prices({ routes, profiles, per = 1000 }) {
  const options = routes
    .filter((r) => r.available !== false)
    .map((r) => ({
      id: r.id,
      levels: !r.dot && Array.isArray(r.reasoning_efforts)
        ? ["low", "medium", "high", "xhigh", "max", "ultra"].filter(e => r.reasoning_efforts.includes(e)) : [],
      base: rate(r.price?.base, per),
      long: rate(r.price?.long, per),
      threshold: r.price?.threshold,
      eligible: !r.dot && !!r.policy?.enabled,
    }));
  const weight = (o) => (o.base ? o.base.input + o.base.output : null);
  const weights = [...new Set(options.map(weight).filter((w) => w > 0))].sort(
    (a, b) => a - b,
  );
  for (const o of options) {
    const w = weight(o);
    const bucket =
      weights.length < 2
        ? 1
        : 1 + Math.round((2 * weights.indexOf(w)) / (weights.length - 1));
    o.badge = w === null ? "—" : w === 0 ? "0 кр." : "$".repeat(bucket);
  }
  const pool = options.filter((o) => o.eligible);
  for (const [id, mode] of profiles) {
    if (options.some((o) => o.id === mode)) continue;
    options.push({
      id: mode,
      mode,
      badge: { eco: "$", auto: "$$", max: "$$$" }[mode],
      rates: pool.filter((o) => o.base).map((o) => ({ id: o.id, ...o.base })),
      partial: pool.some((o) => !o.base),
    });
  }
  return options;
}
