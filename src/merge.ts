import { readFile, writeFile } from "fs/promises";

const graph = JSON.parse(await readFile("graph.json", "utf-8"));
const llm = JSON.parse(await readFile("llm_verification.json", "utf-8"));
const validIds = new Set(graph.nodes.map((n: any) => n.id));

const edges = new Map<string, any>();

function put(e: any) {
  const key = `${e.source}|${e.target}|${e.param}`;
  const existing = edges.get(key);
  if (!existing || existing.confidence < e.confidence) edges.set(key, e);
}

for (const e of graph.edges) {
  if (e.method === "description-param") { e.confidence = 1.0; put(e); continue; }
  if (e.method === "description-tool") { e.confidence = 0.8; put(e); continue; }
}

const FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const llmChecked = new Set<string>(); // tool|param pairs handled by LLM

for (const [toolSlug, res] of Object.entries<any>(llm)) {
  if (!res?.params) continue;
  for (const p of res.params) {
    llmChecked.add(`${toolSlug}|${p.param}`);
    if (p.source === "action") {
      for (const prod of p.producers ?? []) {
        const producer = String(prod.slug).split(":")[0].trim();
        if (!validIds.has(producer)) continue;
        put({ source: producer, target: toolSlug, param: p.param, evidence: p.note ?? "", method: "llm", confidence: 0.9 });
      }
    }
  }
}

// schema-field edges only where LLM didn't check the param
for (const e of graph.edges) {
  if (e.method !== "schema-field") continue;
  if (llmChecked.has(`${e.target}|${e.param}`)) continue;
  e.confidence = 0.6;
  put(e);
}

const finalEdges = [...edges.values()];

// per-tool summary
const toolSummary: Record<string, any> = {};
for (const n of graph.nodes) {
  const incoming = finalEdges.filter((e) => e.target === n.id);
  const params = new Map<string, { source: string; producers: string[] }>();
  for (const e of incoming) {
    if (!e.param) continue;
    const cur = params.get(e.param) ?? { source: "action", producers: [] };
    if (!cur.producers.includes(e.source)) cur.producers.push(e.source);
    params.set(e.param, cur);
  }
  toolSummary[n.id] = {
    actionInputs: [...params.keys()],
    producersByParam: Object.fromEntries(params),
  };
}

const finalGraph = {
  generatedAt: new Date().toISOString(),
  toolkits: { googlesuper: 467, github: 893 },
  nodes: graph.nodes,
  edges: finalEdges,
  toolSummary,
};

await writeFile("graph.json", JSON.stringify(finalGraph, null, 2), "utf-8");
console.log("final nodes:", finalGraph.nodes.length);
console.log("final edges:", finalEdges.length);
console.log("edges by method:", Object.entries(finalEdges.reduce((a: any, e: any) => ((a[e.method] = (a[e.method] ?? 0) + 1), a), {})).map(([k, v]) => `${k}=${v}`).join(", "));
