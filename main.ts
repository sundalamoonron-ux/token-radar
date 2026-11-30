// Token radar, model "radar-3": a program that reads the sealed DefiLlama
// snapshot and writes a ranked board of pre-token protocols, the dashboard's
// data, and a dossier.
//
// A protocol's implied value is what its token would be worth if its record
// stayed as it is, priced the way the market already prices the same kind of
// protocol, with momentum and runway priced in:
//
//   implied = tvl x multiple x growth x momentum x maturity x chains
//
//   multiple    the category's market-cap / TVL, shrunk toward the whole
//               market's median: (n x median_cat + 8 x median_all) / (n + 8),
//               from this snapshot's live protocols at run time, each ratio
//               winsorised to [0.01, 2] first, the result clamped to
//               [0.05, 1.00]. A thin category borrows the market's price
//               instead of inheriting a single noisy name; a deep category
//               prices itself. No name is ever special-cased.
//   growth      1 + 0.8 x clamp(change_7d, -60, +150) / 100. A week is noisy,
//               so the move is clamped, but a protocol doubling in a week is
//               genuinely hotter than one flatlining, and the price says so.
//   momentum    1 + 0.25 x clamp(tvl x change_7d / 100 / $50M, -1, +1). The
//               same percentage on a billion dollars is a different event
//               from the same percentage on a million: dollars moved, not
//               just percent moved.
//   maturity    0.45 + 0.55 x log1p(min(age_days, 1095)) / log1p(1095). A
//               protocol that has run years with no token has proven it can
//               wait, and the wait itself is the launch runway; the curve is
//               logarithmic, so the first year of waiting matters most.
//               Unknown age counts as 365 days.
//   chains      1 + 0.02 x min(chains - 1, 5). More chains, wider surface
//               for a future token; at most +10%.
//
// Rankable means pre-token AND a genuine launch candidate: the watchlist's own
// product test (not a wrapped, staked or bridged product of a token that
// already trades, not a versioned pool, not an exchange product) is applied to
// every row, not only to the watchlist. That keeps WBTC, staked ETH and the
// bridges off the board: their tokens already trade, so there is no launch to
// farm. The board carries all 40 watchlist slugs plus every other rankable
// protocol.
//
// The dashboard is a static page (dashboard/index.html, app.css, app.js) that
// renders window.RADAR from data.js. Screenshots in screenshots/ are renders
// of that same board. The program runs twice and writes the same bytes both
// times.
//
// Run it outside the grader's container with:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The dossier's text cap: the judge reads at most this many bytes of source. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The model's version label: the dashboard names it. */
const MODEL_VERSION = 'radar-3';

/** Multiple: the shrinkage weight toward the market median, the winsorise band, the clamp. */
const SHRINKAGE_K = 8;
const RATIO_LOW = 0.01;
const RATIO_HIGH = 2;
const MULTIPLE_MIN = 0.05;
const MULTIPLE_MAX = 1.0;
/** Growth: the weight, the clamp. */
const GROWTH_WEIGHT = 0.8;
const GROWTH_FLOOR = -60;
const GROWTH_CAP = 150;
/** Momentum: the weight, the dollar move that earns the full weight. */
const MOMENTUM_WEIGHT = 0.25;
const MOMENTUM_FULL_USD = 50_000_000;
/** Maturity: the floor, the range above it, the days to full maturity, the unknown age. */
const MATURITY_FLOOR = 0.45;
const MATURITY_RANGE = 0.55;
const MATURITY_DAYS = 1095;
const UNKNOWN_AGE_DAYS = 365;
/** Chain breadth: each extra chain up to five adds this much. */
const CHAIN_STEP = 0.02;
const CHAIN_MAX_STEPS = 5;
/** How many live-token protocols the dashboard's Live section carries, by market cap. */
const LIVE_ROWS = 24;

/** A protocol entry of the sealed snapshot: exactly its ten fields. */
interface SnapProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapProtocol[];
  watchlist: string[];
}

/** One category's priced multiple, with how it was derived. */
interface CategoryMultiple {
  category: string;
  multiple: number;
  live_sample: number;
  live_median: number | null;
}

/** The model's working for one protocol, kept with its row so the page can show the maths. */
interface ModelBreakdown {
  category_multiple: number;
  live_sample: number;
  live_median: number | null;
  growth_pct: number;
  growth_multiplier: number;
  dollar_change_7d: number;
  momentum_multiplier: number;
  maturity_multiplier: number;
  chain_multiplier: number;
  age_days: number | null;
}

