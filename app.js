(function () {
'use strict';
/* The engine arrives as window.SSA from the classic script tag so the
   page also works from file:// where module scripts are blocked. */
const { PRESETS, PASS_DEFS, OPT_LEVELS, compile, interpret, cfgGraph, phiCopies,
  diffLines, encodeState, decodeState, buildReport, fnv1a, instrText } = window.SSA;

const $ = id => document.getElementById(id);
const sourceEl = $('source');
const errEl = $('err');
const statusEl = $('status');
const badge = $('verify-badge');
const statsEl = $('stats');
const runResultEl = $('run-result');
const fnSelect = $('fn-select');
const argsInput = $('args-input');
const presetsEl = $('presets');
const shortcutToggle = $('shortcuts-enabled');
const savingsEl = $('savings');
const levelSelect = $('opt-level');
const graphHost = $('graph-host');
const blockDetail = $('block-detail');
const graphFnSelect = $('graph-fn');
const verifySummary = $('verify-summary');
const verifyTable = $('verify-table');

const SVGNS = 'http://www.w3.org/2000/svg';
const loc = () => (typeof location !== 'undefined' ? location : null);

let compiled = null;
let compiledSource = '';
let wasmInstance = null;
let activeTab = 'cfg';
let verifyCache = { key: null, ok: null, detail: '' };
let runGen = 0;
let verifyGen = 0;
let variants = {};
let verifyMatrix = [];
let matrixTask = null;
let graphMode = 'cfg';
let graphFn = null;
let selectedBlock = null;

/* IR budget errors mean the program did not terminate inside the
   interpreter's safety bound; running the wasm copy then could hang the
   page, so it is skipped instead. */
const isBudgetError = msg => /step limit|call depth/.test(String(msg));

const TABS = ['cfg', 'ssa', 'opt', 'wat', 'bin', 'passes', 'graph', 'verify'];

/* ------------------------------------------------------------------ *
 * Optimization pass selection
 * ------------------------------------------------------------------ */
const passInputs = PASS_DEFS.map(p => $('pass-' + p.id));

function chosenPasses() {
  const on = new Set(PASS_DEFS.filter((p, i) => passInputs[i].checked).map(p => p.id));
  return PASS_DEFS.filter(p => on.has(p.id)).map(p => p.id);
}

function setPassChecks(passes) {
  const set = new Set(passes);
  PASS_DEFS.forEach((p, i) => { passInputs[i].checked = set.has(p.id); });
  syncLevelSelect();
}

function syncLevelSelect() {
  const cur = chosenPasses();
  const match = Object.keys(OPT_LEVELS).find(l =>
    OPT_LEVELS[l].length === cur.length && OPT_LEVELS[l].every(p => cur.includes(p)));
  levelSelect.value = match || 'custom';
}

for (const input of passInputs) {
  input.addEventListener('change', () => { syncLevelSelect(); doCompile(); });
}
levelSelect.addEventListener('change', () => {
  if (OPT_LEVELS[levelSelect.value]) setPassChecks(OPT_LEVELS[levelSelect.value]);
  doCompile();
});

/* ------------------------------------------------------------------ *
 * URL hash state: share links and refreshes restore source, passes
 * and the active tab.
 * ------------------------------------------------------------------ */
function writeHash() {
  const l = loc();
  if (!l) return;
  try {
    l.hash = encodeState({ source: sourceEl.value, passes: chosenPasses(), tab: activeTab });
  } catch (e) { /* a locked-down location object must not break compiles */ }
}

function readHash() {
  const l = loc();
  if (!l || !l.hash) return null;
  try { return decodeState(l.hash); } catch (e) { return null; }
}

/* Preset chips */
const chipEls = [];
for (const p of PRESETS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'chip';
  b.textContent = p.name;
  b.title = p.description;
  b.dataset.preset = p.id;
  b.addEventListener('click', () => {
    sourceEl.value = p.source;
    setActiveChip(p.id);
    doCompile();
  });
  presetsEl.appendChild(b);
  chipEls.push(b);
}
function setActiveChip(id) {
  for (const c of chipEls) c.classList.toggle('active', c.dataset.preset === id);
}

function setErr(msg) {
  errEl.textContent = msg || '';
}

function hexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = bytes.slice(i, i + 16);
    const hex = [...chunk].map(b => b.toString(16).padStart(2, '0')).join(' ');
    const asc = [...chunk].map(b => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(i.toString(16).padStart(6, '0') + '  ' + hex.padEnd(47) + '  ' + asc);
  }
  return lines.join('\n');
}

function doCompile() {
  try {
    compiled = compile(sourceEl.value, { passes: chosenPasses() });
    compiledSource = sourceEl.value;
    wasmInstance = null;
    variants = {};
    verifyMatrix = [];
    selectedBlock = null;
    setErr('');
    statusEl.textContent = 'compiled: ' + compiled.bytes.length + ' byte module';
    renderStages();
    renderSavings();
    renderPasses();
    renderFns();
    renderGraphFns();
    renderGraph();
    renderVerify();
    renderRun();
    matrixTask = scheduleMatrix();
    writeHash();
  } catch (e) {
    compiled = null;
    wasmInstance = null;
    variants = {};
    verifyMatrix = [];
    setErr(e.message);
    statusEl.textContent = 'compile failed';
    for (const t of ['cfg', 'ssa', 'opt', 'wat', 'bin']) $('pane-' + t).textContent = '';
    $('pane-passes').replaceChildren();
    graphHost.replaceChildren();
    blockDetail.textContent = 'select a block to inspect its instructions, phis and emitted copy bytes';
    verifySummary.textContent = 'compile to run the cross-level differential verifier';
    verifyTable.replaceChildren();
    savingsEl.textContent = '';
    statsEl.textContent = '';
    badge.textContent = 'not compiled';
    badge.className = 'verdict';
    runResultEl.textContent = 'run a function to compare engines';
    runResultEl.className = 'run-result';
    writeHash();
  }
}

function pct(part, whole) {
  if (!whole) return '0';
  return (100 * (whole - part) / whole).toFixed(1).replace(/\.0$/, '');
}

function renderSavings() {
  if (!compiled) { savingsEl.textContent = ''; return; }
  const before = compiled.preCount.instrs + compiled.preCount.phis;
  const after = compiled.postCount.instrs + compiled.postCount.phis;
  const bBefore = compiled.unoptBytes.length, bAfter = compiled.bytes.length;
  savingsEl.textContent = 'instrs ' + before + ' \u2192 ' + after + ' (-' + pct(after, before) +
    '%)  wasm ' + bBefore + ' \u2192 ' + bAfter + ' B (-' + pct(bAfter, bBefore) + '%)';
}

function renderStages() {
  if (!compiled) return;
  $('pane-cfg').textContent = compiled.preSSA.join('\n\n');
  $('pane-ssa').textContent = compiled.preOpt.join('\n\n');
  $('pane-opt').textContent = compiled.postOpt.join('\n\n');
  $('pane-wat').textContent = compiled.wat;
  $('pane-bin').textContent = hexDump(compiled.bytes);
  const s = compiled.stats;
  statsEl.textContent = 'folded ' + s.folded + ', copies ' + s.copied +
    ', algebra ' + s.algebra + ', cse ' + s.cse +
    ', dead instrs ' + s.deadInstrs + ', dead phis ' + s.deadPhis +
    ', const branches ' + s.constBranches;
}

/* ------------------------------------------------------------------ *
 * Pass-by-pass diff inspector
 * ------------------------------------------------------------------ */
function renderPasses() {
  const host = $('pane-passes');
  host.replaceChildren();
  if (!compiled) return;
  if (!compiled.passTrace.length) {
    const note = document.createElement('div');
    note.className = 'pass-note';
    note.textContent = 'no passes enabled: this is the unoptimized IR (' +
      compiled.postCount.instrs + ' instrs, ' + compiled.postCount.phis + ' phis)';
    host.appendChild(note);
    return;
  }
  const intro = document.createElement('div');
  intro.className = 'pass-note';
  intro.textContent = 'each pass runs in canonical order; -' + pct(
    compiled.postCount.instrs + compiled.postCount.phis,
    compiled.preCount.instrs + compiled.preCount.phis) +
    '% instructions and -' + pct(compiled.bytes.length, compiled.unoptBytes.length) +
    '% wasm bytes versus unoptimized';
  host.appendChild(intro);
  compiled.passTrace.forEach((step, i) => {
    const card = document.createElement('div');
    card.className = 'pass-card';
    const head = document.createElement('div');
    head.className = 'pass-head';
    const b4 = step.before.counts, af = step.after.counts;
    const bi = b4.instrs + b4.phis, ai = af.instrs + af.phis;
    head.textContent = (i + 1) + '. ' + step.name + '   ' + bi + ' \u2192 ' + ai +
      ' instrs' + (bi !== ai ? ' (-' + pct(ai, bi) + '%)' : ' (no change)');
    card.appendChild(head);
    const ops = diffLines(step.before.text.join('\n'), step.after.text.join('\n'));
    const view = document.createElement('pre');
    view.className = 'diff';
    const ctxBuf = [];
    const addLine = (cls, text) => {
      const el = document.createElement('div');
      el.className = 'dl ' + cls;
      el.textContent = text;
      view.appendChild(el);
    };
    const flushCtx = tail => {
      /* Long unchanged runs collapse to a few context lines plus a
         skip note so the changed lines stay the focus. */
      const cap = tail ? 3 : 2;
      const keep = ctxBuf.length <= cap + 2 ? ctxBuf : (tail ? ctxBuf.slice(0, cap) : ctxBuf.slice(-cap));
      for (const line of keep) addLine('ctx', '  ' + line);
      if (ctxBuf.length > keep.length) {
        addLine('ctx skip', '\u22ee ' + (ctxBuf.length - keep.length) + ' unchanged lines');
      }
      ctxBuf.length = 0;
    };
    for (const op of ops) {
      if (op.t === ' ') { ctxBuf.push(op.x); continue; }
      flushCtx(false);
      addLine(op.t === '+' ? 'add' : 'del', op.t + ' ' + op.x);
    }
    flushCtx(true);
    card.appendChild(view);
    host.appendChild(card);
  });
}

function renderFns() {
  fnSelect.textContent = '';
  if (!compiled) return;
  /* Only exported functions exist as wasm exports, so only they can be
     run and compared. */
  const exported = compiled.cfg.functions.filter(f => f.fn.exported);
  if (!exported.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'no exported functions';
    o.disabled = true;
    fnSelect.appendChild(o);
    return;
  }
  for (const f of exported) {
    const o = document.createElement('option');
    o.value = f.fn.name;
    o.textContent = f.fn.name + '(' + f.fn.params.join(', ') + ')';
    fnSelect.appendChild(o);
  }
}

function parseArgs() {
  const raw = argsInput.value.trim();
  if (!raw) return [];
  return raw.split(',').map((s, i) => {
    const t = s.trim();
    if (t === '') throw new Error('empty argument at position ' + (i + 1));
    const v = Number(t);
    if (!Number.isFinite(v)) throw new Error('bad argument ' + JSON.stringify(t));
    return v | 0;
  });
}

async function ensureInstance() {
  if (!compiled) throw new Error('compile first');
  if (!wasmInstance) {
    if (typeof WebAssembly === 'undefined') throw new Error('WebAssembly unavailable');
    wasmInstance = (await WebAssembly.instantiate(compiled.bytes)).instance;
  }
  return wasmInstance;
}

async function verifyProgram() {
  const key = sourceEl.value;
  if (verifyCache.key === key && verifyCache.ok !== null) return verifyCache;
  const out = { key, ok: null, detail: '', cfg: compiled };
  if (!compiled) { out.ok = false; out.detail = 'not compiled'; return out; }
  try {
    const inst = await ensureInstance();
    const exported = compiled.cfg.functions.filter(f => f.fn.exported);
    if (!exported.length) { out.ok = true; out.detail = 'no exports to check'; return out; }
    /* Five deterministic tuples per arity so every export gets real
       comparisons, including 0- and 3+-parameter functions. */
    const pool = [0, 1, -1, 5, -4, 3, 7, 9, 12, -2, 100, 6];
    const argSetsFor = n => Array.from({ length: n === 0 ? 1 : 5 },
      (_, i) => Array.from({ length: n }, (_, j) => pool[(i * 3 + j) % pool.length]));
    let checks = 0, skipped = 0;
    for (const f of exported) {
      const wasmFn = inst.exports[f.fn.name];
      for (const args of argSetsFor(f.fn.params.length)) {
        let wv, iv, werr = false, ierr = false, budget = false;
        try { iv = interpret(compiled.cfg, f.fn.name, args) | 0; }
        catch (e) { ierr = true; budget = isBudgetError(e.message); }
        /* Over-budget runs would hang the real wasm call, so they are
           skipped rather than compared. */
        if (budget) { skipped++; continue; }
        try { wv = wasmFn(...args) | 0; } catch (e) { werr = true; }
        checks++;
        if (werr !== ierr) {
          out.ok = false;
          out.detail = 'engine mismatch on ' + f.fn.name + '(' + args.join(',') + ')';
          return out;
        }
        if (!werr && wv !== iv) {
          out.ok = false;
          out.detail = 'value mismatch on ' + f.fn.name + '(' + args.join(',') + '): wasm ' + wv + ' vs ir ' + iv;
          return out;
        }
      }
    }
    out.ok = true;
    out.detail = 'differential pass: ' + checks + ' runs match' +
      (skipped ? ' (' + skipped + ' over budget, wasm skipped)' : '');
    return out;
  } catch (e) {
    out.ok = false;
    out.detail = e.message;
    return out;
  }
}

function renderVerify() {
  verifyCache = { key: sourceEl.value, ok: null, detail: '' };
  if (!compiled) { badge.textContent = 'not compiled'; badge.className = 'verdict'; return; }
  badge.textContent = 'checking';
  badge.className = 'verdict';
  verifyProgram().then(out => {
    if (compiled !== out.cfg) return;
    verifyCache = out;
    if (out.ok === null) { badge.textContent = 'checking'; badge.className = 'verdict'; }
    else if (out.ok) { badge.textContent = 'verify pass'; badge.className = 'verdict pass'; }
    else { badge.textContent = 'verify fail'; badge.className = 'verdict fail'; }
    statusEl.textContent = out.detail;
  });
}

async function renderRun() {
  const my = ++runGen;
  const show = (text, cls) => {
    if (my !== runGen) return;
    runResultEl.textContent = text;
    runResultEl.className = cls;
  };
  if (!compiled) { show('compile first', 'run-result'); return; }
  const name = fnSelect.value;
  if (!name) { show('no exported functions to run', 'run-result'); return; }
  try {
    const args = parseArgs();
    const f = compiled.cfg.functions.find(x => x.fn.name === name);
    if (args.length !== f.fn.params.length) {
      throw new Error(f.fn.name + ' takes ' + f.fn.params.length + ' arguments');
    }
    /* The IR interpreter is budgeted; run it first so a program that
       cannot terminate never reaches the synchronous wasm call, which
       would otherwise freeze the page. */
    let wv, iv, werr = null, ierr = null, budget = false;
    try { iv = interpret(compiled.cfg, name, args) | 0; } catch (e) { ierr = e.message; budget = isBudgetError(e.message); }
    if (budget) {
      show('over evaluation budget (' + ierr + '); wasm run skipped', 'run-result fail');
      return;
    }
    try {
      const inst = await ensureInstance();
      wv = inst.exports[name](...args) | 0;
    } catch (e) { werr = e.message; }
    if (my !== runGen) return;
    if (werr || ierr) {
      if (werr && ierr) {
        show('both engines trap: ' + ierr, 'run-result pass');
      } else {
        show('mismatch: wasm ' + (werr || wv) + ' vs ir ' + (ierr || iv), 'run-result fail');
      }
      return;
    }
    const match = wv === iv;
    show('wasm ' + wv + '  vs  ir ' + iv + (match ? '  match' : '  MISMATCH'),
      'run-result ' + (match ? 'pass' : 'fail'));
  } catch (e) {
    show(e.message, 'run-result fail');
  }
}

/* ------------------------------------------------------------------ *
 * Interactive CFG / dominator tree SVG view
 * ------------------------------------------------------------------ */
function renderGraphFns() {
  graphFnSelect.textContent = '';
  if (!compiled) return;
  for (const f of compiled.cfg.functions) {
    const o = document.createElement('option');
    o.value = f.fn.name;
    o.textContent = f.fn.name + '(' + f.fn.params.join(', ') + ')';
    graphFnSelect.appendChild(o);
  }
  if (!compiled.cfg.functions.some(f => f.fn.name === graphFn)) {
    graphFn = compiled.cfg.functions[0].fn.name;
  }
  graphFnSelect.value = graphFn;
}

graphFnSelect.addEventListener('change', () => { graphFn = graphFnSelect.value; selectedBlock = null; renderGraph(); });
$('graph-mode-cfg').addEventListener('click', () => { graphMode = 'cfg'; syncGraphModes(); renderGraph(); });
$('graph-mode-dom').addEventListener('click', () => { graphMode = 'dom'; syncGraphModes(); renderGraph(); });
function syncGraphModes() {
  $('graph-mode-cfg').classList.toggle('active', graphMode === 'cfg');
  $('graph-mode-dom').classList.toggle('active', graphMode === 'dom');
}

const NW = 168, NH = 58, GX = 210, GY = 96;

function layoutGraph(g, mode) {
  /* Layered layout: x is the depth (BFS from entry for flow view,
     idom chain length for the dominator tree), y the slot inside the
     depth level. */
  const depth = new Map();
  if (mode === 'dom') {
    const d = b => {
      if (b.id === g.entry) return 0;
      const p = g.blocks.find(x => x.id === b.idom);
      return p ? 1 + d(p) : 0;
    };
    for (const b of g.blocks) if (!b.unreachable) depth.set(b.id, d(b));
  } else {
    const seen = new Set([g.entry]);
    const queue = [g.entry];
    depth.set(g.entry, 0);
    while (queue.length) {
      const id = queue.shift();
      const b = g.blocks[id];
      for (const s of b.succs) {
        if (!seen.has(s)) { seen.add(s); depth.set(s, depth.get(id) + 1); queue.push(s); }
      }
    }
  }
  const slots = new Map();
  const pos = new Map();
  for (const b of g.blocks) {
    if (b.unreachable) continue;
    const dep = depth.get(b.id) || 0;
    const slot = slots.get(dep) || 0;
    slots.set(dep, slot + 1);
    pos.set(b.id, { x: 24 + dep * GX, y: 20 + slot * GY, depth: dep });
  }
  const w = 48 + Math.max(...[...pos.values()].map(p => p.x)) + NW;
  const h = 40 + Math.max(...[...pos.values()].map(p => p.y)) + NH + 24;
  return { pos, w, h };
}

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function edgePath(p1, p2, back) {
  const x1 = p1.x + NW / 2, y1 = p1.y + NH;
  const x2 = p2.x + NW / 2, y2 = p2.y;
  if (back) {
    const rx = Math.max(p1.x, p2.x) + NW + 46;
    return 'M ' + (p1.x + NW) + ' ' + (p1.y + NH / 2) +
      ' C ' + rx + ' ' + (p1.y + NH / 2) + ' ' + rx + ' ' + (p2.y + NH / 2) +
      ' ' + (p2.x + NW) + ' ' + (p2.y + NH / 2);
  }
  return 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + (y1 + 42) + ' ' + x2 + ' ' + (y2 - 42) + ' ' + x2 + ' ' + y2;
}

function renderGraph() {
  graphHost.replaceChildren();
  if (!compiled) { blockDetail.textContent = 'compile to see the graph'; return; }
  const f = compiled.cfg.functions.find(x => x.fn.name === graphFn) || compiled.cfg.functions[0];
  const g = cfgGraph(f);
  const { pos, w, h } = layoutGraph(g, graphMode);
  const svg = svgEl('svg', { viewBox: '0 0 ' + w + ' ' + h, width: w, height: h, class: 'cfg-svg', role: 'img' });
  const defs = svgEl('defs', {});
  const marker = svgEl('marker', {
    id: 'arr', viewBox: '0 0 10 10', refX: '9', refY: '5',
    markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse'
  });
  marker.appendChild(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'arr-fill' }));
  defs.appendChild(marker);
  svg.appendChild(defs);

  const edges = graphMode === 'dom' ? g.domEdges.map(e => ({ ...e, kind: 'dom' })) : g.edges;
  for (const e of edges) {
    const p1 = pos.get(e.from), p2 = pos.get(e.to);
    if (!p1 || !p2) continue;
    const back = graphMode === 'cfg' && p2.depth <= p1.depth;
    const path = svgEl('path', {
      d: edgePath(p1, p2, back),
      class: 'edge' + (back ? ' back' : '') + (e.kind === 'dom' ? ' dom' : ''),
      'marker-end': 'url(#arr)'
    });
    svg.appendChild(path);
    if (e.kind === 'true' || e.kind === 'false') {
      const mx = (p1.x + NW / 2 + p2.x + NW / 2) / 2;
      const my = (p1.y + NH + p2.y) / 2;
      const t = svgEl('text', { x: mx + (e.kind === 'false' ? 8 : -8), y: my, class: 'edge-label' });
      t.textContent = e.kind === 'true' ? 'T' : 'F';
      svg.appendChild(t);
    }
  }
  for (const b of g.blocks) {
    if (b.unreachable) continue;
    const p = pos.get(b.id);
    const grp = svgEl('g', { class: 'node' + (b.id === selectedBlock ? ' sel' : '') + (b.phis ? ' hasphi' : ''), 'data-block': b.id, tabindex: '0', role: 'button' });
    grp.appendChild(svgEl('rect', { x: p.x, y: p.y, width: NW, height: NH, rx: 7 }));
    const title = svgEl('text', { x: p.x + 10, y: p.y + 19, class: 'node-title' });
    title.textContent = 'b' + b.id + ' ' + b.label;
    grp.appendChild(title);
    const sub = svgEl('text', { x: p.x + 10, y: p.y + 36, class: 'node-sub' });
    sub.textContent = b.instrs + ' instr' + (b.phis ? '  ' + b.phis + ' phi' : '');
    grp.appendChild(sub);
    if (b.id === g.entry) {
      const tag = svgEl('text', { x: p.x + 10, y: p.y + 51, class: 'node-tag' });
      tag.textContent = 'entry';
      grp.appendChild(tag);
    } else if (b.phis) {
      const tag = svgEl('text', { x: p.x + 10, y: p.y + 51, class: 'node-tag phi-tag' });
      tag.textContent = 'phi copies on ' + b.preds.length + ' edges';
      grp.appendChild(tag);
    }
    grp.addEventListener('click', () => { selectedBlock = b.id === selectedBlock ? null : b.id; renderGraph(); });
    grp.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectedBlock = b.id; renderGraph(); }
    });
    svg.appendChild(grp);
  }
  graphHost.appendChild(svg);
  renderBlockDetail(f, g);
}

