// Numetal fee engine — ported from the Cloudflare Worker.
// Reads public Base-chain data: $NUMETAL burns/treasury/team balances + DEX price,
// and the buyback/manual-burn feed via Alchemy alchemy_getAssetTransfers.
// env.BASE_RPC_URL (Alchemy) is required only for getBurns; getData uses public RPCs.

const RPCS = [ // batch-capable, in preference order (llamarpc dropped: HTTP 525)
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://1rpc.io/base',
];
const NUM = '0x57EDb7FC54ADa9Ef4E113DC05A168449e63cFbA3';
const BURN = '0x000000000000000000000000000000000000dEaD';
const TEAM = '0xB13Fb67859bC818a7b9Eb7f1380274492B6D648F';
const TREZ = '0x3D9bB085b7E2fd15827d174f20375be385c121c0';
const PAIR = '0xf0ba727d596861455b31d6e444ed3ee41c77709a27f7d787ccf609f6c34dbbd8';
const ZERO = '0x0000000000000000000000000000000000000000';
// $NUMETAL is burned to dEaD, to the zero address, AND to the token contract itself.
const BURN_DESTS = [BURN, NUM, ZERO];
const BURN_LABELS: Record<string, string> = {
  '0x8f49d4d782488e8576c8c54288027c57f4acf521': 'bankr wallet',
  '0xb13fb67859bc818a7b9eb7f1380274492b6d648f': 'team',
  '0x3d9bb085b7e2fd15827d174f20375be385c121c0': 'treasury',
  '0x15813fbeac0ac58fa087c459639f8dc64a9b93c3': 'agentbountydev.eth',
};
const pad = (a: string) => a.slice(2).toLowerCase().padStart(64, '0');
const cacheStore = (): any => (globalThis as any).caches?.default;

export function sumHexBalances(values: readonly (string | null)[]): string | null {
  if (values.some((value) => value == null)) return null;
  return values.reduce((total, value) => total + BigInt(value as string), 0n).toString();
}

// ---------------------------------------------------------------------------
// /fees/data engine.
//
// Latency/rate-limit design (why it exists): the price sources (GeckoTerminal,
// DexScreener) answer 429 to Cloudflare egress IPs and have no usable price for
// this token anyway. The old code re-fetched everything on EVERY request and
// retried 429s with sleeps, which stacked to ~10 s per call (and tripped the
// MCP's 10 s timeout). Now:
//   1. the whole result is cached (fresh 120 s) and served stale-while-revalidate
//      for up to 24 h, flagged `stale` + `age_s`;
//   2. each price source is called at most once per refresh, in parallel, with a
//      2.5 s timeout and NO sleeps/retries;
//   3. a 429 (or empty answer) is negative-cached — honouring Retry-After,
//      clamped to 2-15 min — so the upstream is not hammered;
//   4. the 7 chain reads are ONE JSON-RPC batch (not 7 requests x 3 RPCs);
//   5. a cold miss is capped at ~4.5 s; the refresh then finishes via waitUntil.
// ---------------------------------------------------------------------------
// Dynamic so the pure helpers stay importable under plain Node (unit tests).
let cfw: any = null;
import('cloudflare:workers').then((m) => { cfw = m; }, () => {});

const FRESH_MS = 120_000;
// Past this age a reader waits for a refresh (bounded by COLD_DEADLINE_MS) instead of
// being handed old numbers; the stored result is only the fallback if that refresh fails.
const STALE_SERVE_MS = 600_000;
const STALE_MAX_MS = 24 * 3600_000;
const DEX_OK_MS = 300_000;
const DEX_BACKOFF_MIN_MS = 120_000;
const DEX_BACKOFF_MAX_MS = 900_000;
const UPSTREAM_TIMEOUT_MS = 2_500;
const COLD_DEADLINE_MS = 4_500;
const UA = { accept: 'application/json', 'User-Agent': 'numetal-fee-engine/1.0 (+https://numetal.xyz)' };
const RESULT_KEY = 'https://numetal.xyz/__fees_v3';
const DEX_KEY = 'https://numetal.xyz/__dex_v3';

const nowMs = () => Date.now();
const bg = (p: Promise<unknown>) => {
  const w = cfw && cfw.waitUntil;
  try { if (typeof w === 'function') w(p); else console.warn('numetal-fees: no waitUntil; background refresh may be cut short'); } catch (e) { console.warn('numetal-fees waitUntil', String(e)); }
  p.catch(() => {});
};

