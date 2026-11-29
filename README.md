# wow-f-hunter-gear-opt

Gear upgrade planner for WoW Forever Hunters: **https://t-mccawley.github.io/wow-f-hunter-gear-opt/**

Paste your [wowsims](https://www.wowsims.com/forever/hunter/dps/) link and a list of items, and the site:

1. **Sims every item against your current gear** with the wowsims/forever engine, compiled to WebAssembly and run in your browser (one sim per way to equip it: both ring/trinket slots, either hand, every random "of the …" roll), using the same random seed for every sim.
2. **Says where to get it** (drop / quest / vendor / crafted / reputation / PvP), from the wowsims item database.
3. **Prices it** on the auction house you pick (default **US Normal (PvE) · Horde**). Crafted items cost materials plus a **crafter tip**, which is always added. Time to get each item is estimated from assumptions you can edit.
4. Shows a **sortable table** of upgrades with DPS gain, gold, time, total cost, and DPS per 100g.
5. Asks **Claude** (with your own Anthropic API key, sent only from your browser to the Anthropic API) which items to chase first.

## How it's built

| Piece | Where |
|---|---|
| Sim engine (Go → WASM): link decoding, item lookup, sim with item swaps | `sim/gearopt/` (built inside a checkout of [wowsims/forever](https://github.com/wowsims/forever) at the commit in `sim/WOWSIMS_REF`) |
| Static site (no framework) | `web/` |
| AH prices skill and script | `.claude/skills/wow-ah-prices/`, `scripts/ah_prices.py` |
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
