#!/usr/bin/env python3
"""Vendor buy prices (copper per unit) for items NPC vendors sell -> data/vendor_prices.json.

The planner uses min(AH price, vendor price) for every material and consumable a vendor sells.

Sources:
  * wow-classic-items (npm, MIT, https://github.com/nakroma/wow-classic-items): Classic Era item data; its
    `vendorPrice` is set only for items an NPC vendor sells. Pinned below.
  * data/forever_sources.json "vendorItems": hand-maintained entries the dataset lacks (reputation vendors such as
    the Alterac Valley supply officers), each with the page it came from.

Usage:  scripts/vendor_prices.py            (downloads the pinned package with `npm pack` into build/)
"""
import json
import os
import subprocess
import sys
import tarfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACKAGE = "wow-classic-items@2.0.1"
BUILD = os.path.join(ROOT, "build", "wow-classic-items")
OUT = os.path.join(ROOT, "data", "vendor_prices.json")


def dataset() -> list[dict]:
    os.makedirs(BUILD, exist_ok=True)
    tgz = [f for f in os.listdir(BUILD) if f.endswith(".tgz")]
    if not tgz:
        subprocess.run(["npm", "pack", PACKAGE, "--silent"], cwd=BUILD, check=True, stdout=subprocess.DEVNULL)
        tgz = [f for f in os.listdir(BUILD) if f.endswith(".tgz")]
    with tarfile.open(os.path.join(BUILD, tgz[0])) as t:
        member = t.getmember("package/data/json/data.json")
        return json.load(t.extractfile(member))


def main() -> None:
    prices: dict[str, int] = {}
    for it in dataset():
        if it.get("vendorPrice"):
            prices[str(it["itemId"])] = int(it["vendorPrice"])
    with open(os.path.join(ROOT, "data", "forever_sources.json")) as f:
        extra = json.load(f).get("vendorItems", {})
    for iid, row in extra.items():
        if iid.startswith("_"):
            continue
        prices[iid] = round(row["price"] / row.get("per", 1))
    out = {
        "_about": f"Copper per unit for items NPC vendors sell. From {PACKAGE} (MIT; vendorPrice, Classic Era) plus "
                  "data/forever_sources.json vendorItems. Regenerate with scripts/vendor_prices.py.",
        "prices": dict(sorted(prices.items(), key=lambda kv: int(kv[0]))),
    }
    with open(OUT, "w") as f:
        json.dump(out, f, separators=(",", ":"))
        f.write("\n")
    print(f"{len(prices)} vendor prices -> {os.path.relpath(OUT, ROOT)}", file=sys.stderr)


if __name__ == "__main__":
    main()
