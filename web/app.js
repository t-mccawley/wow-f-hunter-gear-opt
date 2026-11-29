import { MARKETS, DEFAULT_MARKET, housesFor, getPrices, recipes, vendorPrices, fmtGold, snapshotStatus } from "./prices.js";

const $ = (id) => document.getElementById(id);
const SLOT_NAMES = ["Head", "Neck", "Shoulder", "Back", "Chest", "Wrist", "Hands", "Waist", "Legs", "Feet",
  "Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Main hand", "Off hand", "Ranged"];
const EXAMPLE_ITEMS = `# Example pre-raid Hunter upgrades — replace with your own list
Beaststalker's Cap
Mark of Fordring
Truestrike Shoulders
Cadaverous Armor
Devilsaur Gauntlets
Devilsaur Leggings
Blackstone Ring
Painweaver Band
Hand of Justice
Blackhand's Breadth
Satyr's Bow
Blackcrow
Dal'Rend's Sacred Charge
Dal'Rend's Tribal Guardian
Barbarous Blade
Bloodmail Boots`;

// ----------------------------------------------------------------------------- storage (per-device conveniences)
const store = {
  get(k) { try { return localStorage.getItem(`hgp:${k}`); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(`hgp:${k}`) : localStorage.setItem(`hgp:${k}`, v); } catch { /* private mode */ } },
};
const PERSIST = ["link", "items", "market", "iters", "gph", "tip-pct", "tip-min", "tip-max", "dungeon-hours", "dungeon-drop",
  "raid-hours", "raid-drop", "quest-hours", "rep-hours", "pvp-hours", "world-hours", "buy-hours"];

// ----------------------------------------------------------------------------- simulator (WebAssembly in workers)
class Engine {
  constructor() { this.workers = []; this.idle = []; this.queue = []; this.pending = new Map(); this.seq = 0; }

  async load(onStatus) {
    onStatus("Downloading simulator (≈5 MB, cached after the first visit)…");
    const res = await fetch("sim/gearopt.wasm.gz");
    if (!res.ok) throw new Error(`couldn't download the simulator (${res.status})`);
    let bytes;
    if (res.headers.get("content-encoding")?.includes("gzip")) {
      bytes = await res.arrayBuffer(); // the server already decompressed it
    } else {
      bytes = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    }
    onStatus("Compiling simulator…");
    const module = await WebAssembly.compile(bytes);
    const n = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
    await Promise.all(Array.from({ length: n }, async () => {
      const w = new Worker("sim-worker.js");
      w.onmessage = (e) => this.#done(w, e.data);
      w.onerror = (e) => console.error("worker error", e);
      this.workers.push(w);
      await this.#send(w, { type: "init", module });
      this.idle.push(w);
    }));
    this.#pump();
  }

  get threads() { return this.workers.length; }

  #send(w, msg) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); w.postMessage({ ...msg, id }); });
  }

  #done(w, data) {
    const p = this.pending.get(data.id);
    this.pending.delete(data.id);
    if (!p) return;
    if (data.error) p.reject(new Error(data.error)); else p.resolve(data.ok);
    if (!this.idle.includes(w) && this.workers.includes(w) && w.busy) { w.busy = false; this.idle.push(w); this.#pump(); }
  }

  #pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.shift();
      const { msg, resolve, reject } = this.queue.shift();
      w.busy = true;
      this.#send(w, msg).then(resolve, reject);
    }
  }

  call(type, arg) {
    return new Promise((resolve, reject) => {
      this.queue.push({ msg: { type, arg: typeof arg === "string" ? arg : JSON.stringify(arg) }, resolve, reject });
      this.#pump();
    });
  }
}
const engine = new Engine();

