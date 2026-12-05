// Gear set optimizer: for each encounter and build, the gear set (one pool item per slot) with the most DPS.
import { engine } from "./engine.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const SLOT_NAMES = ["Head", "Neck", "Shoulder", "Back", "Chest", "Wrist", "Hands", "Waist", "Legs", "Feet",
  "Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Main hand", "Off hand", "Ranged"];
const PRECISION = {
  fast: { s1: 100, s2: 500, final: 2000 },
  standard: { s1: 200, s2: 1000, final: 5000 },
  precise: { s1: 400, s2: 2000, final: 10000 },
};
const MS_PER_ITERATION = 2.6; // measured: one Hunter fight-iteration in the WebAssembly sim on a desktop core
const FINALISTS = 20; // per encounter, across builds, re-simmed at the final precision
const SHOWN = 10;

// ----------------------------------------------------------------------------- storage
const store = {
  get(k) { try { return localStorage.getItem(`hgo:${k}`); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`hgo:${k}`, v); } catch { /* private mode */ } },
};

// ----------------------------------------------------------------------------- name + link rows
function rowEditor(containerId, kind, rows) {
  const box = $(containerId);
  const save = () => store.set(kind, JSON.stringify(read()));
  const read = () => [...box.querySelectorAll(".row")].map((r) => ({ name: r.querySelector(".row-name").value.trim(), link: r.querySelector(".row-link").value.trim() }));
  const add = (v = { name: "", link: "" }) => {
    const n = box.children.length + 1;
    const row = document.createElement("div");
    row.className = "row";
    row.innerHTML = `<div class="row-fields">
        <label>Name<input class="row-name" type="text" placeholder="${kind === "builds" ? `Build ${n}` : `Encounter ${n}`}" value="${esc(v.name)}"></label>
        <label>wowsims link<input class="row-link" type="url" inputmode="url" spellcheck="false" placeholder="https://www.wowsims.com/forever/hunter/dps/?i=${kind === "builds" ? "tcmx" : "er"}#…" value="${esc(v.link)}"></label>
      </div>
      <button type="button" class="remove" aria-label="Remove">✕</button>`;
    row.querySelector(".remove").addEventListener("click", () => { row.remove(); save(); estimate(); });
    row.querySelectorAll("input").forEach((i) => i.addEventListener("change", () => { save(); estimate(); }));
    box.appendChild(row);
  };
  (rows.length ? rows : [{ name: "", link: "" }]).forEach(add);
  return { add: () => { add(); save(); }, read };
}

let builds, encounters;

// ----------------------------------------------------------------------------- pool → slot groups
const parsePool = (text) => text.split(/[\n,]+/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));

/** Resolves the pool and groups it into the slot choices a gear set is made of. */
async function poolGroups(settings) {
  const queries = parsePool($("pool").value);
  // One query per listed copy; resolve each distinct text once.
  const distinct = [...new Set(queries)];
  const infos = await engine.call("gearoptResolve", { settings, queries: distinct });
  const byQuery = new Map();
  for (const info of infos) {
    if (!byQuery.has(info.query)) byQuery.set(info.query, []);
    byQuery.get(info.query).push(info);
  }
  const errors = [], names = new Map(), rolls = [];
  for (const [q, list] of byQuery) if (list.length > 1 && !list[0].error) rolls.push({ q, n: list.length });
  const units = []; // one per listed copy and random-suffix roll
  queries.forEach((q, copy) => {
    for (const info of byQuery.get(q) || []) {
      if (info.error) { if (!errors.some((e) => e.q === q)) errors.push({ q, error: info.error }); continue; }
      names.set(`${info.id}:${info.suffix || 0}`, info.name);
      units.push({ phys: copy, info });
    }
  });
  const groups = [];
  for (const slot of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 16]) {
    const u = units.filter((x) => x.info.swapOptions?.some((o) => o.length === 1 && o[0].slot === slot && ![10, 11, 12, 13, 14, 15].includes(slot)) && kindOf(x.info) === "single");
    groups.push({ name: SLOT_NAMES[slot], options: u.length ? u.map((x) => opt([{ slot, x }])) : [opt([])] });
  }
  groups.push({ name: "Rings", options: pairs(units.filter((x) => kindOf(x.info) === "ring"), 10, 11) });
  groups.push({ name: "Trinkets", options: pairs(units.filter((x) => kindOf(x.info) === "trinket"), 12, 13) });
  groups.push({ name: "Weapons", options: weapons(units.filter((x) => kindOf(x.info).startsWith("weapon"))) });
  return { groups, errors, names, rolls, count: units.length };
}