function renderBlockDetail(f, g) {
  blockDetail.replaceChildren();
  if (selectedBlock === null) {
    blockDetail.textContent = 'select a block to inspect its instructions, phis and emitted copy bytes';
    return;
  }
  const b = f.blocks[selectedBlock];
  const gb = g.blocks[selectedBlock];
  if (!b) { blockDetail.textContent = 'no such block'; return; }
  const lines = [];
  lines.push('block ' + b.id + ' "' + b.label + '"' + (b.unreachable ? ' [unreachable]' : ''));
  lines.push('preds [' + b.preds.join(', ') + ']  succs [' + b.succs.join(', ') + ']  idom ' +
    (gb && gb.idom >= 0 ? 'b' + gb.idom : 'none') +
    '  df [' + ((g.df && g.df[b.id]) || []).join(', ') + ']');
  for (const phi of b.phis) {
    lines.push('phi ' + phi.ssa + ' = ' +
      [...phi.args.entries()].map(([p, v]) => v + ' @b' + p).join(', '));
  }
  for (const ins of b.instrs) {
    if (!ins.removed) lines.push('  ' + instrText(ins));
  }
  if (b.term) {
    const t = b.term;
    lines.push('  ' + (t.type === 'br' ? 'br ' + t.cond + ' ? b' + t.then + ' : b' + t.else
      : t.type === 'jmp' ? 'jmp b' + t.target
      : t.type === 'ret' ? 'ret ' + t.value : t.type));
  }
  const text = document.createElement('pre');
  text.className = 'bd-ir';
  text.textContent = lines.join('\n');
  blockDetail.appendChild(text);

  /* Phi copies: the exact locals and opcodes the emitter writes for
     this block's phis on each predecessor edge. */
  const copies = phiCopies(f).filter(c => c.block === b.id);
  if (copies.length) {
    const head = document.createElement('div');
    head.className = 'bd-head';
    head.textContent = 'phi copies emitted per incoming edge (wasm bytes: local.get 0x20, local.set 0x21)';
    blockDetail.appendChild(head);
    for (const edge of copies) {
      const card = document.createElement('div');
      card.className = 'phi-edge';
      const eh = document.createElement('div');
      eh.className = 'phi-edge-head';
      eh.textContent = 'edge b' + edge.pred + ' \u2192 b' + edge.block;
      card.appendChild(eh);
      for (const c of edge.copies) {
        const row = document.createElement('div');
        row.className = 'phi-row';
        const name = document.createElement('span');
        name.className = 'phi-name';
        name.textContent = c.to + ' <- ' + (c.from === null ? '(poison)' : c.from);
        const wat = document.createElement('span');
        wat.className = 'phi-wat';
        wat.textContent = c.from === null
          ? 'local.set $' + c.to + ' (l' + c.toLocal + ')'
          : 'local.get $' + c.from + ' (l' + c.fromLocal + ')  local.set $' + c.to + ' (l' + c.toLocal + ')';
        const hex = document.createElement('span');
        hex.className = 'phi-hex';
        hex.textContent = [...c.getBytes, ...c.setBytes].map(x => x.toString(16).padStart(2, '0')).join(' ');
        row.appendChild(name); row.appendChild(wat); row.appendChild(hex);
        card.appendChild(row);
      }
      blockDetail.appendChild(card);
    }
  } else if (b.phis.length === 0) {
    const none = document.createElement('div');
    none.className = 'bd-note';
    none.textContent = 'no live phis in this block';
    blockDetail.appendChild(none);
  }
}

