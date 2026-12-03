(function () {
'use strict';
/* ssa-wasm-forge: zero-dependency SSA construction, optimization and
   WebAssembly emission engine. Runs in Node (ESM) and the browser.

   Pipeline: source -> tokens -> AST -> CFG -> dominators and dominance
   frontiers -> phi placement and SSA renaming -> constant folding, copy
   propagation, dead code elimination -> wasm binary plus WAT text.
   An SSA interpreter runs the same optimized form for differential
   checking against real WebAssembly execution. */

const I32_MIN = -0x80000000;
const i32 = v => v | 0;

/* ------------------------------------------------------------------ *
 * 1. Lexer
 * ------------------------------------------------------------------ */
const KEYWORDS = new Set(['export', 'function', 'let', 'if', 'else', 'while', 'return']);
const MULTI = ['<=', '>=', '==', '!=', '&&', '||'];
const SINGLE = new Set('+-*/%<>=!(){}[],;:&|^'.split(''));

function lex(source) {
  const src = String(source);
  const tokens = [];
  let i = 0, line = 1, col = 1;
  const push = (type, value) => tokens.push({ type, value, line, col });
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; col++; continue; }
    if (c === '\n') { i++; line++; col = 1; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') { i++; col++; } continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') { i++; col++; } continue; }
    if (c === '/' && src[i + 1] === '*') {
      const start = { line, col };
      i += 2; col += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') { line++; col = 0; }
        i++; col++;
      }
      if (i >= src.length) throw new Error('unterminated block comment at line ' + start.line);
      i += 2; col += 2;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i, c0 = col;
      const noIdentTail = () => {
        if (i < src.length && /[A-Za-z_$0-9]/.test(src[i])) {
          throw new Error('malformed number literal "' + src.slice(start, i + 1) + '" at line ' + line);
        }
      };
      if (c === '0' && /[xX]/.test(src[i + 1] || '')) {
        i += 2; col += 2;
        const h = i;
        while (i < src.length && /[0-9a-fA-F]/.test(src[i])) { i++; col++; }
        if (i === h) throw new Error('bad hex literal at line ' + line);
        const raw = src.slice(start, i);
        const hv = parseInt(raw, 16);
        noIdentTail();
        /* Hex literals name a 32-bit pattern, so up to 0xFFFFFFFF is
           allowed and wraps to its signed i32 view; wider literals are
           a range error just like oversized decimal literals. */
        if (!Number.isSafeInteger(hv) || hv > 0xFFFFFFFF) {
          throw new Error('hex literal out of u32 range: ' + raw + ' at line ' + line);
        }
        tokens.push({ type: 'num', value: { value: i32(hv), raw }, line, col: c0 });
        continue;
      }
      while (i < src.length && /[0-9]/.test(src[i])) { i++; col++; }
      const raw = src.slice(start, i);
      const v = parseInt(raw, 10);
      noIdentTail();
      if (!Number.isSafeInteger(v) || v > 0x80000000) {
        throw new Error('integer literal out of i32 range: ' + raw + ' at line ' + line);
      }
      tokens.push({ type: 'num', value: { value: i32(v === 0x80000000 ? I32_MIN : v), raw }, line, col: c0 });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const start = i, c0 = col;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) { i++; col++; }
      const word = src.slice(start, i);
      tokens.push({ type: KEYWORDS.has(word) ? 'kw' : 'ident', value: word, line, col: c0 });
      continue;
    }
    let matched = false;
    for (const m of MULTI) {
      if (src.startsWith(m, i)) { push('sym', m); i += m.length; col += m.length; matched = true; break; }
    }
    if (matched) continue;
    if (SINGLE.has(c)) { push('sym', c); i++; col++; continue; }
    throw new Error('unexpected character ' + JSON.stringify(c) + ' at line ' + line + ':' + col);
  }
  push('eof', null);
  return tokens;
}

/* ------------------------------------------------------------------ *
 * 2. Parser -> AST
 * ------------------------------------------------------------------ */
function parse(source) {
  const tokens = Array.isArray(source) ? source : lex(source);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const is = (type, value) => peek().type === type && (value === undefined || peek().value === value);
  const accept = (type, value) => { if (is(type, value)) return next(); return null; };
  const expect = (type, value) => {
    const t = next();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error('line ' + t.line + ': expected ' + (value || type) + ' but found ' +
        (t.type === 'eof' ? 'end of input' : JSON.stringify(t.value)));
    }
    return t;
  };
  const syntax = (t, msg) => new Error('line ' + t.line + ': ' + msg);

  function parseExpr() { return parseCompare(); }
  function parseCompare() {
    let e = parseAdditive();
    while (is('sym') && ['<', '<=', '>', '>=', '==', '!='].includes(peek().value)) {
      const op = next().value;
      e = { kind: 'bin', op, a: e, b: parseAdditive(), line: e.line };
    }
    return e;
  }
  function parseAdditive() {
    let e = parseMul();
    while (is('sym') && ['+', '-'].includes(peek().value)) {
      const op = next().value;
      e = { kind: 'bin', op, a: e, b: parseMul(), line: e.line };
    }
    return e;
  }
  function parseMul() {
    let e = parseUnary();
    while (is('sym') && ['*', '/', '%', '&', '|', '^', '&&', '||'].includes(peek().value)) {
      const op = next().value;
      e = { kind: 'bin', op, a: e, b: parseUnary(), line: e.line };
    }
    return e;
  }
  function parseUnary() {
    const t = peek();
    if (is('sym', '-')) { next(); return { kind: 'un', op: '-', a: parseUnary(), line: t.line }; }
    if (is('sym', '!')) { next(); return { kind: 'un', op: '!', a: parseUnary(), line: t.line }; }
    return parsePrimary();
  }
  function parsePrimary() {
    const t = peek();
    if (t.type === 'num') { next(); return { kind: 'const', value: t.value.value, line: t.line }; }
    if (t.type === 'ident') {
      next();
      if (accept('sym', '(')) {
        const args = [];
        if (!is('sym', ')')) {
          do { args.push(parseExpr()); } while (accept('sym', ','));
        }
        expect('sym', ')');
        return { kind: 'call', name: t.value, args, line: t.line };
      }
      return { kind: 'var', name: t.value, line: t.line };
    }
    if (accept('sym', '(')) {
      const e = parseExpr();
      expect('sym', ')');
      return e;
    }
    throw syntax(t, 'expected an expression but found ' +
      (t.type === 'eof' ? 'end of input' : JSON.stringify(t.value)));
  }

  function parseBlock() {
    expect('sym', '{');
    const body = [];
    while (!is('sym', '}')) {
      if (is('eof')) throw syntax(peek(), 'unterminated block');
      body.push(parseStmt());
    }
    expect('sym', '}');
    return body;
  }

  function parseStmt() {
    const t = peek();
    if (is('kw', 'let')) {
      next();
      const name = expect('ident').value;
      let init = null;
      if (accept('sym', '=')) init = parseExpr();
      accept('sym', ';');
      return { kind: 'let', name, init, line: t.line };
    }
    if (is('kw', 'if')) {
      next();
      const cond = parseExpr();
      const then = parseBlock();
      let els = null;
      if (is('kw', 'else')) {
        next();
        els = is('sym', '{') ? parseBlock() : [parseStmt()];
      }
      return { kind: 'if', cond, then, else: els, line: t.line };
    }
    if (is('kw', 'while')) {
      next();
      const cond = parseExpr();
      const body = parseBlock();
      return { kind: 'while', cond, body, line: t.line };
    }
    if (is('kw', 'return')) {
      next();
      const value = parseExpr();
      accept('sym', ';');
      return { kind: 'return', value, line: t.line };
    }
    if (t.type === 'ident' && tokens[pos + 1] && tokens[pos + 1].type === 'sym' && tokens[pos + 1].value === '=') {
      next();
      expect('sym', '=');
      const value = parseExpr();
      accept('sym', ';');
      return { kind: 'assign', name: t.value, value, line: t.line };
    }
    const e = parseExpr();
    accept('sym', ';');
    return { kind: 'exprstmt', expr: e, line: t.line };
  }

  function parseFunc() {
    const first = peek();
    const exported = !!accept('kw', 'export');
    expect('kw', 'function');
    const name = expect('ident').value;
    expect('sym', '(');
    const params = [];
    if (!is('sym', ')')) {
      do { params.push(expect('ident').value); } while (accept('sym', ','));
    }
    expect('sym', ')');
    const body = parseBlock();
    return { kind: 'func', name, params, body, exported, line: first.line };
  }

  const funcs = [];
  while (!is('eof')) funcs.push(parseFunc());
  if (!funcs.length) throw new Error('empty program: declare at least one function');
  const names = new Set();
  for (const f of funcs) {
    if (names.has(f.name)) throw new Error('duplicate function: ' + f.name);
    names.add(f.name);
    const seen = new Set();
    for (const p of f.params) {
      if (seen.has(p)) throw new Error('duplicate parameter ' + p + ' in ' + f.name);
      seen.add(p);
    }
  }
  return { kind: 'program', funcs };
}

/* ------------------------------------------------------------------ *
 * 3. AST -> CFG of three-address instructions
 *
 * Instruction forms (plain names pre SSA):
 *   { op: 'const', dst, value }   { op: 'mov', dst, a }
 *   { op: 'bin', dst, op, a, b }  { op: 'un', dst, op, a }
 *   { op: 'call', dst, name, args }
 * Temporaries are named '.t<n>' so they can never collide with user
 * identifiers. Every statement records the instructions it produced in
 * `s.own` and the block they landed in via `s.blockId`; structured
 * statements also record their block layout in `s.blocks`.
 * ------------------------------------------------------------------ */
