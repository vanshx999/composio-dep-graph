import { readFile, writeFile } from "fs/promises";

type Tool = any;

const APP_PREFIXES = [
  "GOOGLE_ANALYTICS_", "GOOGLE_ADS_", "GOOGLESEARCHCONSOLE_", "GOOGLEWORKSPACE_",
  "GOOGLECALENDAR_", "GOOGLEDRIVE_", "GOOGLESHEETS_", "GOOGLETASKS_",
  "GOOGLECONTACTS_", "GOOGLEPHOTOS_", "GOOGLEANALYTICS_", "GOOGLEADS_",
  "GOOGLEPLACES_", "GOOGLEFORMS_", "GOOGLEDOCS_", "GOOGLESLIDES_",
  "GOOGLEGEMINI_", "GOOGLESUPER_", "GOOGLEFORM_", "GOOGLEKEEP_",
  "GOOGLEMEET_", "GOOGLETRANSLATE_", "GMAIL_", "GITHUB_", "GOOGLE_",
];

function normalizeSlug(slug: string): string {
  for (const p of APP_PREFIXES) {
    if (slug.startsWith(p)) return slug.slice(p.length);
  }
  return slug;
}

const tools: Tool[] = [];
const slugMap = new Map<string, Tool>();
const normalizedMap = new Map<string, string[]>();

for (const file of ["googlesuper_tools.json", "github_tools.json"]) {
  const arr = JSON.parse(await readFile(file, "utf-8"));
  for (const t of arr) {
    t.__toolkit = file.startsWith("github") ? "github" : "googlesuper";
    tools.push(t);
    slugMap.set(t.slug, t);
    const norm = normalizeSlug(t.slug);
    const list = normalizedMap.get(norm) ?? [];
    list.push(t.slug);
    normalizedMap.set(norm, list);
  }
}

console.log("tools:", tools.length);

// ---- Resolve output schema (data -> $defs) to flat fields with their object context ----
type OutField = { path: string; name: string; parentName: string; context: string[]; description: string; required: boolean };

function resolveOutputFields(t: Tool): OutField[] {
  const out = t.outputParameters ?? {};
  const fields: OutField[] = [];
  const defs = out.$defs ?? {};
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (obj: any, prefix: string, parentName: string) => {
    if (!obj || typeof obj !== "object") return;
    if (obj.$ref) {
      const name = obj.$ref.replace("#/$defs/", "");
      if (!defs[name] || visited.has(name)) return;
      visited.add(name);
      visit(defs[name], prefix, parentName);
      return;
    }
    if (obj.anyOf) {
      for (const o of obj.anyOf) visit(o, prefix, parentName);
      return;
    }
    const props = obj.properties ?? {};
    for (const [k, v] of Object.entries<any>(props)) {
      const path = prefix ? `${prefix}.${k}` : k;
      fields.push({ path, name: k, parentName, context: [...stack], description: v.description ?? "", required: (obj.required ?? []).includes(k) });
      if (v.type === "object" || v.$ref || (v.type === "array" && (v.items?.type === "object" || v.items?.$ref))) {
        stack.push(k);
        if (v.type === "array") visit(v.items, path, k);
        else visit(v, path, k);
        stack.pop();
      }
    }
  };

  visit(out, "", "");
  return fields;
}

// ---- Field-level matching between a provider tool's output fields and a consumer tool's input params ----
const NORM_RE = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

const resourceKeywords: Record<string, string[]> = {
  thread: ["thread", "threadid", "threads"],
  message: ["message", "messageid", "messages", "email", "mail"],
  calendar: ["calendar", "calendarid"],
  spreadsheet: ["spreadsheet", "spreadsheetid", "sheet", "document"],
  file: ["file", "fileid", "folder", "folderid"],
  folder: ["folder", "folderid"],
  label: ["label", "labelid"],
  draft: ["draft", "draftid"],
  task: ["task", "taskid"],
  contact: ["contact", "contactid", "person"],
  event: ["event", "eventid"],
  comment: ["comment", "commentid"],
  review: ["review", "reviewid"],
  pullrequest: ["pullrequest", "pullrequestid", "pr", "prid"],
  issue: ["issue", "issueid"],
  repository: ["repository", "repositoryid", "repo", "reponame"],
  branch: ["branch", "branchname"],
  gist: ["gist", "gistid"],
  user: ["user", "userid", "username", "owner", "login"],
  team: ["team", "teamid"],
  project: ["project", "projectid"],
  campaign: ["campaign", "campaignid"],
  product: ["product", "productid"],
  adgroup: ["adgroup", "adgroupid"],
};

const RESOURCE_KEYWORDS = new Set(Object.values(resourceKeywords).flat());

const ID_PARAM_RE = /(?:^|[^a-z])(id|key|name|title|number|username|login|owner)(?:$|[^a-z])/i;

// Is a param name an identifier of a known resource?
const CONTEXT_PARAMS = new Set(["owner", "username", "login", "repository", "repo_name", "repository_id", "user_id", "userid"]);
function paramResource(paramName: string): string | null {
  const n = NORM_RE(paramName);
  if (CONTEXT_PARAMS.has(n)) return null;
  if (!ID_PARAM_RE.test(paramName)) return null;
  for (const [key, kws] of Object.entries(resourceKeywords)) {
    for (const kw of kws) {
      if (n === kw) return key;
    }
  }
  return null;
}

