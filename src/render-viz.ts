import { readFile, writeFile } from "fs/promises";

const VIS_NETWORK = (await readFile("node_modules/vis-network/standalone/umd/vis-network.min.js", "utf-8")).replace(/<\/script>/gi, "<\\/script>");
const VIS_DATA = (await readFile("node_modules/vis-data/peer/umd/vis-data.min.js", "utf-8")).replace(/<\/script>/gi, "<\\/script>");

const graph = JSON.parse(await readFile("graph.json", "utf-8"));
const gs = JSON.parse(await readFile("googlesuper_tools.json", "utf-8"));
const gh = JSON.parse(await readFile("github_tools.json", "utf-8"));
const all = [...gs, ...gh];
const desc = new Map(all.map((t: any) => [t.slug, t.description ?? ""]));
const requiredParams = new Map<string, string[]>();
for (const t of all) requiredParams.set(t.slug, t.inputParameters?.required ?? []);

// ---- force-directed static layout (Fruchterman–Reingold) ----
type P = { x: number; y: number };
function layout(nodeIds: string[], edges: [string, string][], W: number, H: number): Record<string, P> {
  const n = nodeIds.length;
  const idx = new Map(nodeIds.map((id, i) => [id, i]));
  const pos: P[] = [];
  let seed = 42;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  for (let i = 0; i < n; i++) pos.push({ x: W / 2 + (rnd() - 0.5) * W * 0.8, y: H / 2 + (rnd() - 0.5) * H * 0.8 });
  const adj: [number, number][] = [];
  for (const [a, b] of edges) {
    const ia = idx.get(a), ib = idx.get(b);
    if (ia === undefined || ib === undefined) continue;
    adj.push([ia, ib]);
  }
  const k = Math.sqrt((W * H) / Math.max(n, 1));
  const disp: P[] = new Array(n);
  let t = Math.min(W, H) * 0.25;
  const iters = 120;
  for (let iter = 0; iter < iters; iter++) {
    for (let i = 0; i < n; i++) disp[i] = { x: 0, y: 0 };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x, dy = pos[i].y - pos[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = rnd() - 0.5; dy = rnd() - 0.5; d2 = dx * dx + dy * dy; }
        const d = Math.sqrt(d2);
        const f = (k * k) / d;
        const ux = dx / d, uy = dy / d;
        disp[i].x += ux * f; disp[i].y += uy * f;
        disp[j].x -= ux * f; disp[j].y -= uy * f;
      }
    }
    for (const [a, b] of adj) {
      const dx = pos[a].x - pos[b].x, dy = pos[a].y - pos[b].y;
      const d2 = dx * dx + dy * dy || 1e-6;
      const d = Math.sqrt(d2);
      const f = (d2) / k;
      const ux = dx / d, uy = dy / d;
      disp[a].x -= ux * f; disp[a].y -= uy * f;
      disp[b].x += ux * f; disp[b].y += uy * f;
    }
    for (let i = 0; i < n; i++) {
      const dl = Math.sqrt(disp[i].x * disp[i].x + disp[i].y * disp[i].y) || 1e-6;
      const move = Math.min(dl, t);
      pos[i].x += (disp[i].x / dl) * move;
      pos[i].y += (disp[i].y / dl) * move;
      pos[i].x = Math.max(0, Math.min(W, pos[i].x));
      pos[i].y = Math.max(0, Math.min(H, pos[i].y));
    }
    t *= 0.985;
  }
  const out: Record<string, P> = {};
  for (let i = 0; i < n; i++) out[nodeIds[i]] = pos[i];
  return out;
}

// ---- build node list with degree ----
const degree = new Map<string, { in: number; out: number }>();
for (const e of graph.edges) {
  let s = degree.get(e.source) ?? { in: 0, out: 0 };
  s.out++;
  degree.set(e.source, s);
  let t = degree.get(e.target) ?? { in: 0, out: 0 };
  t.in++;
  degree.set(e.target, t);
}
const nodes = graph.nodes.map((n: any) => ({
  id: n.id,
  name: n.name,
  toolkit: n.toolkit,
  tags: n.tags ?? [],
  description: desc.get(n.id) ?? "",
  degree: degree.get(n.id) ?? { in: 0, out: 0 },
  hasEdges: (degree.get(n.id)?.in ?? 0) > 0 || (degree.get(n.id)?.out ?? 0) > 0,
  requiredParams: requiredParams.get(n.id) ?? [],
}));