function kindOf(info) {
  const slots = new Set((info.swapOptions || []).flat().map((s) => s.slot));
  if (slots.has(10) || slots.has(11)) return "ring";
  if (slots.has(12) || slots.has(13)) return "trinket";
  if (slots.has(14) || slots.has(15)) {
    if ((info.swapOptions || []).some((o) => o.length === 2)) return "weapon2h";
    if (slots.has(14) && slots.has(15)) return "weapon1h";
    return slots.has(14) ? "weaponMh" : "weaponOh";
  }
  return "single";
}

/** An option is the swaps one slot group contributes, with the items behind them. */
function opt(parts) {
  return {
    swaps: parts.map(({ slot, x }) => ({ slot, id: x ? x.info.id : 0, suffix: x?.info.suffix || 0 })),
    items: parts.filter((p) => p.x).map((p) => p.x.info),
    ilvl: parts.reduce((a, p) => a + (p.x?.info.ilvl || 0), 0),
  };
}

function pairs(u, a, b) {
  if (!u.length) return [opt([])];
  if (u.length === 1) return [opt([{ slot: a, x: u[0] }])];
  const out = [];
  for (let i = 0; i < u.length; i++) {
    for (let j = i + 1; j < u.length; j++) {
      if (u[i].phys === u[j].phys) continue; // two rolls of one listed item
      if (u[i].info.id === u[j].info.id && u[i].info.unique) continue;
      out.push(opt([{ slot: a, x: u[i] }, { slot: b, x: u[j] }]));
    }
  }
  return out.length ? out : [opt([{ slot: a, x: u[0] }])];
}

function weapons(u) {
  const out = [];
  for (const x of u.filter((x) => kindOf(x.info) === "weapon2h")) out.push(opt([{ slot: 14, x }, { slot: 15, x: null }]));
  const mh = u.filter((x) => ["weapon1h", "weaponMh"].includes(kindOf(x.info)));
  const oh = u.filter((x) => ["weapon1h", "weaponOh"].includes(kindOf(x.info)));
  for (const m of mh) {
    const partners = oh.filter((o) => o.phys !== m.phys && !(o.info.id === m.info.id && o.info.unique));
    if (!partners.length) out.push(opt([{ slot: 14, x: m }]));
    for (const o of partners) out.push(opt([{ slot: 14, x: m }, { slot: 15, x: o }]));
  }
  if (!out.length) for (const o of oh) out.push(opt([{ slot: 15, x: o }]));
  return out.length ? out : [opt([])];
}

const product = (groups) => groups.reduce((a, g) => a * g.options.length, 1);

/** Every combination as an array of option indexes, one per group. */
function* combos(groups) {
  const idx = groups.map(() => 0);
  while (true) {
    yield idx.slice();
    let k = groups.length - 1;
    while (k >= 0 && ++idx[k] === groups[k].options.length) { idx[k] = 0; k--; }
    if (k < 0) return;
  }
}
const gearOf = (groups, idx) => idx.flatMap((o, g) => groups[g].options[o].swaps);

// ----------------------------------------------------------------------------- search
let cancelled = false;
let simsDone = 0, simsPlanned = 0;
function progress(text) {
  $("progress").hidden = false;
  $("progress").querySelector(".bar span").style.width = `${simsPlanned ? Math.min(100, Math.round((simsDone / simsPlanned) * 100)) : 0}%`;
  const s = $("progress").querySelector(".status");
  s.textContent = text;
  s.classList.remove("error");
}
async function sim(settings, swaps, iterations, seed) {
  if (cancelled) throw new Error("cancelled");
  const r = await engine.call("gearoptSim", { settings, swaps, replaceGear: true, iterations, seed });
  simsDone++;
  if (r.error) throw new Error(r.error);
  return r;
}

/** Narrows the groups until their combinations fit the cap: screen each option in a reference set (two rounds of
 *  coordinate ascent), then drop the weakest options, keeping the best option for each item set in each slot. */