function buildFunction(fn, fnParams) {
  let tempCounter = 0;
  const blocks = [];
  const newTemp = () => '.t' + (tempCounter++);
  const mkBlock = label => {
    const b = { id: blocks.length, label, instrs: [], phis: [], term: null,
      succs: [], preds: [], unreachable: false };
    blocks.push(b);
    return b;
  };
  const link = (a, b) => {
    if (!a.succs.includes(b.id)) a.succs.push(b.id);
    if (!b.preds.includes(a.id)) b.preds.push(a.id);
  };

  const entry = mkBlock('entry');
  /* Each parameter is defined by a marker instruction in the entry
     block so renaming gives it the version <name>_1. The marker emits
     no code: wasm already binds the parameter locals. */
  for (const p of fn.params) entry.instrs.push({ op: 'param', dst: p });
  /* A poison zero feeds phi edges where a variable has no reaching
     version yet, for example a variable first defined inside a loop
     body. This matches wasm semantics where locals start at zero. */
  entry.instrs.push({ op: 'const', dst: '.undef', value: 0, synthetic: true });

  function emitExpr(b, e) {
    switch (e.kind) {
      case 'const': {
        const t = newTemp();
        b.instrs.push({ op: 'const', dst: t, value: e.value });
        return t;
      }
      case 'var': return e.name;
      case 'un': {
        const a = emitExpr(b, e.a);
        const t = newTemp();
        b.instrs.push({ op: 'un', dst: t, sym: e.op, a });
        return t;
      }
      case 'bin': {
        const a = emitExpr(b, e.a);
        const c = emitExpr(b, e.b);
        const t = newTemp();
        b.instrs.push({ op: 'bin', dst: t, sym: e.op, a, b: c });
        return t;
      }
      case 'call': {
        if (!fnParams.has(e.name)) {
          throw new Error('line ' + e.line + ': call to unknown function ' + e.name);
        }
        const want = fnParams.get(e.name);
        if (e.args.length !== want) {
          throw new Error('line ' + e.line + ': ' + e.name + ' takes ' + want +
            ' argument' + (want === 1 ? '' : 's') + ', got ' + e.args.length);
        }
        const args = e.args.map(x => emitExpr(b, x));
        const t = newTemp();
        b.instrs.push({ op: 'call', dst: t, name: e.name, args });
        return t;
      }
      default: throw new Error('cannot emit expression kind ' + e.kind);
    }
  }

  function emitStmts(b, stmts) {
    let cur = b;
    for (const s of stmts) {
      if (!cur) break;
      cur = emitStmt(cur, s);
    }
    return cur;
  }

  function ownFrom(b, s, start) {
    s.blockId = b.id;
    s.own = b.instrs.slice(start);
    for (const ins of s.own) ins.stmt = s;
  }

  function emitStmt(b, s) {
    const start = b.instrs.length;
    switch (s.kind) {
      case 'let': {
        const v = s.init ? emitExpr(b, s.init) : null;
        if (v === null) b.instrs.push({ op: 'const', dst: s.name, value: 0 });
        else b.instrs.push({ op: 'mov', dst: s.name, a: v });
        ownFrom(b, s, start);
        return b;
      }
      case 'assign': {
        const v = emitExpr(b, s.value);
        b.instrs.push({ op: 'mov', dst: s.name, a: v });
        ownFrom(b, s, start);
        return b;
      }
      case 'exprstmt': {
        emitExpr(b, s.expr);
        ownFrom(b, s, start);
        return b;
      }
      case 'return': {
        const v = emitExpr(b, s.value);
        ownFrom(b, s, start);
        b.term = { type: 'ret', value: v, stmt: s };
        return null;
      }
      case 'if': {
        const condV = emitExpr(b, s.cond);
        ownFrom(b, s, start);
        const join = mkBlock('join');
        const thenB = mkBlock('then');
        const elseB = mkBlock('else');
        s.condId = b.id;
        s.thenId = thenB.id;
        s.elseId = elseB.id;
        s.joinId = join.id;
        b.term = { type: 'br', cond: condV, then: thenB.id, else: elseB.id, stmt: s };
        link(b, thenB); link(b, elseB);
        const tEnd = emitStmts(thenB, s.then);
        const eEnd = s.else ? emitStmts(elseB, s.else) : elseB;
        if (tEnd && !tEnd.term) { tEnd.term = { type: 'jmp', target: join.id }; link(tEnd, join); }
        if (eEnd && !eEnd.term) { eEnd.term = { type: 'jmp', target: join.id }; link(eEnd, join); }
        s.thenEnd = tEnd ? tEnd.id : null;
        s.elseEnd = eEnd ? eEnd.id : null;
        return join;
      }
      case 'while': {
        const header = mkBlock('loop-head');
        const body = mkBlock('loop-body');
        const exit = mkBlock('loop-exit');
        b.term = { type: 'jmp', target: header.id, stmt: s };
        link(b, header);
        const hStart = header.instrs.length;
        const condV = emitExpr(header, s.cond);
        s.blockId = header.id;
        s.own = header.instrs.slice(hStart);
        for (const ins of s.own) ins.stmt = s;
        header.term = { type: 'br', cond: condV, then: body.id, else: exit.id, stmt: s };
        link(header, body); link(header, exit);
        s.headId = header.id;
        s.bodyId = body.id;
        s.exitId = exit.id;
        const bEnd = emitStmts(body, s.body);
        if (bEnd && !bEnd.term) { bEnd.term = { type: 'jmp', target: header.id }; link(bEnd, header); }
        s.bodyEnd = bEnd ? bEnd.id : null;
        return exit;
      }
      default: throw new Error('cannot emit statement kind ' + s.kind);
    }
  }

  const tail = emitStmts(entry, fn.body);
  /* A function that falls off the end returns zero, so every function
     has the same (i32...) -> i32 signature. */
  if (tail && !tail.term) {
    const t = newTemp();
    tail.instrs.push({ op: 'const', dst: t, value: 0, synthetic: true });
    tail.term = { type: 'ret', value: t };
  }

  /* Reachability: drop edges out of unreachable blocks so successor
     predecessor lists only contain live edges. */
  const seen = new Set([entry.id]);
  const queue = [entry.id];
  while (queue.length) {
    const b = blocks[queue.shift()];
    for (const s of b.succs) if (!seen.has(s)) { seen.add(s); queue.push(s); }
  }
  for (const b of blocks) {
    if (!seen.has(b.id)) {
      b.unreachable = true;
      for (const s of b.succs) {
        const t = blocks[s];
        t.preds = t.preds.filter(p => p !== b.id);
      }
      b.succs = [];
    }
  }
  return { fn, blocks, entry: entry.id };
}

function buildCFG(ast) {
  const fnParams = new Map(ast.funcs.map(f => [f.name, f.params.length]));
  const functions = ast.funcs.map(fn => buildFunction(fn, fnParams));
  return { kind: 'cfg', ast, functions };
}

/* ------------------------------------------------------------------ *
 * 4. Dominators, dominator tree, dominance frontiers
 * ------------------------------------------------------------------ */
function computeDominators(cfg) {
  /* Cooper, Harvey & Kennedy's iterative idom algorithm: walks each
     predecessor's idom chain to intersect, avoiding the O(blocks^2)
     set unions of the classic dataflow formulation. */
  const n = cfg.blocks.length;
  /* True postorder over blocks reachable from the entry: children are
     pushed before their parent is emitted, so the entry lands last. */
  const post = [];
  const seen = new Set([cfg.entry]);
  const stack = [cfg.blocks[cfg.entry]];
  while (stack.length) {
    const b = stack[stack.length - 1];
    let pushed = false;
    for (const s of b.succs) {
      if (!seen.has(s)) { seen.add(s); stack.push(cfg.blocks[s]); pushed = true; }
    }
    if (!pushed) post.push(stack.pop().id);
  }
  const poNum = new Array(n).fill(-1);
  post.forEach((id, i) => { poNum[id] = i; });
  const rpo = post.slice().reverse();
  const idom = new Array(n).fill(-1);
  const intersect = (b1, b2) => {
    while (b1 !== b2) {
      while (poNum[b1] < poNum[b2]) b1 = idom[b1];
      while (poNum[b2] < poNum[b1]) b2 = idom[b2];
    }
    return b1;
  };
  idom[cfg.entry] = cfg.entry;
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of rpo) {
      if (id === cfg.entry) continue;
      const b = cfg.blocks[id];
      const preds = b.preds.filter(p => poNum[p] !== -1 && idom[p] !== -1);
      if (!preds.length) continue;
      let next = preds[0];
      for (let i = 1; i < preds.length; i++) next = intersect(preds[i], next);
      if (idom[id] !== next) { idom[id] = next; changed = true; }
    }
  }
  /* Rebuild dominator sets from the idom chain for consumers that need
     membership tests. */
  const dom = new Array(n).fill(null);
  for (const id of rpo) {
    const s = new Set();
    for (let d = id; d !== -1 && !s.has(d); d = idom[d] === d ? -1 : idom[d]) s.add(d);
    dom[id] = s;
  }
  idom[cfg.entry] = -1;
  return { dom, idom };
}

function computeDF(cfg, idom) {
  const df = cfg.blocks.map(() => new Set());
  for (const b of cfg.blocks) {
    if (b.unreachable || b.preds.length < 2) continue;
    for (const p of b.preds) {
      let runner = p;
      while (runner !== -1 && runner !== idom[b.id]) {
        df[runner].add(b.id);
        runner = runner === cfg.entry ? -1 : idom[runner];
      }
    }
  }
  return df;
}

