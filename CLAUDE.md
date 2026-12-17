# Notes for Claude

- Static site in `web/` (plain ES modules, no framework). Generated, git-ignored: `web/sim/` (wasm), `web/vendor/` (SDK bundle), `web/data/` (prices).
- The sim engine is `sim/gearopt/*.go`. It only compiles inside a wowsims/forever checkout, so use `scripts/build-wasm.sh` (it sets `WOWSIMS_DIR` to reuse a checkout). Test with the native CLI (`GEAROPT_CLI=1`).
- For AH prices use the `wow-ah-prices` skill / `scripts/ah_prices.py`. Crafted items always include a crafter tip.
- Drop chances and BoP/BoE: the `wowhead-item-data` skill writes `data/drop_rates.json`. Wowhead blocks cloud/datacenter
  requests to item pages; don't try to get around that (run it on the user's computer, or use `--binding-only` from the cloud).
- `data/forever_sources.json` is hand-maintained (Tier 0.5 chain, Tarnished Undermine Reals, 10-player bosses); cite the guide you update it from.
- Vendor prices: `data/vendor_prices.json` from `scripts/vendor_prices.py` (wow-classic-items, MIT, pinned) plus
  `vendorItems` in `data/forever_sources.json` for vendors it lacks. Every material/consumable costs min(AH, vendor).
- `data/*.json` is committed and copied into `web/data/` at deploy (for local testing: `cp data/*.json web/data/`).
- Claude calls in `web/llm.js` use the official `@anthropic-ai/sdk` (bundled by esbuild), model `claude-opus-5-5`.
- Before pushing a UI change, run the site locally and check it at phone width (390px).
