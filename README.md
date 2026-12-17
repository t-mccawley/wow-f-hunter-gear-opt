# wow-f-hunter-gear-opt

Gear tools for WoW Forever Hunters: **https://t-mccawley.github.io/wow-f-hunter-gear-opt/**

- **Upgrade planner** (`index.html`): which items to chase, what each is worth in DPS, gold and time.
- **Gear set optimizer** (`optimizer.html`): for each encounter and build (wowsims links), the gear set from your item
  pool with the most DPS. It sims every combination when the pool allows; bigger pools are narrowed per slot first
  (set pieces kept), then gear sets are simmed in stages (low → medium → high iterations).

Paste your [wowsims](https://www.wowsims.com/forever/hunter/dps/) link and a list of items, and the site:

1. **Sims every item against your current gear** with the wowsims/forever engine, compiled to WebAssembly and run in your browser (one sim per way to equip it: both ring/trinket slots, either hand, every random "of the …" roll), using the same random seed for every sim.
2. **Says where to get it** (drop / quest / vendor / crafted / reputation / PvP), from the wowsims item database.
3. **Prices it** on the auction house you pick (default **US Normal (PvE) · Horde**). Crafted items cost materials plus a **crafter tip**, which is always added. Anything an NPC vendor sells costs the
   lower of its AH and vendor price (vendor prices from the MIT [wow-classic-items](https://github.com/nakroma/wow-classic-items) dataset, plus hand-added reputation vendors).
4. **Estimates the time to get it.** Dungeon drops use real drop chances from Wowhead (where fetched) and a loot-competition
   model (other players rolling, 10-player UBRS, ranged weapons treated separately). Runs needed are the number that
   gives a 90% chance (adjustable) of having the item: 1 − (1 − win chance per run)^runs ≥ 90%. Tier 0.5 pieces count the Tier 0 piece
   plus the remaining quest-chain parts. Tarnished Undermine Real items count farming time from your current Reals.
   Every assumption can be changed in **Advanced settings**.
5. **Values consumables and enchants** too (optional lists). Each consumable is simmed on its own (arrows are compared with Jagged Arrow): one
   your link already uses is valued by removing it, a new one is added, replacing whatever it can't stack with. Each enchant
   is simmed on the item you wear in its slot (+0 if that slot already has it). Consumables cost what one fight uses (one elixir/flask/food;
   one potion or rune per 2 minutes of fight; arrows for 30 minutes of boss + trash at the bow's rate of fire); enchants cost their materials (from the Wowhead recipe tooltip) plus the crafter tip, or the
   scope/kit item.
6. Counts only gains of at least **0.5% DPS** (adjustable) as upgrades; nothing below that is priced or looked up.
7. Shows a **sortable, slot-filterable table** of upgrades, a **bar chart** of the top 10, and an **item sets** table that
   sims set pieces together so set bonuses (e.g. Devilsaur 2-piece) show up.
8. Asks **Claude** (with your own Anthropic API key, sent only from your browser to the Anthropic API) to rank each
   item, or for an overall plan grouped by dungeon, quest chain, Reals farming or battlegrounds.

## How it's built

| Piece | Where |
|---|---|
| Sim engine (Go → WASM): link decoding, item lookup, sim with item swaps | `sim/gearopt/` (built inside a checkout of [wowsims/forever](https://github.com/wowsims/forever) at the commit in `sim/WOWSIMS_REF`) |
| Static site (no framework) | `web/` |
| AH prices skill and script | `.claude/skills/wow-ah-prices/`, `scripts/ah_prices.py` |
| Drop chances and binding skill and script (run on your own computer) | `.claude/skills/wowhead-item-data/`, `scripts/wowhead_items.py` → `data/drop_rates.json` |
| Tier 0.5 chain, Undermine Reals, 10-player bosses (from method.gg guides) | `data/forever_sources.json` |
| Build and deploy (on push, and hourly for prices) | `.github/workflows/deploy.yml` → GitHub Pages |

Price sources:
- [Forever AH](https://forever-ah.com) uses Blizzard's Battle.net API. It covers the Normal ruleset, and the page fetches it live.
- [auctionhouse.fyi](https://auctionhouse.fyi) uses player scans. It covers PvP and RP, and the hourly workflow snapshots it.

## Local development

Needs Go 1.27, `protoc`, Node 22 and Python 3.

```bash
GEAROPT_CLI=1 ./scripts/build-wasm.sh        # web/sim/gearopt.wasm.gz, plus a native CLI at build/gearopt
npm ci && npm run build:vendor               # web/vendor/anthropic.js
python3 scripts/ah_prices.py snapshot --out web/data
python3 -m http.server -d web 8000           # open http://localhost:8000

# Engine from the command line:
echo '<wowsims link>' > link.txt
./build/gearopt -link link.txt -items "16677,Hand of Justice" -iters 2000
```

To move to a newer wowsims version, put the new commit SHA in `sim/WOWSIMS_REF`.

Credits: simulation by [wowsims/forever](https://github.com/wowsims/forever) (MIT). Not affiliated with Blizzard Entertainment.