async function readJson(key: string): Promise<any | null> {
  const cache = cacheStore();
  if (!cache) return null;
  try { const hit = await cache.match(new Request(key)); return hit ? await hit.json() : null; } catch { return null; }
}
async function writeJson(key: string, data: any, maxAgeS: number): Promise<void> {
  const cache = cacheStore();
  if (!cache) return;
  try { await cache.put(new Request(key), new Response(JSON.stringify(data), { headers: { 'cache-control': 'public, max-age=' + maxAgeS } })); } catch {}
}

// One batched JSON-RPC request; every call must succeed or we try the next RPC.
// The public RPCs throttle or time out from Cloudflare egress now and then, so the
// Worker's own Alchemy endpoint (secret BASE_RPC_URL) is the fallback before 1rpc.
async function chainBatch(calls: string[], trace: string[]): Promise<(string | null)[]> {
  const body = JSON.stringify(calls.map((data, id) => ({ jsonrpc: '2.0', id, method: 'eth_call', params: [{ to: NUM, data }, 'latest'] })));
  const own = cfw && cfw.env && typeof cfw.env.BASE_RPC_URL === 'string' ? [cfw.env.BASE_RPC_URL] : [];
  const pool = [...RPCS.slice(0, 2), ...own, ...RPCS.slice(2)];
  for (const rpc of pool) {
    const t0 = nowMs();
    const host = own.includes(rpc) ? 'alchemy' : new URL(rpc).hostname;
    try {
      const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (!r.ok) { trace.push(host + ':' + r.status + '@' + (nowMs() - t0)); continue; }
      const j: any = await r.json();
      if (!Array.isArray(j)) { trace.push(host + ':nobatch@' + (nowMs() - t0)); continue; }
      const byId = new Map<number, string | null>(j.map((x: any) => [x?.id, x?.result && x.result !== '0x' ? x.result : null]));
      const out = calls.map((_, i) => byId.get(i) ?? null);
      if (out.every((v) => v != null)) { trace.push(host + ':ok@' + (nowMs() - t0)); return out; }
      trace.push(host + ':partial@' + (nowMs() - t0));
    } catch (e) { trace.push(host + ':' + (e instanceof Error ? e.name : 'err') + '@' + (nowMs() - t0)); }
  }
  return calls.map(() => null);
}

function parseGT(j: any) {
  const a = (j && j.data && j.data.attributes) || {};
  return a.price_usd ? { price: a.price_usd, fdv: a.fdv_usd || null, vol24: (a.volume_usd && a.volume_usd.h24) || null, mcap: a.market_cap_usd || null, liq: a.total_reserve_in_usd || null, src: 'geckoterminal' } : null;
}
function parseDS(pairs: any[]) {
  const ds = (pairs || []).slice().sort((x, y) => ((y.liquidity && y.liquidity.usd) || 0) - ((x.liquidity && x.liquidity.usd) || 0))[0];
  return ds && ds.priceUsd ? { price: ds.priceUsd, fdv: ds.fdv || null, vol24: (ds.volume && ds.volume.h24) || null, mcap: ds.marketCap || null, liq: (ds.liquidity && ds.liquidity.usd) || null, src: 'dexscreener' } : null;
}
function backoffMs(r: Response): number {
  const ra = r.headers.get('retry-after');
  const s = ra && /^\d+(\.\d+)?$/.test(ra) ? Number(ra) * 1000 : DEX_BACKOFF_MIN_MS;
  return Math.min(Math.max(s, DEX_BACKOFF_MIN_MS), DEX_BACKOFF_MAX_MS);
}

