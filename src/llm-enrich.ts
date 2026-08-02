import { readFile, writeFile } from "fs/promises";

const env = await readFile(".env", "utf-8");
const OPENROUTER_API_KEY = env.match(/OPENROUTER_API_KEY=(.+)/)?.[1];
const MODEL = "openai/gpt-4o-mini";

const tools = JSON.parse(await readFile("googlesuper_tools.json", "utf-8"));
const graph = JSON.parse(await readFile("graph.json", "utf-8"));
const toolMap = new Map(tools.map((t: any) => [t.slug, t]));

// candidate producers per (tool,param) from existing edges
const candidateMap = new Map<string, string[]>();
for (const e of graph.edges) {
  if (!e.source.startsWith("GOOGLESUPER")) continue;
  const key = `${e.target}|${e.param}`;
  const list = candidateMap.get(key) ?? [];
  list.push(e.source);
  candidateMap.set(key, list);
}

const slugSet = new Set(graph.nodes.map((n: any) => n.id));
const ID_PARAM_RE = /(?:^|[^a-z])(id|key|name|number|username)(?:$|[^a-z])/i;

function buildPayload(t: any): any {
  const params = (t.inputParameters ?? {}).properties ?? {};
  const required = (t.inputParameters ?? {}).required ?? [];
  const idParams = required.filter((p: string) => ID_PARAM_RE.test(p) && !/^(message_body|description|content|body)$/i.test(p));
  const info = [];
  for (const p of idParams) {
    const candidates = (candidateMap.get(`${t.slug}|${p}`) ?? []).map((s) => `${s}:${toolMap.get(s)?.name ?? ""}`).slice(0, 6);
    info.push({ param: p, description: (params[p]?.description ?? "").slice(0, 300), candidates });
  }
  if (info.length === 0) return null;
  return { slug: t.slug, name: t.name, description: (t.description ?? "").slice(0, 500), idParams: info };
}

const SYSTEM = `You are analyzing Composio tool schemas to build a dependency graph. For each tool, for each listed input parameter, decide:
- "user": the value comes from the user/context, not from another action.
- "action": the value should be produced by calling another action first.
For "action" params, select which of the listed candidate actions can produce that value (they are the only allowed producer slugs, all valid). Give the output field name if you can infer it. Prefer the most canonical producers (e.g. list/get/find tools). Only pick candidates that genuinely produce the artifact this param needs. If a param is clearly user/context input, mark "user".
Return JSON: an object keyed by tool slug -> { params: [ {param, source: "user"|"action", producers: [{slug, field}], note} ] }.
Include every tool slug you receive. Only use producer slugs from the provided candidates.`;

async function callLLM(batch: any[]): Promise<any> {
  const userMsg = JSON.stringify(batch, null, 1);
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: userMsg },
      ],
      temperature: 0,
      response_format: { type: "json_object" },
    }),
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`LLM ${r.status}: ${txt.slice(0, 300)}`);
  }
  const j = await r.json();
  return JSON.parse(j.choices[0].message.content);
}

const payloads = tools.map(buildPayload).filter(Boolean);
console.log("tools with id params to verify:", payloads.length);

const BATCH = 12;
const results: Record<string, any> = {};
for (let i = 0; i < payloads.length; i += BATCH) {
  const batch = payloads.slice(i, i + BATCH);
  let out: any = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      out = await callLLM(batch);
      break;
    } catch (e) {
      console.log("retry", i, String(e).slice(0, 120));
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  for (const key of Object.keys(out)) results[key] = out[key];
  console.log(`processed ${Math.min(i + BATCH, payloads.length)}/${payloads.length}`);
  await new Promise((r) => setTimeout(r, 300));
}

await writeFile("llm_verification.json", JSON.stringify(results, null, 2), "utf-8");
console.log("done, verified tools:", Object.keys(results).length);
