#!/usr/bin/env python3
"""WoW Forever auction house prices — used by the `wow-ah-prices` Claude skill and the hourly price workflow.

Sources
  * Forever AH (https://forever-ah.com, data from Blizzard's Battle.net API, refreshed hourly). Covers the
    US/EU/KR/TW "Normal" (PvE) ruleset, one house per faction per house id. Free, no key, CORS open.
    Please keep to ~1 request/second and credit "Forever AH" and Blizzard's Battle.net API.
  * auctionhouse.fyi (player-uploaded scans). Covers Normal, PvP and RP for Horde and Alliance in the US.
    Free public reads, no key, but no CORS — so the site reads hourly snapshots this script writes.

All prices are copper per unit (1g = 100s = 10,000c).

Usage
  ah_prices.py markets                                     list market keys
  ah_prices.py price  --market us-normal-horde 16677 12360 current prices for items (ids)
  ah_prices.py craft  --market us-normal-horde 15063       material cost + crafter tip for crafted items
  ah_prices.py snapshot --out web/data                     write the site's hourly data files
Only the Python standard library is used.
"""
from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

FOREVER_AH = "https://forever-ah.com"
FYI = "https://auctionhouse.fyi/api/v1"
UA = "wow-f-hunter-gear-opt/1.0 (+https://github.com/t-mccawley/wow-f-hunter-gear-opt)"

# Market keys shown in the site's dropdown. "Normal" is the PvE ruleset.
MARKETS = {
    "us-normal-horde":    {"label": "US Normal (PvE) · Horde",    "faction": "Horde",    "forever_ah": True,  "fyi": "forever.normal.horde.us"},
    "us-normal-alliance": {"label": "US Normal (PvE) · Alliance", "faction": "Alliance", "forever_ah": True,  "fyi": "forever.normal.alliance.us"},
    "us-pvp-horde":       {"label": "US PvP · Horde",             "faction": "Horde",    "forever_ah": False, "fyi": "forever.pvp.horde.us"},
    "us-pvp-alliance":    {"label": "US PvP · Alliance",          "faction": "Alliance", "forever_ah": False, "fyi": "forever.pvp.alliance.us"},
    "us-rp-horde":        {"label": "US RP · Horde",              "faction": "Horde",    "forever_ah": False, "fyi": "forever.rp.horde.us"},
    "us-rp-alliance":     {"label": "US RP · Alliance",           "faction": "Alliance", "forever_ah": False, "fyi": "forever.rp.alliance.us"},
}
DEFAULT_MARKET = "us-normal-horde"

# Crafting professions Forever AH ranks recipes for (Classic skill line ids).
PROFESSIONS = {164: "Blacksmithing", 165: "Leatherworking", 197: "Tailoring", 202: "Engineering",
               171: "Alchemy", 333: "Enchanting", 185: "Cooking", 129: "First Aid"}

# Default crafter tip: 10% of the materials, at least 10s, at most 50g. Always added to crafted items.
TIP_PCT, TIP_MIN, TIP_MAX = 0.10, 1_000, 500_000

_last_call = 0.0


def get_json(url: str, retries: int = 4):
    """GET with ~1 req/s pacing and Retry-After handling."""
    global _last_call
    for attempt in range(retries):
        wait = 1.05 - (time.monotonic() - _last_call)
        if wait > 0:
            time.sleep(wait)
        _last_call = time.monotonic()
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                time.sleep(float(e.headers.get("Retry-After") or 2 ** attempt))
                continue
            raise
        except urllib.error.URLError:
            if attempt < retries - 1:
                time.sleep(2 ** attempt)
                continue
            raise


def tip_for(mats: int, pct: float = TIP_PCT, lo: int = TIP_MIN, hi: int = TIP_MAX) -> int:
    return int(min(hi, max(lo, mats * pct)))


def fmt_gold(c: int | None) -> str:
    if c is None:
        return "—"
    g, rem = divmod(int(round(c)), 10_000)
    s, cc = divmod(rem, 100)
    return f"{g}g {s:02d}s {cc:02d}c" if g else f"{s}s {cc:02d}c"


# --------------------------------------------------------------------------- Forever AH

def forever_houses(region: str = "us", faction: str | None = None) -> list[dict]:
    houses = [h for h in get_json(f"{FOREVER_AH}/v1/houses")
              if h["region"] == region and h["house_type"] == "real" and h.get("last_snapshot")]
    if faction:
        houses = [h for h in houses if h["name"].startswith(faction)]
    return houses