// Given a resolved output field, does it provide `resource` id values? e.g. thread_id <- data.threads[].id
function fieldProvidesResource(f: OutField, resource: string): boolean {
  const kws = resourceKeywords[resource] ?? [];
  const name = NORM_RE(f.name);
  const ctx = f.context.map(NORM_RE);
  const parents = [NORM_RE(f.parentName), ...ctx].filter(Boolean);
  const resSing = (s: string) => s.replace(/s$/, "");
  // direct name match: threadId / thread_id
  if (kws.some((k) => name === k)) return true;
  if (name !== "id" && !name.endsWith("id")) return false;
  // name is some *id* — require parent/context to be the resource
  if (name === "id") {
    return parents.some((p) => kws.some((k) => resSing(p) === resSing(k)));
  }
  // e.g. messageId inside a Message object, or fileId directly
  if (kws.some((k) => name === resSing(k) + "id")) return true;
  return parents.some((p) => kws.some((k) => p.includes(resSing(k)) && name.endsWith("id")));
}

// ---- Edge collection ----
const edges: any[] = [];
const edgeKeys = new Set<string>();
const userInputs: any[] = [];

function addEdge(source: string, target: string, param: string, evidence: string, method: string, confidence: number) {
  if (source === target) return;
  if (!slugMap.has(source) || !slugMap.has(target)) return;
  const key = `${source}|${target}|${param}`;
  if (edgeKeys.has(key)) return;
  edgeKeys.add(key);
  edges.push({ source, target, param, evidence, method, confidence });
}

// 1) Description-mention edges
for (const t of tools) {
  const props = (t.inputParameters ?? {}).properties ?? {};
  for (const [paramName, p] of Object.entries<any>(props)) {
    const blob = `${p.description ?? ""} ${p.title ?? ""} ${p.examples ? JSON.stringify(p.examples) : ""}`;
    for (const m of blob.matchAll(/\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+\b/g)) {
      const norm = normalizeSlug(m[0]);
      const candidates = normalizedMap.get(norm);
      if (candidates) {
        for (const src of candidates) {
          addEdge(src, t.slug, paramName, m[0], "description-param", 1.0);
        }
      }
    }
  }
  const tBlob = `${t.description ?? ""} ${t.name ?? ""}`;
  for (const m of tBlob.matchAll(/\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+\b/g)) {
    const norm = normalizeSlug(m[0]);
    const candidates = normalizedMap.get(norm);
    if (candidates) {
      for (const src of candidates) {
        addEdge(src, t.slug, "", m[0], "description-tool", 0.9);
      }
    }
  }
}

// 2) Schema field-match edges for identifier-ish params
const outputFieldsCache = new Map<string, OutField[]>();
function outputFields(t: Tool): OutField[] {
  if (!outputFieldsCache.has(t.slug)) outputFieldsCache.set(t.slug, resolveOutputFields(t));
  return outputFieldsCache.get(t.slug)!;
}

const PROVIDER_ACTION_RE = /(list|get|find|search|fetch|retrieve|read|show|view|query)/i;

for (const t of tools) {
  const params = (t.inputParameters ?? {}).properties ?? {};
  const required = (t.inputParameters ?? {}).required ?? [];
  for (const [paramName, p] of Object.entries<any>(params)) {
    if (!required.includes(paramName)) continue;
    const resource = paramResource(paramName);
    if (!resource) continue;
    // params already covered by an explicit description edge don't need schema edges
    if (edges.some((e) => e.target === t.slug && e.param === paramName)) continue;
    const kws = resourceKeywords[resource];
    const candidates: { provider: Tool; score: number }[] = [];
    for (const provider of tools) {
      if (provider.slug === t.slug) continue;
      if (provider.__toolkit !== t.__toolkit) continue;
      if (!PROVIDER_ACTION_RE.test(provider.name) && !PROVIDER_ACTION_RE.test(provider.slug)) continue;
      const pname = provider.name.toLowerCase();
      const psn = normalizeSlug(provider.slug).toLowerCase();
      const nameHintsResource = kws.some((k) => pname.includes(k.replace(/s$/, "")) || psn.includes(k.replace(/s$/, "")));
      if (!nameHintsResource) continue;
      if (!outputFields(provider).some((f) => fieldProvidesResource(f, resource))) continue;
      // score: prefer names that match the resource exactly
      let score = 0;
      if (psn.includes(kws[0]) || pname.includes(kws[0])) score += 3;
      if (/(list|search|find)/.test(psn)) score += 2;
      if (/(get|fetch|retrieve|read)/.test(psn)) score += 1;
      candidates.push({ provider, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates.slice(0, 6)) {
      const key = `${c.provider.slug}|${t.slug}|${paramName}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ source: c.provider.slug, target: t.slug, param: paramName, evidence: `${paramName} <- ${c.provider.name} output`, method: "schema-field", confidence: 0.6 });
      }
    }
  }
}

// ---- user-provided inputs (params with no provider) ----
for (const t of tools) {
  const params = (t.inputParameters ?? {}).properties ?? {};
  const required = (t.inputParameters ?? {}).required ?? [];
  for (const p of required) {
    if (!edges.some((e) => e.target === t.slug && e.param === p)) {
      userInputs.push({ tool: t.slug, param: p, description: params[p]?.description ?? "" });
    }
  }
}

const graph = {
  generatedAt: new Date().toISOString(),
  toolkits: { googlesuper: 467, github: 893 },
  nodes: tools.map((t) => ({
    id: t.slug,
    name: t.name,
    toolkit: t.__toolkit,
    tags: t.tags ?? [],
  })),
  edges,
  userInputs,
};

await writeFile("graph.json", JSON.stringify(graph, null, 2), "utf-8");

console.log("nodes:", graph.nodes.length);
console.log("edges:", edges.length);
console.log("edges by method:", Object.entries(edges.reduce((a, e) => ((a[e.method] = (a[e.method] ?? 0) + 1), a), {} as any)).map(([k, v]) => `${k}=${v}`).join(", "));
console.log("user inputs:", userInputs.length);
