// Undervisited Radar: rank the Roblox games under 25,000 visits most likely to
// pass 100,000 visits within the 30 days after the snapshot.
//
// Method (fitted on the 12 public practice snapshots, leave-one-snapshot-out
// checked): a logistic model for P(game breaks out) over spike-robust growth
// features, plus a platform-drift gate that decides how many games to list.
// One-day spikes that fade are stripped before any slope is fitted, because
// they look like growth and never break out. New launches (under 6 days of
// history) are never picked: on the practice data they break out about as
// often as a coin flip, and picking anything on a week where nothing broke
// out scores 0 instead of 1.
//
// Deterministic: no clock, no randomness, no network. Same input bytes give
// the same output bytes. Reads one snapshot from the input directory and
// writes {"ranked": [...]} for it to the output directory.
import * as fs from "node:fs";
import * as path from "node:path";

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

// Fitted logistic weights (IRLS, L2 = 1.0, trained on all 12 public practice
// snapshots, 1,917 established eligible games). Each feature is standardised
// with the training mean / sd before the weight is applied.
const INTERCEPT = -6.385432;
const WEIGHTS = [
  1.788556, // slope: log-linear growth rate over the kept days
  0.208364, // slope7: same, over the last 7 days only
  -0.459561, // r2: how cleanly the log-linear fit explains the days
  0.233143, // cons: share of up-steps among the last 7 kept days
  -1.339161, // ratio37: log(last-3-day level / previous-7-day level)
  -1.034768, // need: log of the growth multiple still needed to reach 100k
  0.554797, // fav: favorites share of total visits
  0.303877, // sess: average session length in minutes
  -0.15032, // age: log days since release
  0.537106, // drift: platform-wide growth of established games
  0.902114, // loglast3: log of the recent daily level
];
const MEANS = [
  0.00612, -0.00071, 0.398657, 0.465076, -0.03451, 3.835932, 0.052475,
  13.98664, 4.012167, 1.023494, 4.201743,
];
const SDS = [
  0.067271, 0.08637, 0.334516, 0.202487, 1.03166, 1.715903, 0.029648,
  7.761896, 1.238993, 0.142575, 1.685075,
];

const P_MIN = 0.08;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

// Least-squares line through (x, y); returns [slope, r2]. Needs >= 2 points.
function logLinearFit(xs: number[], ys: number[]): [number, number] {
  const n = xs.length;
  if (n < 2) return [0, 0];
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  let sst = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
    sst += (ys[i] - my) * (ys[i] - my);
  }
  if (sxx === 0) return [0, 0];
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  let ssr = 0;
  for (let i = 0; i < n; i++) {
    const resid = ys[i] - (intercept + slope * xs[i]);
    ssr += resid * resid;
  }
  const r2 = sst > 0 ? 1 - ssr / sst : 0;
  return [slope, r2];
}

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

// Platform drift: median, over established games (14+ days old), of the
// ratio (sum of the second half of the daily window) / (sum of the first
// half). Viral weeks drift up, quiet weeks sit near 1, weeks where nothing
// broke out drift down. Falls back to 1 when no established game qualifies.
function platformDrift(games: Game[]): number {
  const ratios: number[] = [];
  for (const g of games) {
    if (g.days_since_release < 14) continue;
    const dv = g.daily_visits;
    const n = dv.length;
    if (n < 4) continue;
    const h = Math.floor(n / 2);
    let first = 0;
    let second = 0;
    for (let i = 0; i < h; i++) first += dv[i];
    for (let i = n - h; i < n; i++) second += dv[i];
    if (first > 0) ratios.push(second / first);
  }
  if (ratios.length === 0) return 1;
  return median(ratios);
}

