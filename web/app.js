import { engine } from "./engine.js";
import { MARKETS, DEFAULT_MARKET, housesFor, getPrices, recipes, vendorPrices, fmtGold, snapshotStatus } from "./prices.js";

const $ = (id) => document.getElementById(id);
const SLOT_NAMES = ["Head", "Neck", "Shoulder", "Back", "Chest", "Wrist", "Hands", "Waist", "Legs", "Feet",
  "Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Main hand", "Off hand", "Ranged"];
const EXAMPLE_ITEMS = `# Example pre-raid Hunter upgrades — replace with your own list
Beaststalker's Cap
Beastmaster's Cap
Beaststalker's Tunic
Beastmaster's Tunic
Mark of Fordring
Truestrike Shoulders
Devilsaur Gauntlets
Devilsaur Leggings
Ranger's Belt
Blackstone Ring
Painweaver Band
Hand of Justice
Blackhand's Breadth
Satyr's Bow
Blackcrow
Legionite Glaive
Barbarous Blade`;
const EXAMPLE_CONSUMES = "Greater Mageblood Elixir, Major Mana Potion, Elixir of the Mongoose, Thorium Headed Arrow, Smoked Desert Dumplings";
const EXAMPLE_ENCHANTS = "Enchant Gloves - Superior Agility, Enchant Bracer - Greater Agility, Enchant Boots - Greater Agility, Enchant Cloak - Lesser Agility, Biznicks 247x128 Accurascope";
const JAGGED_ARROW = 11285; // every arrow is compared with Jagged Arrows
const splitList = (text) => text.split(/[\n,]/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));

// ----------------------------------------------------------------------------- storage (per-device conveniences)
const store = {
  get(k) { try { return localStorage.getItem(`hgp:${k}`); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(`hgp:${k}`) : localStorage.setItem(`hgp:${k}`, v); } catch { /* private mode */ } },
};
const PERSIST = ["link", "items", "consumes", "enchants", "min-upgrade", "arrow-minutes", "libram-hours", "market", "iters", "gph", "confidence", "tip-pct", "tip-min", "tip-max", "dungeon-hours", "ten-hours",
  "dungeon-drop", "trash-drop", "comp-5", "comp-10", "comp-5r", "comp-10r", "reals-have", "reals-rate", "reals-day",
  "t05-done", "ad-hours", "av-standing", "av-progress", "av-rep", "av-minutes", "bg-hours", "raid-hours", "raid-drop", "quest-hours", "rep-hours", "pvp-hours", "world-hours", "buy-hours"];
const PERSIST_CHECKS = ["ad-honored", "keep-enchants", "av-quests"];



// ----------------------------------------------------------------------------- static data
const loadJSON = (path, fallback) => fetch(path, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : fallback)).catch(() => fallback);
let dataPromise = null;
function staticData() {
  dataPromise = dataPromise || Promise.all([
    loadJSON("data/drop_rates.json", { items: {} }),
    loadJSON("data/forever_sources.json", { reals: { items: {}, dungeons: {} }, tier05: { parts: {}, upgrades: {} }, tenManBosses: { names: [] } }),
    recipes(),
    loadJSON("data/vendor_prices.json", { prices: {} }),
  ]).then(([drops, forever, rec, vend]) => {
    VENDOR = new Map(Object.entries(vend.prices || {}).map(([k, v]) => [Number(k), v]));
    // Reagents Forever AH's recipe data marks as bought from a vendor count too.
    for (const r of Object.values(rec || {})) for (const g of r.reagents || []) if (g.vendor && !VENDOR.has(g.id)) VENDOR.set(g.id, g.vendor);
    return { drops: drops.items || {}, forever, recipes: rec };
  });
  return dataPromise;
}

/** Copper per unit for items NPC vendors sell (data/vendor_prices.json: wow-classic-items + hand-added). */
let VENDOR = new Map();

/** The cheaper of the AH price and the vendor price (if a vendor sells it). `extraVendor` is a vendor price from
 *  another source (Forever AH's recipe data). */
function matPrice(id, prices, extraVendor = null) {
  const ah = prices.get(id)?.buy || null;
  const vendors = [VENDOR.get(id), extraVendor].filter((v) => v > 0);
  const vend = vendors.length ? Math.min(...vendors) : null;
  if (ah && (!vend || ah <= vend)) return { unit: ah, from: "AH" };
  if (vend) return { unit: vend, from: "vendor" };
  return { unit: null, from: null };
}
const priceTag = (m) => (m.from === "vendor" ? " (vendor)" : "");