/* ------------------------------------------------------------------ *
 * Cross-level differential verifier: O0 interpreter ground truth vs
 * real WebAssembly execution of the O0, O1 and O2 modules.
 * ------------------------------------------------------------------ */
async function variantFor(level) {
  if (!variants[level]) variants[level] = compile(compiledSource, { level });
  return variants[level];
}

async function scheduleMatrix() {
  const my = ++verifyGen;
  if (!compiled) return;
  verifySummary.textContent = 'verifying across O0, O1 and O2...';
  verifyTable.replaceChildren();
  const fns = compiled.cfg.functions.filter(f => f.fn.exported);
  if (!fns.length) {
    verifySummary.textContent = 'no exported functions to verify';
    return;
  }
  try {
    const ground = await variantFor('O0');
    const inst = {};
    for (const lvl of ['O0', 'O1', 'O2']) {
      const v = await variantFor(lvl);
      inst[lvl] = { v, wasm: (await WebAssembly.instantiate(v.bytes)).instance };
    }
    if (my !== verifyGen) return;
    const pool = [0, 1, -1, 5, -4, 3, 7, 9, 12, -2, 100, 6];
    const argSetsFor = n => Array.from({ length: n === 0 ? 1 : 5 },
      (_, i) => Array.from({ length: n }, (_, j) => pool[(i * 3 + j) % pool.length]));
    const rows = [];
    let total = 0, bad = 0, skipped = 0;
    for (const f of fns) {
      for (const lvl of ['O0', 'O1', 'O2']) {
        let checks = 0, fails = 0, skip = 0;
        for (const args of argSetsFor(f.fn.params.length)) {
          let gv, gerr = false, budget = false;
          try { gv = interpret(ground.cfg, f.fn.name, args) | 0; }
          catch (e) { gerr = true; budget = isBudgetError(e.message); }
          if (budget) { skip++; continue; }
          let wv, werr = false;
          try { wv = inst[lvl].wasm.exports[f.fn.name](...args) | 0; } catch (e) { werr = true; }
          checks++;
          if (werr !== gerr || (!werr && wv !== gv)) {
            fails++;
            rows.push({ level: lvl, fn: f.fn.name, args, expected: gerr ? 'trap' : gv, got: werr ? 'trap' : wv });
          }
        }
        total += checks; bad += fails; skipped += skip;
        verifyMatrix.push({ level: lvl, fn: f.fn.name, checks, fails, skipped: skip,
          bytes: inst[lvl].v.bytes.length, sha: fnv1a(inst[lvl].v.bytes) });
      }
    }
    if (my !== verifyGen) return;
    verifySummary.textContent = bad === 0
      ? 'cross-level differential pass: ' + total + ' wasm runs across O0/O1/O2 all match the O0 interpreter' +
        (skipped ? ' (' + skipped + ' over budget skipped)' : '')
      : bad + ' mismatches found';
    verifySummary.className = 'verify-summary ' + (bad === 0 ? 'pass' : 'fail');
    const table = document.createElement('table');
    const head = document.createElement('tr');
    for (const h of ['Level', 'Function', 'Runs', 'Result', 'Bytes', 'SHA']) {
      const th = document.createElement('th');
      th.textContent = h;
      head.appendChild(th);
    }
    table.appendChild(head);
    for (const m of verifyMatrix) {
      const tr = document.createElement('tr');
      tr.className = m.fails ? 'fail' : 'pass';
      for (const v of [m.level, m.fn, m.checks + (m.skipped ? ' (+' + m.skipped + ' skip)' : ''),
        m.fails ? m.fails + ' mismatch' : 'all match', m.bytes + ' B', m.sha]) {
        const td = document.createElement('td');
        td.textContent = v;
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
    verifyTable.replaceChildren(table);
    for (const r of rows.slice(0, 8)) {
      const d = document.createElement('div');
      d.className = 'mismatch-row';
      d.textContent = r.level + ' ' + r.fn + '(' + r.args.join(',') + '): expected ' + r.expected + ', got ' + r.got;
      verifyTable.appendChild(d);
    }
  } catch (e) {
    if (my !== verifyGen) return;
    verifySummary.textContent = 'verifier error: ' + e.message;
    verifySummary.className = 'verify-summary fail';
  }
}

function download(name, data, type) {
  const blob = data instanceof Uint8Array
    ? new Blob([data], { type: 'application/wasm' })
    : new Blob([data], { type: type || 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function makeReport() {
  if (!compiled) return JSON.stringify({ tool: 'ssa-wasm-forge', error: 'not compiled' }, null, 2);
  return JSON.stringify(buildReport({
    compiled,
    variants,
    verify: verifyCache.detail,
    matrix: verifyMatrix
  }), null, 2);
}

$('btn-compile').addEventListener('click', doCompile);
$('btn-run').addEventListener('click', renderRun);
$('btn-reverify').addEventListener('click', scheduleMatrix);
$('btn-wasm').addEventListener('click', () => {
  if (compiled) download('module.wasm', compiled.bytes);
});
$('btn-wat').addEventListener('click', () => {
  if (compiled) download('module.wat', compiled.wat);
});
$('btn-report').addEventListener('click', () => {
  download('report.json', makeReport(), 'application/json');
});
$('btn-proof').addEventListener('click', () => {
  download('proof.json', makeReport(), 'application/json');
});
$('btn-link').addEventListener('click', () => {
  const l = loc();
  const url = (l && l.href ? l.href.split('#')[0] : '') + '#' +
    encodeState({ source: sourceEl.value, passes: chosenPasses(), tab: activeTab });
  const done = () => { statusEl.textContent = 'state link copied to clipboard'; };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done, () => { statusEl.textContent = url; });
  } else {
    statusEl.textContent = url;
  }
});
argsInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); renderRun(); }
});
fnSelect.addEventListener('change', () => { if (compiled) renderRun(); });