// Spike-robust features for one game, in WEIGHTS order. Returns null when
// the game cannot be scored (no usable recent level).
function features(g: Game, drift: number): number[] | null {
  const dv = g.daily_visits;
  const n = dv.length;
  if (n === 0) return null;
  const med = median(dv);
  // A day is a spike when it towers over the game's own median day. Spikes
  // are dropped before any slope is fitted: they inflate growth that fades.
  const isSpike = (v: number): boolean => med > 0 && v > 3 * med;
  // Recent level: mean of the last three non-spike days.
  const tail: number[] = [];
  for (let i = n - 1; i >= 0 && tail.length < 3; i--) {
    if (!isSpike(dv[i])) tail.push(dv[i]);
  }
  if (tail.length === 0) return null;
  const last3 = tail.reduce((a, b) => a + b, 0) / tail.length;
  if (last3 <= 0) return null;

  const keptX: number[] = [];
  const keptY: number[] = [];
  for (let i = 0; i < n; i++) {
    if (dv[i] > 0 && !isSpike(dv[i])) {
      keptX.push(i);
      keptY.push(Math.log(dv[i]));
    }
  }
  let slope = 0;
  let r2 = 0;
  if (keptX.length >= 5) {
    [slope, r2] = logLinearFit(keptX, keptY);
  }
  let slope7 = 0;
  if (keptX.length >= 4) {
    const x7: number[] = [];
    const y7: number[] = [];
    for (let i = 0; i < keptX.length; i++) {
      if (keptX[i] >= n - 7) {
        x7.push(keptX[i]);
        y7.push(keptY[i]);
      }
    }
    if (x7.length >= 4) {
      [slope7] = logLinearFit(x7, y7);
    }
  }
  // Consistency: share of up-steps among consecutive kept values of the
  // last week (a zero day breaks the chain, exactly as fitted).
  const seq: number[] = [];
  for (let i = Math.max(0, n - 7); i < n; i++) {
    if (!isSpike(dv[i])) seq.push(dv[i]);
  }
  let ups = 0;
  let pairs = 0;
  for (let i = 0; i + 1 < seq.length; i++) {
    if (seq[i] > 0) {
      pairs++;
      if (seq[i + 1] > seq[i]) ups++;
    }
  }
  const cons = pairs > 0 ? ups / pairs : 0;

  let prev7 = 0;
  if (n >= 14) {
    let s = 0;
    for (let i = n - 14; i < n - 7; i++) s += dv[i];
    prev7 = s / 7;
  }
  const ratio37 =
    prev7 > 0 ? Math.log(Math.max(1, last3) / Math.max(1, prev7)) : 0;
  const need = Math.log(
    Math.max(
      0.05,
      (100000 - g.visits) / Math.max(1, 30 * Math.max(1, last3)),
    ),
  );
  const fav = g.favorites / Math.max(1, g.visits);
  const age = Math.log(Math.max(1, g.days_since_release));
  const loglast3 = Math.log(Math.max(1, last3));

  return [
    slope,
    slope7,
    r2,
    cons,
    ratio37,
    need,
    fav,
    g.avg_session_min,
    age,
    drift,
    loglast3,
  ];
}

function breakoutProbability(feats: number[]): number {
  let z = INTERCEPT;
  for (let i = 0; i < WEIGHTS.length; i++) {
    z += WEIGHTS[i] * ((feats[i] - MEANS[i]) / SDS[i]);
  }
  return sigmoid(z);
}

// How many games to list, from the platform drift. On a week where nothing
// is likely to break out, list nothing: an empty list scores 1 there, while
// any pick scores 0. Quiet weeks get a short list (a long one dilutes the
// few correct picks); viral weeks get the full ten.
function listLimit(drift: number): number {
  if (drift < 0.92) return 0;
  if (drift < 1.0) return 2;
  if (drift < 1.12) return 5;
  return 10;
}

function rankSnapshot(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games ?? [];
  const drift = platformDrift(games);
  const limit = listLimit(drift);
  if (limit === 0) return [];
  const scored: { id: string; p: number }[] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue;
    // New launches have too little history to trust: on the practice data
    // they break out about as often as a coin flip.
    if (g.days_since_release < 6) continue;
    const feats = features(g, drift);
    if (feats === null) continue;
    const p = breakoutProbability(feats);
    if (p >= P_MIN) scored.push({ id: g.id, p });
  }
  scored.sort((a, b) => {
    if (b.p !== a.p) return b.p - a.p;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored.slice(0, limit).map((s) => s.id);
}

function main(): void {
  const inputArg = process.argv[2];
  const outputArg = process.argv[3];
  const inputDir =
    inputArg ?? process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir =
    outputArg ?? process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  fs.mkdirSync(outputDir, { recursive: true });

  const cases: { id: string; inputPath: string }[] = [];
  if (inputArg && fs.existsSync(inputArg) && fs.statSync(inputArg).isFile()) {
    const base = path.basename(inputArg).replace(/\.in$/, "");
    cases.push({ id: base, inputPath: inputArg });
  } else {
    const names = fs
      .readdirSync(inputDir)
      .filter((name) => name.endsWith(".in"))
      .sort();
    for (const name of names) {
      cases.push({
        id: name.replace(/\.in$/, ""),
        inputPath: path.join(inputDir, name),
      });
    }
  }

  for (const c of cases) {
    const raw = fs.readFileSync(c.inputPath, "utf8");
    const snapshot = JSON.parse(raw) as { games: Game[] };
    const ranked = rankSnapshot(snapshot);
    // outputArg names the output directory, never a single file: each case
    // writes its own <id>.out next to the others.
    const outPath = path.join(outputDir, `${c.id}.out`);
    fs.writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
  }
}

main();
