// Auction house prices for WoW Forever. Mirrors scripts/ah_prices.py (the wow-ah-prices skill).
//  * Normal (PvE) markets: live from Forever AH (Blizzard Battle.net API, hourly; CORS open), median across the
//    faction's houses unless one house is chosen; falls back to the hourly auctionhouse.fyi snapshot.
//  * PvP / RP markets: hourly auctionhouse.fyi snapshot (player scans) written by the deploy workflow.
// All prices are copper per unit.

const FOREVER_AH = "https://forever-ah.com";

export const MARKETS = {
  "us-normal-horde": { label: "US Normal (PvE) · Horde", faction: "Horde", foreverAh: true },
  "us-normal-alliance": { label: "US Normal (PvE) · Alliance", faction: "Alliance", foreverAh: true },
  "us-pvp-horde": { label: "US PvP · Horde", faction: "Horde", foreverAh: false },
  "us-pvp-alliance": { label: "US PvP · Alliance", faction: "Alliance", foreverAh: false },
  "us-rp-horde": { label: "US RP · Horde", faction: "Horde", foreverAh: false },
  "us-rp-alliance": { label: "US RP · Alliance", faction: "Alliance", foreverAh: false },
};
export const DEFAULT_MARKET = "us-normal-horde";

let lastCall = 0;
async function getJSON(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const wait = 1050 - (Date.now() - lastCall); // ~1 request/second, as Forever AH asks
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    try {
      const r = await fetch(url);
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 1000 * Number(r.headers.get("Retry-After") || 2 ** i)));
        continue;
      }
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      if (i === tries - 1) throw e;
    }
  }
  throw new Error(`failed: ${url}`);
}

let housesCache = null;
export async function foreverHouses() {
  if (!housesCache) {
    housesCache = getJSON(`${FOREVER_AH}/v1/houses`).then((hs) =>
      hs.filter((h) => h.region === "us" && h.house_type === "real" && h.last_snapshot));
  }
  return housesCache;
}

export async function housesFor(market) {
  const m = MARKETS[market];
  if (!m?.foreverAh) return [];
  return (await foreverHouses()).filter((h) => h.name.startsWith(m.faction));
}

async function foreverMarket(houseKey, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const d = await getJSON(`${FOREVER_AH}/v1/houses/${houseKey}/market?ids=${ids.slice(i, i + 50).join(",")}&per_page=50`);
    for (const row of d.rows || []) {
      const cur = row.current || {}, st = row.stats || {};
      out.set(row.item.item_id, {
        name: row.item.name, min: cur.min_unit, p10: cur.p10_unit, median: cur.median_unit,
        quantity: cur.quantity || 0, marketValue: st.market_value, soldPerDay: st.sold_per_day,
        vendorBuy: row.item.purchase_price || null, asOf: d.as_of,
      });
    }
  }
  return out;
}

const median = (xs) => {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
};

const snapshots = {};
async function snapshot(market) {
  if (!(market in snapshots)) {
    snapshots[market] = fetch(`data/prices-${market}.json`, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return snapshots[market];
}

export async function snapshotStatus() {
  try {
    const r = await fetch("data/status.json", { cache: "no-cache" });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/**
 * Prices for item ids. Returns Map id -> {buy, marketValue, quantity, source, asOf, houses}.
 * house: "all" (median across the faction's houses) or a Forever AH house_key.
 */
export async function getPrices(market, house, ids, onStatus = () => {}) {
  ids = [...new Set(ids)].filter(Boolean);
  const out = new Map();
  const m = MARKETS[market];
  if (m.foreverAh && ids.length) {
    try {
      let houses = await housesFor(market);
      if (house !== "all") houses = houses.filter((h) => String(h.house_key) === String(house));
      const per = [];
      for (const [i, h] of houses.entries()) {
        onStatus(`Fetching live prices from Forever AH (house ${i + 1}/${houses.length})…`);
        per.push(await foreverMarket(h.house_key, ids));
      }
      for (const id of ids) {
        const rows = per.map((p) => p.get(id)).filter(Boolean);
        if (!rows.length) continue;
        const buy = median(rows.map((r) => r.min || r.p10 || r.marketValue));
        out.set(id, {
          buy, marketValue: median(rows.map((r) => r.marketValue)),
          quantity: rows.reduce((a, r) => a + (r.quantity || 0), 0), houses: rows.length,
          vendorBuy: rows[0].vendorBuy, asOf: rows.map((r) => r.asOf).sort().pop(),
          source: "Forever AH (Blizzard API)",
        });
      }
    } catch (e) {
      onStatus(`Forever AH unavailable (${e.message}); using the hourly snapshot.`);
    }
  }
  const snap = await snapshot(market);
  if (snap?.rows) {
    for (const id of ids) {
      if (out.has(id)) continue;
      const row = snap.rows[String(id)];
      if (row && row[0] != null) {
        out.set(id, { buy: row[0], quantity: row[1], asOf: new Date(row[2]).toISOString(), source: "auctionhouse.fyi (player scans)" });
      }
    }
  }
  return out;
}

let recipesCache = null;
export async function recipes() {
  if (!recipesCache) {
    recipesCache = fetch("data/recipes.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  }
  return recipesCache;
}

/** Vendor buy prices (copper per unit) for items, from Forever AH item details. */
export async function vendorPrices(ids) {
  const out = new Map();
  for (const id of [...new Set(ids)]) {
    try {
      const it = await getJSON(`${FOREVER_AH}/v1/items/${id}`);
      // Per unit: arrows and the like are sold in stacks (purchase_quantity).
      if (it.purchase_price) out.set(id, it.purchase_price / (it.purchase_quantity || 1));
    } catch { /* unknown item: leave unpriced */ }
  }
  return out;
}

export function fmtGold(c) {
  if (c == null || Number.isNaN(c)) return "—";
  c = Math.round(c);
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cc = c % 100;
  if (g >= 100) return `${g.toLocaleString()}g`;
  if (g) return `${g}g ${s}s`;
  if (s) return `${s}s ${cc}c`;
  return `${cc}c`;
}
