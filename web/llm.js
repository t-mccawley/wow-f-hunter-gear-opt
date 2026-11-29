// Claude recommendation: which upgrades to chase first (max DPS for least gold/time).
// Runs in the browser with the user's own Anthropic API key, which never leaves their browser except to call
// the Anthropic API directly.
import Anthropic from "./vendor/anthropic.js";

export const MODEL = "claude-opus-5-5";

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "ranking", "plan"],
  properties: {
    summary: { type: "string", description: "2-4 sentence overview of the recommendation." },
    ranking: {
      type: "array",
      description: "Every upgrade row, best priority first.",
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
    plan: {
      type: "array",
      description: "Ordered, concrete steps (e.g. which dungeon runs or purchases to do together).",
      items: { type: "string" },
    },
  },
};

const SYSTEM = `You are an expert World of Warcraft Classic-era (WoW Forever) Hunter gearing advisor.
You receive a Hunter's current gear and a table of candidate upgrades. Each row has a simulated DPS gain
(from the wowsims simulator, relative to the current gear), how to obtain the item, an estimated gold cost
(auction house price, or crafting materials plus a crafter tip, or vendor price) and an estimated time cost.
Rank the upgrades to maximize DPS gained per gold and per hour spent. Consider: items in the same slot compete
(only the best one in a slot matters once obtained, and two-slot items like rings and trinkets fill two slots);
drops from the same dungeon or raid can be farmed together; cheap quick wins should come first; huge upgrades
can justify high cost. The time and gold figures are estimates from the stated assumptions - say so when an
estimate drives a decision. Only rank rows that are upgrades (positive DPS). Be concise and specific.`;

export async function recommend({ apiKey, character, rows, assumptions, market }) {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const payload = {
    character,
    market,
    assumptions,
    upgrades: rows.map((r) => ({
      key: r.key, item: r.name, slot: r.slot, replaces: r.replaces, dpsGain: +r.delta.toFixed(1),
      dpsGainPct: +r.pct.toFixed(2), howToGet: r.howToGet, allSources: r.allSources,
      goldCost: r.goldText, hours: r.hours == null ? null : +r.hours.toFixed(1),
      effectiveCostGold: r.effGold == null ? null : Math.round(r.effGold),
    })),
  };
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: `Here is my data as JSON:\n${JSON.stringify(payload, null, 1)}` }],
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