function computeDomTreeChildren(idom, entry) {
  const kids = idom.map(() => []);
  idom.forEach((d, i) => { if (d >= 0 && i !== entry) kids[d].push(i); });
  return kids;
}

/* ------------------------------------------------------------------ *
 * 5. SSA construction: phi placement (iterated DF) and renaming
 * ------------------------------------------------------------------ */
const isTemp = v => v.startsWith('.t');

function blockVarDefs(b) {
  const defs = new Set();
  for (const ins of b.instrs) if (ins.dst && !isTemp(ins.dst)) defs.add(ins.dst);
  return defs;
}

function placePhis(cfg, df) {
  const defSites = new Map();
  for (const b of cfg.blocks) {
    if (b.unreachable) continue;
    for (const v of blockVarDefs(b)) {
      if (!defSites.has(v)) defSites.set(v, new Set());
      defSites.get(v).add(b.id);
    }
  }
  for (const [v, sites] of defSites) {
    const work = [...sites];
    const done = new Set(sites);
    while (work.length) {
      const x = work.pop();
      for (const y of df[x]) {
        if (!done.has(y)) {
          done.add(y);
          if (!sites.has(y)) work.push(y);
        }
        const b = cfg.blocks[y];
        if (!b.phis.some(p => p.base === v)) {
          b.phis.push({ base: v, dst: v, ssa: null, args: new Map() });
        }
      }
    }
  }
}

function renameSSA(cfg, idom) {
  const kids = computeDomTreeChildren(idom, cfg.entry);
  const versions = new Map();
  const stacks = new Map();
  const top = v => {
    const s = stacks.get(v);
    return s && s.length ? s[s.length - 1] : null;
  };
  const fresh = base => {
    const n = (versions.get(base) || 0) + 1;
    versions.set(base, n);
    const name = base + '_' + n;
    if (!stacks.has(base)) stacks.set(base, []);
    stacks.get(base).push(name);
    return name;
  };
  const read = v => {
    if (isTemp(v)) return v;
    const s = top(v);
    if (s === null) throw new Error('use of variable ' + v + ' before any definition');
    return s;
  };

  function walk(bid) {
    const b = cfg.blocks[bid];
    const pushed = [];
    for (const phi of b.phis) {
      phi.ssa = fresh(phi.base);
      pushed.push(phi.base);
    }
    for (const ins of b.instrs) {
      if (typeof ins.a === 'string' && !isTemp(ins.a)) ins.a = read(ins.a);
      if (typeof ins.b === 'string' && !isTemp(ins.b)) ins.b = read(ins.b);
      if (ins.args) ins.args = ins.args.map(read);
      if (ins.dst && !isTemp(ins.dst)) {
        ins.ssa = fresh(ins.dst);
        pushed.push(ins.dst);
      }
    }
    if (b.term) {
      if (b.term.type === 'br' && !isTemp(b.term.cond)) b.term.cond = read(b.term.cond);
      if (b.term.type === 'ret' && !isTemp(b.term.value)) b.term.value = read(b.term.value);
    }
    for (const s of b.succs) {
      for (const phi of cfg.blocks[s].phis) {
        const cur = top(phi.base);
        if (cur !== null) phi.args.set(bid, cur);
      }
    }
    for (const k of kids[bid]) walk(k);
    for (const base of pushed) stacks.get(base).pop();
  }
  walk(cfg.entry);
  /* Any phi input still missing has no reaching definition on that
     edge: bind it to the entry poison zero. */
  const undef = cfg.blocks[cfg.entry].instrs.find(i => i.dst === '.undef');
  for (const b of cfg.blocks) {
    if (b.unreachable) continue;
    for (const phi of b.phis) {
      for (const p of b.preds) {
        if (!phi.args.has(p)) phi.args.set(p, undef.ssa);
      }
    }
  }
}

function toSSA(cfg) {
  const { dom, idom } = computeDominators(cfg);
  const df = computeDF(cfg, idom);
  placePhis(cfg, df);
  renameSSA(cfg, idom);
  cfg.dom = dom; cfg.idom = idom; cfg.df = df;
  return cfg;
}

/* ------------------------------------------------------------------ *
 * 6. SSA verification
 * ------------------------------------------------------------------ */
function verifySSA(cfg) {
  const errors = [];
  const defSite = new Map();
  for (const b of cfg.blocks) {
    if (b.unreachable) continue;
    for (const phi of b.phis) {
      if (!phi.ssa) errors.push('unrenamed phi in block ' + b.id);
      else if (defSite.has(phi.ssa)) errors.push('double definition of ' + phi.ssa);
      else defSite.set(phi.ssa, b.id);
    }
    for (const ins of b.instrs) {
      const d = ins.ssa || ins.dst;
      if (!d) continue;
      if (defSite.has(d)) errors.push('double definition of ' + d);
      else defSite.set(d, b.id);
    }
  }
  const dominates = (a, b) => a === b || (cfg.dom[b] && cfg.dom[b].has(a));
  const checkUse = (v, b, where) => {
    const site = defSite.get(v);
    if (site === undefined) { errors.push('use of undefined ' + v + ' in ' + where); return; }
    if (!dominates(site, b)) {
      errors.push('use of ' + v + ' in block ' + b + ' not dominated by def in ' + site);
    }
  };
  for (const b of cfg.blocks) {
    if (b.unreachable) continue;
    for (const phi of b.phis) {
      for (const [pred, v] of phi.args) {
        if (!b.preds.includes(pred)) {
          errors.push('phi ' + phi.ssa + ' takes input from non predecessor ' + pred);
          continue;
        }
        const site = defSite.get(v);
        if (site === undefined) { errors.push('phi ' + phi.ssa + ' uses undefined ' + v); continue; }
        if (!dominates(site, pred)) {
          errors.push('phi arg ' + v + ' for ' + phi.ssa + ' not dominated by def in ' + site);
        }
      }
      for (const p of b.preds) {
        if (!phi.args.has(p)) errors.push('phi ' + phi.ssa + ' missing argument from predecessor ' + p);
      }
    }
    for (const ins of b.instrs) {
      if (ins.a !== undefined) checkUse(ins.a, b.id, 'block ' + b.id);
      if (ins.b !== undefined) checkUse(ins.b, b.id, 'block ' + b.id);
      if (ins.args) for (const a of ins.args) checkUse(a, b.id, 'call in block ' + b.id);
    }
    if (b.term) {
      if (b.term.type === 'br') checkUse(b.term.cond, b.id, 'branch in block ' + b.id);
      if (b.term.type === 'ret') checkUse(b.term.value, b.id, 'return in block ' + b.id);
    }
  }
  return errors;
}

/* ------------------------------------------------------------------ *
 * 7. Optimization passes: constant folding, copy propagation,
 *    algebraic simplification, common subexpression elimination and
 *    dead code elimination. Every pass is an independent rewrite over
 *    the SSA form and can be toggled on its own; the pipeline applies
 *    the enabled subset in the canonical order below and records a
 *    before/after trace for the pass inspector.
 * ------------------------------------------------------------------ */
const PASS_DEFS = [
  { id: 'constprop', name: 'Constant folding and propagation' },
  { id: 'copyprop', name: 'Copy propagation' },
  { id: 'algebra', name: 'Algebraic simplification' },
  { id: 'cse', name: 'Common subexpression elimination' },
  { id: 'dce', name: 'Dead code elimination' }
];
const OPT_LEVELS = {
  O0: [],
  O1: ['constprop', 'copyprop', 'dce'],
  O2: PASS_DEFS.map(p => p.id)
};

/* Accepts a level name ('O0'|'O1'|'O2'), a subset of pass ids, or
   undefined for the full pipeline. Returns the enabled ids in
   canonical order so pass toggles never reorder the pipeline. */
function normalizePasses(sel) {
  if (sel === undefined || sel === null) return OPT_LEVELS.O2.slice();
  if (typeof sel === 'string') {
    if (!(sel in OPT_LEVELS)) throw new Error('unknown optimization level ' + sel);
    return OPT_LEVELS[sel].slice();
  }
  const known = new Set(PASS_DEFS.map(p => p.id));
  const chosen = new Set();
  for (const id of sel) {
    if (!known.has(id)) throw new Error('unknown optimization pass ' + id);
    chosen.add(id);
  }
  return PASS_DEFS.filter(p => chosen.has(p.id)).map(p => p.id);
}

/* Bitmask over PASS_DEFS order, for the URL hash and reports. */
function passMask(passes) {
  const set = new Set(passes);
  let mask = 0;
  PASS_DEFS.forEach((p, i) => { if (set.has(p.id)) mask |= (1 << i); });
  return mask;
}
function maskPasses(mask) {
  mask = Number(mask);
  if (!Number.isInteger(mask) || mask < 0 || mask >= (1 << PASS_DEFS.length)) return null;
  return PASS_DEFS.filter((p, i) => mask & (1 << i)).map(p => p.id);
}

const liveBlocks = cfg => cfg.blocks.filter(b => !b.unreachable);

function instrCount(cfgModule) {
  let instrs = 0, phis = 0;
  for (const f of cfgModule.functions) {
    for (const b of liveBlocks(f)) {
      phis += b.phis.length;
      for (const ins of b.instrs) if (!ins.removed) instrs++;
    }
  }
  return { instrs, phis };
}