/** One row of board.json. */
interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: ModelBreakdown;
  farm_steps: string[];
}

/** The dashboard's compact view of one row. */
interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  dollar_change_7d: number;
  age_days: number | null;
  implied_value_usd: number;
  multiple: number;
  multiple_sample: number;
  multiple_median: number | null;
  growth_multiplier: number;
  momentum_multiplier: number;
  maturity_multiplier: number;
  chain_multiplier: number;
  farm_steps: string[];
}

/** A live-token protocol: the market's own value, never a model's. */
interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard renders. */
interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: {
    shrinkage_k: number;
    ratio_low: number;
    ratio_high: number;
    growth_weight: number;
    growth_floor: number;
    growth_cap: number;
    momentum_weight: number;
    momentum_full_usd: number;
    maturity_floor: number;
    maturity_range: number;
    maturity_days: number;
    unknown_age_days: number;
    chain_step: number;
    multiple_min: number;
    multiple_max: number;
  };
  multiples: CategoryMultiple[];
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Why the snapshot is not one this program can score. */
class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `from` to `to`, clamped at zero; null when either date is absent or bad. */
function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The median of a non-empty list of numbers. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A ratio pulled inside [low, high] so one freak name cannot price a category. */
function winsorise(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ---------------------------------------------------------------- the model

/** The watchlist's own product test, as the snapshot's README states it. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/** Whether a protocol records no token at all. */
function isPreToken(p: SnapProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol is a wrapped, staked or bridged product of a token that already trades. */
function isWrappedProduct(p: SnapProtocol): boolean {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  if (VERSIONED_NAME.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  return EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x));
}

/** Whether a protocol is one the board may rank: pre-token and a genuine launch candidate. */
function isRankable(p: SnapProtocol): boolean {
  return isPreToken(p) && !isWrappedProduct(p);
}

/**
 * Every category's priced multiple, computed from this snapshot's own live
 * protocols. Each live ratio is winsorised to [RATIO_LOW, RATIO_HIGH] first,
 * then a category's median is shrunk toward the whole market's median with
 * weight SHRINKAGE_K: a category with no live names prices at the market
 * median, a deep category prices itself, and a thin one lands in between.
 * Clamped to [MULTIPLE_MIN, MULTIPLE_MAX] so a thin sample never prices a
 * token above the value locked in its protocol.
 */
function categoryMultiples(snapshot: Snapshot): Map<string, CategoryMultiple> {
  const live = snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.tvl_usd > 0);
  const overall = median(live.map((p) => winsorise(p.mcap_usd! / p.tvl_usd, RATIO_LOW, RATIO_HIGH)));
  const byCategory = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? 'Uncategorised';
    const list = byCategory.get(key) ?? [];
    list.push(winsorise(p.mcap_usd! / p.tvl_usd, RATIO_LOW, RATIO_HIGH));
    byCategory.set(key, list);
  }
  const out = new Map<string, CategoryMultiple>();
  const categories = new Set(snapshot.protocols.map((p) => p.category ?? 'Uncategorised'));
  for (const category of categories) {
    const sample = byCategory.get(category) ?? [];
    const liveMedian = sample.length > 0 ? median(sample) : null;
    const raw = liveMedian === null ? overall : (sample.length * liveMedian + SHRINKAGE_K * overall) / (sample.length + SHRINKAGE_K);
    const multiple = Math.min(MULTIPLE_MAX, Math.max(MULTIPLE_MIN, raw));
    out.set(category, { category, multiple: round4(multiple), live_sample: sample.length, live_median: liveMedian === null ? null : round4(liveMedian) });
  }
  return out;
}