def forever_market(house_key: int, ids: list[int]) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for i in range(0, len(ids), 50):  # the API pages at 50 rows (paging is ?offset=)
        chunk = ",".join(str(x) for x in ids[i:i + 50])
        d = get_json(f"{FOREVER_AH}/v1/houses/{house_key}/market?ids={chunk}&per_page=50")
        for row in d.get("rows", []):
            cur, st = row.get("current") or {}, row.get("stats") or {}
            out[row["item"]["item_id"]] = {
                "name": row["item"]["name"],
                "min": cur.get("min_unit"), "p10": cur.get("p10_unit"), "median": cur.get("median_unit"),
                "quantity": cur.get("quantity"), "market_value": st.get("market_value"),
                "sold_per_day": st.get("sold_per_day"), "as_of": d.get("as_of"),
                "vendor_buy": row["item"].get("purchase_price") or None,
            }
    return out


def prices_forever(market: str, ids: list[int]) -> dict[int, dict]:
    """Per item, the median across the faction's houses of each house's price (you buy on one of them)."""
    per_house = [forever_market(h["house_key"], ids) for h in forever_houses("us", MARKETS[market]["faction"])]
    out: dict[int, dict] = {}
    for iid in ids:
        rows = [p[iid] for p in per_house if iid in p]
        if not rows:
            continue
        def med(k):
            vals = [r[k] for r in rows if r.get(k)]
            return int(statistics.median(vals)) if vals else None
        out[iid] = {"name": rows[0]["name"], "min": med("min"), "p10": med("p10"), "median": med("median"),
                    "market_value": med("market_value"), "quantity": sum(r.get("quantity") or 0 for r in rows),
                    "houses": len(rows), "as_of": max(r["as_of"] for r in rows if r.get("as_of")),
                    "source": "Forever AH (Blizzard API)"}
    return out


def forever_recipes(house_key: int = 5) -> dict[int, dict]:
    """Recipe reagents for every crafted item, keyed by the crafted item's id."""
    recipes: dict[int, dict] = {}
    for prof_id, prof in PROFESSIONS.items():
        page = 1
        while True:
            d = get_json(f"{FOREVER_AH}/v1/houses/{house_key}/crafting?profession={prof_id}&per_page=50&offset={(page - 1) * 50}")
            rows = d.get("rows", [])
            for r in rows:
                item = r.get("item") or {}
                if not item.get("item_id"):
                    continue
                recipes[item["item_id"]] = {
                    "name": item.get("name"), "profession": r.get("profession") or prof,
                    "recipe": r.get("recipe_name"), "made": r.get("crafted_quantity") or 1,
                    "reagents": [{"id": g["item_id"], "name": g.get("name"), "qty": g["quantity"],
                                  "vendor": g.get("unit_price") if g.get("source") == "vendor" else None}
                                 for g in r.get("reagents", [])],
                }
            if not rows or page * 50 >= d.get("total", 0):
                break
            page += 1
    return recipes


# --------------------------------------------------------------------------- auctionhouse.fyi

def fyi_snapshot(market_id: str) -> dict:
    """{item_id: [price, quantity, observed_ms]} — the latest reading per item."""
    d = get_json(f"{FYI}/ah/{market_id}/snapshot")
    rows = {}
    for row in d.get("rows", []):
        key, price, qty, at = row[0], row[1], row[2], row[3]
        if price is None or key >= 2_147_483_648:  # skip unlisted and suffix/pet variant keys
            continue
        rows[str(key)] = [price, qty, at]
    return {"market": market_id, "at": d.get("at"), "source": "auctionhouse.fyi (player scans)", "rows": rows}


def prices_fyi(market: str, ids: list[int]) -> dict[int, dict]:
    out = {}
    for iid in ids:
        d = get_json(f"{FYI}/ah/{MARKETS[market]['fyi']}/{iid}")
        row = d.get("row")
        if row and row[0] is not None:
            out[iid] = {"min": row[0], "quantity": row[1], "as_of_ms": row[2], "source": "auctionhouse.fyi (player scans)"}
    return out


def prices(market: str, ids: list[int]) -> dict[int, dict]:
    if MARKETS[market]["forever_ah"]:
        got = prices_forever(market, ids)
        missing = [i for i in ids if i not in got]
        if missing:  # fall back to player scans for anything Forever AH has no listing for
            got.update(prices_fyi(market, missing))
        return got
    return prices_fyi(market, ids)


def buy_price(p: dict | None) -> int | None:
    """What one unit costs to buy now: the cheapest listing, else the 14-day market value."""
    if not p:
        return None
    return p.get("min") or p.get("p10") or p.get("market_value")


def vendor_prices() -> dict[int, int]:
    """Copper per unit for items NPC vendors sell (data/vendor_prices.json, made by scripts/vendor_prices.py)."""
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "vendor_prices.json")
    try:
        with open(path) as f:
            return {int(k): v for k, v in json.load(f)["prices"].items()}
    except (OSError, ValueError, KeyError):
        return {}