/* Rewrite every use of SSA name `from` to name `to`: instruction
   operands, call arguments, phi inputs and terminator operands. Used
   by the simplification and CSE passes when a definition turns out to
   be an alias of an already available value. Dominance stays valid
   because `to` is always defined at or above the block where `from`
   was defined. */
function replaceUses(cfg, from, to) {
  for (const b of liveBlocks(cfg)) {
    for (const ins of b.instrs) {
      if (ins.a === from) ins.a = to;
      if (ins.b === from) ins.b = to;
      if (ins.args) ins.args = ins.args.map(v => (v === from ? to : v));
    }
    for (const phi of b.phis) {
      for (const [p, v] of phi.args) if (v === from) phi.args.set(p, to);
    }
    if (b.term) {
      if (b.term.type === 'br' && b.term.cond === from) b.term.cond = to;
      if (b.term.type === 'ret' && b.term.value === from) b.term.value = to;
    }
  }
}

function defMap(cfg) {
  const m = new Map();
  for (const b of liveBlocks(cfg)) {
    for (const phi of b.phis) if (phi.ssa) m.set(phi.ssa, phi);
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (d) m.set(d, ins);
    }
  }
  return m;
}

const FOLDABLE = new Set(['+', '-', '*', '/', '%', '<', '<=', '>', '>=', '==', '!=', '&', '|', '^', '&&', '||']);
function foldBin(op, a, b) {
  a = i32(a); b = i32(b);
  switch (op) {
    case '+': return i32(a + b);
    case '-': return i32(a - b);
    case '*': return Math.imul(a, b);
    case '/': if (b === 0 || (a === I32_MIN && b === -1)) return null; return i32(a / b);
    /* rem_s traps only on a zero divisor: INT_MIN % -1 is defined as 0. */
    case '%': if (b === 0) return null; return i32(a % b);
    case '<': return a < b ? 1 : 0;
    case '<=': return a <= b ? 1 : 0;
    case '>': return a > b ? 1 : 0;
    case '>=': return a >= b ? 1 : 0;
    case '==': return a === b ? 1 : 0;
    case '!=': return a !== b ? 1 : 0;
    case '&': return i32(a & b);
    case '|': return i32(a | b);
    case '^': return i32(a ^ b);
    case '&&': return (a !== 0 && b !== 0) ? 1 : 0;
    case '||': return (a !== 0 || b !== 0) ? 1 : 0;
    default: return null;
  }
}

/* Pass 1: constant propagation plus folding. Every SSA name has a
   single definition, so a simple iterative map converges quickly.
   Division and remainder by zero, and INT_MIN / -1, stay unfolded
   because wasm traps there. */
function constPropPass(cfg, stats) {
  const constOf = new Map();
  const live = liveBlocks(cfg);
  let changed = true, guard = 0;
  while (changed && guard++ < 64) {
    changed = false;
    for (const b of live) {
      for (const phi of b.phis) {
        if (constOf.has(phi.ssa)) continue;
        const vals = [...phi.args.values()];
        if (vals.length && vals.every(v => constOf.get(v) === constOf.get(vals[0]) && constOf.has(v))) {
          constOf.set(phi.ssa, constOf.get(vals[0]));
          changed = true;
        }
      }
      for (const ins of b.instrs) {
        if (ins.removed) continue;
        const d = ins.ssa || ins.dst;
        if (!d || constOf.has(d)) continue;
        let v;
        if (ins.op === 'const') v = ins.value;
        else if (ins.op === 'param') v = undefined;
        else if (ins.op === 'mov') v = constOf.get(ins.a);
        else if (ins.op === 'un' && constOf.has(ins.a)) {
          const a = constOf.get(ins.a);
          v = ins.sym === '-' ? i32(-a) : (a === 0 ? 1 : 0);
        } else if (ins.op === 'bin' && constOf.has(ins.a) && constOf.has(ins.b) && FOLDABLE.has(ins.sym)) {
          v = foldBin(ins.sym, constOf.get(ins.a), constOf.get(ins.b));
        }
        if (v !== undefined && v !== null) { constOf.set(d, v); changed = true; }
      }
    }
  }

  /* Fold bin and un instructions whose result is a known constant: the
     instruction stays but becomes a const so its def site is unchanged. */
  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (!d || !constOf.has(d)) continue;
      if (ins.op === 'bin' || ins.op === 'un') {
        ins.op = 'const';
        ins.value = constOf.get(d);
        delete ins.a; delete ins.b; delete ins.args;
        ins.folded = true;
        stats.folded++;
      }
    }
  }

  /* constOf already looks through movs, so a constant branch condition
     is visible here whether or not copy propagation runs afterwards. */
  for (const b of live) {
    if (b.term && b.term.type === 'br' && constOf.has(b.term.cond)) stats.constBranches++;
  }
  cfg.constOf = constOf;
}

/* Pass 2: copy propagation. Every mov aliases its destination version
   to the resolved source version, then the mov itself is removed. */
function copyPropPass(cfg, stats) {
  const live = liveBlocks(cfg);
  const alias = new Map();
  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      if (ins.op === 'mov') alias.set(ins.ssa || ins.dst, ins.a);
    }
  }
  const resolve = v => {
    /* Alias chains are acyclic: an SSA version can only alias an older
       version, so resolution always terminates. */
    let s = v;
    while (alias.has(s)) s = alias.get(s);
    return s;
  };
  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      if (ins.op === 'mov') { ins.removed = true; ins.byPass = 'copyprop'; stats.copied++; continue; }
      if (typeof ins.a === 'string') ins.a = resolve(ins.a);
      if (typeof ins.b === 'string') ins.b = resolve(ins.b);
      if (ins.args) ins.args = ins.args.map(resolve);
    }
    for (const phi of b.phis) {
      for (const [p, v] of phi.args) phi.args.set(p, resolve(v));
    }
    if (b.term) {
      if (b.term.type === 'br') b.term.cond = resolve(b.term.cond);
      if (b.term.type === 'ret') b.term.value = resolve(b.term.value);
    }
  }
}

/* Pass 3: algebraic simplification. Identity and annihilator rules
   turn an instruction into an alias of one of its operands or into a
   constant. Rules that would erase a potential trap are only applied
   when the trapping operand is a provably nonzero constant, so
   optimized code keeps exact wasm trap behaviour. */
const COMMUTATIVE = new Set(['+', '*', '&', '|', '^', '==', '!=', '&&', '||']);
function algebraPass(cfg, stats) {
  const live = liveBlocks(cfg);
  const defs = defMap(cfg);
  /* constOf from the propagation pass is richer (it sees through movs
     and phis); when that pass is off, direct const defs still apply. */
  const constVal = v => {
    if (cfg.constOf && cfg.constOf.has(v)) return { k: true, v: cfg.constOf.get(v) };
    const d = defs.get(v);
    if (d && !d.removed && d.op === 'const') return { k: true, v: d.value };
    return { k: false };
  };
  const isC = (info, n) => info.k && info.v === n;
  const nonzero = info => info.k && info.v !== 0;

  /* Returns { alias } for an operand rewrite or { value } for a
     constant result, or null when no rule applies. `a`/`b` are the
     operand names, A/B their constant info. `self` also treats two
     differently named constants with equal values as identical. */
  function simplify(sym, a, b, A, B) {
    const self = a === b || (A.k && B.k && A.v === B.v);
    switch (sym) {
      case '+':
        if (isC(A, 0)) return { alias: b };
        if (isC(B, 0)) return { alias: a };
        return null;
      case '-':
        if (self) return { value: 0 };
        if (isC(B, 0)) return { alias: a };
        return null;
      case '*':
        if (isC(A, 0) || isC(B, 0)) return { value: 0 };
        if (isC(A, 1)) return { alias: b };
        if (isC(B, 1)) return { alias: a };
        return null;
      case '/':
        /* x / -1 stays: INT_MIN / -1 must still trap at runtime. */
        if (isC(B, 1)) return { alias: a };
        if (isC(A, 0) && nonzero(B)) return { value: 0 };
        if (self && nonzero(A)) return { value: 1 };
        return null;
      case '%':
        /* % by any nonzero literal never traps. */
        if (isC(B, 1) || isC(B, -1)) return { value: 0 };
        if (isC(A, 0) && nonzero(B)) return { value: 0 };
        if (self && nonzero(A)) return { value: 0 };
        return null;
      case '&':
        if (self) return { alias: a };
        if (isC(A, 0) || isC(B, 0)) return { value: 0 };
        if (isC(A, -1)) return { alias: b };
        if (isC(B, -1)) return { alias: a };
        return null;
      case '|':
        if (self) return { alias: a };
        if (isC(A, 0)) return { alias: b };
        if (isC(B, 0)) return { alias: a };
        if (isC(A, -1) || isC(B, -1)) return { value: -1 };
        return null;
      case '^':
        if (self) return { value: 0 };
        if (isC(A, 0)) return { alias: b };
        if (isC(B, 0)) return { alias: a };
        return null;
      case '&&':
        /* && reads both operands but never traps; a zero side forces 0. */
        if (isC(A, 0) || isC(B, 0)) return { value: 0 };
        return null;
      case '||':
        /* A nonzero constant side makes the whole expression 1. */
        if ((A.k && A.v !== 0) || (B.k && B.v !== 0)) return { value: 1 };
        return null;
      case '==': if (self) return { value: 1 }; return null;
      case '!=': if (self) return { value: 0 }; return null;
      case '<': if (self) return { value: 0 }; return null;
      case '<=': if (self) return { value: 1 }; return null;
      case '>': if (self) return { value: 0 }; return null;
      case '>=': if (self) return { value: 1 }; return null;
      default: return null;
    }
  }

  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (!d) continue;
      if (ins.op === 'bin') {
        const r = simplify(ins.sym, ins.a, ins.b, constVal(ins.a), constVal(ins.b));
        if (!r) continue;
        if (r.alias) {
          replaceUses(cfg, d, r.alias);
          ins.removed = true;
        } else {
          ins.op = 'const';
          ins.value = r.value;
          delete ins.a; delete ins.b;
          ins.algebra = true;
        }
        ins.byPass = 'algebra';
        stats.algebra++;
      } else if (ins.op === 'un' && ins.sym === '-') {
        /* -(-x) is exactly x in wrapping i32 arithmetic. */
        const src = defs.get(ins.a);
        if (src && !src.removed && src.op === 'un' && src.sym === '-') {
          replaceUses(cfg, d, src.a);
          ins.removed = true;
          ins.byPass = 'algebra';
          stats.algebra++;
        }
      }
    }
  }
}