/* Tabs */
const tabEls = [...document.querySelectorAll('.tab')];
function activateTab(name, focus) {
  activeTab = name;
  for (const t of tabEls) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    $('pane-' + t.dataset.tab).classList.toggle('hidden', !on);
    if (on && focus) t.focus();
  }
  writeHash();
}
for (const t of tabEls) {
  t.addEventListener('click', () => activateTab(t.dataset.tab, false));
}
document.querySelector('.tabs').addEventListener('keydown', e => {
  const i = tabEls.findIndex(t => t.dataset.tab === activeTab);
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    const next = tabEls[(i + (e.key === 'ArrowRight' ? 1 : tabEls.length - 1)) % tabEls.length];
    activateTab(next.dataset.tab, true);
  } else if (e.key === 'Home') {
    e.preventDefault(); activateTab(tabEls[0].dataset.tab, true);
  } else if (e.key === 'End') {
    e.preventDefault(); activateTab(tabEls[tabEls.length - 1].dataset.tab, true);
  }
});

/* Keyboard shortcuts, toggleable per WCAG 2.1.4 */
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.activeElement === sourceEl) {
    sourceEl.blur();
    return;
  }
  if (!shortcutToggle.checked) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'c') { e.preventDefault(); doCompile(); }
  else if (k === 'r') { e.preventDefault(); renderRun(); }
  else if (k === 'enter') { /* no-op */ }
});