let dexInflight: Promise<any> | null = null;
let dexMem: any = null;
async function getDex(): Promise<any> {
  const now = nowMs();
  const cached = dexMem && dexMem.until > now ? dexMem : await readJson(DEX_KEY);
  if (cached && cached.until > now) { dexMem = cached; return cached.value; }
  if (!dexInflight) dexInflight = fetchDex(cached).finally(() => { dexInflight = null; });
  return dexInflight;
}
async function fetchDex(prev: any): Promise<any> {
  const errs: string[] = [];
  let backoff = 0;
  const call = async (url: string, label: string, parse: (j: any) => any) => {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (r.status === 429) { errs.push(label + ':429'); backoff = Math.max(backoff, backoffMs(r)); return null; }
      if (!r.ok) { errs.push(label + ':' + r.status); return null; }
      const p = parse(await r.json());
      if (!p) errs.push(label + ':noprice');
      return p;
    } catch (e) { errs.push(label + ':' + (e instanceof Error ? e.name : 'err')); return null; }
  };
  const [gt, ds] = await Promise.all([
    call('https://api.geckoterminal.com/api/v2/networks/base/tokens/' + NUM, 'gt', parseGT),
    call('https://api.dexscreener.com/latest/dex/tokens/' + NUM, 'ds', (j) => parseDS(j && j.pairs)),
  ]);
  const picks = [gt, ds].filter(Boolean) as any[];
  picks.sort((a, b) => (Number(b.liq) || 0) - (Number(a.liq) || 0));
  const t = nowMs();
  const dexErr = errs.length ? errs.join(';') : null;
  let value: any;
  if (picks.length) value = { ...picks[0], dexErr, savedAt: t };
  else {
    const lg = (prev && prev.value && prev.value.price ? prev.value : null) || (await readJson(DEX_KEY + '_lastgood'));
    value = lg ? { ...lg, stalePrice: true, staleAge: Math.round((t - (lg.savedAt || t)) / 1000), dexErr }
               : { price: null, fdv: null, vol24: null, mcap: null, liq: null, src: null, dexErr };
  }
  const entry = { value, until: t + (backoff || DEX_OK_MS) };
  dexMem = entry;
  await writeJson(DEX_KEY, entry, 86400);
  if (picks.length) await writeJson(DEX_KEY + '_lastgood', value, 86400);
  return value;
}

async function refresh(): Promise<any> {
  const trace: string[] = [];
  const t0 = nowMs();
  const [dec, sup, bDead, bContract, bZero, team, trez] = await chainBatch([
    '0x313ce567', '0x18160ddd',
    '0x70a08231' + pad(BURN), '0x70a08231' + pad(NUM), '0x70a08231' + pad(ZERO),
    '0x70a08231' + pad(TEAM), '0x70a08231' + pad(TREZ),
  ], trace).then((r) => r, () => Array(7).fill(null));
  const chainMs = nowMs() - t0;
  const dex = await getDex();
  const toStr = (h: string | null) => (h ? BigInt(h).toString() : null);
  const t = nowMs();
  const data: any = {
    decimals: dec ? Number(BigInt(dec)) : 18,
    burned: sumHexBalances([bDead, bContract, bZero]), team: toStr(team), treasury: toStr(trez), supply: toStr(sup),
    price: dex.price, fdv: dex.fdv, vol24: dex.vol24, mcap: dex.mcap, liq: dex.liq, src: dex.src, dexErr: dex.dexErr,
    stalePrice: dex.stalePrice || undefined, staleAge: dex.staleAge || undefined,
    ts: t, savedAt: t,
    // how this refresh went (chain batch attempts + total ms); handy when an upstream degrades
    refresh: { chain_ms: chainMs, total_ms: t - t0, rpc: trace.join(',') },
  };
  // Only replace the stored result when the chain read worked; a half-empty
  // result must never overwrite a good one.
  if (data.burned != null) { mem = data; await writeJson(RESULT_KEY, data, 86400); }
  return data;
}

let mem: any = null;
let inflight: Promise<any> | null = null;
let inflightSince = 0;
const startRefresh = () => {
  // a refresh that was cut off (isolate eviction, hung socket) must not block retries forever
  if (inflight && nowMs() - inflightSince > 15_000) inflight = null;
  if (!inflight) {
    inflightSince = nowMs();
    inflight = refresh().then(
      (d) => { console.log('numetal-fees refresh', JSON.stringify(d.refresh), 'burned', d.burned != null); return d; },
      (e) => { console.warn('numetal-fees refresh failed', String(e)); throw e; },
    ).finally(() => { inflight = null; });
  }
  return inflight;
};

const present = (d: any, stale: boolean, cache: string) => {
  const { savedAt, ...rest } = d;
  const age = Math.max(0, Math.round((nowMs() - (savedAt || d.ts || nowMs())) / 1000));
  return { ...rest, stale: stale || undefined, cache, age_s: age, fetched_at: new Date(savedAt || d.ts || nowMs()).toISOString() };
};

