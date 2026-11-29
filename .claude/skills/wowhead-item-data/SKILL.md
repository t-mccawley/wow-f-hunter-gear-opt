---
name: wowhead-item-data
description: Get real WoW Forever drop chances (per boss) and Bind-on-Pickup/Equip status from Wowhead into data/drop_rates.json, which the gear planner site uses to estimate how many dungeon runs an item takes. Use when asked for an item's drop chance, when the site shows "assumed" drop chances, or to refresh drop data for a list of items.
---

# Wowhead item data (drop chances + binding)

Script: `scripts/wowhead_items.py` (Python 3 standard library). Output: `data/drop_rates.json`, committed to the repo and
copied into the site at deploy. On the site, a drop chance from this file shows as "Wowhead"; anything missing falls back
to the "assumed drop chance" in Advanced settings.

## Where it can run

Wowhead blocks automated page requests from cloud and datacenter networks. Item pages return a CloudFront
"Request blocked" 403 from Claude Code cloud sessions and GitHub Actions. **Do not try to get around that block**:
no browser user-agent spoofing, no headless browsers, no proxies. Instead:

1. **On the user's own computer** (preferred). In a Claude Code session on their machine, or a cloud session with their
   computer attached through Remote Control, run:
   ```bash
   python3 scripts/wowhead_items.py fetch --tier05 16677 18323 ...   # item ids or --from-list file
   ```
   It sends an honest user agent, waits 3 s between requests (`--delay`), and caches pages in `build/wowhead-cache/` for 7 days.
   Then commit `data/drop_rates.json` and push. The site redeploys.
2. **From a saved page.** The user saves the Wowhead item page from their browser (Save page as → HTML) and runs
   `python3 scripts/wowhead_items.py parse saved.html --id <itemId>`.
3. **Pasted numbers.** If the user pastes the "Dropped by" tab (NPC, count, out of, %), write the entry into
   `data/drop_rates.json` by hand in the same shape (below).

**Binding only** (BoP/BoE) works from anywhere, including cloud sessions, because it uses Wowhead's tooltip API:
`python3 scripts/wowhead_items.py fetch --binding-only <ids>`. The site uses it to warn when a Bind-on-Pickup crafted item
needs a profession the character doesn't have.

## Data shape

```json
"16677": {"name": "Beaststalker's Cap", "bop": true,
          "drops": [{"npcId": 1853, "npc": "Darkmaster Gandling", "chance": 11.0, "count": 1150, "outof": 10450}],
          "source": "https://www.wowhead.com/forever/item=16677", "fetched": "2026-11-29"}
```

`chance` is percent per kill (count ÷ out of × 100). With few kills recorded (`outof` < 100) the number is noisy, so say so.
A re-fetch never erases existing drops when the new fetch finds none.

## Related data

`data/forever_sources.json` holds hand-maintained facts that aren't on Wowhead item pages: the Tier 0.5 (Dungeon Set 2)
quest chain (gold and hours per part, which Tier 0 piece each upgrade consumes), Tarnished Undermine Real costs and reals
per dungeon clear, and the 10-player (UBRS) boss list used by the loot-competition model. Its `_about` names the guides it
came from. Update it from those guides when they change.
