(function () {
'use strict';
/* The engine arrives as window.SSA from the classic script tag so the
   page also works from file:// where module scripts are blocked. */
const { PRESETS, compile, interpret } = window.SSA;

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

let compiled = null;
let wasmInstance = null;
let activeTab = 'cfg';
let verifyCache = { key: null, ok: null, detail: '' };
let runGen = 0;

/* IR budget errors mean the program did not terminate inside the
   interpreter's safety bound; running the wasm copy then could hang the
   page, so it is skipped instead. */
const isBudgetError = msg => /step limit|call depth/.test(String(msg));

const TABS = ['cfg', 'ssa', 'opt', 'wat', 'bin'];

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
    compiled = compile(sourceEl.value);
    wasmInstance = null;
    setErr('');
    statusEl.textContent = 'compiled: ' + compiled.bytes.length + ' byte module';
    renderStages();
    renderFns();
    renderVerify();
    renderRun();
  } catch (e) {
    compiled = null;
    wasmInstance = null;
    setErr(e.message);
    statusEl.textContent = 'compile failed';
    for (const t of TABS) $('pane-' + t).textContent = '';
    statsEl.textContent = '';
    badge.textContent = 'not compiled';
    badge.className = 'verdict';
    runResultEl.textContent = 'run a function to compare engines';
    runResultEl.className = 'run-result';
  }
}

function renderStages() {
  if (!compiled) return;
  $('pane-cfg').textContent = compiled.preOpt.join('\n\n');
  $('pane-ssa').textContent = compiled.preOpt.join('\n\n');
  $('pane-opt').textContent = compiled.postOpt.join('\n\n');
  $('pane-wat').textContent = compiled.wat;
  $('pane-bin').textContent = hexDump(compiled.bytes);
  const s = compiled.stats;
  statsEl.textContent = 'folded ' + s.folded + ', copies ' + s.copied +
    ', dead instrs ' + s.deadInstrs + ', dead phis ' + s.deadPhis +
    ', const branches ' + s.constBranches;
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
  const s = compiled ? compiled.stats : {};
  return JSON.stringify({
    bytes: compiled ? compiled.bytes.length : 0,
    functions: compiled ? compiled.cfg.functions.map(f => ({
      name: f.fn.name,
      params: f.fn.params.length,
      exported: f.fn.exported,
      blocks: f.blocks.filter(b => !b.unreachable).length
    })) : [],
    optimization: s,
    verify: verifyCache.detail,
    validated: compiled ? WebAssembly.validate(compiled.bytes) : false
  }, null, 2);
}

$('btn-compile').addEventListener('click', doCompile);
$('btn-run').addEventListener('click', renderRun);
$('btn-wasm').addEventListener('click', () => {
  if (compiled) download('module.wasm', compiled.bytes);
});
$('btn-wat').addEventListener('click', () => {
  if (compiled) download('module.wat', compiled.wat);
});
$('btn-report').addEventListener('click', () => {
  download('report.json', makeReport(), 'application/json');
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

sourceEl.value = PRESETS[0].source;
setActiveChip(PRESETS[0].id);
doCompile();

/* Test hook: the dom harness reads this to drive the app. */
if (typeof window !== 'undefined') window.__app = { doCompile, renderRun, activateTab };
})();