def cheapest(ah: int | None, *vendor: int | None) -> tuple[int | None, str | None]:
    """The lower of the AH price and any vendor price (vendor only if a vendor sells it)."""
    v = min((x for x in vendor if x), default=None)
    if ah and (not v or ah <= v):
        return ah, "ah"
    return (v, "vendor") if v else (None, None)


def craft_cost(market: str, item_ids: list[int], tip_pct=TIP_PCT, tip_min=TIP_MIN, tip_max=TIP_MAX) -> dict[int, dict]:
    recipes = forever_recipes()
    wanted = {i: recipes[i] for i in item_ids if i in recipes}
    reagent_ids = sorted({g["id"] for r in wanted.values() for g in r["reagents"]})
    p = prices(market, reagent_ids) if reagent_ids else {}
    vendor = vendor_prices()
    out = {}
    for iid, r in wanted.items():
        mats, lines = 0, []
        for g in r["reagents"]:
            unit, src = cheapest(buy_price(p.get(g["id"])), g["vendor"], vendor.get(g["id"]))
            lines.append({**g, "unit": unit, "from": src})
            mats += (unit or 0) * g["qty"]
        mats = int(mats / (r["made"] or 1))
        tip = tip_for(mats, tip_pct, tip_min, tip_max)
        out[iid] = {"name": r["name"], "profession": r["profession"], "materials": mats, "tip": tip,
                    "total": mats + tip, "reagents": lines,
                    "complete": all(l["unit"] for l in lines)}
    return out


# --------------------------------------------------------------------------- CLI

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("markets")
    for name in ("price", "craft"):
        sp = sub.add_parser(name)
        sp.add_argument("--market", default=DEFAULT_MARKET, choices=MARKETS)
        sp.add_argument("--json", action="store_true")
        sp.add_argument("ids", nargs="+", type=int)
    sp = sub.add_parser("snapshot")
    sp.add_argument("--out", default="web/data")
    a = ap.parse_args(argv)

    if a.cmd == "markets":
        for k, m in MARKETS.items():
            print(f"{k:20s} {m['label']:28s} {'Forever AH (Blizzard API) + ' if m['forever_ah'] else ''}auctionhouse.fyi")
    elif a.cmd == "price":
        res = prices(a.market, a.ids)
        if a.json:
            print(json.dumps(res, indent=2))
        else:
            for iid in a.ids:
                p = res.get(iid)
                print(f"{iid:>7}  {(p or {}).get('name', ''):35s} buy {fmt_gold(buy_price(p)):>14}  "
                      f"market {fmt_gold((p or {}).get('market_value')):>14}  qty {(p or {}).get('quantity', 0)}  "
                      f"{(p or {}).get('source', 'no listings')}")
    elif a.cmd == "craft":
        res = craft_cost(a.market, a.ids)
        if a.json:
            print(json.dumps(res, indent=2))
        else:
            for iid in a.ids:
                c = res.get(iid)
                if not c:
                    print(f"{iid:>7}  not a known recipe")
                    continue
                print(f"{iid:>7}  {c['name']} ({c['profession']}): mats {fmt_gold(c['materials'])} + tip "
                      f"{fmt_gold(c['tip'])} = {fmt_gold(c['total'])}{'' if c['complete'] else '  (some reagents unpriced)'}")
                for g in c["reagents"]:
                    print(f"           {g['qty']:>3} × {g['name']:30s} {fmt_gold(g['unit'])}{' (vendor)' if g['vendor'] else ''}")
    elif a.cmd == "snapshot":
        os.makedirs(a.out, exist_ok=True)
        status = {"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "markets": {}, "errors": []}
        for key, m in MARKETS.items():
            try:
                snap = fyi_snapshot(m["fyi"])
                with open(os.path.join(a.out, f"prices-{key}.json"), "w") as f:
                    json.dump(snap, f, separators=(",", ":"))
                status["markets"][key] = {"label": m["label"], "items": len(snap["rows"]), "at": snap["at"]}
            except Exception as e:  # keep going; the site shows what's missing
                status["errors"].append(f"{key}: {e}")
        try:
            with open(os.path.join(a.out, "recipes.json"), "w") as f:
                json.dump(forever_recipes(), f, separators=(",", ":"))
        except Exception as e:
            status["errors"].append(f"recipes: {e}")
        with open(os.path.join(a.out, "status.json"), "w") as f:
            json.dump(status, f, indent=1)
        print(json.dumps(status, indent=1))
        if len(status["errors"]) == len(MARKETS) + 1:
            sys.exit(1)


if __name__ == "__main__":
    main()