// ---- compute layout: involved nodes via force layout, isolated on a ring ----
const gsIds = nodes.filter((n: any) => n.toolkit === "googlesuper" && n.hasEdges).map((n: any) => n.id);
const ghIds = nodes.filter((n: any) => n.toolkit === "github" && n.hasEdges).map((n: any) => n.id);
const gsEdges = graph.edges.filter((e: any) => e.source.startsWith("GOOGLESUPER")).map((e: any) => [e.source, e.target] as [string, string]);
const ghEdges = graph.edges.filter((e: any) => e.source.startsWith("GITHUB")).map((e: any) => [e.source, e.target] as [string, string]);

const W = 1600, H = 900, GAP = 160;
const gsPos = layout(gsIds, gsEdges, W / 2 - GAP / 2, H);
const ghPos = layout(ghIds, ghEdges, W / 2 - GAP / 2, H);

const positions: Record<string, P> = {};
for (const [id, p] of Object.entries(gsPos)) positions[id] = { x: p.x - (W / 4 + GAP / 4), y: p.y - H / 2 };
for (const [id, p] of Object.entries(ghPos)) positions[id] = { x: p.x + (W / 4 + GAP / 4), y: p.y - H / 2 };

// ring for isolated nodes around their toolkit cluster
function ringPlacement(ids: string[], cx: number, cy: number, rx: number, ry: number) {
  const n = ids.length;
  ids.forEach((id, i) => {
    const a = (i / Math.max(n, 1)) * Math.PI * 2;
    positions[id] = { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry };
  });
}
ringPlacement(
  nodes.filter((n: any) => n.toolkit === "googlesuper" && !n.hasEdges).map((n: any) => n.id),
  -W / 4 - GAP / 4, 0, W * 0.42, H * 0.46
);
ringPlacement(
  nodes.filter((n: any) => n.toolkit === "github" && !n.hasEdges).map((n: any) => n.id),
  W / 4 + GAP / 4, 0, W * 0.42, H * 0.46
);

// ---- per-tool summary ----
const summaries = new Map<string, any>();
for (const n of nodes) {
  const actionParams = new Set<string>();
  for (const e of graph.edges) if (e.target === n.id && e.param) actionParams.add(e.param);
  const userInputs = (requiredParams.get(n.id) ?? []).filter((p) => !actionParams.has(p));
  summaries.set(n.id, { userInputs: [...userInputs], actionInputs: [...actionParams] });
}