// ----------------------------------------------------------------------------- UI helpers
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (id) => Number($(id).value) || 0;
const iconUrl = (icon) => icon ? `https://wow.zamimg.com/images/wow/icons/medium/${encodeURIComponent(icon)}.jpg` : "";
const itemUrl = (info) => `https://www.wowhead.com/forever/item=${info.id}${info.suffix ? `?rand=${info.suffix}` : ""}`;
function fmtHours(h) {
  if (h == null || !Number.isFinite(h)) return "—";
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
const SLOT_GROUP = { "Two-Hand": "Weapon" };
const slotGroup = (info) => SLOT_GROUP[info.slotName] || info.slotName || "";

function settings() {
  return {
    minUpgradePct: Math.max(0, Number($("min-upgrade").value || 0.5)), arrowMinutes: $("arrow-minutes").value === "" ? 30 : num("arrow-minutes"),
    libramHours: $("libram-hours").value === "" ? 2 : num("libram-hours"),
    goldPerHour: num("gph"), tipPct: num("tip-pct"), tipMinGold: num("tip-min"), tipMaxGold: num("tip-max"),
    dungeonRunHours: num("dungeon-hours"), tenManRunHours: num("ten-hours"),
    confidencePct: Math.min(99.9, Math.max(1, num("confidence") || 90)),
    assumedBossDropPct: num("dungeon-drop") || 15, assumedTrashDropPctPerRun: num("trash-drop") || 2,
    othersRolling5: num("comp-5"), othersRolling10: num("comp-10"), othersRollingRanged5: num("comp-5r"), othersRollingRanged10: num("comp-10r"),
    realsHave: num("reals-have"), realsPerHour: num("reals-rate") || 11, realsPerDay: num("reals-day") || 60,
    tier05PartsDone: num("t05-done"), argentDawnHonored: $("ad-honored").checked, hoursToArgentDawnHonored: num("ad-hours"),
    avStanding: $("av-standing").value, avProgress: num("av-progress"), avQuestsDone: $("av-quests").checked,
    avRepPerGame: num("av-rep") || 900, avMinutesPerGame: num("av-minutes") || 30, bgHoursPerDay: num("bg-hours") || 3,
    raidLockoutHours: num("raid-hours"), raidDropPct: num("raid-drop") || 12, questHours: num("quest-hours"),
    repHours: num("rep-hours"), pvpHours: num("pvp-hours"), worldDropHours: num("world-hours"), buyHours: num("buy-hours"),
  };
}

// ----------------------------------------------------------------------------- costs
function craftCost(recipe, prices, A) {
  let mats = 0, complete = true;
  const lines = recipe.reagents.map((g) => {
    const m = matPrice(g.id, prices, g.vendor);
    const unit = m.unit;
    if (!unit) complete = false;
    mats += (unit || 0) * g.qty;
    return { ...g, unit, from: m.from };
  });
  mats = Math.round(mats / (recipe.made || 1));
  const tip = Math.round(Math.min(A.tipMaxGold * 1e4, Math.max(A.tipMinGold * 1e4, mats * A.tipPct / 100)));
  return { mats, tip, total: mats + tip, complete, lines };
}

/** Drop chance for an item from a boss/trash source: Wowhead data when we have it, else the assumption. */
function dropChance(info, s, ctx, A) {
  const d = ctx.drops[String(info.id)];
  const rows = d?.drops || [];
  const hit = rows.find((r) => (s.npcId && r.npcId === s.npcId) || (s.npc && r.npc === s.npc)) || (rows.length === 1 && !s.trash ? rows[0] : null);
  if (hit?.chance) return { pct: hit.chance, from: "Wowhead", outof: hit.outof };
  return { pct: s.trash ? A.assumedTrashDropPctPerRun : A.assumedBossDropPct, from: "assumed" };
}

/** Attempts needed so that P(at least one win) >= confidence, with win chance q per attempt (0..1). */
function attemptsFor(q, confidencePct) {
  if (q >= 1) return 1;
  if (q <= 0) return Infinity;
  return Math.max(1, Math.ceil(Math.log(1 - confidencePct / 100) / Math.log(1 - q)));
}

/** Time to reach a reputation level by playing the battleground (Alterac Valley). */
function repOption(repName, level, A, ctx, gold, label) {
  const rep = ctx.forever.reputations?.[repName];
  if (!rep) return null;
  const target = rep.levels[level] ?? rep.levels.Exalted;
  const current = (rep.levels[A.avStanding] ?? 0) + A.avProgress;
  const quests = A.avQuestsDone ? 0 : rep.oneTimeQuestRep;
  const remaining = Math.max(0, target - current - quests);
  const games = Math.ceil(remaining / A.avRepPerGame);
  const hours = games * A.avMinutesPerGame / 60 + (A.avQuestsDone || current >= target ? 0 : 1);
  const days = Math.ceil(hours / A.bgHoursPerDay);
  return {
    kind: "rep", where: repName, gold, hours, days,
    text: `${label} · needs ${level} ${rep.factions[0]} / ${rep.factions[1]} reputation (${repName}) · ~${games} games`,
    detail: [
      `Now: ${A.avStanding}${A.avProgress ? ` + ${A.avProgress.toLocaleString()}` : ""} (${current.toLocaleString()} of ${target.toLocaleString()} to ${level})`,
      A.avQuestsDone ? "One-time quests already done" : `One-time quests: ~${rep.oneTimeQuestRep.toLocaleString()} rep (about 1 h, done during the first games)`,
      `${remaining.toLocaleString()} rep left ÷ ${A.avRepPerGame} per game = ${games} games × ${A.avMinutesPerGame} min = ${fmtHours(hours)}`,
      `At ${A.bgHoursPerDay} h of battlegrounds a day: ~${days} day${days === 1 ? "" : "s"}`,
      rep.notes,
    ],
  };
}

const effOf = (o, A) => (o.gold == null || o.blocked ? Infinity : o.gold / 1e4 + o.hours * A.goldPerHour);

/** Every way to get the item, with gold (copper), hours and notes; the cheapest by total cost wins. */
function acquisition(info, ctx, A, depth = 0) {
  const opts = [];
  const warnings = [];
  const price = ctx.prices.get(info.id);
  const dropInfo = ctx.drops[String(info.id)];
  const profs = ctx.professions;
  if (price?.buy) {
    opts.push({ kind: "ah", text: `Buy on the AH (${price.quantity ?? "?"} listed${price.houses ? ` across ${price.houses} houses` : ""})`, gold: price.buy, hours: A.buyHours, where: "Auction house" });
  }
  const realsCost = ctx.forever.reals?.items?.[String(info.id)];
  const t05 = ctx.forever.tier05?.upgrades?.[String(info.id)];
  for (const s of info.sources || []) {
    switch (s.kind) {
      case "crafted": {
        const lacks = s.profession && !profs.includes(s.profession);
        const bop = dropInfo?.bop ?? (price?.buy ? false : null);
        const blocked = lacks && bop === true;
        if (lacks && bop !== false) {
          warnings.push(bop === true
            ? `Bind on Pickup and needs ${s.profession}, which your character doesn't have`
            : `Needs ${s.profession} to craft; binding unknown (not on the AH) — may be Bind on Pickup`);
        }
        const r = ctx.recipes[info.id];
        if (r) {
          const c = craftCost(r, ctx.prices, A);
          opts.push({
            kind: "craft", blocked, where: "Crafted",
            text: `Crafted (${s.profession}): materials ${fmtGold(c.mats)} + tip ${fmtGold(c.tip)}${c.complete ? "" : " — some materials unpriced"}${blocked ? ` — you'd need ${s.profession}` : ""}`,
            gold: c.total, hours: A.buyHours, detail: c.lines.map((g) => `${g.qty} × ${g.name} @ ${fmtGold(g.unit)}${priceTag(g)}`),
          });
        } else {
          opts.push({ kind: "craft", blocked, where: "Crafted", text: `Crafted (${s.profession}) — no recipe price data`, gold: null, hours: A.buyHours });
        }
        break;
      }
      case "drop": {
        const world = !s.zone || /world drop/i.test(s.text);
        if (world) { opts.push({ kind: "drop", text: `${s.text} (world drop)`, gold: 0, hours: A.worldDropHours, where: "World" }); break; }
        if (s.raid) {
          const kills = attemptsFor(A.raidDropPct / 100, A.confidencePct);
          opts.push({ kind: "raid", text: `${s.text} · ${kills} lockouts for ${A.confidencePct}% odds at ${A.raidDropPct}%`, gold: 0, hours: kills * A.raidLockoutHours, weeks: kills, where: s.zone });
          break;
        }
        const chance = dropChance(info, s, ctx, A);
        const tenMan = (ctx.forever.tenManBosses?.names || []).includes(s.npc);
        const others = info.ranged ? (tenMan ? A.othersRollingRanged10 : A.othersRollingRanged5) : (tenMan ? A.othersRolling10 : A.othersRolling5);
        const winPerRun = chance.pct / 100 / (1 + others); // drops, then you win the roll
        const runs = attemptsFor(winPerRun, A.confidencePct);
        const where = tenMan ? "Upper Blackrock Spire" : s.zone;
        opts.push({
          kind: "dungeon", where, dropFrom: chance.from, runs,
          text: `${s.text}${tenMan ? " (10-player)" : ""} · ${chance.pct}% ${s.trash ? "per run" : "drop"} · ${runs} runs`,
          badge: chance.from,
          detail: [`${chance.pct}% drop chance (${chance.from === "Wowhead" ? `Wowhead${chance.outof ? `, ${chance.outof.toLocaleString()} kills` : ""}` : "assumed — no Wowhead data yet"})`,
            `${others} other${others === 1 ? "" : "s"} rolling → ${(winPerRun * 100).toFixed(1)}% chance to win it per run`,
            `${runs} runs for a ${A.confidencePct}% chance to have it (1 − (1 − ${(winPerRun * 100).toFixed(1)}%)^${runs} = ${((1 - (1 - winPerRun) ** runs) * 100).toFixed(1)}%) × ${tenMan ? A.tenManRunHours : A.dungeonRunHours} h`],
          gold: 0, hours: runs * (tenMan ? A.tenManRunHours : A.dungeonRunHours),
        });
        break;
      }
      case "quest": opts.push({ kind: "quest", text: s.text, gold: 0, hours: A.questHours, where: s.zone || "Quest" }); break;
      case "vendor": {
        const repItem = ctx.forever.repItems?.[String(info.id)];
        if (repItem) {
          if (opts.some((o) => o.kind === "rep")) break;
          const gold = ctx.vendor.get(info.id) ?? Math.round((repItem.gold || 0) * 1e4);
          const o = repOption(repItem.rep, repItem.level, A, ctx, gold, `${repItem.rep} quartermaster`);
          if (o) { opts.push(o); break; }
        }
        if (realsCost && /Pix Xizzix/.test(s.text)) {
          const need = Math.max(0, realsCost - A.realsHave);
          const hours = need / A.realsPerHour;
          const days = Math.ceil(need / A.realsPerDay);
          opts.push({
            kind: "reals", where: "Reals farming", gold: 0, hours, days,
            text: `Pix Xizzix (Booty Bay): ${realsCost} Tarnished Undermine Reals`,
            detail: [`You have ${A.realsHave}; need ${need} more`, need ? `~${hours.toFixed(1)} h at ${A.realsPerHour} Reals/hour, at least ${days} day${days === 1 ? "" : "s"} (bosses drop Reals once per day)` : "Already affordable",
              "Reals are shared: buying several Reals items needs their combined cost (max 165 held)"],
          });
          break;
        }
        if (t05) {
          if (depth > 0) break;
          opts.push(tier05Option(info, t05, ctx, A));
          break;
        }
        opts.push({ kind: "vendor", text: s.text, gold: ctx.vendor.get(info.id) ?? null, hours: A.buyHours + 0.3, where: s.zone || "Vendor" });
        break;
      }
      case "rep": {
        const m = /^Reputation: (.+) — (\w+)$/.exec(s.text);
        const repName = m && Object.entries(ctx.forever.reputations || {}).find(([, r]) => r.factions?.includes(m[1]))?.[0];
        const o = repName ? repOption(repName, m[2], A, ctx, ctx.vendor.get(info.id) ?? 0, s.text) : null;
        opts.push(o || { kind: "rep", text: s.text, gold: 0, hours: A.repHours, where: "Reputation" });
        break;
      }
      case "pvp": opts.push({ kind: "pvp", text: s.text, gold: 0, hours: A.pvpHours, where: "Battlegrounds" }); break;
    }
  }
  if (info.reqProfession && !profs.includes(info.reqProfession)) warnings.push(`Needs ${info.reqProfession} to equip`);
  opts.sort((a, b) => effOf(a, A) - effOf(b, A));
  const best = opts[0] || null;
  const effGold = best && Number.isFinite(effOf(best, A)) ? effOf(best, A) : (best && best.gold == null && !best.blocked ? best.hours * A.goldPerHour : null);
  return { opts, best, effGold, warnings };
}

/** Tier 0.5 upgrade: the Tier 0 piece (its own cheapest source) + every chain part not yet done up to this one. */
function tier05Option(info, t05, ctx, A) {
  const parts = ctx.forever.tier05.parts;
  const baseInfo = ctx.baseInfos.get(t05.from);
  const base = baseInfo ? acquisition(baseInfo, ctx, A, 1) : null;
  const todo = Object.keys(parts).map(Number).filter((p) => p <= t05.part && p > A.tier05PartsDone).sort();
  let gold = base?.best?.gold ?? 0, hours = base?.best?.hours ?? 0;
  const detail = [`Turn in ${baseInfo?.name || `item ${t05.from}`}: ${base?.best ? `${base.best.text} (${base.best.gold ? fmtGold(base.best.gold) + ", " : ""}${fmtHours(base.best.hours)})` : "source unknown"}`];
  if (base?.best?.detail) detail.push(...base.best.detail.map((d) => `  ${d}`));
  let needsAD = false;
  for (const p of todo) {
    const part = parts[p];
    gold += part.gold * 1e4;
    hours += part.hours;
    needsAD = needsAD || part.needsArgentDawnHonored;
    detail.push(`${part.name}: ~${part.gold}g, ~${part.hours} h — ${part.note}`);
  }
  if (needsAD && !A.argentDawnHonored) { hours += A.hoursToArgentDawnHonored; detail.push(`Reach Honored with Argent Dawn: ~${A.hoursToArgentDawnHonored} h`); }
  if (!todo.length) detail.push("Chain parts already done");
  return {
    kind: "tier05", where: "Tier 0.5 quest chain", gold, hours, detail, todo, base: base?.best, baseId: t05.from, needsAD,
    text: `Tier 0.5 upgrade (${parts[t05.part]?.name || `part ${t05.part}`}) from ${baseInfo?.name || "Tier 0 piece"}${todo.length > 1 ? ` · includes ${todo.length} chain parts` : ""}`,
  };
}

// Stats for the stat-weight table (wowsims' Hunter EP stats, plus Stamina and Spirit), with the amount added per sim.
// `add` is how much is added in the sim; `unit` is how much of it one table row is worth. Hit, crit, haste and expertise
// are ratings inside the sim: at level 60, 10 rating = 1% hit, 14 = 1% crit, 10 = 1% haste, 10 = 1% expertise.
const WEIGHT_STATS = [
  { name: "Ranged Attack Power", idx: 15, add: 40, unit: 1, unitLabel: "+1" },
  { name: "Attack Power (melee)", idx: 14, add: 40, unit: 1, unitLabel: "+1" },
  { name: "Agility", idx: 1, add: 20, unit: 1, unitLabel: "+1" },
  { name: "Strength", idx: 0, add: 20, unit: 1, unitLabel: "+1" },
  { name: "Intellect", idx: 3, add: 20, unit: 1, unitLabel: "+1" },
  { name: "Spirit", idx: 13, add: 20, unit: 1, unitLabel: "+1" },
  { name: "Stamina", idx: 2, add: 20, unit: 1, unitLabel: "+1" },
  { name: "MP5", idx: 31, add: 10, unit: 1, unitLabel: "+1" },
  { name: "Hit chance", idx: 17, add: 10, unit: 10, unitLabel: "+1%" },
  { name: "Crit chance", idx: 18, add: 14, unit: 14, unitLabel: "+1%" },
  { name: "Haste", idx: 19, add: 10, unit: 10, unitLabel: "+1%" },
  { name: "Armor penetration", idx: 20, add: 40, unit: 1, unitLabel: "+1" },
  { name: "Expertise", idx: 21, add: 10, unit: 10, unitLabel: "+1%" },
];
// Hunters shoot: the simulator's plain Attack Power only feeds melee, so EP is normalized to Ranged Attack Power.
const AP_IDX = 15;

// ----------------------------------------------------------------------------- state
const state = { character: null, baseline: null, rows: [], setRows: [], sort: { key: "delta", dir: -1 }, ranking: null, plan: null };

// ----------------------------------------------------------------------------- run
const isUpgradePct = (pct, A) => pct != null && pct >= A.minUpgradePct && pct > 0;
const isUpgrade = (r, A = settings()) => isUpgradePct(r.pct, A);

async function run() {
  const btn = $("run");
  btn.disabled = true;
  state.ranking = null;
  $("llm-out").innerHTML = "";
  try {
    const link = $("link").value.trim();
    if (!link) throw new Error("Paste your wowsims link first.");
    const queries = $("items").value.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    const consumeQueries = splitList($("consumes").value);
    const enchantQueries = splitList($("enchants").value);
    if (!queries.length && !consumeQueries.length && !enchantQueries.length) throw new Error("Add at least one item, consumable or enchant to consider.");
    const iterations = Number($("iters").value);
    const seed = 1 + Math.floor(Math.random() * 2 ** 30);
    const keepEnchants = $("keep-enchants").checked;
    const A = settings();
    const data = await staticData();

    setProgress(0, "Reading your character…");
    const ch = await engine.call("gearoptDecode", link);
    state.character = ch;
    state.fightSeconds = Number(ch.settings?.encounter?.duration) || 180;
    renderCharacter(ch);
    const resolved = queries.length ? await engine.call("gearoptResolve", { settings: ch.settings, queries }) : [];
    const consumes = consumeQueries.length ? await engine.call("gearoptResolveConsumes", { settings: ch.settings, queries: consumeQueries }) : [];
    const enchants = enchantQueries.length ? await engine.call("gearoptResolveEnchants", { settings: ch.settings, queries: enchantQueries }) : [];
    // Tier 0 pieces that Tier 0.5 upgrades consume (for their sources and prices).
    const baseIds = [...new Set(resolved.map((i) => data.forever.tier05?.upgrades?.[String(i.id)]?.from).filter(Boolean))];
    const baseInfos = new Map();
    if (baseIds.length) {
      for (const b of await engine.call("gearoptResolve", { settings: ch.settings, queries: baseIds.map(String) })) baseInfos.set(b.id, b);
    }

    const tasks = [];
    for (const info of resolved) {
      if (info.error || info.equipped) continue;
      for (const swaps of info.swapOptions || []) tasks.push({ info, swaps });
    }
    const consumeTasks = consumes.filter((c) => !c.error);
    // Arrows are all compared with Jagged Arrow (whatever the link uses), so one reference sim with Jagged Arrows.
    const arrowRef = consumeTasks.some((c) => c.ammo) ? { id: JAGGED_ARROW, ammo: true, name: "Jagged Arrow", ref: true } : null;
    if (arrowRef) consumeTasks.push(arrowRef);
    const enchantTasks = enchants.flatMap((e) => (e.error ? [] : e.slots.filter((sl) => !sl.already).map((sl) => ({ e, sl }))));
    let done = 0;
    let total = tasks.length + consumeTasks.length + enchantTasks.length + 1;
    const tick = (what) => setProgress(++done / total, `Simulating ${what} ${done}/${total} on ${engine.threads} thread${engine.threads > 1 ? "s" : ""}…`);
    setProgress(0, `Simulating 0/${total}…`);
    const simArgs = (swaps) => ({ settings: ch.settings, swaps, iterations, seed, keepEnchants });
    // Stat weights: one sim per stat with extra points, same seed, at least 2,000 iterations to keep noise down.
    const weightIters = Math.max(iterations, 2000);
    total += WEIGHT_STATS.length + 1;
    const weightArgs = (bonus) => ({ settings: ch.settings, swaps: [], iterations: weightIters, seed, bonusStats: bonus });
    const weightPromise = Promise.all([
      engine.call("gearoptSim", weightArgs({})).then((r) => { tick("stat weights"); return r; }),
      ...WEIGHT_STATS.map((st) => engine.call("gearoptSim", weightArgs({ [st.idx]: st.add })).then((r) => { tick("stat weights"); return { ...st, r }; })),
    ]);
    const basePromise = engine.call("gearoptSim", simArgs([])).then((r) => { tick("items"); return r; });
    const consumePromise = Promise.all(consumeTasks.map((c) => engine.call("gearoptSim",
      { settings: ch.settings, swaps: [], iterations, seed, consume: { id: c.id, ammo: !!c.ammo, remove: !c.ammo && !!c.inSpec } })
      .then((r) => { tick("consumables"); return { c, r }; })));
    const enchantPromise = Promise.all(enchantTasks.map((t) => engine.call("gearoptSim",
      { settings: ch.settings, swaps: [], iterations, seed, enchants: [{ slot: t.sl.slot, effect: t.e.effect }] })
      .then((r) => { tick("enchants"); return { ...t, r }; })));
    const results = await Promise.all(tasks.map((t) => engine.call("gearoptSim", simArgs(t.swaps)).then((r) => { tick("items"); return { ...t, r }; })));
    const base = await basePromise;
    if (base.error) throw new Error(`Baseline sim failed: ${base.error}`);
    state.baseline = { ...base, iterations };
    const [wBase, ...wRuns] = await weightPromise;
    state.weights = { base: wBase, iterations: weightIters, runs: wRuns };
    const pctOf = (dps) => ((dps - base.dps) / base.dps) * 100;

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
    const items = [...byQuery.values()];

    // Consumables: a consumable the link already uses is worth what removing it loses.
    const consumeSims = new Map((await consumePromise).map(({ c, r }) => [c, r]));
    state.consumes = consumes.map((c) => {
      const r = consumeSims.get(c);
      if (c.error || !r || r.error) return { c, error: c.error || r?.error || "sim failed" };
      if (c.ammo) {
        const ref = consumeSims.get(arrowRef);
        if (!ref || ref.error) return { c, error: ref?.error || "Jagged Arrow reference sim failed" };
        return { c, delta: c.id === JAGGED_ARROW ? 0 : r.dps - ref.dps };
      }
      return { c, delta: c.inSpec ? base.dps - r.dps : r.dps - base.dps };
    });
    // Enchants: each slot it can go on (+0 where it's already on), best slot per enchant, best enchant per query.
    const enchantSims = await enchantPromise;
    const byEnchantQuery = new Map();
    for (const e of enchants) {
      let cand;
      if (e.error) cand = { e, error: e.error };
      else {
        for (const sl of e.slots) {
          const sim = enchantSims.find((x) => x.e === e && x.sl === sl);
          const delta = sl.already ? 0 : sim && !sim.r.error ? sim.r.dps - base.dps : null;
          if (delta == null) continue;
          if (!cand || delta > cand.delta) cand = { e, sl, delta };
        }
        cand = cand || { e, error: enchantSims.find((x) => x.e === e && x.r.error)?.r.error || "sim failed" };
      }
      const prev = byEnchantQuery.get(e.query);
      if (!prev || (prev.delta ?? -Infinity) < (cand.delta ?? -Infinity)) byEnchantQuery.set(e.query, cand);
    }
    state.enchants = [...byEnchantQuery.values()];

    // Item sets: sim the best candidate pieces of each set together.
    const setPlans = planSets(items, ch);
    if (setPlans.length) {
      total += setPlans.length;
      const setResults = await Promise.all(setPlans.map((p) => engine.call("gearoptSim", simArgs(p.swaps)).then((r) => { tick("sets"); return { ...p, r }; })));
      state.setSims = setResults;
    } else {
      state.setSims = [];
    }

    // Prices: only for upgrades (and set pieces that are an upgrade together); nothing else is priced or crafted.
    const upItems = items.filter((c) => c.info.id && c.dps != null && isUpgradePct(pctOf(c.dps), A));
    const setPieceIds = state.setSims.filter((p) => !p.r.error && isUpgradePct(pctOf(p.r.dps), A)).flatMap((p) => p.pieces.map((c) => c.info.id));
    const itemIds = [...new Set([...upItems.map((c) => c.info.id), ...setPieceIds])];
    const upBaseIds = baseIds.filter((b) => itemIds.some((id) => data.forever.tier05?.upgrades?.[String(id)]?.from === b));
    const upConsumes = state.consumes.filter((x) => x.delta != null && isUpgradePct((x.delta / base.dps) * 100, A));
    const upEnchants = state.enchants.filter((x) => x.delta != null && isUpgradePct((x.delta / base.dps) * 100, A));
    const enchantItemIds = upEnchants.filter((x) => (x.e.kind === "item" || x.e.kind === "quest") && x.e.itemId).map((x) => x.e.itemId);
    setProgress(1, "Looking up enchant materials…");
    const enchantMats = new Map();
    for (const x of upEnchants.filter((x) => x.e.kind === "enchanting" && x.e.castSpell)) {
      enchantMats.set(x.e.castSpell, await enchantReagents(x.e.castSpell).catch(() => null));
    }
    // Scopes and kits the AH recipe list lacks: their crafting spell's reagents, the same way.
    for (const x of upEnchants.filter((x) => x.e.kind === "item" && x.e.craftSpell && !data.recipes[x.e.itemId])) {
      enchantMats.set(x.e.craftSpell, await enchantReagents(x.e.craftSpell).catch(() => null));
    }
    const questMatIds = upEnchants.filter((x) => x.e.kind === "quest")
      .flatMap((x) => (data.forever.enchantQuests?.[String(x.e.itemId)]?.materials || []).map((g) => g.id).filter(Boolean));
    const ownIds = [...itemIds, ...upBaseIds, ...upConsumes.map((x) => x.c.id), ...enchantItemIds, ...questMatIds];
    const reagentIds = [
      ...ownIds.flatMap((id) => (data.recipes[id]?.reagents || []).map((g) => g.id)),
      ...[...enchantMats.values()].flatMap((m) => (m || []).map((g) => g.id)),
    ];
    const market = $("market").value;
    setProgress(1, "Fetching auction house prices…");
    const prices = (ownIds.length || reagentIds.length)
      ? await getPrices(market, $("house").value, [...ownIds, ...reagentIds], (st) => setProgress(1, st)) : new Map();
    const vendorIds = [
      ...upItems.filter((c) => c.info.sources?.some((s) => s.kind === "vendor") && !prices.get(c.info.id)?.buy
        && !data.forever.reals?.items?.[String(c.info.id)] && !data.forever.tier05?.upgrades?.[String(c.info.id)]).map((c) => c.info.id),
    ];
    const vendor = vendorIds.length ? await vendorPrices(vendorIds) : new Map();
    const professions = [ch.profession1, ch.profession2].filter((p) => p && p !== "None" && p !== "ProfessionUnknown");
    state.ctx = { prices, recipes: data.recipes, vendor, drops: data.drops, forever: data.forever, baseInfos, professions, enchantMats };
    state.items = items;
    buildRows();
    const sources = new Set([...prices.values()].map((p) => p.source));
    const asOf = [...prices.values()].map((p) => p.asOf).filter(Boolean).sort().pop();
    $("price-note").textContent = `Prices: ${MARKETS[market].label}${$("house").value !== "all" ? ` #${$("house").selectedOptions[0].dataset.houseId}` : ""} · ${[...sources].join(" + ") || "no prices found"}${asOf ? ` · as of ${new Date(asOf).toLocaleString()}` : ""} · only upgrades (≥ ${A.minUpgradePct}% DPS) are priced`;
    $("progress").hidden = true;
    $("results-card").hidden = false;
    $("llm-card").hidden = false;
    setCollapsed($("results-card"), false);
    $("results-card").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    console.error(e);
    setProgress(null, e.message || String(e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run sims";
  }
}

/** An Enchanting spell's reagents, read from its Wowhead tooltip: [{id, name, qty}]. */
const reagentCache = new Map();
function enchantReagents(spellId) {
  if (!reagentCache.has(spellId)) {
    reagentCache.set(spellId, fetch(`https://nether.wowhead.com/forever/tooltip/spell/${spellId}`).then((r) => {
      if (!r.ok) throw new Error(`Wowhead returned ${r.status}`);
      return r.json();
    }).then((j) => {
      const html = j.tooltip || "";
      const i = html.indexOf("Reagents:");
      if (i < 0) return [];
      const part = html.slice(i).split("</div>")[0];
      return [...part.matchAll(/item=(\d+)[^"]*">([^<]+)<\/a>(?:&nbsp;\((\d+)\))?/g)]
        .map((m) => ({ id: Number(m[1]), name: m[2], qty: Number(m[3] || 1) }));
    }).catch((e) => { reagentCache.delete(spellId); throw e; }));
  }
  return reagentCache.get(spellId);
}

/** For each item set with ≥2 pieces in play (candidates that are upgrades + pieces already worn), the cumulative
 *  combinations to sim: best piece + 2nd best, + 3rd, … (each piece in its best slot). */
function planSets(items, ch) {
  const worn = new Map();
  for (const e of ch.equipped || []) if (e.item.setName) worn.set(e.item.setName, (worn.get(e.item.setName) || 0) + 1);
  const bySet = new Map();
  for (const c of items) {
    if (c.error || c.dps == null || !c.info.setName) continue;
    if (!bySet.has(c.info.setName)) bySet.set(c.info.setName, []);
    bySet.get(c.info.setName).push(c);
  }
  const plans = [];
  for (const [set, cands] of bySet) {
    // One piece per slot (e.g. Beaststalker vs Beastmaster are different sets, but guard anyway).
    cands.sort((a, b) => b.dps - a.dps);
    const used = new Set(), pieces = [];
    for (const c of cands) {
      const slots = c.swaps.map((s) => s.slot);
      if (slots.some((s) => used.has(s))) continue;
      slots.forEach((s) => used.add(s));
      pieces.push(c);
    }
    const have = worn.get(set) || 0;
    for (let k = 2; k <= pieces.length; k++) {
      const chosen = pieces.slice(0, k);
      plans.push({ set, k, have, pieces: chosen, swaps: chosen.flatMap((c) => c.swaps) });
    }
  }
  return plans;
}

function buildRows() {
  const A = settings();
  const base = state.baseline.dps;
  const eq = new Map((state.character.equipped || []).map((e) => [e.slot, e.item]));
  const finish = (row) => {
    const r = state.ranking?.get(row.key);
    row.rank = r?.rank ?? null;
    row.reason = r?.reason ?? "";
    return row;
  };
  const itemRows = (state.items || []).map((c, i) => {
    const info = c.info;
    const key = String(info.id ? `${info.id}${info.suffix ? `:${info.suffix}` : ""}` : `q${i}`);
    const row = { key, type: "item", info, name: info.name || info.query, slot: info.slotName || "", group: slotGroup(info), error: c.error,
      whUrl: info.id ? itemUrl(info) : null, tip: info.id ? { type: "item", id: info.id, suffix: info.suffix } : null };
    if (c.error || c.dps == null) return finish({ ...row, delta: null, pct: null });
    row.delta = c.dps - base;
    row.pct = (row.delta / base) * 100;
    row.dps = c.dps;
    row.replaces = c.swaps.map((s) => (eq.get(s.slot)?.name || `empty ${SLOT_NAMES[s.slot]}`)).join(" + ");
    row.slot = c.swaps.map((s) => SLOT_NAMES[s.slot]).join(" + ");
    row.sub = [info.ilvl ? `ilvl ${info.ilvl}${info.reqLevel ? ` · req ${info.reqLevel}` : ""}` : "", info.setName, row.replaces ? `replaces ${row.replaces}` : ""];
    const inSet = (state.setSims || []).some((p) => !p.r.error && p.pieces.some((x) => x.info === info) && isUpgradePct(((p.r.dps - base) / base) * 100, A));
    if (!isUpgradePct(row.pct, A) && !inSet) return finish(notUpgrade(row, info.warnings, A));
    return finish(withAcq(row, acquisition(info, state.ctx, A), info.warnings, A));
  });
  const consumeRows = (state.consumes || []).map(({ c, delta, error }, i) => {
    const row = { key: `c:${c.id || i}`, type: "consumable", info: { id: c.id, name: c.name, icon: c.icon, quality: "Common" },
      name: c.name || c.query, slot: c.kind || "Consumable", group: "Consumable", error,
      whUrl: c.id ? `https://www.wowhead.com/forever/item=${c.id}` : null, tip: c.id ? { type: "item", id: c.id } : null };
    if (error) return finish({ ...row, delta: null, pct: null });
    row.delta = delta;
    row.pct = (delta / base) * 100;
    row.replaces = c.ammo ? "" : c.inSpec ? "" : (c.replaces || []).join(" + ");
    row.sub = [c.ammo ? (c.id === JAGGED_ARROW ? "the reference arrow (+0)" : "compared with Jagged Arrow") : c.inSpec ? "already in your link: valued by removing it" : "", row.replaces ? `replaces ${row.replaces}` : "", consumeUnit(c, A).label];
    if (!isUpgradePct(row.pct, A)) return finish(notUpgrade(row, c.warnings, A));
    return finish(withAcq(row, consumeAcq(c, state.ctx, A), c.warnings, A));
  });
  const enchantRows = (state.enchants || []).map(({ e, sl, delta, error }, i) => {
    const spell = e.kind === "enchanting" && e.castSpell;
    const row = { key: `e:${e.effect || i}:${sl?.slot ?? ""}`, type: "enchant", info: { id: e.itemId, name: e.name, icon: e.icon, quality: "Uncommon" },
      name: error ? e.query : e.name || e.query, slot: sl ? SLOT_NAMES[sl.slot] : error ? "" : e.slotName || "", group: "Enchant", error,
      whUrl: spell ? `https://www.wowhead.com/forever/spell=${e.castSpell}` : e.itemId ? `https://www.wowhead.com/forever/item=${e.itemId}` : null,
      tip: spell ? { type: "spell", id: e.castSpell } : e.itemId ? { type: "item", id: e.itemId } : null };
    if (error) return finish({ ...row, delta: null, pct: null });
    row.delta = delta;
    row.pct = (delta / base) * 100;
    row.replaces = sl.already ? "" : sl.currentName || "no enchant";
    row.sub = [`on ${sl.item}`, sl.already ? "already has it (+0)" : `replaces ${row.replaces}`];
    const warns = [...(e.warnings || [])];
    if (e.reqProfession && !state.ctx.professions.includes(e.reqProfession)) warns.push(`Only usable with ${e.reqProfession}, which your character doesn't have`);
    if (sl.already) return finish({ ...notUpgrade(row, warns, A), howToGet: "Already enchanted" });
    if (!isUpgradePct(row.pct, A)) return finish(notUpgrade(row, warns, A));
    return finish(withAcq(row, enchantAcq(e, state.ctx, A), warns, A));
  });
  state.rows = [...itemRows, ...consumeRows, ...enchantRows];
  buildSetRows(A);
  renderTable();
}

/** A row below the upgrade threshold: shown only with "Show what isn't an upgrade", never priced. */
function notUpgrade(row, warnings, A) {
  return { ...row, acq: null, where: "", howToGet: row.delta > 0 ? `Not an upgrade (under ${A.minUpgradePct}% DPS); not priced` : "Not an upgrade",
    allSources: [], gold: null, goldText: "—", hours: null, effGold: null, value: null, warnings: [...(warnings || [])] };
}

function withAcq(row, acq, warnings, A) {
  row.acq = acq;
  row.where = acq.best?.where || "";
  row.howToGet = acq.best?.text || "Unknown source";
  row.allSources = acq.opts.map((o) => o.text);
  row.gold = acq.best ? acq.best.gold : null;
  row.goldText = row.gold == null ? "unknown" : row.gold === 0 ? "free" : fmtGold(row.gold);
  row.hours = acq.best?.hours ?? null;
  row.effGold = acq.effGold;
  row.value = row.delta > 0 && row.effGold != null ? (row.delta / Math.max(row.effGold, 1)) * 100 : null;
  row.warnings = [...(warnings || []), ...acq.warnings];
  return row;
}

/** Arrows shot per second for a bow of this speed: straight lines through 1.5 s = 0.67/s, 2.5 s = 0.40/s and
 *  2.9 s = 0.34/s, extended past both ends. */
const ARROW_RATE = [[1.5, 0.67], [2.5, 0.4], [2.9, 0.34]];
function arrowsPerSecond(speed) {
  const [a, b] = speed < ARROW_RATE[1][0] ? [ARROW_RATE[0], ARROW_RATE[1]] : [ARROW_RATE[1], ARROW_RATE[2]];
  return Math.max(0.05, a[1] + ((speed - a[0]) * (b[1] - a[1])) / (b[0] - a[0]));
}

/** How many of a consumable one fight uses, so its cost is the cost of one fight:
 *  elixirs, flasks, food, scrolls: 1 (the buff lasts the fight); potions and runes: one per 2-minute cooldown;
 *  explosives: one per 1-minute cooldown; arrows: boss plus trash (default 30 min) at the bow's rate of fire. */
function consumeUnit(c, A) {
  const fight = state.fightSeconds || 180;
  const fightTxt = `${Math.round(fight / 6) / 10} min fight`;
  if (c.ammo) {
    const bow = (state.character?.equipped || []).find((e) => e.slot === 16)?.item;
    const speed = bow?.weaponSpeed || 2.9;
    const rate = arrowsPerSecond(speed);
    const qty = Math.ceil(rate * A.arrowMinutes * 60);
    return { qty, label: `per fight: ${qty.toLocaleString()} arrows (${A.arrowMinutes} min of boss + trash at ${rate.toFixed(2)}/s, ${speed.toFixed(1)} s ${bow ? "bow" : "bow assumed"})` };
  }
  if (c.kind === "Potion" || c.kind === "Conjured") {
    const qty = Math.max(1, Math.ceil(fight / 120));
    return { qty, label: `per fight: ${qty} (${fightTxt}, 2 min cooldown)` };
  }
  if (c.kind === "Explosive") {
    const qty = Math.max(1, Math.ceil(fight / 60));
    return { qty, label: `per fight: ${qty} (${fightTxt}, 1 min cooldown)` };
  }
  return { qty: 1, label: "per fight: 1 (lasts the whole fight)" };
}

const tipFor = (mats, A) => Math.round(Math.min(A.tipMaxGold * 1e4, Math.max(A.tipMinGold * 1e4, mats * A.tipPct / 100)));

/** Cheapest of: buy on the AH, have it crafted (materials + tip), or buy from a vendor — for qty units. */
function buyOptions(id, qty, ctx, A, what, { craftedBy = null, vendor = true } = {}) {
  const opts = [];
  const p = ctx.prices.get(id);
  const many = qty > 1 ? `${qty.toLocaleString()} × ` : "";
  if (p?.buy) opts.push({ kind: "ah", where: "Auction house", gold: p.buy * qty, hours: null,
    text: `Buy on the AH: ${many}${fmtGold(p.buy)} (${p.quantity ?? "?"} listed)` });
  const r = ctx.recipes[id];
  if (r) {
    const c = craftCost(r, ctx.prices, A);
    const mats = c.mats * qty, tip = tipFor(mats, A);
    opts.push({ kind: "craft", where: "Crafted", gold: mats + tip, hours: null,
      text: `Crafted (${r.profession}): materials ${fmtGold(mats)} + tip ${fmtGold(tip)}${c.complete ? "" : " — some materials unpriced"}`,
      detail: c.lines.map((g) => `${+(g.qty * qty / (r.made || 1)).toFixed(2)} × ${g.name} @ ${fmtGold(g.unit)}${priceTag(g)}`) });
  }
  if (craftedBy && !r) opts.push({ kind: "craft", where: "Crafted", gold: null, hours: null, text: `Crafted (${craftedBy}) — no recipe price data` });
  // Vendors: only items a vendor actually sells (data/vendor_prices.json); the cheapest option wins.
  const v = vendor ? VENDOR.get(id) : null;
  if (v) {
    const note = ctx.forever.vendorItems?.[String(id)];
    opts.push({ kind: "vendor", where: "Vendor", gold: v * qty, hours: null,
      text: `Vendor: ${many}${fmtGold(v)}${note?.requires ? ` · needs ${note.requires}` : ""}`,
      detail: note ? [`Sold by ${note.vendor}`] : undefined });
  }
  if (!opts.length) opts.push({ kind: "unknown", where: "", gold: null, hours: null, text: `${what}: no AH listing, recipe or vendor price found` });
  return opts;
}

function pickBest(opts, warnings, A) {
  opts.sort((a, b) => effOf(a, A) - effOf(b, A));
  const best = opts[0] || null;
  const effGold = best && Number.isFinite(effOf(best, A)) ? effOf(best, A) : null;
  return { opts, best, effGold, warnings };
}

function consumeAcq(c, ctx, A) {
  return pickBest(buyOptions(c.id, consumeUnit(c, A).qty, ctx, A, c.name), [], A);
}

function enchantAcq(e, ctx, A) {
  if (e.kind === "quest") return questEnchantAcq(e, ctx, A);
  if (e.kind === "item") {
    const opts = buyOptions(e.itemId, 1, ctx, A, e.name, { craftedBy: ctx.recipes[e.itemId] || ctx.enchantMats?.get(e.craftSpell)?.length ? null : e.craftedBy })
      .filter((o) => o.kind !== "unknown");
    const mats = ctx.enchantMats?.get(e.craftSpell);
    if (!ctx.recipes[e.itemId] && mats?.length) opts.push(matsOption(mats, ctx, A, `Crafted (${e.craftedBy})`, "Crafted"));
    if (!opts.length) opts.push({ kind: "unknown", where: "", gold: null, hours: null, text: `${e.name}: no AH listing, recipe or vendor price found` });
    return pickBest(opts, [], A);
  }
  const mats = ctx.enchantMats?.get(e.castSpell);
  if (!mats?.length) {
    return pickBest([{ kind: "enchant", where: "Enchanter", gold: null, hours: null, text: "Enchanter: materials unknown (Wowhead tooltip unavailable)" }], [], A);
  }
  return pickBest([matsOption(mats, ctx, A, "Enchanter", "Enchanter")], [], A);
}

/** An Arcanum from a Libram quest: the AH-buyable materials, plus the quest's hours (some materials can't be bought).
 *  Buying the finished Arcanum on the AH is the alternative, if it's listed. */
function questEnchantAcq(e, ctx, A) {
  const q = ctx.forever.enchantQuests?.[String(e.itemId)];
  const opts = buyOptions(e.itemId, 1, ctx, A, e.name).filter((o) => o.kind === "ah");
  const where = `${e.questZone || q?.zone || "Quest"}`;
  if (!q) {
    opts.push({ kind: "quest", where, gold: null, hours: A.libramHours,
      text: `Quest: ${e.questName || "unknown"}${e.questZone ? ` — ${e.questZone}` : ""} · materials not on file (data/forever_sources.json)` });
  } else {
    let gold = 0, complete = true;
    const detail = q.materials.map((g) => {
      if (!g.id) return `${g.qty} × ${g.name}: ${g.note || "not sold on the AH"} (in the quest time)`;
      const m = matPrice(g.id, ctx.prices);
      if (!m.unit) complete = false;
      gold += (m.unit || 0) * g.qty;
      return `${g.qty} × ${g.name} @ ${fmtGold(m.unit)}${m.unit ? priceTag(m) : " (no AH listing or vendor)"}`;
    });
    detail.push(`Turn in to ${q.npc} (${q.zone}): ~${A.libramHours} h including gathering what the AH doesn't sell`);
    opts.push({ kind: "quest", where: q.zone, gold, hours: A.libramHours, detail,
      text: `Quest: ${q.quest} (${q.zone}) · materials ${fmtGold(gold)} + ~${A.libramHours} h${complete ? "" : " — some materials unpriced"}` });
  }
  return pickBest(opts, [], A);
}

/** Materials (from a Wowhead recipe tooltip) at the cheaper of AH and vendor prices, plus the crafter tip. */
function matsOption(mats, ctx, A, label, where) {
  let total = 0, complete = true;
  const lines = mats.map((g) => {
    const m = matPrice(g.id, ctx.prices);
    if (!m.unit) complete = false;
    total += (m.unit || 0) * g.qty;
    return `${g.qty} × ${g.name} @ ${fmtGold(m.unit)}${priceTag(m)}`;
  });
  const tip = tipFor(total, A);
  return { kind: "craft", where, gold: total + tip, hours: null, detail: lines,
    text: `${label}: materials ${fmtGold(total)} + tip ${fmtGold(tip)}${complete ? "" : " — some materials unpriced"}` };
}

function buildSetRows(A) {
  const byKey = new Map(state.rows.filter((r) => r.type === "item").map((r) => [r.info?.id, r]));
  const base = state.baseline.dps;
  state.setRows = (state.setSims || []).filter((s) => !s.r.error).map((s) => {
    const rows = s.pieces.map((c) => byKey.get(c.info.id)).filter(Boolean);
    const together = s.r.dps - base;
    const singles = rows.reduce((a, r) => a + (r.delta || 0), 0);
    // Cost: each piece's cost, but shared Tier 0.5 chain parts and the Argent Dawn grind count once.
    let gold = 0, hours = 0;
    const partsSeen = new Set();
    let adCounted = false;
    for (const r of rows) {
      const b = r.acq?.best;
      if (!b) continue;
      if (b.kind === "tier05") {
        gold += b.base?.gold ?? 0;
        hours += b.base?.hours ?? 0;
        for (const p of b.todo) {
          if (partsSeen.has(p)) continue;
          partsSeen.add(p);
          const part = state.ctx.forever.tier05.parts[p];
          gold += part.gold * 1e4;
          hours += part.hours;
        }
        if (b.needsAD && !A.argentDawnHonored && !adCounted) { hours += A.hoursToArgentDawnHonored; adCounted = true; }
      } else {
        gold += b.gold || 0;
        hours += b.hours || 0;
      }
    }
    const effGold = gold / 1e4 + hours * A.goldPerHour;
    return {
      key: `set:${s.set}:${s.k}`, ids: s.pieces.map((c) => c.info.id), set: s.set, k: s.k, have: s.have, names: rows.map((r) => r.name), together, singles,
      bonus: together - singles, gold, hours, effGold, value: together > 0 ? (together / Math.max(effGold, 1)) * 100 : null,
    };
  });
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

/** Total cost (in gold): whole gold when large, gold and silver below 10g. */
const fmtTotal = (g) => (g < 10 ? fmtGold(g * 1e4) : `${Math.round(g).toLocaleString()}g`);

const METRICS = {
  delta: { label: "DPS gain", fmt: (v) => `+${v.toFixed(1)}`, higher: true },
  pct: { label: "DPS gain (%)", fmt: (v) => `+${v.toFixed(1)}%`, higher: true },
  value: { label: "DPS per 100g of total cost", fmt: (v) => v.toFixed(v < 10 ? 2 : 1), higher: true },
  effGold: { label: "Total cost (cheapest first)", fmt: (v) => fmtTotal(v), higher: false },
  gold: { label: "Gold cost (cheapest first)", fmt: (v) => fmtGold(v), higher: false },
  hours: { label: "Time to get (fastest first)", fmt: (v) => fmtHours(v), higher: false },
};

function visibleRows() {
  const showAll = $("show-all").checked;
  const slot = $("slot-filter").value;
  const A = settings();
  const types = new Set([...document.querySelectorAll("#type-toggles button[aria-pressed=true]")].map((b) => b.dataset.type));
  return state.rows.filter((r) => types.has(r.type) && (showAll || isUpgrade(r, A)) && (!slot || r.group === slot));
}

function renderTable() {
  const { key, dir } = state.sort;
  const rows = visibleRows();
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
  $("baseline").textContent = `Current DPS ${b.dps.toFixed(1)} (± ${(b.stdev / Math.sqrt(b.iterations)).toFixed(1)} at ${b.iterations.toLocaleString()} iterations) · ${state.rows.filter((r) => isUpgrade(r)).length} upgrades (≥ ${settings().minUpgradePct}%) of ${state.rows.length} rows`;
  renderWeights();
  const tbody = document.querySelector("#results tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted wide">No upgrades${$("slot-filter").value ? " in this slot" : ""}. Tick "Show what isn't an upgrade" to see everything.</td></tr>`;
  } else {
    tbody.innerHTML = rows.map(rowHtml).join("");
  }
  renderChart(rows);
  renderSets();
}

function rowHtml(r) {
  const i = r.info;
  const warns = (r.warnings || []).map((w) => `<span class="sub warn">⚠️ ${esc(w)}</span>`).join("");
  const sub = (r.sub || []).filter(Boolean).join(" · ");
  const kindTag = r.type === "item" ? "" : `<span class="kind-tag">${r.type === "enchant" ? "Enchant" : "Consumable"}</span>`;
  const itemCell = `<div class="item-cell">${i.icon ? `<img src="${iconUrl(i.icon)}" alt="" loading="lazy">` : ""}<div>
    ${r.warnings?.length ? `<span title="${esc(r.warnings.join("; "))}">⚠️ </span>` : ""}${r.tip ? `<button type="button" class="item-name q-${esc(i.quality)}" data-type="${r.tip.type}" data-id="${r.tip.id}" data-suffix="${r.tip.suffix || ""}" aria-expanded="false">${esc(r.name)}</button><a class="wh-link" href="${r.whUrl}" target="_blank" rel="noopener" aria-label="Open ${esc(r.name)} on Wowhead" title="Open on Wowhead">↗</a>` : `<strong>${esc(r.name)}</strong>`}${kindTag}
    ${sub ? `<span class="sub">${esc(sub)}</span>` : ""}
    ${warns}${r.reason ? `<span class="sub">💡 ${esc(r.reason)}</span>` : ""}</div></div>`;
  if (r.error) {
    return `<tr class="not-upgrade"><td class="rk"></td><td class="item">${itemCell}</td><td data-label="Slot">${esc(r.slot)}</td><td colspan="7" class="muted wide">${esc(r.error)}</td></tr>`;
  }
  if (!r.acq) {
    return `<tr class="not-upgrade">
    <td class="rk"></td><td class="item">${itemCell}</td><td data-label="Slot">${esc(r.slot)}</td>
    <td data-label="+DPS" class="num ${r.delta > 0 ? "pos" : "neg"}">${r.delta > 0 ? "+" : ""}${r.delta.toFixed(1)}</td>
    <td data-label="+%" class="num">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(2)}%</td>
    <td class="src muted" data-label="Where to get it" colspan="5">${esc(r.howToGet)}</td></tr>`;
  }
  const best = r.acq.best;
  const others = r.acq.opts.slice(1);
  const detail = best?.detail || [];
  const badge = best?.badge ? `<span class="badge ${best.badge === "assumed" ? "assumed" : ""}">${best.badge === "assumed" ? "assumed %" : "Wowhead %"}</span>` : "";
  const src = `${esc(r.howToGet)}${badge}${detail.length || others.length ? `<details><summary>details</summary><ul>
    ${detail.map((d) => `<li>${esc(d)}</li>`).join("")}${others.map((o) => `<li>Also: ${esc(o.text)}${o.gold != null ? ` (${o.gold === 0 ? "free" : fmtGold(o.gold)}, ${fmtHours(o.hours)})` : ""}</li>`).join("")}</ul></details>` : ""}`;
  const time = best?.weeks ? `${best.weeks} wk` : best?.days > 1 ? `${fmtHours(r.hours)} · ${best.days} d` : fmtHours(r.hours);
  return `<tr class="${isUpgrade(r) ? "" : "not-upgrade"}">
    <td class="rk">${r.rank ? `<span class="rank">${r.rank}</span>` : ""}</td>
    <td class="item">${itemCell}</td>
    <td data-label="Slot">${esc(r.slot)}</td>
    <td data-label="+DPS" class="num ${r.delta > 0 ? "pos" : "neg"}">${r.delta > 0 ? "+" : ""}${r.delta.toFixed(1)}</td>
    <td data-label="+%" class="num">${r.pct > 0 ? "+" : ""}${r.pct.toFixed(1)}%</td>
    <td class="src" data-label="Where to get it">${src}</td>
    <td data-label="Gold" class="num">${r.goldText}</td>
    <td data-label="Time" class="num">${time}</td>
    <td data-label="Total cost" class="num">${r.effGold == null ? "—" : fmtTotal(r.effGold)}</td>
    <td data-label="DPS/100g" class="num">${r.value == null ? "—" : r.value.toFixed(r.value < 10 ? 2 : 1)}</td></tr>`;
}

function renderChart(rows) {
  const key = METRICS[state.sort.key] ? state.sort.key : "delta";
  const m = METRICS[key];
  const A = settings();
  const data = rows.filter((r) => r[key] != null && Number.isFinite(r[key]) && isUpgrade(r, A) && (!m.higher || r[key] > 0))
    .sort((a, b) => (m.higher ? b[key] - a[key] : a[key] - b[key])).slice(0, 10);
  const fig = $("chart");
  fig.hidden = !data.length;
  if (!data.length) return;
  const slot = $("slot-filter").value;
  const typeNames = { item: "gear", consumable: "consumable", enchant: "enchant" };
  const onTypes = [...document.querySelectorAll("#type-toggles button[aria-pressed=true]")].map((b) => typeNames[b.dataset.type]);
  const what = onTypes.length === 3 ? "" : `${onTypes.join(" + ")} `;
  $("chart-title").textContent = `Top ${data.length} ${what}${slot ? `${slot.toLowerCase()} ` : ""}upgrades by ${m.label.toLowerCase()}`;
  const max = Math.max(...data.map((r) => r[key]), 1e-9);
  const TYPES = [["item", "Gear"], ["consumable", "Consumables"], ["enchant", "Enchants"]];
  const present = TYPES.filter(([t]) => data.some((r) => r.type === t));
  $("chart-legend").hidden = present.length < 2;
  $("chart-legend").innerHTML = present.map(([t, label]) => `<span><span class="swatch t-${t}" aria-hidden="true"></span>${label}</span>`).join("");
  fig.querySelector(".bars").innerHTML = data.map((r, i) => {
    const pctW = Math.max(1, (r[key] / max) * 100);
    const tip = `${r.name}: +${r.delta.toFixed(1)} DPS (${r.pct.toFixed(1)}%) · ${r.goldText} · ${fmtHours(r.hours)} · ${r.howToGet}`;
    return `<div class="bar-row" role="listitem" tabindex="0" data-i="${i}" aria-label="${esc(`${r.name} (${r.type === "item" ? "gear" : r.type}), ${m.fmt(r[key])}`)}" title="${esc(tip)}">
      <span class="bar-label">${esc(r.name)}</span>
      <span class="bar-track"><span class="bar-area"><span class="bar-fill t-${r.type}" style="width:${pctW}%"></span><span class="bar-value" style="left:${pctW}%">${esc(m.fmt(r[key]))}</span></span></span>
    </div>`;
  }).join("");
  fig.querySelectorAll(".bar-row").forEach((el) => {
    const show = () => {
      fig.querySelectorAll(".bar-tip").forEach((t) => t.remove());
      const wasActive = el.classList.contains("active");
      fig.querySelectorAll(".bar-row.active").forEach((x) => x.classList.remove("active"));
      if (wasActive) return;
      el.classList.add("active");
      const tip = document.createElement("div");
      tip.className = "bar-tip";
      tip.textContent = el.title;
      el.after(tip);
    };
    el.addEventListener("click", show);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(); } });
  });
}

function renderWeights() {
  const w = state.weights;
  const box = $("weights");
  if (!w || w.base?.error) { box.hidden = true; return; }
  // DPS per unit: one point, or 1% for the rating stats.
  const perPoint = (x) => (x.r.error ? null : ((x.r.dps - w.base.dps) / x.add) * (x.unit || 1));
  const ap = w.runs.find((x) => x.idx === AP_IDX);
  const apPer = ap ? perPoint(ap) : null;
  const rows = w.runs.map((x) => ({ ...x, per: perPoint(x) })).filter((x) => x.per != null)
    .map((x) => ({ ...x, ep: apPer && Math.abs(apPer) > 1e-6 ? x.per / apPer : null }))
    .sort((a, b) => (b.ep ?? b.per) - (a.ep ?? a.per));
  box.hidden = false;
  $("weights-table").querySelector("tbody").innerHTML = rows.map((x) => `<tr class="${x.idx === AP_IDX ? "ref" : ""}">
    <td>${esc(x.name)} <span class="muted small">(${x.unitLabel})</span></td>
    <td class="num">${x.ep == null ? "—" : x.ep.toFixed(2)}</td>
    <td class="num">${x.per >= 0 ? "+" : ""}${x.per.toFixed(Math.abs(x.per) < 1 ? 3 : 2)}</td></tr>`).join("");
  const oom = w.base.oomSeconds || 0;
  $("weights-note").innerHTML = `DPS gained from +1 of a stat, or +1% for hit, crit, haste and expertise (the sim counts those as ratings: 10 = 1% hit, 14 = 1% crit). EP divides that by the DPS from +1 Ranged Attack Power. Each stat simmed with extra points at ${w.iterations.toLocaleString()} iterations, same random seed; values near 0 are within noise. `
    + (oom > 5 ? `<span class="warn">⚠️ You're out of mana about ${Math.round(oom)} s per fight, which is why Intellect, Spirit and MP5 weigh so much. A mana potion or buffs in your wowsims link change this.</span>` : "");
}

function renderSets() {
  const box = $("sets");
  const rows = state.setRows || [];
  box.hidden = !rows.length;
  if (!rows.length) return;
  document.querySelector("#sets-table tbody").innerHTML = rows.map((s) => `<tr>
    <td class="item"><strong>${esc(s.set)}</strong><span class="sub">${esc(s.names.join(" + "))}${s.have ? ` · plus ${s.have} already worn` : ""}</span></td>
    <td data-label="Pieces" class="num">${s.k + s.have}</td>
    <td data-label="+DPS together" class="num pos">+${s.together.toFixed(1)}</td>
    <td data-label="Sum of singles" class="num">+${s.singles.toFixed(1)}</td>
    <td data-label="Bonus" class="num ${s.bonus > 0.5 ? "pos" : ""}">${s.bonus >= 0 ? "+" : ""}${s.bonus.toFixed(1)}</td>
    <td data-label="Total cost" class="num">${Math.round(s.effGold).toLocaleString()}g<span class="sub">${s.gold ? fmtGold(s.gold) + " + " : ""}${fmtHours(s.hours)}</span></td>
    <td data-label="DPS/100g" class="num">${s.value == null ? "—" : s.value.toFixed(s.value < 10 ? 2 : 1)}</td></tr>`).join("");
}

// ----------------------------------------------------------------------------- Wowhead tooltips
const tooltipCache = new Map();
const ALLOWED_TAGS = new Set(["TABLE", "TBODY", "TR", "TD", "TH", "SPAN", "B", "BR", "DIV", "A", "SMALL", "I", "EM", "STRONG"]);

/** Wowhead's tooltip HTML reduced to safe markup: allowed tags, class attributes, Wowhead links only. */
function sanitizeTooltip(html) {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
  const clean = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.COMMENT_NODE) { child.remove(); continue; }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (!ALLOWED_TAGS.has(child.tagName)) {
        if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "IMG", "SVG"].includes(child.tagName)) { child.remove(); continue; }
        child.replaceWith(...child.childNodes);
        continue;
      }
      const cls = child.getAttribute("class");
      const href = child.tagName === "A" ? child.getAttribute("href") : null;
      for (const attr of [...child.attributes]) child.removeAttribute(attr.name);
      if (cls) child.setAttribute("class", cls);
      if (href && /^\/[^/]/.test(href)) {
        child.setAttribute("href", `https://www.wowhead.com${href}`);
        child.setAttribute("target", "_blank");
        child.setAttribute("rel", "noopener");
      }
      clean(child);
    }
  };
  clean(doc.body.firstChild);
  return doc.body.firstChild.innerHTML;
}