// ----------------------------------------------------------------------------- UI helpers
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (id) => Number($(id).value) || 0;
const iconUrl = (icon) => icon ? `https://wow.zamimg.com/images/wow/icons/medium/${encodeURIComponent(icon)}.jpg` : "";
const itemUrl = (info) => `https://www.wowhead.com/classic/item=${info.id}${info.suffix ? `?rand=${info.suffix}` : ""}`;
function fmtHours(h) {
  if (h == null) return "—";
  if (h < 1) return `${Math.max(5, Math.round(h * 60 / 5) * 5)} min`;
  if (h < 10) return `${h.toFixed(1)} h`;
  return `${Math.round(h)} h`;
}
function setProgress(frac, text, isError = false) {
  $("progress").hidden = false;
  if (frac != null) $("progress").querySelector(".bar span").style.width = `${Math.round(frac * 100)}%`;
  const s = $("progress").querySelector(".status");
  s.textContent = text;
  s.classList.toggle("error", isError);
}

function assumptions() {
  return {
    goldPerHour: num("gph"), tipPct: num("tip-pct"), tipMinGold: num("tip-min"), tipMaxGold: num("tip-max"),
    dungeonRunHours: num("dungeon-hours"), dungeonDropPct: num("dungeon-drop") || 15, raidLockoutHours: num("raid-hours"),
    raidDropPct: num("raid-drop") || 12, questHours: num("quest-hours"), repHours: num("rep-hours"), pvpHours: num("pvp-hours"),
    worldDropHours: num("world-hours"), buyHours: num("buy-hours"),
  };
}

// ----------------------------------------------------------------------------- costs
function craftCost(recipe, prices, A) {
  let mats = 0, complete = true;
  const lines = recipe.reagents.map((g) => {
    const unit = g.vendor || prices.get(g.id)?.buy || null;
    if (!unit) complete = false;
    mats += (unit || 0) * g.qty;
    return { ...g, unit };
  });
  mats = Math.round(mats / (recipe.made || 1));
  const tip = Math.round(Math.min(A.tipMaxGold * 1e4, Math.max(A.tipMinGold * 1e4, mats * A.tipPct / 100)));
  return { mats, tip, total: mats + tip, complete, lines };
}

/** Every way to get the item, with gold (copper) and hours; the cheapest by total cost is used. */
function acquisition(info, ctx, A) {
  const opts = [];
  const price = ctx.prices.get(info.id);
  if (price?.buy) {
    opts.push({ kind: "ah", text: `Buy on the AH (${price.quantity ?? "?"} listed${price.houses ? ` across ${price.houses} houses` : ""})`, gold: price.buy, hours: A.buyHours });
  }
  for (const s of info.sources || []) {
    switch (s.kind) {
      case "crafted": {
        const r = ctx.recipes[info.id];
        if (r) {
          const c = craftCost(r, ctx.prices, A);
          opts.push({
            kind: "craft", text: `Crafted (${s.profession}): materials ${fmtGold(c.mats)} + tip ${fmtGold(c.tip)}${c.complete ? "" : " — some materials unpriced"}`,
            gold: c.total, hours: A.buyHours, detail: c.lines.map((g) => `${g.qty} × ${g.name} @ ${fmtGold(g.unit)}${g.vendor ? " (vendor)" : ""}`),
          });
        } else {
          opts.push({ kind: "craft", text: `Crafted (${s.profession}) — no recipe price data`, gold: null, hours: A.buyHours });
        }
        break;
      }
      case "drop": {
        const world = !s.zone || /world drop/i.test(s.text);
        if (world) { opts.push({ kind: "drop", text: `${s.text} (world drop)`, gold: 0, hours: A.worldDropHours }); break; }
        if (s.raid) {
          const kills = Math.ceil(100 / A.raidDropPct);
          opts.push({ kind: "raid", text: `${s.text} · ~${kills} lockouts (${kills} weeks) at ${A.raidDropPct}%`, gold: 0, hours: kills * A.raidLockoutHours, weeks: kills });
        } else {
          const runs = Math.ceil(100 / A.dungeonDropPct);
          opts.push({ kind: "dungeon", text: `${s.text} · ~${runs} runs at ${A.dungeonDropPct}%`, gold: 0, hours: runs * A.dungeonRunHours });
        }
        break;
      }
      case "quest": opts.push({ kind: "quest", text: s.text, gold: 0, hours: A.questHours }); break;
      case "vendor": opts.push({ kind: "vendor", text: s.text, gold: ctx.vendor.get(info.id) ?? null, hours: A.buyHours + 0.3 }); break;
      case "rep": opts.push({ kind: "rep", text: s.text, gold: 0, hours: A.repHours }); break;
      case "pvp": opts.push({ kind: "pvp", text: s.text, gold: 0, hours: A.pvpHours }); break;
    }
  }
  const eff = (o) => (o.gold ?? 0) / 1e4 + o.hours * A.goldPerHour + (o.gold == null ? 1e6 : 0);
  opts.sort((a, b) => eff(a) - eff(b));
  const best = opts[0] || null;
  return { opts, best, effGold: best && best.gold !== null ? eff(best) : (best ? best.hours * A.goldPerHour : null) };
}