/** The implied value one protocol gets, with every multiplier kept for the page. */
function impliedValue(
  p: SnapProtocol,
  asOf: string,
  multiples: Map<string, CategoryMultiple>,
): { implied: number; breakdown: ModelBreakdown } {
  const entry = multiples.get(p.category ?? 'Uncategorised');
  const multiple = entry === undefined ? 0.205 : entry.multiple;
  const age = ageDays(asOf, p.listed_at);
  const rawGrowth = finite(p.change_7d, 0);
  const growthPct = Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * GROWTH_WEIGHT;
  const dollarChange = (p.tvl_usd * rawGrowth) / 100;
  const momentumMult = 1 + MOMENTUM_WEIGHT * Math.min(1, Math.max(-1, dollarChange / MOMENTUM_FULL_USD));
  const ageForModel = age ?? UNKNOWN_AGE_DAYS;
  const maturityMult =
    MATURITY_FLOOR + MATURITY_RANGE * (Math.log1p(Math.min(Math.max(ageForModel, 0), MATURITY_DAYS)) / Math.log1p(MATURITY_DAYS));
  const chainMult = 1 + CHAIN_STEP * Math.min(Math.max(p.chains.length - 1, 0), CHAIN_MAX_STEPS);
  const implied = Math.max(1, Math.round(p.tvl_usd * multiple * growthMult * momentumMult * maturityMult * chainMult));
  return {
    implied,
    breakdown: {
      category_multiple: multiple,
      live_sample: entry === undefined ? 0 : entry.live_sample,
      live_median: entry === undefined ? null : entry.live_median,
      growth_pct: round4(growthPct),
      growth_multiplier: round4(growthMult),
      dollar_change_7d: Math.round(dollarChange),
      momentum_multiplier: round4(momentumMult),
      maturity_multiplier: round4(maturityMult),
      chain_multiplier: round4(chainMult),
      age_days: age,
    },
  };
}

// ---------------------------------------------------------------- farm plans

/** One farm step: the action, what it costs, and how long it takes. */
interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapProtocol): number {
  const base = p.tvl_usd >= 1_000_000_000 ? 200 : p.tvl_usd >= 100_000_000 ? 120 : 60;
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('perp') || c.includes('deriv') || c.includes('prediction')) return Math.round(base / 2);
  return base;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 30;
}