/* Pass 4: common subexpression elimination by dominator-scoped value
   numbering. A computed value is reusable only in blocks the first
   computation dominates, so loop bodies may reuse pre-loop work but
   siblings never share each other's temporaries. Trapping operators
   are safe to share: the dominating evaluation runs first, and if it
   traps the dominated copy would never execute anyway. Calls are
   never merged. */
function csePass(cfg, stats) {
  const kids = computeDomTreeChildren(cfg.idom, cfg.entry);
  const scope = new Map();
  const defs = defMap(cfg);
  /* Value numbering normalizes constant operands to their values so
     x * 3 written twice (with separately named 3 temporaries) still
     shares one computation. */
  const norm = v => {
    const d = defs.get(v);
    return (d && !d.removed && d.op === 'const') ? '#' + d.value : v;
  };
  const keyOf = ins => {
    if (ins.op === 'bin') {
      let a = norm(ins.a), c = norm(ins.b);
      if (COMMUTATIVE.has(ins.sym) && a > c) { const t = a; a = c; c = t; }
      return 'b:' + ins.sym + ':' + a + ':' + c;
    }
    if (ins.op === 'un') return 'u:' + ins.sym + ':' + norm(ins.a);
    if (ins.op === 'mov') return 'm:' + norm(ins.a);
    return null;
  };
  function walk(bid) {
    const b = cfg.blocks[bid];
    const added = [];
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (!d) continue;
      const k = keyOf(ins);
      if (!k) continue;
      if (scope.has(k)) {
        replaceUses(cfg, d, scope.get(k));
        ins.removed = true;
        ins.byPass = 'cse';
        stats.cse++;
      } else {
        scope.set(k, d);
        added.push(k);
      }
    }
    for (const k of kids[bid]) walk(k);
    for (const k of added) scope.delete(k);
  }
  walk(cfg.entry);
}

/* Pass 5: dead code elimination. Live roots: return values, branch
   conditions, every call (conservatively treated as effectful),
   possibly-trapping divisions and remainders (removing one would skip
   a trap the source program performs), and phi inputs used by live
   phis. */
function dcePass(cfg, stats) {
  const live = liveBlocks(cfg);
  const liveSet = new Set();
  const mark = v => { if (v !== undefined && v !== null) liveSet.add(v); };
  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      /* Calls always execute: their argument values are live regardless
         of whether the result is used. */
      if (ins.op === 'call') for (const a of ins.args) mark(a);
      /* i32.div_s and i32.rem_s trap on a zero divisor (div also on
         INT_MIN / -1), so their results are live even when unread. */
      if (ins.op === 'bin' && (ins.sym === '/' || ins.sym === '%')) mark(ins.ssa || ins.dst);
    }
    if (b.term) {
      if (b.term.type === 'br') mark(b.term.cond);
      if (b.term.type === 'ret') mark(b.term.value);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    const use = v => { if (v !== undefined && v !== null && !liveSet.has(v)) { liveSet.add(v); grew = true; } };
    for (const b of live) {
      for (const phi of b.phis) {
        if (liveSet.has(phi.ssa)) for (const v of phi.args.values()) use(v);
      }
      for (const ins of b.instrs) {
        if (ins.removed) continue;
        const d = ins.ssa || ins.dst;
        if (d && liveSet.has(d)) {
          if (ins.a !== undefined) use(ins.a);
          if (ins.b !== undefined) use(ins.b);
          if (ins.args) for (const a of ins.args) use(a);
        }
      }
    }
  }
  for (const b of live) {
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (d && !liveSet.has(d) && ins.op !== 'call' && ins.op !== 'param') {
        ins.removed = true;
        ins.byPass = 'dce';
        stats.deadInstrs++;
      }
      /* A call whose value is never used keeps the call but drops the
         destination so no dead local is written. */
      if (ins.op === 'call' && d && !liveSet.has(d)) {
        ins.dst = null; delete ins.ssa;
      }
    }
    b.phis = b.phis.filter(phi => {
      if (liveSet.has(phi.ssa)) return true;
      stats.deadPhis++;
      return false;
    });
  }
}

const PASS_IMPL = {
  constprop: constPropPass,
  copyprop: copyPropPass,
  algebra: algebraPass,
  cse: csePass,
  dce: dcePass
};

function optimize(cfgModule, opts = {}) {
  const stats = { folded: 0, copied: 0, algebra: 0, cse: 0, deadInstrs: 0, deadPhis: 0, constBranches: 0 };
  const passes = normalizePasses(opts.passes);
  const passName = id => PASS_DEFS.find(p => p.id === id).name;
  const trace = [];
  const snapshot = () => ({
    text: cfgModule.functions.map(f => listCFG(f)),
    counts: instrCount(cfgModule)
  });
  for (const id of passes) {
    const before = snapshot();
    for (const f of cfgModule.functions) PASS_IMPL[id](f, stats);
    trace.push({ pass: id, name: passName(id), before, after: snapshot() });
  }
  for (const f of cfgModule.functions) {
    if (!f.constOf) f.constOf = new Map();
  }
  cfgModule.stats = stats;
  return { cfg: cfgModule, stats, trace };
}

/* ------------------------------------------------------------------ *
 * 8. IR interpreter over the optimized SSA form
 * ------------------------------------------------------------------ */
function interpret(cfgModule, fnName, args, opts = {}) {
  /* Safety budgets keep the interpreter from hanging on programs the
     emitted wasm would still terminate (or loop) on. They are generous
     so ordinary programs never diverge between the two engines. */
  const maxSteps = opts.maxSteps || 2000000;
  const maxDepth = opts.maxDepth || 4000;
  function call(name, callArgs, depth) {
    const g = cfgModule.functions.find(x => x.fn.name === name);
    if (!g) throw new Error('unknown function ' + name);
    if (depth > maxDepth) throw new Error('call depth exceeded');
    const values = new Map();
    g.fn.params.forEach((p, i) => values.set(p + '_1', i32(callArgs[i] | 0)));
    let cur = g.entry, prev = -1, steps = 0;
    while (true) {
      if (++steps > maxSteps) throw new Error('step limit exceeded in ' + name);
      const b = g.blocks[cur];
      for (const phi of b.phis) values.set(phi.ssa, values.get(phi.args.get(prev)));
      for (const ins of b.instrs) {
        if (ins.removed) continue;
        const d = ins.ssa || ins.dst;
        let v;
        switch (ins.op) {
          case 'param': continue;
          case 'const': v = ins.value; break;
          case 'mov': v = values.get(ins.a); break;
          case 'un': {
            const a = values.get(ins.a);
            v = ins.sym === '-' ? i32(-a) : (a === 0 ? 1 : 0);
            break;
          }
          case 'bin': {
            const r = foldBin(ins.sym, values.get(ins.a), values.get(ins.b));
            if (r === null) throw new Error('trap: ' + ins.sym + ' with invalid operand');
            v = r;
            break;
          }
          case 'call':
            try {
              v = call(ins.name, ins.args.map(a => values.get(a)), depth + 1);
            } catch (e) {
              /* JS stack exhaustion on deep recursion means the same
                 thing as the depth budget. */
              if (e instanceof RangeError) throw new Error('call depth exceeded');
              throw e;
            }
            break;
          default: throw new Error('cannot interpret op ' + ins.op);
        }
        if (d) values.set(d, i32(v));
      }
      const t = b.term;
      prev = cur;
      if (t.type === 'ret') return values.get(t.value) | 0;
      if (t.type === 'jmp') { cur = t.target; continue; }
      if (t.type === 'br') { cur = (values.get(t.cond) !== 0) ? t.then : t.else; continue; }
      throw new Error('block ' + cur + ' has no terminator');
    }
  }
  return call(fnName, args, 0);
}

/* ------------------------------------------------------------------ *
 * 9. WebAssembly binary and WAT emission
 * ------------------------------------------------------------------ */
const WASM_OPS = {
  '+': 0x6a, '-': 0x6b, '*': 0x6c, '/': 0x6d, '%': 0x6f,
  '<': 0x48, '<=': 0x4c, '>': 0x4a, '>=': 0x4e, '==': 0x46, '!=': 0x47,
  '&': 0x71, '|': 0x72, '^': 0x73
};
const WAT_OPS = {
  '+': 'i32.add', '-': 'i32.sub', '*': 'i32.mul', '/': 'i32.div_s', '%': 'i32.rem_s',
  '<': 'i32.lt_s', '<=': 'i32.le_s', '>': 'i32.gt_s', '>=': 'i32.ge_s',
  '==': 'i32.eq', '!=': 'i32.ne', '&': 'i32.and', '|': 'i32.or', '^': 'i32.xor'
};