// ----------------------------------------------------------------------------- state
const state = { character: null, baseline: null, rows: [], sort: { key: "delta", dir: -1 }, ranking: null };

// ----------------------------------------------------------------------------- run
async function run() {
  const btn = $("run");
  btn.disabled = true;
  state.ranking = null;
  $("llm-out").innerHTML = "";
  try {
    const link = $("link").value.trim();
    if (!link) throw new Error("Paste your wowsims link first.");
    const queries = $("items").value.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    if (!queries.length) throw new Error("Add at least one item to consider.");
    const iterations = Number($("iters").value);
    const seed = 1 + Math.floor(Math.random() * 2 ** 30);
    const keepEnchants = $("keep-enchants").checked;

    setProgress(0, "Reading your character…");
    const ch = await engine.call("gearoptDecode", link);
    state.character = ch;
    renderCharacter(ch);
    const resolved = await engine.call("gearoptResolve", { settings: ch.settings, queries });

    const tasks = [];
    for (const info of resolved) {
      if (info.error || info.equipped) continue;
      for (const swaps of info.swapOptions || []) tasks.push({ info, swaps });
    }
    let done = 0;
    const total = tasks.length + 1;
    const tick = () => setProgress(++done / total, `Simulating ${done}/${total} on ${engine.threads} thread${engine.threads > 1 ? "s" : ""}…`);
    setProgress(0, `Simulating 0/${total}…`);
    const simArgs = (swaps) => ({ settings: ch.settings, swaps, iterations, seed, keepEnchants });
    const basePromise = engine.call("gearoptSim", simArgs([])).then((r) => { tick(); return r; });
    const results = await Promise.all(tasks.map((t) => engine.call("gearoptSim", simArgs(t.swaps)).then((r) => { tick(); return { ...t, r }; })));
    const base = await basePromise;
    if (base.error) throw new Error(`Baseline sim failed: ${base.error}`);
    state.baseline = { ...base, iterations };

    // Best way to equip each resolved item, then best random-suffix roll per query.
    const bestByInfo = new Map();
    for (const { info, swaps, r } of results) {
      const prev = bestByInfo.get(info);
      if (r.error) { if (!prev) bestByInfo.set(info, { error: r.error }); continue; }
      if (!prev || prev.error || r.dps > prev.dps) bestByInfo.set(info, { swaps, dps: r.dps });
    }
    const byQuery = new Map();
    for (const info of resolved) {
      const b = bestByInfo.get(info);
      const cand = { info, ...(b || {}), error: info.error || b?.error || (info.equipped ? `already equipped (${SLOT_NAMES[info.equipped.slot]})` : null) };
      const prev = byQuery.get(info.query);
      if (!prev || (prev.dps ?? -Infinity) < (cand.dps ?? -Infinity)) byQuery.set(info.query, cand);
    }

    // Prices
    const items = [...byQuery.values()];
    const ids = items.filter((c) => c.info.id).map((c) => c.info.id);
    const rec = await recipes();
    const reagentIds = ids.flatMap((id) => (rec[id]?.reagents || []).filter((g) => !g.vendor).map((g) => g.id));
    const market = $("market").value;
    setProgress(1, "Fetching auction house prices…");
    const prices = await getPrices(market, $("house").value, [...ids, ...reagentIds], (s) => setProgress(1, s));
    const vendorIds = items.filter((c) => c.info.sources?.some((s) => s.kind === "vendor") && !prices.get(c.info.id)?.buy).map((c) => c.info.id);
    const vendor = vendorIds.length ? await vendorPrices(vendorIds) : new Map();
    state.ctx = { prices, recipes: rec, vendor };
    state.items = items;
    buildRows();
    const sources = new Set([...prices.values()].map((p) => p.source));
    const asOf = [...prices.values()].map((p) => p.asOf).filter(Boolean).sort().pop();
    $("price-note").textContent = `${MARKETS[market].label}${$("house").value !== "all" ? ` #${$("house").selectedOptions[0].dataset.houseId}` : ""} · ${[...sources].join(" + ") || "no prices found"}${asOf ? ` · as of ${new Date(asOf).toLocaleString()}` : ""}`;
    $("progress").hidden = true;
    $("results-card").hidden = false;
    $("llm-card").hidden = false;
    $("results-card").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    console.error(e);
    setProgress(null, e.message || String(e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run sims";
  }
}

function buildRows() {
  const A = assumptions();
  const base = state.baseline.dps;
  const eq = new Map((state.character.equipped || []).map((e) => [e.slot, e.item]));
  state.rows = state.items.map((c, i) => {
    const info = c.info;
    const key = String(info.id ? `${info.id}${info.suffix ? `:${info.suffix}` : ""}` : `q${i}`);
    const row = { key, info, name: info.name || info.query, slot: info.slotName || "", error: c.error };
    if (c.error || c.dps == null) return { ...row, delta: null, pct: null };
    row.delta = c.dps - base;
    row.pct = (row.delta / base) * 100;
    row.dps = c.dps;
    row.replaces = c.swaps.map((s) => (eq.get(s.slot)?.name || `empty ${SLOT_NAMES[s.slot]}`)).join(" + ");
    row.slot = c.swaps.map((s) => SLOT_NAMES[s.slot]).join(" + ");
    const acq = acquisition(info, state.ctx, A);
    row.acq = acq;
    row.howToGet = acq.best?.text || "Unknown source";
    row.allSources = acq.opts.map((o) => o.text);
    row.gold = acq.best ? acq.best.gold : null;
    row.goldText = row.gold == null ? "unknown" : row.gold === 0 ? "free" : fmtGold(row.gold);
    row.hours = acq.best?.hours ?? null;
    row.effGold = acq.effGold;
    row.value = row.delta > 0 && row.effGold != null ? (row.delta / Math.max(row.effGold, 1)) * 100 : null;
    const r = state.ranking?.get(key);
    row.rank = r?.rank ?? null;
    row.reason = r?.reason ?? "";
    return row;
  });
  renderTable();
}

// ----------------------------------------------------------------------------- render
function renderCharacter(ch) {
  const el = $("character");
  el.hidden = false;
  const gear = (ch.equipped || []).map((e) => `<div><span class="slot">${esc(SLOT_NAMES[e.slot])}</span>
    <a class="nm q-${esc(e.item.quality)}" href="${itemUrl(e.item)}" target="_blank" rel="noopener">${esc(e.item.name)}</a></div>`).join("");
  el.innerHTML = `<div class="who">${esc(ch.name && ch.name !== "Player" ? ch.name : "Your Hunter")} · ${esc(ch.race)} · ${esc([ch.profession1, ch.profession2].filter((p) => p && p !== "None").join(" / ") || "no professions")}</div>
    <div class="gear">${gear}</div>${(ch.warnings || []).map((w) => `<p class="warn small">⚠ ${esc(w)}</p>`).join("")}`;
}

function renderTable() {
  const { key, dir } = state.sort;
  const showAll = $("show-all").checked;
  const rows = state.rows.filter((r) => showAll || (r.delta != null && r.delta > 0.05));
  const val = (r) => r[key];
  rows.sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y) : x - y) * dir;
  });
  $("sort-mobile").value = `${key}:${dir}`;
  for (const th of document.querySelectorAll("#results th")) {
    th.classList.toggle("sorted", th.dataset.sort === key);
    th.classList.toggle("asc", th.dataset.sort === key && dir === 1);
  }
  const b = state.baseline;
  $("baseline").textContent = `Current DPS ${b.dps.toFixed(1)} (± ${(b.stdev / Math.sqrt(b.iterations)).toFixed(1)} at ${b.iterations.toLocaleString()} iterations) · ${state.rows.filter((r) => r.delta > 0.05).length} upgrades of ${state.rows.length} items`;
  const tbody = document.querySelector("#results tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted">None of these items is an upgrade. Tick "Show items that aren't upgrades" to see them all.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map((r) => {
    const i = r.info;
    const itemCell = `<div class="item-cell">${i.icon ? `<img src="${iconUrl(i.icon)}" alt="" loading="lazy">` : ""}<div>
      ${i.id ? `<a class="q-${esc(i.quality)}" href="${itemUrl(i)}" target="_blank" rel="noopener">${esc(r.name)}</a>` : `<strong>${esc(r.name)}</strong>`}
      ${i.ilvl ? `<span class="sub">ilvl ${i.ilvl}${i.reqLevel ? ` · req ${i.reqLevel}` : ""}${r.replaces ? ` · replaces ${esc(r.replaces)}` : ""}</span>` : ""}
      ${(i.warnings || []).map((w) => `<span class="sub warn">⚠ ${esc(w)}</span>`).join("")}
      ${r.reason ? `<span class="sub">💡 ${esc(r.reason)}</span>` : ""}</div></div>`;
    if (r.error) {
      return `<tr class="not-upgrade"><td class="rk"></td><td class="item">${itemCell}</td><td data-label="Slot">${esc(r.slot)}</td><td colspan="7" class="muted wide">${esc(r.error)}</td></tr>`;
    }
    const others = r.acq.opts.slice(1);
    const detail = r.acq.best?.detail || [];
    const src = `${esc(r.howToGet)}${detail.length || others.length ? `<details><summary>details</summary><ul>
      ${detail.map((d) => `<li>${esc(d)}</li>`).join("")}${others.map((o) => `<li>Also: ${esc(o.text)}${o.gold != null ? ` (${fmtGold(o.gold)})` : ""}</li>`).join("")}</ul></details>` : ""}`;
    return `<tr class="${r.delta > 0.05 ? "" : "not-upgrade"}">
      <td class="rk">${r.rank ? `<span class="rank">${r.rank}</span>` : ""}</td>
      <td class="item">${itemCell}</td>
      <td data-label="Slot">${esc(r.slot)}</td>
      <td data-label="+DPS" class="num ${r.delta > 0 ? "pos" : "neg"}">${r.delta > 0 ? "+" : ""}${r.delta.toFixed(1)}</td>
      <td data-label="+%" class="num">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(1)}%</td>
      <td class="src" data-label="Where to get it">${src}</td>
      <td data-label="Gold" class="num">${r.goldText}</td>
      <td data-label="Time" class="num">${r.acq.best?.weeks ? `${r.acq.best.weeks} wk` : fmtHours(r.hours)}</td>
      <td data-label="Total cost" class="num">${r.effGold == null ? "—" : `${Math.round(r.effGold).toLocaleString()}g`}</td>
      <td data-label="DPS/100g" class="num">${r.value == null ? "—" : r.value.toFixed(r.value < 10 ? 2 : 1)}</td></tr>`;
  }).join("");
}