function fetchTooltip(type, id, suffix) {
  type = type === "spell" ? "spell" : "item";
  const key = `${type}:${id}:${suffix || ""}`;
  if (!tooltipCache.has(key)) {
    const url = `https://nether.wowhead.com/forever/tooltip/${type}/${id}${suffix ? `?rand=${suffix}` : ""}`;
    tooltipCache.set(key, fetch(url).then((r) => {
      if (!r.ok) throw new Error(`Wowhead returned ${r.status}`);
      return r.json();
    }).then((j) => sanitizeTooltip(j.tooltip || "")).catch((e) => { tooltipCache.delete(key); throw e; }));
  }
  return tooltipCache.get(key);
}

async function toggleTooltip(btn) {
  const cell = btn.closest(".item-cell > div") || btn.parentElement;
  const open = cell.querySelector(":scope > .wh-tip");
  if (open) { open.remove(); btn.setAttribute("aria-expanded", "false"); return; }
  const tip = document.createElement("div");
  tip.className = "wh-tip";
  tip.setAttribute("role", "region");
  tip.setAttribute("aria-label", `${btn.textContent} tooltip from Wowhead`);
  tip.innerHTML = `<span class="loading">Loading from Wowhead…</span>`;
  cell.appendChild(tip);
  btn.setAttribute("aria-expanded", "true");
  try {
    tip.innerHTML = await fetchTooltip(btn.dataset.type, btn.dataset.id, btn.dataset.suffix);
  } catch (e) {
    tip.innerHTML = `<span class="err">Couldn't load the Wowhead tooltip (${esc(e.message)}).</span>`;
  }
}