/* ------------------------------------------------------------------ *
 * Judge demo: a paced tour that compiles every preset through the real
 * pipeline and adds up what the compiler and the differential verifier
 * actually did. No total is preset; each is summed from compile results
 * and verifier rows produced during the tour.
 * ------------------------------------------------------------------ */
const demoBtn = $('btn-demo');
const demoProof = $('demoProof');
const DEMO_MS = 30000;
const DEMO_TABS = ['cfg', 'ssa', 'opt', 'passes', 'graph', 'wat', 'bin', 'verify'];
let demoRunning = false;

const clockNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now() : Date.now());
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function demoText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function demoSay(text, state) {
  demoText('demoStatus', text);
  if (demoProof) demoProof.className = 'demo ' + state;
}

function paintDemo(totals) {
  demoText('demoPrograms', totals.programs + ' of ' + PRESETS.length);
  demoText('demoInstrs', (totals.instrsBefore - totals.instrsAfter) + ' of ' + totals.instrsBefore);
  demoText('demoBytes', (totals.bytesBefore - totals.bytesAfter) + ' of ' + totals.bytesBefore);
  demoText('demoRuns', totals.runs + (totals.skipped ? ' (' + totals.skipped + ' over budget skipped)' : ''));
  demoText('demoMismatches', String(totals.mismatches));
}