function uleb(v) {
  v = Number(v) >>> 0;
  const out = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

function sleb(v) {
  v = Number(v) | 0;
  const out = [];
  let more = true;
  while (more) {
    let b = v & 0x7f;
    const sign = b & 0x40;
    v >>= 7;
    if ((v === 0 && !sign) || (v === -1 && sign)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

function collectLocals(f) {
  const names = new Set();
  for (const b of f.blocks) {
    if (b.unreachable) continue;
    for (const phi of b.phis) names.add(phi.ssa);
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      if (d) names.add(d);
    }
  }
  const localIndex = new Map();
  const order = [];
  f.fn.params.forEach((p, i) => localIndex.set(p + '_1', i));
  for (const n of names) {
    if (!localIndex.has(n)) { localIndex.set(n, localIndex.size); order.push(n); }
  }
  return { localIndex, order };
}

/* The emitter walks the AST so structured control maps directly onto
   wasm structured constructs. Every local version gets its own wasm
   local; phi nodes become parallel copies at the end of each
   predecessor arm. */
function emitFunctionBody(f, cfgModule, fnIndex, trace) {
  const { localIndex, order } = collectLocals(f);
  const bytes = [];
  const get = v => {
    const i = localIndex.get(v);
    if (i === undefined) throw new Error('no wasm local for version ' + v);
    return i;
  };
  const put = (...b) => { bytes.push(...b); trace && trace.push(...b.map(x => '0x' + x.toString(16).padStart(2, '0'))); };

  function emitInstrs(list) {
    for (const ins of list) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      switch (ins.op) {
        case 'param':
          break;
        case 'const':
          put(0x41, ...sleb(ins.value));
          if (d) put(0x21, ...uleb(get(d)));
          break;
        case 'mov':
          put(0x20, ...uleb(get(ins.a)));
          if (d) put(0x21, ...uleb(get(d)));
          break;
        case 'bin':
          if (ins.sym === '&&' || ins.sym === '||') {
            /* Logical operators produce 0 or 1, not bitwise results:
               normalize each operand with a double eqz first. */
            put(0x20, ...uleb(get(ins.a)));
            put(0x45, 0x45);
            put(0x20, ...uleb(get(ins.b)));
            put(0x45, 0x45);
            put(ins.sym === '&&' ? 0x71 : 0x72);
          } else {
            put(0x20, ...uleb(get(ins.a)));
            put(0x20, ...uleb(get(ins.b)));
            put(WASM_OPS[ins.sym]);
          }
          put(0x21, ...uleb(get(d)));
          break;
        case 'un':
          if (ins.sym === '-') { put(0x41, ...sleb(0)); put(0x20, ...uleb(get(ins.a))); put(0x6b); }
          else { put(0x20, ...uleb(get(ins.a))); put(0x45); }
          put(0x21, ...uleb(get(d)));
          break;
        case 'call':
          for (const a of ins.args) put(0x20, ...uleb(get(a)));
          put(0x10, ...uleb(fnIndex.get(ins.name)));
          if (d) put(0x21, ...uleb(get(d)));
          else put(0x1a);
          break;
        default:
          throw new Error('cannot emit op ' + ins.op);
      }
    }
  }

  /* Parallel phi copies: all sources are read before any destination is
     written, so a swap like x<->y cannot clobber an unread value. */
  function emitCopies(copies) {
    const real = copies.filter(c => c.from !== undefined && c.from !== null);
    for (const c of real) put(0x20, ...uleb(get(c.from)));
    for (let k = real.length - 1; k >= 0; k--) put(0x21, ...uleb(get(real[k].to)));
  }
  const joinCopies = (joinBlock, predId) =>
    joinBlock.phis.map(phi => ({ from: phi.args.get(predId), to: phi.ssa }));

  function emitStmtList(stmts) {
    for (const s of stmts) emitStmt(s);
  }

  /* Statements that landed in blocks nothing can reach are skipped:
     their instructions never got SSA names or wasm locals, and emitting
     them would reference locals that do not exist. */
  const deadStmt = s =>
    s.blockId !== undefined && f.blocks[s.blockId] && f.blocks[s.blockId].unreachable;

  function emitStmt(s) {
    if (deadStmt(s)) return;
    switch (s.kind) {
      case 'let': case 'assign': case 'exprstmt': {
        if (s.own) emitInstrs(s.own);
        return;
      }
      case 'return': {
        if (!s.own) return;
        emitInstrs(s.own);
        const b = f.blocks[s.blockId];
        put(0x20, ...uleb(get(b.term.value)));
        put(0x0f);
        return;
      }
      case 'if': {
        if (s.thenId === undefined) return;
        emitInstrs(s.own);
        const condV = f.blocks[s.condId].term.cond;
        put(0x20, ...uleb(get(condV)));
        put(0x04, 0x40);
        emitStmtList(s.then);
        const join = f.blocks[s.joinId];
        if (s.thenEnd !== null) emitCopies(joinCopies(join, s.thenEnd));
        put(0x05);
        if (s.else) emitStmtList(s.else);
        if (s.elseEnd !== null) emitCopies(joinCopies(join, s.elseEnd));
        put(0x0b);
        /* When both arms return, the join is unreachable and nothing may
           fall through: mark it so the validator sees a polymorphic
           stack instead of an empty one. */
        if (join.unreachable) put(0x00);
        return;
      }
      case 'while': {
        if (s.headId === undefined) return;
        const head = f.blocks[s.headId];
        const entryPred = head.preds.find(p => p !== s.bodyEnd);
        emitCopies(head.phis.map(phi => ({ from: phi.args.get(entryPred), to: phi.ssa })));
        put(0x02, 0x40);       /* block */
        put(0x03, 0x40);       /* loop */
        emitInstrs(s.own);
        put(0x20, ...uleb(get(head.term.cond)));
        put(0x45);             /* i32.eqz: exit when the condition is false */
        put(0x0d, ...uleb(1)); /* br_if out of the enclosing block */
        emitStmtList(s.body);
        if (s.bodyEnd !== null) {
          emitCopies(head.phis.map(phi => ({ from: phi.args.get(s.bodyEnd), to: phi.ssa })));
        }
        put(0x0c, ...uleb(0)); /* br to loop head */
        put(0x0b);             /* end loop */
        put(0x0b);             /* end block */
        return;
      }
      default:
        throw new Error('cannot emit statement kind ' + s.kind);
    }
  }

  emitStmtList(f.fn.body);

  /* A reachable block whose terminator is the synthetic implicit return
     emits its unowned instructions plus the return. When every path
     already returned, the function body may end unreachable. */
  const synth = f.blocks.find(b =>
    !b.unreachable && b.term && b.term.type === 'ret' && b.term.stmt === undefined);
  if (synth) {
    emitInstrs(synth.instrs.filter(i => i.stmt === undefined || i.synthetic));
    put(0x20, ...uleb(get(synth.term.value)));
    put(0x0f);
  }

  return { localOrder: order, bytes, localIndex };
}

function emitWasm(cfgModule) {
  const fnIndex = new Map(cfgModule.functions.map((f, i) => [f.fn.name, i]));
  const section = (id, payload) => [id, ...uleb(payload.length), ...payload];
  const vec = items => [...uleb(items.length), ...items.flat()];

  const arities = new Map();
  const typeList = [];
  for (const f of cfgModule.functions) {
    const k = f.fn.params.length;
    if (!arities.has(k)) { arities.set(k, typeList.length); typeList.push(k); }
  }
  const types = section(1, vec(typeList.map(n =>
    [0x60, ...uleb(n), ...Array(n).fill(0x7f), ...uleb(1), 0x7f])));
  const funcs = section(3, vec(cfgModule.functions.map(f => uleb(arities.get(f.fn.params.length)))));
  const exported = cfgModule.functions.filter(f => f.fn.exported);
  const exportsSec = exported.length ? section(7, vec(exported.map(f => {
    const name = Array.from(new TextEncoder().encode(f.fn.name));
    return [...uleb(name.length), ...name, 0x00, ...uleb(fnIndex.get(f.fn.name))];
  }))) : [];
  const bodies = cfgModule.functions.map(f => {
    const { localOrder, bytes } = emitFunctionBody(f, cfgModule, fnIndex);
    const decls = localOrder.length
      ? [...uleb(1), ...uleb(localOrder.length), 0x7f]
      : [...uleb(0)];
    const code = [...decls, ...bytes, 0x0b];
    return [...uleb(code.length), ...code];
  });
  const codeSec = section(10, vec(bodies));
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...types, ...funcs, ...exportsSec, ...codeSec
  ]);
}

const watName = n => '$' + String(n).replace(/[^A-Za-z0-9_$]/g, '_');
function emitWAT(cfgModule) {
  const out = ['(module'];
  for (const f of cfgModule.functions) {
    const { localIndex, order } = collectLocals(f);
    out.push('  (func ' + watName(f.fn.name) +
      (f.fn.exported ? ' (export "' + f.fn.name + '")' : '') +
      (f.fn.params.length ? ' (param ' + f.fn.params.map(p => watName(p + '_1')).join(' ') + ')' : '') +
      ' (result i32)');
    for (const n of order) out.push('    (local ' + watName(n) + ' i32)');
    /* Mirror emission: reuse the statement walk in text mode. */
    const w = watWalk(f);
    out.push(...w.map(l => '    ' + l));
    out.push('  )');
  }
  out.push(')');
  return out.join('\n') + '\n';
}