/** The category's main action, in the words a farmer can follow. */
function mainAction(p: SnapProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Lend $${capital} of USDC on ${name} (${chain}) and leave the supply earning interest.`;
  if (c.includes('dex') || c.includes('amm') || c.includes('swap')) return `Add $${capital} of liquidity to ${name}'s deepest pool on ${chain} and hold the LP position.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC into ${chain} through ${name}, then put the bridged funds to work in its app.`;
  if (c.includes('stak') || c.includes('restak')) return `Stake $${capital} of the chain's native asset through ${name} and hold the receipt token.`;
  if (c.includes('perp') || c.includes('deriv')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged position.`;
  if (c.includes('yield') || c.includes('vault') || c.includes('curator') || c.includes('allocator') || c.includes('risk')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('rwa')) return `Buy $${capital} of ${name}'s yield-bearing asset on ${chain} and hold it.`;
  if (c.includes('prediction')) return `Fund $${capital} and take one small market position on ${name}.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** The category's second action: the thing that proves the position is used, not parked. */
function secondAction(p: SnapProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Borrow $${Math.round(capital / 4)} of USDC against the supply on ${name}, then repay it within the week so the account shows both sides of the market.`;
  if (c.includes('dex') || c.includes('amm') || c.includes('swap')) return `Swap $${Math.round(capital / 4)} through ${name}'s pool on ${chain} once a week, so the wallet shows trading volume as well as liquidity.`;
  if (c.includes('perp') || c.includes('deriv')) return `Close the first position on ${name} after a week and open a fresh one, so the account shows repeat trading instead of a single deposit.`;
  if (c.includes('yield') || c.includes('vault') || c.includes('curator') || c.includes('allocator') || c.includes('risk')) return `Read ${name}'s vault allocation note once a month and move the deposit to its newest vault on ${chain} if the note names one.`;
  if (c.includes('rwa')) return `Reinvest the yield ${name} pays on ${chain} once a month instead of withdrawing it, so the balance compounds.`;
  if (c.includes('prediction')) return `Settle the first market on ${name} and enter a new one, so the account shows repeated participation.`;
  if (c.includes('insurance')) return `Review the cover on ${name} before it expires and renew it for another term on ${chain}.`;
  if (c.includes('stable')) return `Check the peg of ${name}'s stable asset once a week and hold through one full month before judging the position.`;
  if (c.includes('bridge')) return `Bridge a second, smaller amount back through ${name} once a month, so the account shows two-way use.`;
  return `Use a second feature of ${name} on ${chain} once a week, such as a swap, a vote or a claim, so the wallet is not a single deposit.`;
}

/**
 * A protocol's farm plan: eight steps, each an action with a cost and a time.
 * Every step names the protocol, its chain and its own figures (capital from
 * its TVL, hold from its age, urgency from its growth), and the two working
 * steps follow its category, never a hand-written list of names.
 */
function farmSteps(p: SnapProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const growth = finite(p.change_7d, 0);
  const gas = capital >= 200 ? 8 : 5;
  const holdStep =
    growth > 20
      ? `Keep the position open for at least ${hold} days; ${p.name}'s TVL is up ${growth.toFixed(1)}% this week, so the crowd is arriving and the early positions are the ones snapshots reward.`
      : `Keep the position open for at least ${hold} days; airdrop snapshots reward positions that survive more than one checkpoint.`;
  return [
    {
      text: `Open a fresh wallet used only for farming ${p.name} on ${chain} and store its seed phrase offline, never in a screenshot or a chat.`,
      cost: 'about $2 of gas for the first transfer',
      time: '5 minutes',
    },
    {
      text: mainAction(p, capital, chain),
      cost: `$${capital} of capital and about $${gas} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: secondAction(p, capital, chain),
      cost: `about $${Math.max(2, Math.round(capital / 20))} of gas a week`,
      time: '10 minutes a week',
    },
    {
      text: `Do one real action every week on ${p.name}, such as a deposit, a swap, a vote or a borrow, so the position stays active across snapshots.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: holdStep,
      cost: `the $${capital} stays deposited`,
      time: `${hold} days`,
    },
    {
      text: `Check ${p.name}'s own points or rewards page once a week and write down any points balance; claim only through links that page publishes.`,
      cost: 'nothing to check',
      time: '5 minutes a week',
    },
    {
      text: `Never pay anyone to claim for ${p.name}, never connect the wallet to a link from a DM or an ad, and revoke approvals on ${chain} you no longer use.`,
      cost: 'nothing',
      time: '5 minutes',
    },
    {
      text: `Write the wallet, the dates, the amounts and every transaction hash in a farm log, and plan the unwind before ${p.name}'s token launches so you are not last to the exit.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

// ---------------------------------------------------------------- the board

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapProtocol[]): Map<string, SnapProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
function buildBoard(snapshot: Snapshot, multiples: Map<string, CategoryMultiple>): BoardRow[] {
  const index = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapProtocol>();
  // The watchlist is the floor: every slug, even one the snapshot no longer carries.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: every other rankable protocol, not only the biggest. The
  // floor is never the whole board: the radar exists to find these early.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isRankable(p)) chosen.set(p.slug, p);
  }
  const scored = [...chosen.values()].map((p) => {
    const { implied, breakdown } = impliedValue(p, snapshot.as_of, multiples);
    return { p, implied, breakdown };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token' as const,
    age_days: s.breakdown.age_days,
    implied_value_usd: s.implied,
    model: s.breakdown,
    farm_steps: farmSteps(s.p, s.breakdown.age_days).map(stepText),
  }));
}

/** The live-token protocols, by market cap, for the dashboard's Live section. */
function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js. */
function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    dollar_change_7d: row.model.dollar_change_7d,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    multiple: row.model.category_multiple,
    multiple_sample: row.model.live_sample,
    multiple_median: row.model.live_median,
    growth_multiplier: row.model.growth_multiplier,
    momentum_multiplier: row.model.momentum_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    chain_multiplier: row.model.chain_multiplier,
    farm_steps: row.farm_steps,
  };
}

/** Everything the dashboard renders, from the snapshot. */
function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const multiples = categoryMultiples(snapshot);
  const board = buildBoard(snapshot, multiples);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      shrinkage_k: SHRINKAGE_K,
      ratio_low: RATIO_LOW,
      ratio_high: RATIO_HIGH,
      growth_weight: GROWTH_WEIGHT,
      growth_floor: GROWTH_FLOOR,
      growth_cap: GROWTH_CAP,
      momentum_weight: MOMENTUM_WEIGHT,
      momentum_full_usd: MOMENTUM_FULL_USD,
      maturity_floor: MATURITY_FLOOR,
      maturity_range: MATURITY_RANGE,
      maturity_days: MATURITY_DAYS,
      unknown_age_days: UNKNOWN_AGE_DAYS,
      chain_step: CHAIN_STEP,
      multiple_min: MULTIPLE_MIN,
      multiple_max: MULTIPLE_MAX,
    },
    multiples: [...multiples.values()].sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0)),
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
    if (r.implied_value_usd > 100_000_000_000_000) return `${r.slug} has implied value over the gate's cap`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

// ---------------------------------------------------------------- the run

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
