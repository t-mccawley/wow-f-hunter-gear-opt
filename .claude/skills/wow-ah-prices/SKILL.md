---
name: wow-ah-prices
description: Look up live WoW Forever auction house prices (US, Normal/PvE Horde by default; Alliance, PvP and RP selectable) and the full cost of crafted gear including materials and a crafter tip. Use when asked what an item, reagent or crafted piece costs on the WoW Forever AH, when estimating gold cost for gear upgrades, or when refreshing the site's price data in this repo.
---

# WoW Forever AH prices

Everything goes through `scripts/ah_prices.py` (Python 3 standard library only). Run it from the repo root.

## Sources (and why two)

| Source | Covers | Freshness | Notes |
|---|---|---|---|
| **Forever AH** — `https://forever-ah.com` | US/EU/KR/TW **Normal (PvE)**, every house | hourly, from Blizzard's Battle.net API | Primary for Normal. No key, CORS open, ~1 req/s, pages at 50 rows via `offset=`. Also provides recipe reagents. |
| **auctionhouse.fyi** — `https://auctionhouse.fyi/api/v1` | US Normal, PvP, RP × Horde/Alliance | hourly snapshot of player-uploaded scans | Used for PvP/RP and as fallback. No key, but **no CORS**, so the site reads snapshots that the hourly workflow writes to `web/data/`. RP markets currently have no scans. |

Both report **copper per unit** (1g = 100s = 10,000c). Credit "Forever AH", Blizzard's Battle.net API and auctionhouse.fyi wherever prices are shown.

Forever AH's US Normal ruleset has several houses per faction (e.g. Horde #113, #114, #115, #120, #124). Unless a specific house is asked for, a market price is the **median across that faction's houses** of each house's price.

## Market keys

`us-normal-horde` (default) · `us-normal-alliance` · `us-pvp-horde` · `us-pvp-alliance` · `us-rp-horde` · `us-rp-alliance`

```bash
python3 scripts/ah_prices.py markets
```

## Item prices

```bash
python3 scripts/ah_prices.py price 12360 15063                 # default market
python3 scripts/ah_prices.py price --market us-pvp-horde 12360  # another market
python3 scripts/ah_prices.py price --json 12360                 # machine-readable
```

"buy" = cheapest current listing (what you'd pay now), falling back to the 14-day market value. Bind-on-pickup gear never has listings; that's expected, not an error.

## Crafted items: materials + crafter tip (always)

```bash
python3 scripts/ah_prices.py craft 15063 15062
```

Cost = Σ(reagent qty × reagent buy price, or vendor price for vendor reagents) ÷ items per craft **+ a crafter tip**. The tip is **always included**: 10% of the materials, at least 10s, at most 50g (`TIP_PCT`, `TIP_MIN`, `TIP_MAX` in the script; the website lets the user change it). Every reagent costs the **lower of its AH price and its vendor price** when an NPC vendor sells it (`data/vendor_prices.json`, built by `scripts/vendor_prices.py` from the wow-classic-items dataset plus hand-added `vendorItems` in `data/forever_sources.json`). If a reagent has no price, say so ("some reagents unpriced") instead of treating it as free.

When an item is both craftable and listed on the AH, report both and use the cheaper as its gold cost.

## Refreshing the site's data

```bash
python3 scripts/ah_prices.py snapshot --out web/data
```

Writes `prices-<market>.json` (`rows: {itemId: [copperPrice, quantity, observedMs]}`), `recipes.json` (crafted item id → reagents) and `status.json`. The `deploy` GitHub workflow runs this hourly; don't commit the output.

## Network

These hosts must be reachable: `forever-ah.com`, `auctionhouse.fyi`. In a Claude Code cloud session they are on this repo's environment allowlist; if a request is refused by the proxy, the host was removed from it.