// ----------------------------------------------------------------------------- Claude
async function ask() {
  const key = $("api-key").value.trim();
  const out = $("llm-out");
  if (!key) { out.innerHTML = `<p class="error">Enter your Anthropic API key.</p>`; return; }
  store.set("api-key", $("remember-key").checked ? key : null);
  const rows = state.rows.filter((r) => r.delta > 0.05);
  if (!rows.length) { out.innerHTML = `<p class="muted">No upgrades to rank.</p>`; return; }
  $("ask").disabled = true;
  out.innerHTML = `<p class="muted">Claude is thinking about ${rows.length} upgrades…</p>`;
  try {
    const { recommend } = await import("./llm.js");
    const ch = state.character;
    const res = await recommend({
      apiKey: key, rows, assumptions: assumptions(), market: $("price-note").textContent,
      character: {
        race: ch.race, professions: [ch.profession1, ch.profession2].filter((p) => p && p !== "None"),
        currentDps: +state.baseline.dps.toFixed(1),
        equipped: (ch.equipped || []).map((e) => `${SLOT_NAMES[e.slot]}: ${e.item.name} (ilvl ${e.item.ilvl})`),
      },
    });
    state.ranking = new Map(res.ranking.map((r) => [String(r.key), r]));
    buildRows();
    state.sort = { key: "rank", dir: 1 };
    renderTable();
    out.innerHTML = `<div class="summary">${esc(res.summary)}</div>
      ${res.plan?.length ? `<h3>Plan</h3><ol>${res.plan.map((p) => `<li>${esc(p)}</li>`).join("")}</ol>` : ""}
      <p class="muted small">Ranked in the table's "Pri." column · ${esc(res.model)} · ${res.usage?.input_tokens ?? "?"} in / ${res.usage?.output_tokens ?? "?"} out tokens</p>`;
  } catch (e) {
    console.error(e);
    out.innerHTML = `<p class="error">${esc(e.message || e)}</p>`;
  } finally {
    $("ask").disabled = false;
  }
}