async function narrow(settings, groups, cap, iters, seed, label) {
  const ref = groups.map((g) => g.options.reduce((bi, o, i, a) => (o.ilvl > a[bi].ilvl ? i : bi), 0));
  let scores = groups.map((g) => g.options.map(() => -Infinity));
  for (let round = 1; round <= 2; round++) {
    const jobs = [];
    groups.forEach((g, gi) => {
      if (g.options.length < 2) return;
      g.options.forEach((_, oi) => {
        const idx = ref.slice(); idx[gi] = oi;
        jobs.push(sim(settings, gearOf(groups, idx), iters, seed).then((r) => { scores[gi][oi] = r.dps; }));
      });
    });
    progress(`${label}: narrowing the pool, round ${round} of 2 (${jobs.length} sims)…`);
    await Promise.all(jobs);
    groups.forEach((g, gi) => { if (g.options.length > 1) ref[gi] = scores[gi].indexOf(Math.max(...scores[gi])); });
  }
  // Sets with pieces in two or more groups: keep each group's best option holding a piece of the set.
  const setGroups = new Map();
  groups.forEach((g, gi) => g.options.forEach((o) => o.items.forEach((it) => {
    if (!it.setName) return;
    if (!setGroups.has(it.setName)) setGroups.set(it.setName, new Set());
    setGroups.get(it.setName).add(gi);
  })));
  const keep = groups.map((g, gi) => g.options.map((o, oi) => ({ o, oi, score: scores[gi][oi] })));
  const protectedOpt = (gi, entry) => [...setGroups].some(([set, gs]) => gs.size > 1 && entry.o.items.some((it) => it.setName === set)
    && keep[gi].filter((e) => e.o.items.some((it) => it.setName === set)).every((e) => e.score <= entry.score));
  const size = () => keep.reduce((a, k) => a * k.length, 1);
  let guard = 10000;
  while (size() > cap && guard-- > 0) {
    const order = keep.map((k, gi) => gi).filter((gi) => keep[gi].length > 1).sort((a, b) => keep[b].length - keep[a].length);
    let removed = false;
    for (const gi of order) {
      const cands = keep[gi].filter((e) => !protectedOpt(gi, e)).sort((a, b) => a.score - b.score);
      if (cands.length && keep[gi].length > 1) {
        keep[gi].splice(keep[gi].indexOf(cands[0]), 1);
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  return groups.map((g, gi) => ({ name: g.name, options: keep[gi].sort((a, b) => b.score - a.score).map((e) => e.o) }));
}

async function run() {
  cancelled = false;
  simsDone = 0;
  $("results").innerHTML = "";
  $("run").disabled = true;
  $("stop").hidden = false;
  const P = PRECISION[$("precision").value];
  const cap = Number($("cap").value);
  try {
    const B = builds.read().filter((b) => b.link), E = encounters.read().filter((e) => e.link);
    if (!B.length) throw new Error("Add at least one build link.");
    if (!E.length) throw new Error("Add at least one encounter link.");
    if (!parsePool($("pool").value).length) throw new Error("Add your item pool.");
    // Merge every build with every encounter.
    const pairsList = [];
    for (const [ei, e] of E.entries()) {
      for (const [bi, b] of B.entries()) {
        const m = await engine.call("gearoptMerge", { build: b.link, encounter: e.link })
          .catch((err) => { throw new Error(`${b.name || `Build ${bi + 1}`} × ${e.name || `Encounter ${ei + 1}`}: ${err.message}`); });
        pairsList.push({ ei, bi, build: b.name || `Build ${bi + 1}`, encounter: e.name || `Encounter ${ei + 1}`, m });
      }
    }
    const pool = await poolGroups(pairsList[0].m.settings);
    renderPoolSummary(pool);
    if (!pool.count) throw new Error("None of the pool items were found.");
    const full = product(pool.groups);
    // Plan the work for the progress bar (narrowing adds 2 rounds of screening per pair).
    const screen = full > cap ? 2 * pool.groups.reduce((a, g) => a + (g.options.length > 1 ? g.options.length : 0), 0) : 0;
    const perPair = Math.min(full, cap);
    const keep2 = (n) => (n <= 25 ? n : Math.min(n, Math.max(25, Math.ceil(n * 0.1))));
    simsPlanned = pairsList.length * (screen + (perPair > 25 ? perPair : 0) + keep2(perPair)) + E.length * FINALISTS;
    const iterWork = pairsList.length * (screen * P.s1 + (perPair > 25 ? perPair * P.s1 : 0) + keep2(perPair) * P.s2) + E.length * FINALISTS * P.final;
    const minutes = (iterWork * MS_PER_ITERATION) / engine.threads / 60000;
    progress(`About ${simsPlanned.toLocaleString()} sims, roughly ${minutes < 1 ? "under a minute" : `${Math.ceil(minutes)} min`} on ${engine.threads} thread${engine.threads > 1 ? "s" : ""}…`);

    const byEncounter = E.map(() => ({ stage2: [], notes: [], warnings: [] }));
    for (const p of pairsList) {
      const label = `${p.build} × ${p.encounter}`;
      const seed = 1 + Math.floor(Math.random() * 2 ** 30);
      let groups = pool.groups;
      let note = `${p.build}: every combination simmed (${full.toLocaleString()} gear set${full === 1 ? "" : "s"})`;
      if (full > cap) {
        groups = await narrow(p.m.settings, pool.groups, cap, P.s1, seed, label);
        note = `${p.build}: pool narrowed from ${full.toLocaleString()} to ${product(groups).toLocaleString()} gear sets, keeping per slot: `
          + groups.filter((g, gi) => pool.groups[gi].options.length > 1).map((g) => `${g.name} ${g.options.length}/${pool.groups[pool.groups.findIndex((x) => x.name === g.name)].options.length}`).join(", ");
      }
      let cands = [...combos(groups)].map((idx) => ({ swaps: gearOf(groups, idx) }));
      if (cands.length > 25) {
        progress(`${label}: stage 1, ${cands.length.toLocaleString()} gear sets at ${P.s1} iterations…`);
        await Promise.all(cands.map((c) => sim(p.m.settings, c.swaps, P.s1, seed).then((r) => { c.dps = r.dps; })));
        cands.sort((a, b) => b.dps - a.dps);
        cands = cands.slice(0, keep2(cands.length));
      }
      progress(`${label}: stage 2, best ${cands.length} at ${P.s2.toLocaleString()} iterations…`);
      await Promise.all(cands.map((c) => sim(p.m.settings, c.swaps, P.s2, seed).then((r) => { c.dps = r.dps; })));
      for (const c of cands) byEncounter[p.ei].stage2.push({ ...c, pair: p });
      byEncounter[p.ei].notes.push(note);
      for (const w of p.m.warnings || []) {
        const line = `⚠️ ${p.build}: ${w}`;
        if (!byEncounter[p.ei].warnings.includes(line)) byEncounter[p.ei].warnings.push(line);
      }
    }
    // Final stage per encounter, across builds, all with one seed.
    for (const [ei, e] of E.entries()) {
      const enc = byEncounter[ei];
      const finalists = enc.stage2.sort((a, b) => b.dps - a.dps).slice(0, FINALISTS);
      const seed = 1 + Math.floor(Math.random() * 2 ** 30);
      progress(`${e.name || `Encounter ${ei + 1}`}: final stage, ${finalists.length} gear sets at ${P.final.toLocaleString()} iterations…`);
      await Promise.all(finalists.map((c) => sim(c.pair.m.settings, c.swaps, P.final, seed).then((r) => { c.dps = r.dps; c.err = r.stdev / Math.sqrt(P.final); })));
      finalists.sort((a, b) => b.dps - a.dps);
      const top = finalists.slice(0, SHOWN);
      for (const c of top) {
        c.link = await engine.call("gearoptLink", { settings: c.pair.m.settings, gear: c.swaps });
        c.gearLink = await engine.call("gearoptLink", { settings: c.pair.m.settings, gear: c.swaps, categories: "g" });
      }
      renderEncounter(e.name || `Encounter ${ei + 1}`, pairsList.find((p) => p.ei === ei).m, top, enc.notes, pool.names, P.final, enc.warnings);
    }
    $("progress").hidden = true;
  } catch (err) {
    console.error(err);
    const s = $("progress").querySelector(".status");
    $("progress").hidden = false;
    s.textContent = cancelled ? "Stopped." : err.message || String(err);
    s.classList.toggle("error", !cancelled);
  } finally {
    $("run").disabled = false;
    $("stop").hidden = true;
  }
}

// ----------------------------------------------------------------------------- render
function renderPoolSummary(pool) {
  const per = pool.groups.map((g) => `${g.name} ${g.options.filter((o) => o.items.length).length}`).join(" · ");
  $("pool-summary").innerHTML = `${pool.count} item${pool.count === 1 ? "" : "s"} found. Choices per slot: ${esc(per)}. `
    + `${product(pool.groups).toLocaleString()} possible gear sets.`
    + (pool.errors.length ? `<br><span class="warn">⚠️ Not found: ${pool.errors.map((e) => esc(e.q)).join(", ")}</span>` : "")
    + (pool.rolls.length ? `<br><span class="warn">⚠️ Random "of the …" rolls: ${pool.rolls.map((r) => `${esc(r.q)} (${r.n} rolls)`).join(", ")}. `
      + `Every roll is tried as if you owned it; name the one you have (e.g. "Jazeraint Helm of the Monkey"), add <code>:suffixId</code>, or paste its Wowhead link.</span>` : "");
}

const itemName = (names, s) => names.get(`${s.id}:${s.suffix || 0}`) || String(s.id);

/** "12 items" for the best set; for the others, which slots differ from it. */
function diffText(c, best, names) {
  const n = c.swaps.filter((s) => s.id).length;
  if (c === best) return `${n} items`;
  const bySlot = (g) => new Map(g.swaps.map((s) => [s.slot, s]));
  const a = bySlot(best), b = bySlot(c);
  const diffs = [];
  const key = (s) => `${s?.id || 0}:${s?.suffix || 0}`;
  for (const [p, q] of [[10, 11], [12, 13]]) { // rings and trinkets: which pair, not which slot
    const had = [key(a.get(p)), key(a.get(q))];
    for (const y of [b.get(p), b.get(q)]) {
      const i = had.indexOf(key(y));
      if (i >= 0) had.splice(i, 1); else if (y?.id) diffs.push(itemName(names, y));
    }
  }
  for (let slot = 0; slot < SLOT_NAMES.length; slot++) {
    if (slot >= 10 && slot <= 13) continue;
    const x = a.get(slot), y = b.get(slot);
    if ((x?.id || 0) === (y?.id || 0) && (x?.suffix || 0) === (y?.suffix || 0)) continue;
    diffs.push(y?.id ? itemName(names, y) : `no ${SLOT_NAMES[slot].toLowerCase()}`);
  }
  if (!diffs.length) return `${n} items · same gear as #1`;
  return `${n} items · vs #1: ${[...new Set(diffs)].join(", ")}`;
}

function renderEncounter(name, m, top, notes, names, finalIters, warnings = []) {
  const best = top[0]?.dps || 0;
  const sec = document.createElement("section");
  sec.className = "card";
  sec.innerHTML = `<h2>${esc(name)}</h2>
    <p class="muted small">${esc(m.targets.join(", "))} · ${Math.round(m.duration)} s fight · rotation from the ${m.rotationFrom === "build" ? "build link" : "encounter link"} · DPS at ${finalIters.toLocaleString()} iterations</p>
    ${warnings.length ? `<p class="warn small">${warnings.map(esc).join("<br>")}</p>` : ""}
    <div class="table-scroll"><table class="opt-table">
      <thead><tr><th class="num">#</th><th>Build</th><th class="num">DPS</th><th>Gear set</th><th>wowsims</th></tr></thead>
      <tbody>${top.map((c, i) => `<tr>
        <td class="num rk"><span class="rank">${i + 1}</span></td>
        <td data-label="Build"><strong>${esc(c.pair.build)}</strong></td>
        <td data-label="DPS" class="num"><strong>${c.dps.toFixed(1)}</strong> <span class="muted">± ${c.err.toFixed(1)}</span>${i ? `<span class="sub">${(c.dps - best).toFixed(1)} vs #1</span>` : ""}</td>
        <td data-label="Gear set" class="gear-cell"><details><summary>${esc(diffText(c, top[0], names))}</summary><ul>
          ${c.swaps.filter((s) => s.id).sort((a, b) => a.slot - b.slot).map((s) => `<li><span class="muted">${SLOT_NAMES[s.slot]}</span> ${esc(itemName(names, s))}</li>`).join("")}
        </ul></details></td>
        <td data-label="wowsims" class="links"><a href="${esc(c.link)}" target="_blank" rel="noopener">Open full setup ↗</a><a href="${esc(c.gearLink)}" target="_blank" rel="noopener">Gear only ↗</a></td>
      </tr>`).join("")}</tbody>
    </table></div>
    <p class="muted small">${notes.map(esc).join("<br>")}</p>
    <p class="muted small">"Open full setup" loads gear, build and encounter into wowsims; press Simulate there for the
      full results. "Gear only" loads just the gear into whatever you have open.</p>`;
  $("results").appendChild(sec);
}

// ----------------------------------------------------------------------------- estimate before running
let estTimer = null;
function estimate() {
  clearTimeout(estTimer);
  estTimer = setTimeout(async () => {
    if (!engine.threads || !parsePool($("pool").value).length) { $("estimate").textContent = ""; return; }
    try {
      const pool = await poolGroups({});
      renderPoolSummary(pool);
      const P = PRECISION[$("precision").value], cap = Number($("cap").value);
      const full = product(pool.groups);
      const nb = Math.max(1, builds.read().filter((b) => b.link).length), ne = Math.max(1, encounters.read().filter((e) => e.link).length);
      const screen = full > cap ? 2 * pool.groups.reduce((a, g) => a + (g.options.length > 1 ? g.options.length : 0), 0) : 0;
      const per = Math.min(full, cap);
      const k2 = per <= 25 ? per : Math.min(per, Math.max(25, Math.ceil(per * 0.1)));
      const work = nb * ne * (screen * P.s1 + (per > 25 ? per * P.s1 : 0) + k2 * P.s2) + ne * FINALISTS * P.final;
      const min = (work * MS_PER_ITERATION) / engine.threads / 60000;
      $("estimate").textContent = `${nb} build${nb > 1 ? "s" : ""} × ${ne} encounter${ne > 1 ? "s" : ""}: ${full > cap ? `pool narrowed to about ${cap.toLocaleString()}` : `all ${full.toLocaleString()}`} gear sets each. `
        + `Estimated time: ${min < 1 ? "under a minute" : `about ${Math.ceil(min)} min`} on this device (${engine.threads} thread${engine.threads > 1 ? "s" : ""}); phones are slower.`;
    } catch { /* the run reports errors */ }
  }, 400);
}

// ----------------------------------------------------------------------------- init
async function init() {
  const parse = (k) => { try { return JSON.parse(store.get(k) || "[]"); } catch { return []; } };
  builds = rowEditor("builds", "builds", parse("builds"));
  encounters = rowEditor("encounters", "encounters", parse("encounters"));
  $("add-build").addEventListener("click", builds.add);
  $("add-encounter").addEventListener("click", encounters.add);
  for (const id of ["pool", "precision", "cap"]) {
    const v = store.get(id);
    if (v != null && v !== "") $(id).value = v;
    $(id).addEventListener("change", () => { store.set(id, $(id).value); estimate(); });
  }
  $("pool").addEventListener("input", estimate);
  for (const card of document.querySelectorAll(".card")) {
    const btn = card.querySelector(".card-head button");
    btn?.addEventListener("click", () => {
      const c = !card.classList.contains("collapsed");
      card.classList.toggle("collapsed", c);
      btn.setAttribute("aria-expanded", String(!c));
    });
  }
  $("run").addEventListener("click", run);
  $("stop").addEventListener("click", () => { cancelled = true; engine.cancelQueued(); progress("Stopping after the sims already running…"); });
  fetch("sim/WOWSIMS_REF").then((r) => (r.ok ? r.text() : "")).then((ref) => {
    if (ref) $("build-info").textContent = `wowsims @ ${ref.trim().slice(0, 7)}`;
  }).catch(() => {});
  try {
    await engine.load((s) => { $("run").textContent = s; });
    $("run").textContent = "Find best gear sets";
    $("run").disabled = false;
    estimate();
  } catch (e) {
    $("run").textContent = "Simulator failed to load";
    progress(e.message || String(e));
  }
}

init();
