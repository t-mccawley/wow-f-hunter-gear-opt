// Claude suggestions: a per-item priority ranking, or an overall plan grouped by activity/location.
// Runs in the browser with the user's own Anthropic API key, sent only from this browser to the Anthropic API.
import Anthropic from "./vendor/anthropic.js";

export const MODEL = "claude-opus-5-5";

const RANK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "ranking"],
  properties: {
    summary: { type: "string", description: "2-4 sentences: the headline priorities and why." },
    ranking: {
      type: "array",
      description: "Every upgrade row, highest priority first.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "rank", "reason"],
        properties: {
          key: { type: "string", description: "The row's key exactly as given." },
          rank: { type: "integer" },
          reason: { type: "string", description: "One short sentence." },
        },
      },
    },
  },
};

const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "steps", "notes"],
  properties: {
    summary: { type: "string", description: "2-4 sentences: the overall strategy." },
    steps: {
      type: "array",
      description: "Ordered plan, first thing to do first.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["activity", "location", "why", "items", "estHours"],
        properties: {
          activity: { type: "string", description: "e.g. 'Farm Scholomance', 'Buy on the AH', 'Tier 0.5 Part 2', 'Battlegrounds for honor + rep'" },
          location: { type: "string" },
          why: { type: "string", description: "One or two sentences: which upgrades it yields and why now." },
          items: { type: "array", items: { type: "string" }, description: "Row keys this step works toward." },
          estHours: { type: "number", description: "Rough hours for this step." },
        },
      },
    },
    notes: { type: "array", items: { type: "string" }, description: "Caveats, e.g. which estimates are assumed rather than from Wowhead." },
  },
};

const SYSTEM = `You are an expert World of Warcraft Classic-era (WoW: Forever) Hunter gearing advisor.
You receive a Hunter's current gear and a table of candidate upgrades. Each row has a simulated DPS gain from the
wowsims simulator (relative to current gear) and the cheapest way to get it with an estimated gold cost and time:
- dungeon drops: win chance per run = drop chance / (1 + other players rolling); runs = the number needed for the
  target probability (settings.confidencePct, default 90%) of having the item; drop chances are from Wowhead or "assumed"
- Tier 0.5 (Dungeon Set 2) pieces: the Tier 0 piece plus the remaining parts of the quest chain (parts are shared by
  the pieces they award, so chasing pieces from the same part together is cheaper than the per-row totals suggest)
- Tarnished Undermine Reals items: Reals are a shared currency from dungeon bosses (once per boss per day)
- crafted items: materials + crafter tip; AH items: current price
- type "consumable" rows (elixirs, potions, food, arrows): the DPS a consumable adds (or, if already used, what dropping
  it loses; arrows are compared with Jagged Arrow); goldCost is for one fight (potions and runes: one per 2 min; arrows: 30 min of boss + trash), a recurring cost rather than a one-time purchase
- type "enchant" rows: enchanting the item worn in that slot; cost = materials + crafter tip (or the scope/kit item). An
  enchant on a slot you are about to replace is wasted unless it is re-applied to the new item
"Item sets" rows sim several pieces of one set together; a large "bonus" means the set bonus is worth chasing as a
package even if single pieces look weak. Items in the same slot compete: once the best one in a slot is obtained,
lesser items for that slot stop mattering (rings and trinkets have two slots). Prefer cheap, quick wins first;
big upgrades can justify high cost. Time and gold are estimates from the stated settings; say so when an assumed
number drives a decision. Only consider rows with positive DPS. Be concise and specific.`;

function payloadFor({ character, rows, sets, settings, market }) {
  return {
    character, market, settings,
    upgrades: rows.map((r) => ({
      key: r.key, type: r.type, item: r.name, slot: r.slot, note: r.sub?.filter(Boolean).join("; ") || undefined, set: r.info.setName || undefined, replaces: r.replaces,
      dpsGain: +r.delta.toFixed(1), dpsGainPct: +r.pct.toFixed(2), howToGet: r.howToGet, where: r.where,
      details: r.acq?.best?.detail, otherSources: r.allSources.slice(1),
      goldCost: r.goldText, hours: r.hours == null ? null : +r.hours.toFixed(1),
      totalCostGold: r.effGold == null ? null : Math.round(r.effGold), warnings: r.warnings?.length ? r.warnings : undefined,
    })),
    itemSets: (sets || []).map((s) => ({
      set: s.set, pieces: s.names, alreadyWorn: s.have, dpsTogether: +s.together.toFixed(1),
      sumOfSingles: +s.singles.toFixed(1), setBonusValue: +s.bonus.toFixed(1), totalCostGold: Math.round(s.effGold),
    })),
  };
}

export async function recommend({ mode, apiKey, ...data }) {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const plan = mode === "plan";
  const ask = plan
    ? "Make an overall, globally efficient plan: group upgrades by where they come from and order the activities so the most DPS comes soonest for the least gold and time. Favor dungeons with a high density of upgrades (and Reals), combine Tier 0.5 steps with the dungeons they need, and include battlegrounds or reputation grinds only if they are the best use of time."
    : "Rank every upgrade row by priority (1 = do first).";
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      output_config: { effort: plan ? "high" : "medium", format: { type: "json_schema", schema: plan ? PLAN_SCHEMA : RANK_SCHEMA } },
      messages: [{ role: "user", content: `${ask}\n\nMy data as JSON:\n${JSON.stringify(payloadFor(data), null, 1)}` }],
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) throw new Error("The API key was rejected. Check it and try again.");
    if (error instanceof Anthropic.PermissionDeniedError) throw new Error("This API key isn't allowed to use that model.");
    if (error instanceof Anthropic.RateLimitError) throw new Error("Rate limited by the Anthropic API — wait a minute and retry.");
    if (error instanceof Anthropic.APIConnectionError) throw new Error("Couldn't reach the Anthropic API (network or browser blocked it).");
    if (error instanceof Anthropic.APIError) throw new Error(`Anthropic API error ${error.status}: ${error.message}`);
    throw error;
  }
  if (response.stop_reason === "refusal") {
    throw new Error(`Claude declined this request${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : "."}`);
  }
  if (response.stop_reason === "max_tokens") throw new Error("The answer was cut off (too many rows). Try fewer items.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { ...JSON.parse(text), model: response.model, usage: response.usage };
}