function watWalk(f) {
  const lines = [];
  const get = v => watName(v);
  function emitInstrs(list) {
    for (const ins of list) {
      if (ins.removed) continue;
      const d = ins.ssa || ins.dst;
      switch (ins.op) {
        case 'const':
          lines.push('i32.const ' + ins.value);
          if (d) lines.push('local.set ' + get(d));
          break;
        case 'mov':
          lines.push('local.get ' + get(ins.a));
          if (d) lines.push('local.set ' + get(d));
          break;
        case 'bin':
          if (ins.sym === '&&' || ins.sym === '||') {
            lines.push('local.get ' + get(ins.a), 'i32.eqz', 'i32.eqz');
            lines.push('local.get ' + get(ins.b), 'i32.eqz', 'i32.eqz');
            lines.push(ins.sym === '&&' ? 'i32.and' : 'i32.or');
          } else {
            lines.push('local.get ' + get(ins.a));
            lines.push('local.get ' + get(ins.b));
            lines.push(WAT_OPS[ins.sym]);
          }
          lines.push('local.set ' + get(d));
          break;
        case 'un':
          if (ins.sym === '-') { lines.push('i32.const 0'); lines.push('local.get ' + get(ins.a)); lines.push('i32.sub'); }
          else { lines.push('local.get ' + get(ins.a)); lines.push('i32.eqz'); }
          lines.push('local.set ' + get(d));
          break;
        case 'call':
          for (const a of ins.args) lines.push('local.get ' + get(a));
          lines.push('call ' + watName(ins.name));
          if (d) lines.push('local.set ' + get(d));
          else lines.push('drop');
          break;
        default: lines.push(';; ' + ins.op);
      }
    }
  }
  function emitCopies(copies) {
    const real = copies.filter(c => c.from !== undefined && c.from !== null);
    for (const c of real) lines.push('local.get ' + get(c.from));
    for (let k = real.length - 1; k >= 0; k--) lines.push('local.set ' + get(real[k].to));
  }
  const joinCopies = (joinBlock, predId) =>
    joinBlock.phis.map(phi => ({ from: phi.args.get(predId), to: phi.ssa }));

  const deadStmt = s =>
    s.blockId !== undefined && f.blocks[s.blockId] && f.blocks[s.blockId].unreachable;

  function emitStmtList(stmts) { for (const s of stmts) emitStmt(s); }
  function emitStmt(s) {
    if (deadStmt(s)) return;
    switch (s.kind) {
      case 'let': case 'assign': case 'exprstmt':
        if (s.own) emitInstrs(s.own);
        return;
      case 'return':
        if (!s.own) return;
        emitInstrs(s.own);
        lines.push('local.get ' + get(f.blocks[s.blockId].term.value));
        lines.push('return');
        return;
      case 'if': {
        if (s.thenId === undefined) return;
        emitInstrs(s.own);
        lines.push('local.get ' + get(f.blocks[s.condId].term.cond));
        lines.push('if');
        emitStmtList(s.then);
        const join = f.blocks[s.joinId];
        if (s.thenEnd !== null) emitCopies(joinCopies(join, s.thenEnd));
        lines.push('else');
        if (s.else) emitStmtList(s.else);
        if (s.elseEnd !== null) emitCopies(joinCopies(join, s.elseEnd));
        lines.push('end');
        if (join.unreachable) lines.push('unreachable');
        return;
      }
      case 'while': {
        if (s.headId === undefined) return;
        const head = f.blocks[s.headId];
        const entryPred = head.preds.find(p => p !== s.bodyEnd);
        emitCopies(head.phis.map(phi => ({ from: phi.args.get(entryPred), to: phi.ssa })));
        lines.push('block');
        lines.push('loop');
        emitInstrs(s.own);
        lines.push('local.get ' + get(head.term.cond));
        lines.push('i32.eqz');
        lines.push('br_if 1');
        emitStmtList(s.body);
        if (s.bodyEnd !== null) {
          emitCopies(head.phis.map(phi => ({ from: phi.args.get(s.bodyEnd), to: phi.ssa })));
        }
        lines.push('br 0');
        lines.push('end');
        lines.push('end');
        return;
      }
      default: lines.push(';; ' + s.kind);
    }
  }
  emitStmtList(f.fn.body);
  const synth = f.blocks.find(b =>
    !b.unreachable && b.term && b.term.type === 'ret' && b.term.stmt === undefined);
  if (synth) {
    emitInstrs(synth.instrs.filter(i => i.stmt === undefined || i.synthetic));
    lines.push('local.get ' + get(synth.term.value));
    lines.push('return');
  }
  return lines;
}

/* ------------------------------------------------------------------ *
 * 10. Listing helpers
 * ------------------------------------------------------------------ */
function instrText(ins) {
  const d = (ins.ssa || ins.dst || '_') + ' = ';
  switch (ins.op) {
    case 'param': return d + 'param';
    case 'const': return d + ins.value;
    case 'mov': return d + ins.a;
    case 'un': return d + ins.sym + ins.a;
    case 'bin': return d + ins.a + ' ' + ins.sym + ' ' + ins.b;
    case 'call': return d + 'call ' + ins.name + '(' + ins.args.join(', ') + ')';
    default: return d + ins.op;
  }
}

function listCFG(f) {
  const lines = [];
  for (const b of f.blocks) {
    lines.push('block ' + b.id + ' ' + b.label +
      (b.unreachable ? ' [unreachable]' : '') +
      '  pred [' + b.preds.join(', ') + ']  succ [' + b.succs.join(', ') + ']');
    for (const phi of b.phis) {
      lines.push('  ' + phi.ssa + ' = phi ' +
        [...phi.args.entries()].map(([p, v]) => v + ' @b' + p).join(', '));
    }
    for (const ins of b.instrs) {
      if (ins.removed) continue;
      lines.push('  ' + instrText(ins));
    }
    if (b.term) {
      const t = b.term;
      lines.push('  ' + (t.type === 'br' ? 'br ' + t.cond + ' ? b' + t.then + ' : b' + t.else
        : t.type === 'jmp' ? 'jmp b' + t.target
        : t.type === 'ret' ? 'ret ' + t.value : t.type));
    }
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 11. compile: the whole pipeline in one call
 * ------------------------------------------------------------------ */
function compile(source, opts = {}) {
  try {
    return compileInner(source, opts);
  } catch (e) {
    /* Recursive descent runs out of JS stack on pathological nesting;
       surface a clean diagnostic instead of a raw RangeError. */
    if (e instanceof RangeError) throw new Error('program nesting too deep to compile');
    throw e;
  }
}

function compileInner(source, opts = {}) {
  const ast = parse(source);
  const cfgModule = buildCFG(ast);
  const preSSA = cfgModule.functions.map(f => listCFG(f));
  for (const f of cfgModule.functions) toSSA(f);
  const verifyErrors = [];
  for (const f of cfgModule.functions) verifyErrors.push(...verifySSA(f));
  if (verifyErrors.length) throw new Error('SSA verification failed: ' + verifyErrors.join('; '));
  const preOpt = cfgModule.functions.map(f => listCFG(f));
  /* The unoptimized baseline is emitted before any pass runs so the
     inspector can report exact binary savings per pass combination. */
  const unoptBytes = emitWasm(cfgModule);
  const unoptWat = emitWAT(cfgModule);
  const preCount = instrCount(cfgModule);
  const passes = normalizePasses(opts.passes !== undefined ? opts.passes : opts.level);
  const { stats, trace } = optimize(cfgModule, { passes });
  const postOpt = cfgModule.functions.map(f => listCFG(f));
  const postCount = instrCount(cfgModule);
  const bytes = emitWasm(cfgModule);
  const wat = emitWAT(cfgModule);
  return { ast, cfg: cfgModule, preSSA, preOpt, postOpt, stats, bytes, wat, verifyErrors,
    passes, passTrace: trace, unoptBytes, unoptWat, preCount, postCount };
}

/* ------------------------------------------------------------------ *
 * 12. Inspection APIs: CFG graphs, phi copies, diffs, state codec,
 *     fingerprints and the compilation-proof report
 * ------------------------------------------------------------------ */

/* Graph data for one function's control flow, dominator tree and
   dominance frontier, used by the SVG visualizer and the tests. */
function cfgGraph(f) {
  const idom = f.idom || [];
  const blocks = f.blocks.map(b => ({
    id: b.id, label: b.label, unreachable: !!b.unreachable,
    instrs: b.instrs.filter(i => !i.removed).length,
    phis: b.phis.length,
    preds: b.preds.slice(), succs: b.succs.slice(),
    idom: b.id === f.entry ? -1 : (idom[b.id] !== undefined ? idom[b.id] : -1)
  }));
  const edges = [];
  for (const b of f.blocks) {
    if (b.unreachable || !b.term) continue;
    if (b.term.type === 'br') {
      edges.push({ from: b.id, to: b.term.then, kind: 'true' });
      edges.push({ from: b.id, to: b.term.else, kind: 'false' });
    } else if (b.term.type === 'jmp') {
      edges.push({ from: b.id, to: b.term.target, kind: 'jmp' });
    }
  }
  const domEdges = [];
  for (const b of f.blocks) {
    if (b.unreachable || b.id === f.entry) continue;
    if (idom[b.id] >= 0) domEdges.push({ from: idom[b.id], to: b.id });
  }
  const df = {};
  if (f.df) {
    f.blocks.forEach((b, i) => { df[i] = [...(f.df[i] || [])]; });
  }
  return { entry: f.entry, fn: f.fn.name, blocks, edges, domEdges, df };
}

/* Phi copies per predecessor edge with their wasm locals. The emitter
   writes every local.get first, then the local.set list in reverse;
   getBytes and setBytes show the exact opcodes each copy contributes. */
function phiCopies(f) {
  const { localIndex } = collectLocals(f);
  const out = [];
  for (const b of f.blocks) {
    if (b.unreachable || !b.phis.length) continue;
    for (const p of b.preds) {
      const copies = b.phis.map(phi => {
        const from = phi.args.get(p);
        const has = from !== undefined && from !== null && localIndex.has(from);
        return {
          from: has ? from : null, to: phi.ssa,
          fromLocal: has ? localIndex.get(from) : null,
          toLocal: localIndex.get(phi.ssa),
          getBytes: has ? [0x20, ...uleb(localIndex.get(from))] : [],
          setBytes: [0x21, ...uleb(localIndex.get(phi.ssa))]
        };
      });
      out.push({ block: b.id, pred: p, copies });
    }
  }
  return out;
}

/* Minimal line diff over listing text (longest common subsequence),
   driving the pass-by-pass before/after inspector. */
function diffLines(aText, bText) {
  const a = String(aText).split('\n');
  const b = String(bText).split('\n');
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', x: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', x: a[i] }); i++; }
    else { ops.push({ t: '+', x: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: '-', x: a[i++] });
  while (j < m) ops.push({ t: '+', x: b[j++] });
  return ops;
}