// ----------------------------------------------------------------------------- init
async function refreshHouses() {
  const market = $("market").value;
  const sel = $("house");
  sel.innerHTML = `<option value="all">All houses of this faction (median)</option>`;
  $("house-wrap").hidden = !MARKETS[market].foreverAh;
  if (!MARKETS[market].foreverAh) return;
  try {
    for (const h of await housesFor(market)) {
      const o = document.createElement("option");
      o.value = h.house_key;
      o.dataset.houseId = h.house_id;
      o.textContent = `${h.name} #${h.house_id}`;
      sel.appendChild(o);
    }
    const saved = store.get(`house:${market}`);
    if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
  } catch { /* offline: keep "all" */ }
}

async function init() {
  for (const [k, m] of Object.entries(MARKETS)) {
    const o = document.createElement("option");
    o.value = k; o.textContent = m.label;
    $("market").appendChild(o);
  }
  $("market").value = DEFAULT_MARKET;
  for (const id of PERSIST) {
    const v = store.get(id);
    if (v != null && v !== "") $(id).value = v;
    $(id).addEventListener("change", () => store.set(id, $(id).value));
  }
  if (!MARKETS[$("market").value]) $("market").value = DEFAULT_MARKET;
  const savedKey = store.get("api-key");
  if (savedKey) { $("api-key").value = savedKey; $("remember-key").checked = true; }
  $("remember-key").addEventListener("change", () => { if (!$("remember-key").checked) store.set("api-key", null); });
  $("market").addEventListener("change", refreshHouses);
  $("house").addEventListener("change", () => store.set(`house:${$("market").value}`, $("house").value));
  $("example-items").addEventListener("click", () => { $("items").value = EXAMPLE_ITEMS; store.set("items", EXAMPLE_ITEMS); });
  $("show-all").addEventListener("change", renderTable);
  $("sort-mobile").addEventListener("change", () => {
    const [key, dir] = $("sort-mobile").value.split(":");
    state.sort = { key, dir: Number(dir) };
    renderTable();
  });
  for (const th of document.querySelectorAll("#results th")) {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: ["name", "slot", "howToGet", "rank", "gold", "hours", "effGold"].includes(key) ? 1 : -1 };
      renderTable();
    });
  }
  for (const el of document.querySelectorAll(".assumptions input")) {
    el.addEventListener("change", () => { if (state.rows.length) buildRows(); });
  }
  $("gph").addEventListener("change", () => { if (state.rows.length) buildRows(); });
  $("run").addEventListener("click", run);
  $("ask").addEventListener("click", ask);
  refreshHouses();

  fetch("sim/WOWSIMS_REF").then((r) => (r.ok ? r.text() : "")).then((ref) => {
    if (ref) $("build-info").textContent = ` · wowsims @ ${ref.trim().slice(0, 7)}`;
  }).catch(() => {});
  snapshotStatus().then((s) => {
    if (s?.generated) $("build-info").textContent += ` · price snapshot ${new Date(s.generated).toLocaleString()}`;
  });

  try {
    await engine.load((s) => { $("run").textContent = s; });
    $("run").textContent = "Run sims";
    $("run").disabled = false;
  } catch (e) {
    $("run").textContent = "Simulator failed to load";
    setProgress(null, e.message || String(e), true);
  }
}

init();