export async function getData(): Promise<any> {
  // another isolate may have refreshed since this one last did: when our in-memory copy is
  // no longer fresh, prefer whichever of {memory, edge cache} is newer.
  let stored = mem;
  if (!stored || nowMs() - (stored.savedAt || stored.ts || 0) >= FRESH_MS) {
    const c = await readJson(RESULT_KEY);
    if (c && (!stored || (c.savedAt || 0) > (stored.savedAt || 0))) stored = c;
  }
  if (stored && stored.burned != null) {
    mem = stored;
    const age = nowMs() - (stored.savedAt || stored.ts || 0);
    if (age < FRESH_MS) return present(stored, false, 'hit');
    if (age < STALE_SERVE_MS) { bg(startRefresh()); return present(stored, true, 'stale'); }
  }
  const fallback = stored && stored.burned != null && nowMs() - (stored.savedAt || stored.ts || 0) < STALE_MAX_MS ? stored : null;
  // cold miss: wait, but never longer than COLD_DEADLINE_MS
  let timer: any;
  const timeout = new Promise<null>((res) => { timer = setTimeout(() => res(null), COLD_DEADLINE_MS); });
  const p = startRefresh();
  bg(p);
  let fresh: any = null;
  try { fresh = await Promise.race([p, timeout]); } catch {}
  clearTimeout(timer);
  if (fresh && fresh.burned != null) return present(fresh, false, 'miss');
  if (fallback) return present(fallback, true, 'stale');
  if (fresh) return present(fresh, false, 'miss');
  return { decimals: 18, burned: null, team: null, treasury: null, supply: null, price: null, fdv: null, vol24: null, mcap: null, liq: null, src: null, dexErr: 'warming-up', stale: true, cache: 'none', ts: nowMs() };
}

export async function getBurns(env: any): Promise<any[]> {
  const cache = cacheStore();
  const key = new Request('https://numetal.xyz/__burns_v6');
  if (cache) { const hit = await cache.match(key); if (hit) { try { return await hit.json(); } catch {} } }
  const WETH = '0x4200000000000000000000000000000000000006';
  const SWAPS = ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67', '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822'];
  const rpc = async (m: string, p: any) => {
    const r = await fetch(env.BASE_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });
    return (await r.json() as any).result;
  };
  let out: any[] = [];
  try {
    const lists: any[] = await Promise.all(BURN_DESTS.map((dest) => rpc('alchemy_getAssetTransfers', [{ fromBlock: '0x0', toBlock: 'latest', toAddress: dest, contractAddresses: [NUM], category: ['erc20'], withMetadata: true, maxCount: '0x3e8', order: 'desc' }])));
    const merged: any[] = [];
    for (const tr of lists) merged.push(...(((tr && tr.transfers) || []).filter((t: any) => Number(t.value) >= 1)));
    merged.sort((a, b) => String(b.metadata?.blockTimestamp || '').localeCompare(String(a.metadata?.blockTimestamp || '')));
    const list = merged.slice(0, 50);
    out = await Promise.all(list.map(async (t: any) => {
      const from = (t.from || '').toLowerCase();
      let buyback = false;
      try {
        const rc: any = await rpc('eth_getTransactionReceipt', [t.hash]);
        const logs = (rc && rc.logs) || [];
        buyback = logs.some((l: any) => (l.address || '').toLowerCase() === WETH || (l.topics && SWAPS.indexOf(l.topics[0]) >= 0));
      } catch {}
      return { ts: (t.metadata && t.metadata.blockTimestamp) || null, from: t.from, label: BURN_LABELS[from] || null, amount: t.value, tx: t.hash, type: buyback ? 'buyback-burn' : 'manual-burn' };
    }));
    // server-side XSS hardening: only keep canonical hex addresses + tx hashes
    out = out.filter((e: any) => /^0x[0-9a-fA-F]{40}$/.test(e.from || '') && /^0x[0-9a-fA-F]{64}$/.test(e.tx || ''));
  } catch {}
  // 5-min edge cache bounds how often this unauthenticated, CORS-open route hits the
  // metered Alchemy key (env.BASE_RPC_URL) — limits cost-amplification. Pair with a
  // Cloudflare WAF rate-limit rule on /fees/events for a hard ceiling. Burns are
  // infrequent, so a longer TTL costs no meaningful freshness.
  if (out.length && cache) { try { await cache.put(key, new Response(JSON.stringify(out), { headers: { 'cache-control': 'public, max-age=300' } })); } catch {} }
  return out;
}