/* FNV-1a fingerprint over the emitted bytes: a short deterministic
   identity for a compiled module in reports and share links. */
function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (const b of bytes) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return ('0000000' + h.toString(16)).slice(-8);
}

/* base64url without dependencies (btoa is absent in some engines). */
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(String(str));
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const x = ((bytes[i] || 0) << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    out += B64URL[(x >> 18) & 63] + B64URL[(x >> 12) & 63] +
      (i + 1 < bytes.length ? B64URL[(x >> 6) & 63] : '') +
      (i + 2 < bytes.length ? B64URL[x & 63] : '');
  }
  return out;
}
function b64urlDecode(str) {
  const s = String(str);
  if (!/^[A-Za-z0-9\-_]*$/.test(s) || s.length % 4 === 1) return null;
  const bytes = [];
  for (let i = 0; i < s.length; i += 4) {
    const c = [0, 1, 2, 3].map(k => i + k < s.length ? B64URL.indexOf(s[i + k]) : 0);
    const x = (c[0] << 18) | (c[1] << 12) | (c[2] << 6) | c[3];
    bytes.push((x >> 16) & 255);
    if (i + 2 < s.length) bytes.push((x >> 8) & 255);
    if (i + 3 < s.length) bytes.push(x & 255);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
  } catch (e) { return null; }
}

/* URL hash state: '#v1.s<preset|u<b64>>.p<mask>.t<tab>' encodes the
   source (a preset id, or base64url source text), the enabled pass
   bitmask and the active tab, so a refreshed or shared link restores
   the exact workbench state. */
const STATE_TABS = ['cfg', 'ssa', 'opt', 'passes', 'wat', 'bin', 'graph', 'verify'];
function encodeState(st) {
  const parts = ['v1'];
  const p = PRESETS.find(x => x.source === st.source);
  parts.push('s' + (p ? p.id : 'u' + b64urlEncode(st.source || '')));
  parts.push('p' + passMask(st.passes || OPT_LEVELS.O2));
  parts.push('t' + (STATE_TABS.includes(st.tab) ? st.tab : 'cfg'));
  return parts.join('.');
}
function decodeState(hash) {
  const h = String(hash || '').replace(/^#/, '');
  if (!h) return null;
  const parts = h.split('.');
  if (parts[0] !== 'v1') return null;
  const st = {};
  for (const part of parts.slice(1)) {
    const kind = part[0], v = part.slice(1);
    if (kind === 's') {
      if (v.startsWith('u')) {
        const src = b64urlDecode(v.slice(1));
        if (src === null) return null;
        st.source = src;
      } else {
        const p = PRESETS.find(x => x.id === v);
        if (!p) return null;
        st.preset = p.id;
        st.source = p.source;
      }
    } else if (kind === 'p') {
      const passes = maskPasses(parseInt(v, 10));
      if (passes === null) return null;
      st.passes = passes;
    } else if (kind === 't') {
      if (STATE_TABS.includes(v)) st.tab = v;
    }
  }
  return st;
}

/* Deterministic compilation-proof report: no timestamps, so compiling
   the same source twice yields identical JSON. `variants` maps level
   names to compile() results; `verify` is the app's differential
   outcome string; `matrix` is the per-level cross-check grid. */
function buildReport(input) {
  const c = input.compiled;
  const variants = {};
  for (const [lvl, v] of Object.entries(input.variants || {})) {
    const cnt = instrCount(v.cfg);
    variants[lvl] = {
      bytes: v.bytes.length, sha: fnv1a(v.bytes),
      instrs: cnt.instrs, phis: cnt.phis, passes: v.passes
    };
  }
  return {
    tool: 'ssa-wasm-forge',
    version: VERSION,
    activePasses: c.passes,
    bytes: c.bytes.length,
    sha: fnv1a(c.bytes),
    unoptimizedBytes: c.unoptBytes.length,
    unoptimizedSha: fnv1a(c.unoptBytes),
    byteSavings: c.unoptBytes.length - c.bytes.length,
    instrsBefore: c.preCount, instrsAfter: c.postCount,
    functions: c.cfg.functions.map(f => ({
      name: f.fn.name,
      params: f.fn.params.length,
      exported: f.fn.exported,
      blocks: f.blocks.filter(b => !b.unreachable).length
    })),
    optimization: c.stats,
    variants,
    verify: input.verify || '',
    matrix: input.matrix || [],
    validated: typeof WebAssembly !== 'undefined' ? WebAssembly.validate(c.bytes) : null
  };
}

/* ------------------------------------------------------------------ *
 * 13. Example programs
 * ------------------------------------------------------------------ */
const PRESETS = [
  {
    id: 'add', name: 'Add and fold',
    description: 'Constants fold and a dead computation disappears.',
    source: [
      'export function add(a, b) {',
      '  let bias = 3 + 4',
      '  return a + b + bias',
      '}',
      '',
      'export function bump(x) {',
      '  let dead = x * 999',
      '  return x + 1',
      '}'
    ].join('\n')
  },
  {
    id: 'max', name: 'If else phi',
    description: 'A join point that needs a phi node for m.',
    source: [
      'export function max(a, b) {',
      '  let m = 0',
      '  if a < b {',
      '    m = b',
      '  } else {',
      '    m = a',
      '  }',
      '  return m',
      '}'
    ].join('\n')
  },
  {
    id: 'sum', name: 'While loop phi',
    description: 'Loop carried accumulator and counter.',
    source: [
      'export function sum(n) {',
      '  let i = 0',
      '  let s = 0',
      '  while i < n {',
      '    s = s + i',
      '    i = i + 1',
      '  }',
      '  return s',
      '}'
    ].join('\n')
  },
  {
    id: 'fib', name: 'Recursive fib',
    description: 'Direct recursion through the call instruction.',
    source: [
      'export function fib(n) {',
      '  if n < 2 {',
      '    return n',
      '  }',
      '  return fib(n - 1) + fib(n - 2)',
      '}'
    ].join('\n')
  },
  {
    id: 'gcd', name: 'GCD loop',
    description: 'Euclid algorithm with a two variable loop phi.',
    source: [
      'export function gcd(a, b) {',
      '  while b != 0 {',
      '    let t = b',
      '    b = a % b',
      '    a = t',
      '  }',
      '  return a',
      '}'
    ].join('\n')
  },
  {
    id: 'sign', name: 'Absolute and sign',
    description: 'Nested branches and shared merge points.',
    source: [
      'export function abs(x) {',
      '  let r = x',
      '  if x < 0 {',
      '    r = 0 - x',
      '  }',
      '  return r',
      '}',
      '',
      'export function sign(x) {',
      '  let s = 0',
      '  if x > 0 {',
      '    s = 1',
      '  } else {',
      '    if x < 0 {',
      '      s = 0 - 1',
      '    }',
      '  }',
      '  return s',
      '}'
    ].join('\n')
  }
];

const VERSION = '1.1.0';

/* UMD tail: the same symbols are usable from Node (module.exports) and
   from a classic browser script (window.SSA). */
const SSA = { PASS_DEFS, OPT_LEVELS, PRESETS, VERSION, b64urlDecode, b64urlEncode, buildCFG, buildReport, cfgGraph, compile, decodeState, diffLines, emitWAT, emitWasm, encodeState, fnv1a, foldBin, instrCount, instrText, interpret, lex, listCFG, liveBlocks, maskPasses, normalizePasses, optimize, parse, passMask, phiCopies, sleb, toSSA, uleb, verifySSA };
if (typeof module !== 'undefined' && module.exports) module.exports = { PASS_DEFS, OPT_LEVELS, PRESETS, VERSION, b64urlDecode, b64urlEncode, buildCFG, buildReport, cfgGraph, compile, decodeState, diffLines, emitWAT, emitWasm, encodeState, fnv1a, foldBin, instrCount, instrText, interpret, lex, listCFG, liveBlocks, maskPasses, normalizePasses, optimize, parse, passMask, phiCopies, sleb, toSSA, uleb, verifySSA };
if (typeof window !== 'undefined') window.SSA = SSA;
if (typeof globalThis !== 'undefined' && typeof window === 'undefined') globalThis.SSA = SSA;
})();
