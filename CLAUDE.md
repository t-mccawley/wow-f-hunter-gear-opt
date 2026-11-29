# Notes for Claude

- Static site in `web/` (plain ES modules, no framework). Generated, git-ignored: `web/sim/` (wasm), `web/vendor/` (SDK bundle), `web/data/` (prices).
- The sim engine is `sim/gearopt/*.go`. It only compiles inside a wowsims/forever checkout, so use `scripts/build-wasm.sh` (it sets `WOWSIMS_DIR` to reuse a checkout). Test with the native CLI (`GEAROPT_CLI=1`).
- For AH prices use the `wow-ah-prices` skill / `scripts/ah_prices.py`. Crafted items always include a crafter tip.
- Claude calls in `web/llm.js` use the official `@anthropic-ai/sdk` (bundled by esbuild), model `claude-opus-5-5`.
- Before pushing a UI change, run the site locally and check it at phone width (390px).