const vizData = {
  generatedAt: graph.generatedAt,
  nodes: nodes.map((n: any) => ({ id: n.id, label: n.id.replace(/^(GOOGLESUPER|GITHUB)_/, ""), name: n.name, toolkit: n.toolkit, tags: n.tags, description: n.description, hasEdges: n.hasEdges, degree: n.degree, x: positions[n.id].x, y: positions[n.id].y })),
  edges: graph.edges.map((e: any) => ({ from: e.source, to: e.target, param: e.param, method: e.method, confidence: e.confidence })),
  summary: Object.fromEntries(summaries),
};

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Composio Tool Dependency Graph</title>
<script>${VIS_NETWORK}</script>
<script>${VIS_DATA}</script>
<style>
  :root{--bg:#0f1420;--panel:#171e2e;--panel2:#1d2639;--fg:#e6ebf5;--muted:#8b95a8;--line:#2a3350;}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--fg);display:flex;height:100vh;overflow:hidden}
  #sidebar{width:330px;min-width:330px;background:var(--panel);border-right:1px solid var(--line);display:flex;flex-direction:column;padding:14px 16px;overflow:hidden}
  #sidebar h1{font-size:15px;margin:0 0 2px}
  #sidebar .sub{font-size:11px;color:var(--muted);margin-bottom:12px}
  input[type=text]{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);color:var(--fg);font-size:13px;outline:none}
  .row{display:flex;gap:8px;margin:10px 0}
  .tab{flex:1;text-align:center;padding:6px 0;border-radius:8px;cursor:pointer;font-size:12px;border:1px solid var(--line);color:var(--muted);background:transparent;user-select:none}
  .tab.on{background:#3b82f6;color:#fff;border-color:#3b82f6}
  .legend{display:grid;grid-template-columns:auto 1fr;gap:4px 8px;font-size:11px;color:var(--muted);margin-bottom:10px}
  .sw{width:12px;height:12px;border-radius:3px;display:inline-block}
  .stats{font-size:11px;color:var(--muted);margin-bottom:8px}
  .toggle{font-size:12px;color:var(--muted);margin-bottom:10px;display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none}
  #detail{overflow-y:auto;flex:1;min-height:0;padding-right:4px}
  #detail h3{margin:0 0 6px;font-size:13px;color:#fff}
  #detail .desc{font-size:11px;color:var(--muted);margin-bottom:10px}
  .chip{display:inline-block;font-size:10px;padding:2px 7px;border-radius:20px;margin:2px;background:var(--panel2);border:1px solid var(--line)}
  .chip.b{background:#17324a;border-color:#24577e;color:#93c5fd}
  .chip.g{background:#123b2c;border-color:#1e6b4e;color:#6ee7a8}
  .sec{margin-top:12px}
  .sec .t{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:6px}
  .edge{font-size:11px;padding:5px 8px;background:var(--panel2);border-radius:6px;margin-bottom:4px;border:1px solid var(--line)}
  .edge b{color:#93c5fd}
  #netwrap{flex:1;position:relative;min-width:0}
  #hint{position:absolute;top:12px;left:12px;font-size:11px;color:var(--muted);background:rgba(15,20,32,.85);padding:6px 10px;border-radius:8px;border:1px solid var(--line);z-index:5;pointer-events:none}
  #net{width:100%;height:100%}
  ::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:#2a3350;border-radius:4px}::-webkit-scrollbar-track{background:transparent}
</style>
</head>
<body>
<div id="sidebar">
  <h1>Composio Tool Dependency Graph</h1>
  <div class="sub">Google Super + GitHub &middot; ${vizData.nodes.length} tools &middot; ${vizData.edges.length} edges</div>
  <input id="search" type="text" placeholder="Search tool (e.g. REPLY_TO_THREAD, issue, drive)…"/>
  <div class="row">
    <div class="tab on" data-toolkit="googlesuper">Google Super</div>
    <div class="tab" data-toolkit="github">GitHub</div>
    <div class="tab" data-toolkit="all">All</div>
  </div>
  <label class="toggle"><input id="showIsolated" type="checkbox" checked/> show tools with no dependencies</label>
  <div class="legend">
    <span class="sw" style="background:#22c55e"></span><span>documented dependency</span>
    <span class="sw" style="background:#3b82f6"></span><span>LLM-verified</span>
    <span class="sw" style="background:#64748b"></span><span>schema-inferred</span>
    <span class="sw" style="background:#a855f7"></span><span>Google Super node</span>
    <span class="sw" style="background:#14b8a6"></span><span>GitHub node</span>
  </div>
  <div class="stats" id="stats"></div>
  <div id="detail"><div class="desc">Click a tool to see its dependencies. Arrow: <b>source → target</b> means the source produces a value (e.g. <b>thread_id</b>) that the target needs. Drag to pan, scroll to zoom.</div></div>
</div>
<div id="netwrap">
  <div id="hint">drag to pan &middot; scroll to zoom &middot; click a node for details</div>
  <div id="net"></div>
</div>
<script>
const DATA = ${JSON.stringify(vizData)};
const nodeById = new Map(DATA.nodes.map(n=>[n.id,n]));
const methodColor = {"description-param":"#22c55e","description-tool":"#22c55e","llm":"#3b82f6","schema-field":"#64748b"};
const toolkitColor = {googlesuper:"#a855f7", github:"#14b8a6"};
const nodes = new vis.DataSet(DATA.nodes.map(n=>({id:n.id,label:n.label,x:n.x,y:n.y,title:n.id+"\\n"+n.name,color:{background:toolkitColor[n.toolkit],border:"#0b0f18",highlight:{background:toolkitColor[n.toolkit],border:"#fff"}},font:{color:"#e6ebf5",size:10},size:Math.min(16, 5+Math.sqrt((n.degree.in+n.degree.out))*1.6)})));
const edges = new vis.DataSet(DATA.edges.map((e,i)=>({id:i,from:e.from,to:e.to,color:{color:methodColor[e.method],highlight:methodColor[e.method],opacity:0.85},width:e.method.startsWith("description")?2.4:(e.method==="llm"?1.8:1),title:e.param?e.from+" → "+e.to+"\\nprovides: "+e.param+" ("+e.method+")":e.from+" → "+e.to+" ("+e.method+")"})));
const network = new vis.Network(document.getElementById("net"), {nodes,edges}, {
  nodes:{borderWidth:1, shape:"dot", font:{face:"-apple-system,Segoe UI"}},
  edges:{arrows:{to:{enabled:true,scaleFactor:0.45}}, smooth:{enabled:true,type:"dynamic"}},
  physics:false,
  interaction:{hover:true, tooltipDelay:80, navigationButtons:false, keyboard:true},
});
let toolkit = "googlesuper", showIsolated = true, selected = null;

function visible(id){ const n=nodeById.get(id); if(!n) return false; if(toolkit!=="all" && n.toolkit!==toolkit) return false; if(!showIsolated && !n.hasEdges) return false; return true; }

function apply(){
  const vis = new Set();
  for(const e of DATA.edges){ if(visible(e.from)&&visible(e.to)){ vis.add(e.from); vis.add(e.to); } }
  nodes.forEach(n=>{ nodes.update({id:n.id, hidden:!visible(n.id)}); });
  edges.forEach(e=>{ edges.update({id:e.id, hidden:!(vis.has(e.from)&&vis.has(e.to))}); });
  updateStats();
  network.fit({animation:false});
}
function updateStats(){
  let vn=0, ve=0;
  nodes.forEach(n=>{ if(!n.hidden) vn++; });
  edges.forEach(e=>{ if(!e.hidden) ve++; });
  document.getElementById("stats").textContent = "showing "+vn+" tools, "+ve+" edges";
}
function setDim(dimSet){
  nodes.forEach(n=>{ nodes.update({id:n.id, opacity:dimSet.has(n.id)?1:0.12, font:{color:dimSet.has(n.id)?"#e6ebf5":"#3a4152", size:dimSet.has(n.id)?11:7}}); });
  edges.forEach(e=>{ edges.update({id:e.id, opacity:dimSet.has(e.from)&&dimSet.has(e.to)?0.9:0.05}); });
}
function neighborhood(id){
  const set=new Set([id]);
  DATA.edges.forEach(e=>{ if(e.from===id) set.add(e.to); if(e.to===id) set.add(e.from); });
  return set;
}
network.on("click", p=>{
  if(p.nodes && p.nodes.length){ select(p.nodes[0]); network.focus(p.nodes[0],{scale:1.4,animation:{duration:300,easingFunction:"easeInOutQuad"}}); }
});
network.on("stabilizationIterationsDone", ()=>network.fit({animation:false}));
function select(id){
  selected=id; setDim(neighborhood(id));
  const n=nodeById.get(id); const s=DATA.summary[id]||{userInputs:[],actionInputs:[]};
  const inbound=DATA.edges.filter(e=>e.to===id&&e.param);
  const outbound=DATA.edges.filter(e=>e.from===id);
  let h="<h3>"+n.id+"</h3><div class='desc'>"+n.name+"</div>";
  h+="<div>"+["<span class='chip b'>"+n.toolkit+"</span>"].concat(n.tags.slice(0,5).map(t=>"<span class='chip'>"+t+"</span>")).join("")+"</div>";
  h+="<div class='sec'><div class='t'>Needs from other tools ("+inbound.length+")</div>";
  if(inbound.length===0) h+="<div class='edge' style='opacity:.6'>none — inputs come from the user</div>";
  for(const e of inbound) h+="<div class='edge'>"+e.from+" → <b>"+e.param+"</b> <span style='opacity:.5'>("+e.method+")</span></div>";
  if(s.userInputs.length) h+="<div class='sec'><div class='t'>User / context inputs ("+s.userInputs.length+")</div><div>"+s.userInputs.map(p=>"<span class='chip g'>"+p+"</span>").join("")+"</div></div>";
  if(outbound.length) h+="<div class='sec'><div class='t'>Produces for other tools ("+outbound.length+")</div>";
  for(const e of outbound.slice(0,15)) h+="<div class='edge'>"+(e.param?e.param+" → <b>"+e.to+"</b>":"provides → <b>"+e.to+"</b>")+"</div>";
  h+="</div>";
  document.getElementById("detail").innerHTML=h;
}
document.getElementById("search").addEventListener("input",e=>{
  const q=e.target.value.trim().toLowerCase();
  if(!q){ setDim(new Set()); document.getElementById("detail").innerHTML='<div class="desc">Click a tool to see its dependencies.</div>'; apply(); return; }
  const match=[...nodeById.values()].filter(n=>(n.id.toLowerCase().includes(q)||n.name.toLowerCase().includes(q))&&visible(n.id)).slice(0,40);
  const list=new Set(match.map(m=>m.id));
  nodes.forEach(n=>nodes.update({id:n.id, hidden:!list.has(n.id)}));
  edges.forEach(ed=>edges.update({id:ed.id, hidden:true}));
  updateStats();
  if(match.length===1){ select(match[0].id); network.focus(match[0].id,{scale:1.6,animation:{duration:300}}); }
});
document.querySelectorAll(".tab").forEach(t=>t.addEventListener("click",()=>{
  document.querySelectorAll(".tab").forEach(x=>x.classList.remove("on")); t.classList.add("on");
  toolkit=t.dataset.toolkit; selected=null;
  document.getElementById("detail").innerHTML='<div class="desc">Click a tool to see its dependencies.</div>';
  apply();
}));
document.getElementById("showIsolated").addEventListener("change",e=>{ showIsolated=e.target.checked; apply(); });
network.on("zoom",()=>{});
apply();
</script>
</body>
</html>`;

await writeFile("graph.html", html, "utf-8");
console.log("graph.html written:", (html.length / 1024).toFixed(0), "KB");