// ----------------------------------------------------------------------------- Claude
async function ask() {
  const key = $("api-key").value.trim();
  const out = $("llm-out");
  if (!key) { out.innerHTML = `<p class="error">Enter your Anthropic API key.</p>`; return; }
  store.set("api-key", $("remember-key").checked ? key : null);
  const mode = document.querySelector('input[name="llm-mode"]:checked').value;
  const rows = state.rows.filter((r) => isUpgrade(r));
  if (!rows.length) { out.innerHTML = `<p class="muted">No upgrades to rank.</p>`; return; }
  $("ask").disabled = true;
  out.innerHTML = `<p class="muted">Claude is ${mode === "plan" ? "planning a route through" : "ranking"} ${rows.length} upgrades…</p>`;
  try {
    const { recommend } = await import("./llm.js");
    const ch = state.character;
    const res = await recommend({
      mode, apiKey: key, rows, sets: state.setRows, settings: settings(), market: $("price-note").textContent,
      character: {
        race: ch.race, professions: state.ctx.professions,
        currentDps: +state.baseline.dps.toFixed(1),
        equipped: (ch.equipped || []).map((e) => `${SLOT_NAMES[e.slot]}: ${e.item.name} (ilvl ${e.item.ilvl})`),
      },
    });
    if (mode === "rank") {
      state.ranking = new Map(res.ranking.map((r) => [String(r.key), r]));
      buildRows();
      state.sort = { key: "rank", dir: 1 };
      renderTable();
      out.innerHTML = `<div class="summary">${esc(res.summary)}</div>
        <p class="muted small">Ranked in the table's "Pri." column · ${esc(res.model)} · ${res.usage?.input_tokens ?? "?"} in / ${res.usage?.output_tokens ?? "?"} out tokens</p>`;
    } else {
      const names = new Map(state.rows.map((r) => [r.key, r.name]));
      out.innerHTML = `<div class="summary">${esc(res.summary)}</div>
        <ol class="plan">${res.steps.map((s) => `<li><strong>${esc(s.activity)}</strong> — ${esc(s.location)}${s.estHours ? ` <span class="muted">(~${esc(s.estHours)} h)</span>` : ""}
          <br>${esc(s.why)}${s.items?.length ? `<br><span class="muted small">For: ${esc(s.items.map((k) => names.get(k) || k).join(", "))}</span>` : ""}</li>`).join("")}</ol>
        ${res.notes?.length ? `<h3>Notes</h3><ul>${res.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
        <p class="muted small">${esc(res.model)} · ${res.usage?.input_tokens ?? "?"} in / ${res.usage?.output_tokens ?? "?"} out tokens</p>`;
    }
  } catch (e) {
    console.error(e);
    out.innerHTML = `<p class="error">${esc(e.message || e)}</p>`;
  } finally {
    $("ask").disabled = false;
  }
}

// ----------------------------------------------------------------------------- init
function setCollapsed(card, collapsed) {
  card.classList.toggle("collapsed", collapsed);
  card.querySelector(".card-head button").setAttribute("aria-expanded", String(!collapsed));
}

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
  for (const id of PERSIST_CHECKS) {
    const v = store.get(id);
    if (v != null) $(id).checked = v === "1";
    $(id).addEventListener("change", () => store.set(id, $(id).checked ? "1" : "0"));
  }
  if (!MARKETS[$("market").value]) $("market").value = DEFAULT_MARKET;
  const savedKey = store.get("api-key");
  if (savedKey) { $("api-key").value = savedKey; $("remember-key").checked = true; }
  $("remember-key").addEventListener("change", () => { if (!$("remember-key").checked) store.set("api-key", null); });
  $("market").addEventListener("change", refreshHouses);
  $("house").addEventListener("change", () => store.set(`house:${$("market").value}`, $("house").value));
  $("example-items").addEventListener("click", () => { $("items").value = EXAMPLE_ITEMS; store.set("items", EXAMPLE_ITEMS); });
  $("example-extras").addEventListener("click", () => {
    $("consumes").value = EXAMPLE_CONSUMES; store.set("consumes", EXAMPLE_CONSUMES);
    $("enchants").value = EXAMPLE_ENCHANTS; store.set("enchants", EXAMPLE_ENCHANTS);
  });
  $("show-all").addEventListener("change", renderTable);
  // Category buttons: with all on, tapping one shows only that category; after that each tap adds or removes one;
  // turning the last one off turns them all back on.
  const typeBtns = [...document.querySelectorAll("#type-toggles button")];
  for (const b of typeBtns) {
    b.addEventListener("click", () => {
      const on = typeBtns.filter((x) => x.getAttribute("aria-pressed") === "true");
      if (on.length === typeBtns.length) typeBtns.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      else b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true"));
      if (!typeBtns.some((x) => x.getAttribute("aria-pressed") === "true")) typeBtns.forEach((x) => x.setAttribute("aria-pressed", "true"));
      if (state.rows.length) renderTable();
    });
  }
  $("slot-filter").addEventListener("change", renderTable);
  document.querySelector("#results tbody").addEventListener("click", (e) => {
    const btn = e.target.closest(".item-name");
    if (btn) toggleTooltip(btn);
  });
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
  for (const card of document.querySelectorAll(".card")) {
    card.querySelector(".card-head button").addEventListener("click", () => setCollapsed(card, !card.classList.contains("collapsed")));
  }
  for (const el of document.querySelectorAll(".assumptions input, .assumptions select, #gph")) {
    el.addEventListener("change", () => { if (state.rows.length) buildRows(); });
  }
  $("run").addEventListener("click", run);
  $("ask").addEventListener("click", ask);
  refreshHouses();
  staticData();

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
