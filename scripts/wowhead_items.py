#!/usr/bin/env python3
"""Real drop chances (and binding) for WoW Forever items from Wowhead -> data/drop_rates.json.

Used by the `wowhead-item-data` Claude skill. Wowhead blocks automated requests from cloud/datacenter networks
(this does NOT work from a Claude Code cloud session or GitHub Actions), so run it on your own computer.
It identifies itself honestly, waits between requests (default 3 s), and caches pages it already read.

Usage
  wowhead_items.py fetch 16677 16675 ...          fetch these item ids
  wowhead_items.py fetch --from-list items.txt    ids/Wowhead links, one per line
  wowhead_items.py fetch --tier05                 every Beaststalker piece the Tier 0.5 chain consumes
  wowhead_items.py fetch --binding-only 250619    only BoP/BoE, from the tooltip API (works from the cloud)
  wowhead_items.py parse page.html --id 16677     parse a saved item page (e.g. "Save page as…" from a browser)
  wowhead_items.py show 16677                     print what data/drop_rates.json holds for an item

Each item entry:  {"name", "bop", "drops": [{"npcId", "npc", "chance", "count", "outof"}], "source", "fetched"}
chance = percent of kills that dropped it (Wowhead's count / outof x 100).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data", "drop_rates.json")
CACHE = os.path.join(ROOT, "build", "wowhead-cache")
UA = "wow-f-hunter-gear-opt/1.0 (personal gear planner; https://github.com/t-mccawley/wow-f-hunter-gear-opt)"
ITEM_URL = "https://www.wowhead.com/forever/item={id}"
TOOLTIP_URL = "https://nether.wowhead.com/forever/tooltip/item/{id}"


def load() -> dict:
    try:
        with open(DATA) as f:
            return json.load(f)
    except FileNotFoundError:
        return {"items": {}}


def save(db: dict) -> None:
    db["items"] = dict(sorted(db["items"].items(), key=lambda kv: int(kv[0])))
    with open(DATA, "w") as f:
        json.dump(db, f, indent=1, ensure_ascii=False)
        f.write("\n")


def get(url: str, delay: float) -> str:
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, re.sub(r"[^A-Za-z0-9]+", "_", url) + ".cache")
    if os.path.exists(path) and time.time() - os.path.getmtime(path) < 7 * 86400:
        with open(path, encoding="utf-8") as f:
            return f.read()
    time.sleep(delay)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = r.read().decode("utf-8", "replace")
    with open(path, "w", encoding="utf-8") as f:
        f.write(body)
    return body


def _listview_data(html: str, tab_id: str) -> list:
    """The `data: [...]` array of the Listview whose id is tab_id (e.g. 'dropped-by')."""
    m = re.search(r"new Listview\(\{[^{}]*?id:\s*['\"]%s['\"]" % re.escape(tab_id), html)
    if not m:
        return []
    i = html.find("data:", m.end())
    if i < 0:
        return []
    i = html.find("[", i)
    depth, j, in_str, esc = 0, i, False, False
    while j < len(html):
        c = html[j]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c == "[":
            depth += 1
        elif c == "]":
            depth -= 1
            if depth == 0:
                break
        j += 1
    raw = html[i:j + 1]
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        # Wowhead sometimes emits JS (unquoted keys / WH.TERMS refs); quote keys and drop non-JSON values.
        fixed = re.sub(r'([{,]\s*)([A-Za-z_]\w*)\s*:', r'\1"\2":', raw)
        fixed = re.sub(r':\s*WH\.[\w.\[\]\'"]+', ": null", fixed)
        return json.loads(fixed)


def parse_item_page(html: str) -> dict:
    drops = []
    for row in _listview_data(html, "dropped-by"):
        count, outof = row.get("count"), row.get("outof")
        chance = round(100.0 * count / outof, 2) if count and outof and count > 0 and outof > 0 else None
        if chance is None and isinstance(row.get("percent"), (int, float)):
            chance = round(float(row["percent"]), 2)
        drops.append({"npcId": row.get("id"), "npc": row.get("name"), "chance": chance,
                      "count": count, "outof": outof})
    drops.sort(key=lambda d: -(d["chance"] or 0))
    name = None
    m = re.search(r"<h1[^>]*class=\"heading-size-1\"[^>]*>(.*?)</h1>", html, re.S)
    if m:
        name = re.sub(r"<[^>]+>", "", m.group(1)).strip()
    bop = None
    if "Binds when picked up" in html:
        bop = True
    elif "Binds when equipped" in html:
        bop = False
    return {"name": name, "bop": bop, "drops": drops}


def tooltip_binding(item_id: int, delay: float) -> tuple[str | None, bool | None]:
    try:
        tip = json.loads(get(TOOLTIP_URL.format(id=item_id), delay))
    except Exception:
        return None, None
    t = tip.get("tooltip", "")
    return tip.get("name"), (True if "Binds when picked up" in t else False if "Binds when equipped" in t else None)


def fetch(ids: list[int], delay: float, binding_only: bool = False) -> None:
    db = load()
    for n, iid in enumerate(ids, 1):
        entry = {"source": ITEM_URL.format(id=iid), "fetched": time.strftime("%Y-%m-%d")}
        try:
            if binding_only:
                entry["source"] = TOOLTIP_URL.format(id=iid)
                raise RuntimeError("binding only")
            entry.update(parse_item_page(get(ITEM_URL.format(id=iid), delay)))
        except Exception as e:
            if not binding_only:
                print(f"[{n}/{len(ids)}] {iid}: item page failed ({e}); trying the tooltip for binding only", file=sys.stderr)
            entry["drops"] = []
        name, bop = tooltip_binding(iid, delay)
        entry["name"] = entry.get("name") or name
        if entry.get("bop") is None:
            entry["bop"] = bop
        old = db["items"].get(str(iid), {})
        if not entry["drops"] and old.get("drops"):
            entry["drops"] = old["drops"]  # keep earlier data rather than erase it
            entry["source"], entry["fetched"] = old.get("source"), old.get("fetched")
        db["items"][str(iid)] = entry
        save(db)
        best = entry["drops"][0] if entry["drops"] else None
        print(f"[{n}/{len(ids)}] {iid} {entry.get('name')}: bop={entry.get('bop')} "
              + (f"{best['npc']} {best['chance']}% ({len(entry['drops'])} sources)" if best else "no drop data"))


def ids_from_lines(lines) -> list[int]:
    out = []
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.search(r"item[=/](\d+)", line) or re.match(r"(\d+)", line)
        if m:
            out.append(int(m.group(1)))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch")
    f.add_argument("ids", nargs="*", type=int)
    f.add_argument("--from-list")
    f.add_argument("--tier05", action="store_true")
    f.add_argument("--delay", type=float, default=3.0, help="seconds between requests (default 3)")
    f.add_argument("--binding-only", action="store_true",
                   help="only read binding from Wowhead's tooltip API (works from cloud sessions)")
    p = sub.add_parser("parse")
    p.add_argument("file")
    p.add_argument("--id", type=int, required=True)
    s = sub.add_parser("show")
    s.add_argument("ids", nargs="+", type=int)
    a = ap.parse_args(argv)

    if a.cmd == "fetch":
        ids = list(a.ids)
        if a.from_list:
            with open(a.from_list) as fh:
                ids += ids_from_lines(fh)
        if a.tier05:
            with open(os.path.join(ROOT, "data", "forever_sources.json")) as fh:
                ids += [u["from"] for u in json.load(fh)["tier05"]["upgrades"].values()]
        fetch(list(dict.fromkeys(ids)), a.delay, a.binding_only)
    elif a.cmd == "parse":
        with open(a.file, encoding="utf-8", errors="replace") as fh:
            entry = parse_item_page(fh.read())
        entry.update({"source": f"saved page {os.path.basename(a.file)}", "fetched": time.strftime("%Y-%m-%d")})
        db = load()
        db["items"][str(a.id)] = entry
        save(db)
        print(json.dumps(entry, indent=1))
    elif a.cmd == "show":
        db = load()
        for iid in a.ids:
            print(iid, json.dumps(db["items"].get(str(iid)), indent=1))


if __name__ == "__main__":
    main()