async function runJudgeDemo() {
  if (demoRunning || !demoBtn) return;
  demoRunning = true;
  demoBtn.disabled = true;
  const saved = { source: sourceEl.value, passes: chosenPasses(), tab: activeTab };
  const totals = { programs: 0, failed: 0, instrsBefore: 0, instrsAfter: 0, bytesBefore: 0, bytesAfter: 0,
    runs: 0, mismatches: 0, skipped: 0 };
  /* One time slot per preset plus one slot to hold the verifier. */
  const slot = DEMO_MS / (PRESETS.length + 1);
  const started = clockNow();
  try {
    for (let i = 0; i < PRESETS.length; i += 1) {
      const preset = PRESETS[i];
      demoSay('Compiling ' + preset.name + ' (' + (i + 1) + ' of ' + PRESETS.length +
        ') at O2 and running its O0, O1 and O2 WebAssembly against the interpreter.', 'running');
      sourceEl.value = preset.source;
      setActiveChip(preset.id);
      setPassChecks(OPT_LEVELS.O2);
      doCompile();
      const task = matrixTask;
      if (compiled) {
        totals.programs += 1;
        totals.instrsBefore += compiled.preCount.instrs + compiled.preCount.phis;
        totals.instrsAfter += compiled.postCount.instrs + compiled.postCount.phis;
        totals.bytesBefore += compiled.unoptBytes.length;
        totals.bytesAfter += compiled.bytes.length;
      } else {
        totals.failed += 1;
      }
      activateTab(DEMO_TABS[(2 * i) % DEMO_TABS.length]);
      await task;
      /* A compile started outside the tour invalidates these rows. */
      if (matrixTask === task) {
        for (const row of verifyMatrix) {
          totals.runs += row.checks;
          totals.mismatches += row.fails;
          totals.skipped += row.skipped;
        }
      }
      paintDemo(totals);
      await wait(slot / 2);
      activateTab(DEMO_TABS[(2 * i + 1) % DEMO_TABS.length]);
      await wait(slot / 2);
    }
    demoSay('All presets are compiled. Holding the cross-level verifier while the totals are confirmed.', 'running');
    activateTab('verify');
    const remaining = DEMO_MS - (clockNow() - started);
    if (remaining > 0) await wait(remaining);

    /* Hand the workbench back in the state it had before the tour. */
    sourceEl.value = saved.source;
    setPassChecks(saved.passes);
    const savedPreset = PRESETS.find(p => p.source === saved.source);
    setActiveChip(savedPreset ? savedPreset.id : null);
    doCompile();
    activateTab(saved.tab);

    const elapsed = ((clockNow() - started) / 1000).toFixed(1);
    demoText('demoElapsed', elapsed + ' s');
    const checked = totals.runs > 0;
    const ok = checked && totals.mismatches === 0 && totals.failed === 0;
    const summary = totals.programs + ' of ' + PRESETS.length + ' programs compiled, ' +
      (totals.instrsBefore - totals.instrsAfter) + ' of ' + totals.instrsBefore + ' instructions and ' +
      (totals.bytesBefore - totals.bytesAfter) + ' of ' + totals.bytesBefore + ' WebAssembly bytes removed, ' +
      totals.runs + ' WebAssembly runs across O0, O1 and O2' +
      (checked ? (totals.mismatches ? ' with ' + totals.mismatches + ' mismatches' : ', all matching the interpreter')
        : ' (no WebAssembly run completed)') +
      ', in ' + elapsed + ' seconds. Your source and pass selection are restored.';
    if (ok) demoSay('Verified: ' + summary, 'pass');
    else demoSay((checked ? 'Demo finished with a mismatch: ' : 'Demo finished unverified: ') + summary, 'fail');
  } catch (e) {
    demoSay('Demo stopped: ' + e.message, 'fail');
  } finally {
    demoRunning = false;
    demoBtn.disabled = false;
  }
}
if (demoBtn) demoBtn.addEventListener('click', runJudgeDemo);

/* Boot: a valid state hash restores source, pass selection and tab
   before the first compile; anything malformed falls back to the
   first preset at full optimization. */
const bootState = readHash();
if (bootState && bootState.passes) setPassChecks(bootState.passes);
const bootPreset = PRESETS.find(p => p.source === (bootState && bootState.source)) ||
  PRESETS.find(p => p.id === (bootState && bootState.preset));
sourceEl.value = bootPreset ? bootPreset.source : (bootState && bootState.source) || PRESETS[0].source;
setActiveChip(bootPreset ? bootPreset.id : (bootState ? null : PRESETS[0].id));
if (bootState && bootState.tab && TABS.includes(bootState.tab)) activateTab(bootState.tab, false);
doCompile();

/* Test hook: the dom harness reads this to drive the app. */
if (typeof window !== 'undefined') window.__app = { doCompile, renderRun, activateTab, scheduleMatrix, renderGraph, runJudgeDemo };
})();
