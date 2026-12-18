import { CompileError, esc } from '../core/util.js';

// =====================================================================
//  小さなハードウェア記述言語 (HDL)
//  - 1bit 信号とバス (最大 32bit)、モジュール階層、レジスタ、RAM / ROM
//  - コンパイル時にモジュールを平坦化し、組合せ回路をトポロジカル順に並べ、
//    評価関数を JavaScript に変換して高速に実行する
// =====================================================================

const MAX_W = 32;
const MAX_DEPTH = 24;
const MAX_MEM = 4096;
const BUILTIN = { nand: 2, nor: 2, xnor: 2, mux: 3, maj: 3 };
const KEYWORDS = new Set(['and', 'or', 'xor', 'not', 'when', 'module', 'end', 'input', 'output', 'wire', 'reg', 'ram', 'rom', 'write', 'print', 'printc', 'stop', 'show']);

const maskOf = (w) => (w >= 32 ? 0xffffffff : 2 ** w - 1);
const fit = (v, w) => (w >= 32 ? v >>> 0 : v & maskOf(w));
const bitsFor = (v) => Math.max(1, Math.ceil(Math.log2(v + 1)));

// ---------------------------------------------------------------- 字句解析
function lex(src, line) {
  const toks = [];
  const re = /\s*(?:(\d+'[bdhBDH][0-9a-fA-F_]+)|(0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d+)|([A-Za-z_]\w*)|(==|!=|<=|>=|<<|>>|&&|\|\||->|[!~&|^+\-<>?:()[\]{},.=*]))/y;
  let i = 0;
  const s = src.trimEnd();
  while (i < s.length) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) throw new CompileError(`字句エラー: "${s.slice(i).trim().slice(0, 12)}"`, line);
    i = re.lastIndex;
    if (m[1]) {
      const [, size, base, digits] = m[1].match(/^(\d+)'([bdhBDH])(.+)$/);
      const radix = { b: 2, d: 10, h: 16 }[base.toLowerCase()];
      const w = +size;
      if (w < 1 || w > MAX_W) throw new CompileError(`ビット幅は 1〜${MAX_W} です: ${m[1]}`, line);
      toks.push({ t: 'num', v: fit(parseInt(digits.replace(/_/g, ''), radix), w), w, raw: m[1] });
    } else if (m[2]) {
      const raw = m[2].replace(/_/g, '');
      const v = /^0[xX]/.test(raw) ? parseInt(raw.slice(2), 16) : /^0[bB]/.test(raw) ? parseInt(raw.slice(2), 2) : parseInt(raw, 10);
      if (v > 0xffffffff) throw new CompileError(`数値が 32bit を超えています: ${m[2]}`, line);
      toks.push({ t: 'num', v, w: null, raw: m[2] });
    } else if (m[3]) toks.push({ t: 'id', v: m[3] });
    else toks.push({ t: 'op', v: m[4] });
  }
  return toks;
}

class Parser {
  constructor(toks, line) {
    this.toks = toks;
    this.p = 0;
    this.line = line;
  }
  peek(k = 0) {
    return this.toks[this.p + k];
  }
  is(v, k = 0) {
    const t = this.peek(k);
    return !!t && (t.t === 'op' || t.t === 'id') && t.v === v;
  }
  eat(v) {
    if (this.is(v)) {
      this.p++;
      return true;
    }
    return false;
  }
  expect(v) {
    if (!this.eat(v)) this.fail(`"${v}" が必要です`);
  }
  fail(msg) {
    const t = this.peek();
    throw new CompileError(`${msg} (位置: ${t ? t.raw ?? t.v : '行末'})`, this.line);
  }
  ident() {
    const t = this.peek();
    if (!t || t.t !== 'id' || KEYWORDS.has(t.v.toLowerCase())) this.fail('名前が必要です');
    this.p++;
    return t.v;
  }
  num() {
    const t = this.peek();
    if (!t || t.t !== 'num') this.fail('数値が必要です');
    this.p++;
    return t;
  }
  done() {
    if (this.p < this.toks.length) this.fail('余分な記述があります');
  }
  /** 名前[幅] */
  width() {
    if (!this.eat('[')) return 1;
    const w = this.num().v;
    this.expect(']');
    if (w < 1 || w > MAX_W) throw new CompileError(`ビット幅は 1〜${MAX_W} です`, this.line);
    return w;
  }

  // ---- 式: 三項 < | < ^ < & < 比較 < シフト < 加減 < 単項 < 後置
  expr() {
    const c = this.or();
    if (this.eat('?')) {
      const a = this.expr();
      this.expect(':');
      const b = this.expr();
      return { k: 'tern', c, a, b };
    }
    return c;
  }
  binLevel(next, ops) {
    let l = next();
    for (;;) {
      const t = this.peek();
      const op = t && (t.t === 'op' || t.t === 'id') ? ops[t.v.toLowerCase?.() ?? t.v] ?? ops[t.v] : undefined;
      if (!op) return l;
      this.p++;
      l = { k: 'bin', op, a: l, b: next() };
    }
  }
  or() {
    return this.binLevel(() => this.xor(), { '|': 'or', '||': 'or', or: 'or' });
  }
  xor() {
    return this.binLevel(() => this.and(), { '^': 'xor', xor: 'xor' });
  }
  and() {
    return this.binLevel(() => this.cmp(), { '&': 'and', '&&': 'and', and: 'and' });
  }
  cmp() {
    const l = this.shift();
    const ops = { '==': 'eq', '!=': 'ne', '<': 'lt', '>': 'gt', '<=': 'le', '>=': 'ge' };
    const t = this.peek();
    if (t && t.t === 'op' && ops[t.v]) {
      this.p++;
      return { k: 'bin', op: ops[t.v], a: l, b: this.shift() };
    }
    return l;
  }
  shift() {
    return this.binLevel(() => this.add(), { '<<': 'shl', '>>': 'shr' });
  }
  add() {
    return this.binLevel(() => this.unary(), { '+': 'add', '-': 'sub' });
  }
  unary() {
    if (this.eat('!') || this.eat('~') || this.eat('not')) return { k: 'not', a: this.unary() };
    if (this.eat('-')) return { k: 'neg', a: this.unary() };
    return this.postfix();
  }
  postfix() {
    let e = this.primary();
    for (;;) {
      if (this.eat('[')) {
        const hi = this.expr();
        if (this.eat(':')) {
          const lo = this.expr();
          this.expect(']');
          if (hi.k !== 'c' || lo.k !== 'c') this.fail('範囲指定 [上:下] は定数で書いてください');
          if (hi.v < lo.v) this.fail('範囲指定は [上位:下位] の順です');
          e = { k: 'slice', a: e, hi: hi.v, lo: lo.v };
        } else {
          this.expect(']');
          e = { k: 'idx', a: e, i: hi };
        }
      } else if (this.is('.') && this.peek(1)?.t === 'id') {
        this.p++;
        e = { k: 'dot', a: e, field: this.ident() };
      } else return e;
    }
  }
  primary() {
    const t = this.peek();
    if (!t) this.fail('式が途中で終わっています');
    if (t.t === 'num') {
      this.p++;
      return { k: 'c', v: t.v, w: t.w };
    }
    if (this.eat('(')) {
      const e = this.expr();
      this.expect(')');
      return e;
    }
    if (this.eat('{')) {
      // {n{expr}} 複製 / {a, b, c} 連結
      if (this.peek()?.t === 'num' && this.is('{', 1)) {
        const n = this.num().v;
        this.expect('{');
        const e = this.expr();
        this.expect('}');
        this.expect('}');
        if (n < 1 || n > MAX_W) this.fail('複製回数が不正です');
        return { k: 'cat', parts: Array(n).fill(e) };
      }
      const parts = [this.expr()];
      while (this.eat(',')) parts.push(this.expr());
      this.expect('}');
      return { k: 'cat', parts };
    }
    if (t.t === 'id' && !KEYWORDS.has(t.v.toLowerCase())) {
      this.p++;
      if (this.eat('(')) {
        const args = [];
        if (!this.is(')')) {
          args.push(this.expr());
          while (this.eat(',')) args.push(this.expr());
        }
        this.expect(')');
        return { k: 'call', name: t.v, args };
      }
      return { k: 'ref', n: t.v };
    }
    this.fail('式を解釈できません');
  }
}

// ------------------------------------------------------------ 文の構文解析
function joinLines(code) {
  const out = [];
  let buf = null;
  code.split(/\r?\n/).forEach((raw, i) => {
    const text = raw.replace(/(#|\/\/).*$/, '').trim();
    if (buf) {
      buf.text += ' ' + text;
    } else if (text) buf = { text, no: i + 1 };
    if (buf && !/[,({]$/.test(buf.text)) {
      out.push(buf);
      buf = null;
    }
  });
  if (buf) out.push(buf);
  return out;
}

function parseProgram(code) {
  const top = { name: '(top)', ins: [], outs: [], body: [], line: 1 };
  const modules = new Map();
  let cur = top;
  for (const { text, no } of joinLines(code)) {
    const P = new Parser(lex(text, no), no);
    const kw = P.peek()?.t === 'id' ? P.peek().v.toLowerCase() : null;
    const st = { line: no };
    if (kw === 'module') {
      if (cur !== top) throw new CompileError('module の中に module は書けません (end を忘れていませんか)', no);
      P.p++;
      const name = P.ident();
      if (modules.has(name) || BUILTIN[name.toLowerCase()]) throw new CompileError(`モジュール名 "${name}" が重複しています`, no);
      const params = () => {
        const list = [];
        P.expect('(');
        if (!P.is(')')) {
          do list.push({ name: P.ident(), w: P.width() });
          while (P.eat(','));
        }
        P.expect(')');
        return list;
      };
      const ins = params();
      let outs = [];
      if (P.eat('->')) {
        if (P.is('(')) outs = params();
        else outs = [{ name: P.ident(), w: P.width() }];
      }
      P.done();
      if (!outs.length) throw new CompileError('モジュールには出力が必要です: module 名前(入力) -> (出力)', no);
      cur = { name, ins, outs, body: [], line: no };
      modules.set(name, cur);
      continue;
    }
    if (kw === 'end') {
      if (cur === top) throw new CompileError('対応する module がない end です', no);
      P.p++;
      P.done();
      cur = top;
      continue;
    }
    if (kw === 'input') {
      if (cur !== top) throw new CompileError('module の入力はヘッダで宣言します', no);
      P.p++;
      do {
        const name = P.ident();
        const w = P.width();
        let init = 0;
        let pattern = null;
        if (P.eat('(')) {
          init = P.num().v;
          P.expect(')');
        }
        if (P.eat('=')) {
          pattern = P.num().raw;
          if (w !== 1 || !/^[01]+$/.test(pattern)) throw new CompileError('パターン指定は 1bit 入力に 0/1 の列で書きます (例: = 0110)', no);
        }
        top.body.push({ k: 'input', name, w, init: fit(init, w), pattern, line: no });
      } while (P.eat(','));
      P.done();
      continue;
    }
    if (kw === 'wire' || kw === 'output') {
      P.p++;
      if (kw === 'output' && cur !== top) throw new CompileError('module の出力はヘッダで宣言し、「名前 = 式」で代入します', no);
      Object.assign(st, { k: kw, name: P.ident(), w: P.width() });
      P.expect('=');
      st.expr = P.expr();
    } else if (kw === 'reg') {
      P.p++;
      Object.assign(st, { k: 'reg', name: P.ident(), w: P.width(), init: 0 });
      if (P.eat('(')) {
        st.init = P.num().v;
        P.expect(')');
      }
      st.init = fit(st.init, st.w);
      P.expect('=');
      st.expr = P.expr();
    } else if (kw === 'ram' || kw === 'rom') {
      P.p++;
      st.k = 'mem';
      st.rom = kw === 'rom';
      st.name = P.ident();
      P.expect('[');
      st.depth = P.num().v;
      P.expect(']');
      st.w = P.width();
      if (st.depth < 1 || st.depth > MAX_MEM) throw new CompileError(`メモリの深さは 1〜${MAX_MEM} です`, no);
      st.init = [];
      if (P.eat('=')) {
        const braced = P.eat('{');
        do st.init.push(fit(P.num().v, st.w));
        while (P.eat(','));
        if (braced) P.expect('}');
        if (st.init.length > st.depth) throw new CompileError(`初期値が ${st.depth} 個を超えています`, no);
      }
    } else if (kw === 'write') {
      P.p++;
      st.k = 'write';
      st.mem = P.ident();
      P.expect('[');
      st.addr = P.expr();
      P.expect(']');
      P.expect('=');
      st.data = P.expr();
      st.en = P.eat('when') ? P.expr() : { k: 'c', v: 1, w: 1 };
    } else if (kw === 'print' || kw === 'printc') {
      P.p++;
      Object.assign(st, { k: 'print', char: kw === 'printc', expr: P.expr() });
      st.en = P.eat('when') ? P.expr() : { k: 'c', v: 1, w: 1 };
    } else if (kw === 'stop') {
      P.p++;
      P.expect('when');
      Object.assign(st, { k: 'stop', expr: P.expr() });
    } else if (kw === 'show') {
      P.p++;
      if (cur !== top) throw new CompileError('show はトップレベルにのみ書けます', no);
      st.k = 'show';
      st.name = P.ident();
      P.expect('=');
      st.parts = [P.expr()];
      while (P.peek()) {
        P.eat(',');
        st.parts.push(P.expr());
      }
    } else if (P.peek()?.t === 'id' && P.is('=', 1)) {
      st.k = 'assign';
      st.name = P.ident();
      P.expect('=');
      st.expr = P.expr();
    } else throw new CompileError(`解釈できない行です: "${text}"`, no);
    P.done();
    cur.body.push(st);
  }
  if (cur !== top) throw new CompileError(`module ${cur.name} が end で閉じていません`, cur.line);
  return { top, modules };
}

// ---------------------------------------------------------------- 展開
function elaborate(prog) {
  const nets = new Map(); // gname -> {w, kind, expr, init, pattern, line, scope}
  const mems = new Map(); // gname -> {depth, w, init, rom, line}
  const writes = [];
  const prints = [];
  const stops = [];
  const shows = [];
  const instances = []; // {path, mod}
  let anon = 0;

  const declNet = (g, info) => {
    if (nets.has(g) || mems.has(g)) throw new CompileError(`"${g}" が重複して宣言されています`, info.line);
    nets.set(g, info);
  };

  function instantiate(mod, path, line, depth) {
    if (depth > MAX_DEPTH) throw new CompileError(`モジュールの入れ子が深すぎます (再帰していませんか): ${mod.name}`, line);
    instances.push({ path, mod: mod.name, depth });
    for (const p of mod.ins) declNet(path + p.name, { w: p.w, kind: 'port', expr: null, line, scope: path });
    for (const p of mod.outs) declNet(path + p.name, { w: p.w, kind: 'port', expr: null, line, scope: path, out: true });
  }

  function scopeBody(mod, path, depth, isTop) {
    // pass 1: 宣言
    const scope = new Map();
    if (!isTop) {
      for (const p of mod.ins) scope.set(p.name, { k: 'net', g: path + p.name, input: true });
      for (const p of mod.outs) scope.set(p.name, { k: 'net', g: path + p.name, output: true });
    }
    const pendingInst = [];
    for (const st of mod.body) {
      const local = st.name;
      if (['input', 'wire', 'output', 'reg', 'mem'].includes(st.k) && scope.has(local)) throw new CompileError(`"${local}" が重複して宣言されています`, st.line);
      if (st.k === 'input') {
        declNet(path + local, { w: st.w, kind: 'input', init: st.init, pattern: st.pattern, line: st.line, scope: path });
        scope.set(local, { k: 'net', g: path + local });
      } else if (st.k === 'wire' || st.k === 'output') {
        declNet(path + local, { w: st.w, kind: st.k, expr: null, line: st.line, scope: path });
        scope.set(local, { k: 'net', g: path + local });
      } else if (st.k === 'reg') {
        declNet(path + local, { w: st.w, kind: 'reg', init: st.init, line: st.line, scope: path });
        scope.set(local, { k: 'net', g: path + local });
      } else if (st.k === 'mem') {
        if (nets.has(path + local) || mems.has(path + local)) throw new CompileError(`"${local}" が重複して宣言されています`, st.line);
        mems.set(path + local, { depth: st.depth, w: st.w, init: st.init, rom: st.rom, line: st.line });
        scope.set(local, { k: 'mem', g: path + local });
      } else if (st.k === 'assign' && !scope.has(local) && st.expr.k === 'call' && prog.modules.has(st.expr.name)) {
        // u = mod(...)  はインスタンス生成
        const m = prog.modules.get(st.expr.name);
        const ipath = path + local + '.';
        instantiate(m, ipath, st.line, depth + 1);
        scope.set(local, { k: 'inst', path: ipath, mod: m });
        pendingInst.push({ m, ipath, args: st.expr.args, line: st.line });
        st.isInst = true;
      }
    }

    // pass 2: 式の解決
    const resolve = (e, line) => {
      switch (e.k) {
        case 'c':
          return e;
        case 'ref': {
          const s = scope.get(e.n);
          if (!s) throw new CompileError(`未定義の信号: ${e.n}`, line);
          if (s.k === 'net') return { k: 'ref', g: s.g };
          if (s.k === 'inst') {
            if (s.mod.outs.length !== 1) throw new CompileError(`${e.n} は出力が複数あります。${e.n}.${s.mod.outs[0].name} のように指定してください`, line);
            return { k: 'ref', g: s.path + s.mod.outs[0].name };
          }
          throw new CompileError(`${e.n} はメモリです。${e.n}[アドレス] で読み出します`, line);
        }
        case 'dot': {
          let target;
          if (e.a.k === 'ref') {
            const s = scope.get(e.a.n);
            if (!s || s.k !== 'inst') throw new CompileError(`${e.a.n} はモジュールのインスタンスではありません`, line);
            target = s;
          } else if (e.a.k === 'call') target = callInst(e.a, line);
          else throw new CompileError('"." はインスタンスの出力にのみ使えます', line);
          if (!target.mod.outs.some((o) => o.name === e.field)) throw new CompileError(`${target.mod.name} に出力 ${e.field} はありません`, line);
          return { k: 'ref', g: target.path + e.field };
        }
        case 'call': {
          const b = BUILTIN[e.name.toLowerCase()];
          if (b !== undefined) {
            if (e.args.length !== b) throw new CompileError(`${e.name} の引数は ${b} 個です`, line);
            return { k: 'fn', name: e.name.toLowerCase(), args: e.args.map((a) => resolve(a, line)) };
          }
          const inst = callInst(e, line);
          if (inst.mod.outs.length !== 1) throw new CompileError(`${e.name} は出力が複数あります。${e.name}(...).${inst.mod.outs[0].name} のように指定してください`, line);
          return { k: 'ref', g: inst.path + inst.mod.outs[0].name };
        }
        case 'idx': {
          if (e.a.k === 'ref' && scope.get(e.a.n)?.k === 'mem') return { k: 'mem', g: scope.get(e.a.n).g, addr: resolve(e.i, line) };
          return { k: 'idx', a: resolve(e.a, line), i: resolve(e.i, line) };
        }
        case 'slice':
          return { ...e, a: resolve(e.a, line) };
        case 'not':
        case 'neg':
          return { k: e.k, a: resolve(e.a, line) };
        case 'bin':
          return { k: 'bin', op: e.op, a: resolve(e.a, line), b: resolve(e.b, line) };
        case 'tern':
          return { k: 'tern', c: resolve(e.c, line), a: resolve(e.a, line), b: resolve(e.b, line) };
        case 'cat':
          return { k: 'cat', parts: e.parts.map((p) => resolve(p, line)) };
      }
      throw new CompileError('内部エラー: 未知の式', line);
    };
    const callInst = (e, line) => {
      const m = prog.modules.get(e.name);
      if (!m) throw new CompileError(`未定義のモジュール/関数: ${e.name}`, line);
      const ipath = `${path}_${e.name}${anon++}.`;
      instantiate(m, ipath, line, depth + 1);
      bindPorts(m, ipath, e.args, line);
      return { path: ipath, mod: m };
    };
    const bindPorts = (m, ipath, args, line) => {
      if (args.length !== m.ins.length) throw new CompileError(`${m.name} の入力は ${m.ins.length} 個です (${m.ins.map((p) => p.name).join(', ')})`, line);
      m.ins.forEach((p, i) => (nets.get(ipath + p.name).expr = resolve(args[i], line)));
      scopeBody(m, ipath, depth + 1, false);
    };

    for (const st of mod.body) {
      const L = st.line;
      if (st.k === 'wire' || st.k === 'output') nets.get(path + st.name).expr = resolve(st.expr, L);
      else if (st.k === 'reg') nets.get(path + st.name).next = resolve(st.expr, L);
      else if (st.k === 'write') {
        const s = scope.get(st.mem);
        if (s?.k !== 'mem') throw new CompileError(`${st.mem} は ram ではありません`, L);
        if (mems.get(s.g).rom) throw new CompileError(`${st.mem} は rom なので書き込めません`, L);
        writes.push({ g: s.g, addr: resolve(st.addr, L), data: resolve(st.data, L), en: resolve(st.en, L), line: L });
      } else if (st.k === 'print') prints.push({ expr: resolve(st.expr, L), en: resolve(st.en, L), char: st.char, scope: path, line: L });
      else if (st.k === 'stop') stops.push({ expr: resolve(st.expr, L), line: L });
      else if (st.k === 'show') shows.push({ name: st.name, parts: st.parts.map((p) => resolve(p, L)), line: L });
      else if (st.k === 'assign' && !st.isInst) {
        const s = scope.get(st.name);
        if (!s || s.k !== 'net' || !s.output) {
          throw new CompileError(
            isTop ? `"${st.name}" への代入: 宣言 (wire / output / reg) が必要です` : `"${st.name}" はこのモジュールの出力ではありません (内部信号は wire で宣言)`,
            L,
          );
        }
        const n = nets.get(s.g);
        if (n.expr) throw new CompileError(`出力 ${st.name} への代入が重複しています`, L);
        n.expr = resolve(st.expr, L);
      }
    }
    for (const pi of pendingInst) bindPorts(pi.m, pi.ipath, pi.args, pi.line);
    if (!isTop) {
      for (const o of mod.outs) {
        if (!nets.get(path + o.name).expr) throw new CompileError(`モジュール ${mod.name} の出力 ${o.name} に代入されていません`, mod.line);
      }
    }
  }

  scopeBody(prog.top, '', 0, true);
  return { nets, mems, writes, prints, stops, shows, instances };
}

// --------------------------------------------------------- 幅と JS 生成
function compileCircuit(code) {
  const prog = parseProgram(code);
  const E = elaborate(prog);
  const names = [...E.nets.keys()];
  const index = new Map(names.map((n, i) => [n, i]));
  const memNames = [...E.mems.keys()];
  const memIndex = new Map(memNames.map((n, i) => [n, i]));
  let gateCount = 0;

  const width = (e) => {
    switch (e.k) {
      case 'c':
        return e.w ?? bitsFor(e.v);
      case 'ref':
        return E.nets.get(e.g).w;
      case 'mem':
        return E.mems.get(e.g).w;
      case 'not':
      case 'neg':
        return width(e.a);
      case 'bin':
        if (['eq', 'ne', 'lt', 'gt', 'le', 'ge'].includes(e.op)) return 1;
        if (e.op === 'shl' || e.op === 'shr') return width(e.a);
        return Math.max(width(e.a), width(e.b));
      case 'tern':
        return Math.max(width(e.a), width(e.b));
      case 'idx':
        return 1;
      case 'slice':
        return e.hi - e.lo + 1;
      case 'cat':
        return e.parts.reduce((s, p) => s + width(p), 0);
      case 'fn':
        return e.name === 'mux' ? Math.max(width(e.args[1]), width(e.args[2])) : e.name === 'maj' ? Math.max(...e.args.map(width)) : Math.max(width(e.args[0]), width(e.args[1]));
    }
    return 1;
  };
  const M = (code, w) => (w >= 32 ? `((${code})>>>0)` : `((${code})&${maskOf(w)})`);

  const gen = (e, line) => {
    switch (e.k) {
      case 'c':
        return String(e.v);
      case 'ref':
        return `V[${index.get(e.g)}]`;
      case 'mem': {
        const m = E.mems.get(e.g);
        return `(R[${memIndex.get(e.g)}][(${gen(e.addr, line)})%${m.depth}])`;
      }
      case 'not':
        gateCount += width(e);
        return M(`~${gen(e.a, line)}`, width(e));
      case 'neg':
        return M(`-${gen(e.a, line)}`, width(e));
      case 'bin': {
        const a = gen(e.a, line);
        const b = gen(e.b, line);
        const w = width(e);
        switch (e.op) {
          case 'and':
            gateCount += w;
            return M(`${a}&${b}`, w);
          case 'or':
            gateCount += w;
            return M(`${a}|${b}`, w);
          case 'xor':
            gateCount += w;
            return M(`${a}^${b}`, w);
          case 'add':
            return M(`${a}+${b}`, w);
          case 'sub':
            return M(`${a}-${b}`, w);
          case 'shl':
            return M(`(${b})>=32?0:${a}<<${b}`, w);
          case 'shr':
            return `((${b})>=32?0:${a}>>>${b})`;
          case 'eq':
            return `(${a}===${b}?1:0)`;
          case 'ne':
            return `(${a}!==${b}?1:0)`;
          case 'lt':
            return `(${a}<${b}?1:0)`;
          case 'gt':
            return `(${a}>${b}?1:0)`;
          case 'le':
            return `(${a}<=${b}?1:0)`;
          case 'ge':
            return `(${a}>=${b}?1:0)`;
        }
        break;
      }
      case 'tern':
        return `(${gen(e.c, line)}?${gen(e.a, line)}:${gen(e.b, line)})`;
      case 'idx': {
        const w = width(e.a);
        if (e.i.k === 'c' && e.i.v >= w) throw new CompileError(`ビット ${e.i.v} は範囲外です (幅 ${w})`, line);
        return `((${gen(e.a, line)}>>>${gen(e.i, line)})&1)`;
      }
      case 'slice': {
        const w = width(e.a);
        if (e.hi >= w) throw new CompileError(`範囲 [${e.hi}:${e.lo}] が幅 ${w} を超えています`, line);
        return M(`${gen(e.a, line)}>>>${e.lo}`, e.hi - e.lo + 1);
      }
      case 'cat': {
        let shift = 0;
        const terms = [];
        for (let i = e.parts.length - 1; i >= 0; i--) {
          const p = e.parts[i];
          const w = width(p);
          terms.push(shift ? `${M(gen(p, line), w)}*${2 ** shift}` : M(gen(p, line), w));
          shift += w;
        }
        if (shift > MAX_W) throw new CompileError(`連結の結果が ${MAX_W}bit を超えています`, line);
        return `(${terms.join('+')})`;
      }
      case 'fn': {
        const a = e.args.map((x) => gen(x, line));
        const w = width(e);
        gateCount += w;
        if (e.name === 'nand') return M(`~(${a[0]}&${a[1]})`, w);
        if (e.name === 'nor') return M(`~(${a[0]}|${a[1]})`, w);
        if (e.name === 'xnor') return M(`~(${a[0]}^${a[1]})`, w);
        if (e.name === 'mux') return `(${a[0]}?${a[2]}:${a[1]})`;
        return M(`(${a[0]}&${a[1]})|(${a[0]}&${a[2]})|(${a[1]}&${a[2]})`, w);
      }
    }
    throw new CompileError('内部エラー: コード生成', line);
  };

  // 組合せ回路の依存関係とトポロジカルソート
  const comb = names.filter((n) => {
    const k = E.nets.get(n).kind;
    return k !== 'input' && k !== 'reg';
  });
  const refsOf = (e, out = new Set()) => {
    if (!e || typeof e !== 'object') return out;
    if (e.k === 'ref') out.add(e.g);
    for (const key of ['a', 'b', 'c', 'i', 'addr']) if (e[key]) refsOf(e[key], out);
    for (const key of ['parts', 'args']) if (e[key]) e[key].forEach((x) => refsOf(x, out));
    return out;
  };
  const order = [];
  const state = new Map();
  const visit = (n, chain) => {
    const st = state.get(n);
    if (st === 2) return;
    const net = E.nets.get(n);
    if (st === 1) throw new CompileError(`組合せ回路にループがあります: ${[...chain, n].join(' → ')} (状態を持たせるには reg を使います)`, net.line);
    state.set(n, 1);
    for (const r of refsOf(net.expr)) {
      const k = E.nets.get(r).kind;
      if (k !== 'input' && k !== 'reg') visit(r, [...chain, n]);
    }
    state.set(n, 2);
    order.push(n);
  };
  comb.forEach((n) => visit(n, []));

  // 評価関数を生成
  const body = order.map((n) => {
    const net = E.nets.get(n);
    if (!net.expr) throw new CompileError(`信号 ${n} が駆動されていません`, net.line);
    return `V[${index.get(n)}]=${M(gen(net.expr, net.line), net.w)};`;
  });
  const regs = names.filter((n) => E.nets.get(n).kind === 'reg');
  const regBody = regs.map((n, k) => {
    const net = E.nets.get(n);
    return `N[${k}]=${M(gen(net.next, net.line), net.w)};`;
  });
  const writeBody = E.writes.map((w, k) => `W[${k}]=(${gen(w.en, w.line)})?[${gen(w.addr, w.line)},${M(gen(w.data, w.line), E.mems.get(w.g).w)}]:null;`);
  const printBody = E.prints.map((p, k) => `P[${k}]=(${gen(p.en, p.line)})?${gen(p.expr, p.line)}:null;`);
  const stopBody = E.stops.map((s) => `if(${gen(s.expr, s.line)})return 1;`);
  const showBody = E.shows.map((s, k) => `S[${k}]=${gen({ k: 'cat', parts: s.parts }, s.line)};`);
  const fn = (args, code) => new Function(...args, `"use strict";${code}`);

  return {
    E,
    names,
    index,
    memNames,
    memIndex,
    regs,
    gateCount,
    settle: fn(['V', 'R'], body.join('\n')),
    nextRegs: fn(['V', 'R', 'N'], regBody.join('\n')),
    writesFn: fn(['V', 'R', 'W'], writeBody.join('\n')),
    printsFn: fn(['V', 'R', 'P'], printBody.join('\n')),
    stopFn: fn(['V', 'R'], stopBody.join('\n') + 'return 0;'),
    showFn: fn(['V', 'R', 'S'], showBody.join('\n')),
    showWidths: E.shows.map((s) => width({ k: 'cat', parts: s.parts })),
  };
}

export function compileLogic(code) {
  const c = compileCircuit(code);
  if (!c.names.length && !c.memNames.length) throw new CompileError('回路が空です');
  return c;
}

// ---------------------------------------------------------------- 実行
const fmtBin = (v, w) => v.toString(2).padStart(w, '0');
const fmtHex = (v, w) => '0x' + v.toString(16).toUpperCase().padStart(Math.ceil(w / 4), '0');

class LogicCircuit {
  constructor(c) {
    this.c = c;
    const { E } = c;
    this.V = new Float64Array(c.names.length);
    c.names.forEach((n, i) => {
      const net = E.nets.get(n);
      if (net.kind === 'input') this.V[i] = net.pattern ? +net.pattern[0] : net.init;
      if (net.kind === 'reg') this.V[i] = net.init;
    });
    this.R = c.memNames.map((m) => {
      const mem = E.mems.get(m);
      const arr = new Float64Array(mem.depth);
      mem.init.forEach((v, i) => (arr[i] = v));
      return arr;
    });
    this.N = new Float64Array(c.regs.length);
    this.W = new Array(E.writes.length);
    this.P = new Array(E.prints.length);
    this.S = new Array(E.shows.length);
    this.lastWrites = new Map();
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.line = null;
    this.wave = [];
    this.topInputs = c.names.filter((n) => E.nets.get(n).kind === 'input');
    this.topRegs = c.names.filter((n) => E.nets.get(n).kind === 'reg' && !n.includes('.'));
    this.topOutputs = c.names.filter((n) => E.nets.get(n).kind === 'output');
    this.topWires = c.names.filter((n) => E.nets.get(n).kind === 'wire' && !n.includes('.'));
    this.settle();
    this.record();
    const seq = c.regs.length || c.memNames.some((m) => !E.mems.get(m).rom);
    this.sequential = seq;
    this.status = seq ? 'クロック 0' : '組合せ回路 (入力を変えると即座に反映)';
  }
  get(name) {
    return this.V[this.c.index.get(name)];
  }
  set(name, v) {
    const i = this.c.index.get(name);
    this.V[i] = fit(v, this.c.E.nets.get(name).w);
    this.settle();
  }
  // 旧 API 互換 (テストなど)
  get env() {
    return new Proxy({}, { get: (_, k) => this.get(k), set: (_, k, v) => (this.V[this.c.index.get(k)] = v, true) });
  }
  settle() {
    this.c.settle(this.V, this.R);
    this.c.showFn(this.V, this.R, this.S);
  }
  get p() {
    return { shows: this.c.E.shows.map((s, k) => ({ ...s, k })) };
  }
  showValue(s) {
    return this.S[s.k ?? this.c.E.shows.indexOf(s)];
  }
  waveSignals() {
    return [...this.topInputs, ...this.topRegs, ...this.topOutputs].slice(0, 16);
  }
  record() {
    this.wave.push(this.waveSignals().map((n) => this.get(n)));
    if (this.wave.length > 40) this.wave.shift();
  }
  step() {
    if (this.halted) return;
    const c = this.c;
    // クロックの立ち上がり: 現在の値で次状態・書き込み・出力を決め、同時に更新する
    c.nextRegs(this.V, this.R, this.N);
    c.writesFn(this.V, this.R, this.W);
    c.printsFn(this.V, this.R, this.P);
    const stop = c.stopFn(this.V, this.R);
    this.P.forEach((v, k) => {
      if (v === null) return;
      this.output += c.E.prints[k].char ? String.fromCharCode(v) : `${v}\n`;
    });
    c.regs.forEach((n, k) => (this.V[c.index.get(n)] = this.N[k]));
    this.lastWrites.clear();
    this.W.forEach((w, k) => {
      if (!w) return;
      const g = c.E.writes[k].g;
      const mi = c.memIndex.get(g);
      const a = w[0] % this.R[mi].length;
      this.R[mi][a] = w[1];
      this.lastWrites.set(g, a);
    });
    this.stepCount++;
    for (const n of this.topInputs) {
      const net = c.E.nets.get(n);
      if (net.pattern) this.V[c.index.get(n)] = +net.pattern[this.stepCount % net.pattern.length];
    }
    this.settle();
    this.record();
    this.status = `クロック ${this.stepCount}`;
    if (!c.E.prints.length && c.E.shows.length) {
      this.output += `t=${this.stepCount}: ${c.E.shows.map((s, k) => `${s.name}=${this.S[k]}`).join(' ')}\n`;
    }
    if (this.output.length > 20000) this.output = this.output.slice(-10000);
    if (stop) {
      this.halted = true;
      this.status = `停止条件が成立 (クロック ${this.stepCount})`;
    }
  }
  toggle(name, value) {
    const w = this.c.E.nets.get(name).w;
    this.set(name, value ?? (w === 1 ? 1 - this.get(name) : this.get(name)));
    this.wave[this.wave.length - 1] = this.waveSignals().map((n) => this.get(n));
  }

  // ---------------- 描画
  fmt(v, w) {
    if (w === 1) return String(v);
    return `${v} <small>${w <= 16 ? fmtBin(v, w) : fmtHex(v, w)}</small>`;
  }
  sig(n, kind, editable) {
    const w = this.c.E.nets.get(n).w;
    const v = this.get(n);
    const label = esc(n);
    if (w === 1) {
      return `<button class="led ${v ? 'on' : ''} k-${kind}" ${editable ? `data-toggle="${label}"` : 'disabled'}><i></i>${label}<b>${v}</b></button>`;
    }
    if (editable) {
      return `<label class="bus k-in">${label}<small>[${w}]</small><input type="number" min="0" max="${maskOf(w)}" value="${v}" data-bus="${label}"/><small>${fmtBin(v, w)}</small></label>`;
    }
    return `<span class="bus k-${kind}">${label}<small>[${w}]</small><b>${v}</b><small>${w <= 16 ? fmtBin(v, w) : fmtHex(v, w)}</small></span>`;
  }
  truthTable() {
    const { E } = this.c;
    if (this.sequential || this.c.regs.length) return '';
    const ins = this.topInputs;
    const totalBits = ins.reduce((s, n) => s + E.nets.get(n).w, 0);
    if (!ins.length || totalBits > 6) return '';
    const outs = this.topOutputs;
    const V = this.V.slice();
    let rows = '';
    for (let v = 0; v < 1 << totalBits; v++) {
      let shift = totalBits;
      for (const n of ins) {
        const w = E.nets.get(n).w;
        shift -= w;
        V[this.c.index.get(n)] = (v >> shift) & maskOf(w);
      }
      this.c.settle(V, this.R);
      const cur = ins.every((n) => V[this.c.index.get(n)] === this.get(n));
      const cells = (list) => list.map((n) => `<td class="o${V[this.c.index.get(n)] ? 1 : 0}">${V[this.c.index.get(n)]}</td>`).join('');
      rows += `<tr class="${cur ? 'next' : ''}">${cells(ins)}<td class="sep"></td>${cells(outs)}</tr>`;
    }
    const th = (list) => list.map((n) => `<th>${esc(n)}</th>`).join('');
    return `<div class="panel"><h4>真理値表</h4><table class="grid-table tt"><thead><tr>${th(ins)}<th class="sep"></th>${th(outs)}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  waveform() {
    const sigs = this.waveSignals();
    if (!sigs.length) return '';
    const cw = 16;
    const rh = 26;
    const lw = 80;
    const W = lw + 40 * cw + 4;
    const H = sigs.length * rh + 6;
    let svg = '';
    sigs.forEach((s, k) => {
      const w = this.c.E.nets.get(s).w;
      const y0 = k * rh + 6;
      svg += `<text x="4" y="${y0 + 14}" class="wv-label">${esc(s)}</text>`;
      if (w === 1) {
        let d = '';
        this.wave.forEach((snap, t) => {
          const y = y0 + (snap[k] ? 2 : 18);
          const x = lw + t * cw;
          d += `${t === 0 ? 'M' : 'L'}${x},${y} L${x + cw},${y} `;
        });
        svg += `<path d="${d}" class="wv-line"/>`;
      } else {
        // バス: 値が変わる区間ごとに六角形 + 値
        let start = 0;
        for (let t = 1; t <= this.wave.length; t++) {
          if (t < this.wave.length && this.wave[t][k] === this.wave[start][k]) continue;
          const x1 = lw + start * cw;
          const x2 = lw + t * cw;
          svg += `<path class="wv-bus" d="M${x1},${y0 + 10} L${x1 + 3},${y0 + 2} L${x2 - 3},${y0 + 2} L${x2},${y0 + 10} L${x2 - 3},${y0 + 18} L${x1 + 3},${y0 + 18} Z"/>`;
          if (x2 - x1 >= 18) svg += `<text class="wv-val" x="${(x1 + x2) / 2}" y="${y0 + 14}">${this.wave[start][k]}</text>`;
          start = t;
        }
      }
    });
    return `<div class="panel"><h4>タイミングチャート</h4><svg class="wave" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet">${svg}</svg></div>`;
  }
  memories() {
    const { E } = this.c;
    return this.c.memNames
      .filter((m) => !m.includes('.') || true)
      .map((m) => {
        const mem = E.mems.get(m);
        const arr = this.R[this.c.memIndex.get(m)];
        const lw = this.lastWrites.get(m);
        const shown = Math.min(arr.length, 256);
        let cells = '';
        for (let i = 0; i < shown; i++) cells += `<span class="${i === lw ? 'w' : arr[i] ? '' : 'zero'}" title="[${i}]">${fmtHex(arr[i], mem.w).slice(2)}</span>`;
        return `<div class="panel"><h4>${mem.rom ? 'ROM' : 'RAM'} ${esc(m)} [${mem.depth}] × ${mem.w}bit</h4><div class="hdl-mem">${cells}</div>${arr.length > shown ? '<p class="hint">先頭 256 ワードのみ表示</p>' : ''}</div>`;
      })
      .join('');
  }
  internals() {
    const { E, names } = this.c;
    const groups = new Map();
    for (const n of names) {
      const net = E.nets.get(n);
      if (!n.includes('.')) continue;
      const scope = n.slice(0, n.lastIndexOf('.'));
      if (!groups.has(scope)) groups.set(scope, []);
      groups.get(scope).push(n);
    }
    if (!groups.size) return '';
    const inst = new Map(this.c.E.instances.map((i) => [i.path.slice(0, -1), i.mod]));
    let html = '';
    for (const [scope, list] of groups) {
      const items = list
        .map((n) => {
          const w = E.nets.get(n).w;
          const v = this.get(n);
          return `<span class="isig${w === 1 && v ? ' on' : ''}">${esc(n.slice(scope.length + 1))}=<b>${w === 1 ? v : v}</b></span>`;
        })
        .join('');
      html += `<div class="igroup"><code>${esc(scope)}</code> <small>${esc(inst.get(scope) ?? '')}</small><div>${items}</div></div>`;
    }
    return `<details class="panel internals"><summary>モジュール内部の信号 (${groups.size} インスタンス)</summary>${html}</details>`;
  }
  render(el, ctx) {
    const { E } = this.c;
    const row = (title, list, kind, editable) => (list.length ? `<div class="row"><h4>${title}</h4>${list.map((n) => this.sig(n, kind, editable && !E.nets.get(n).pattern)).join('')}</div>` : '');
    const shows = E.shows.map((s, k) => `<div class="show"><span>${esc(s.name)}</span><b>${this.S[k]}</b><small>${fmtBin(this.S[k], this.c.showWidths[k])}</small></div>`).join('');
    const stats = `<p class="hint">ネット ${this.c.names.length} 本 · ゲート換算 ${this.c.gateCount} · インスタンス ${E.instances.length} 個${this.c.memNames.length ? ` · メモリ ${this.c.memNames.length} 個` : ''}</p>`;
    const openInternals = el.querySelector('details.internals')?.open;
    el.innerHTML = `
      <div class="panel logic">
        ${row('入力', this.topInputs, 'in', true)}
        ${row('レジスタ', this.topRegs, 'reg', false)}
        ${row('内部配線', this.topWires, 'wire', false)}
        ${row('出力', this.topOutputs, 'out', false)}
        ${shows ? `<div class="row">${shows}</div>` : ''}
        ${stats}
      </div>
      ${this.truthTable()}
      ${this.memories()}
      ${this.waveform()}
      ${this.internals()}`;
    if (openInternals) el.querySelector('details.internals').open = true;
    el.onclick = (ev) => {
      const b = ev.target.closest('[data-toggle]');
      if (!b) return;
      this.toggle(b.dataset.toggle);
      ctx?.refresh();
    };
    el.onchange = (ev) => {
      const inp = ev.target.closest('[data-bus]');
      if (!inp) return;
      this.toggle(inp.dataset.bus, Math.max(0, Math.floor(+inp.value) || 0));
      ctx?.refresh();
    };
  }
}

// ---------------------------------------------------------------- 定義
const CPU_EXAMPLE = `# ゲートから組み立てる 8bit アキュムレータ CPU
# 加算器は全加算器 (AND/OR/XOR) を 8 個つないだもの。1 クロック = 1 命令
#
# 命令 (12bit) = 上位 4bit 命令コード + 下位 8bit 引数
#  0 HLT   1 LDI n   2 LD a   3 ST a   4 ADD a   5 SUB a
#  6 JMP a 7 JZ a    8 OUT    9 ADDI n

module full_adder(a, b, cin) -> (s, cout)
  wire t = a ^ b
  s = t ^ cin
  cout = (a & b) | (t & cin)
end

module adder8(a[8], b[8], cin) -> (s[8], cout)
  f0 = full_adder(a[0], b[0], cin)
  f1 = full_adder(a[1], b[1], f0.cout)
  f2 = full_adder(a[2], b[2], f1.cout)
  f3 = full_adder(a[3], b[3], f2.cout)
  f4 = full_adder(a[4], b[4], f3.cout)
  f5 = full_adder(a[5], b[5], f4.cout)
  f6 = full_adder(a[6], b[6], f5.cout)
  f7 = full_adder(a[7], b[7], f6.cout)
  s = {f7.s, f6.s, f5.s, f4.s, f3.s, f2.s, f1.s, f0.s}
  cout = f7.cout
end

# sub=1 のとき b を反転して +1 (2 の補数) → a - b
module alu(a[8], b[8], sub) -> y[8]
  add = adder8(a, b ^ {8{sub}}, sub)
  y = add.s
end

# ---- プログラム: フィボナッチ数を 13 個出力
rom PROG[32][12] = 0x10D, 0x303, 0x100, 0x300, 0x101, 0x301,
  0x200, 0x800, 0x401, 0x302, 0x201, 0x300, 0x202, 0x301,
  0x203, 0x9FF, 0x303, 0x713, 0x606, 0x000

ram MEM[16][8]

# ---- 命令の取り出しとデコード
wire ins[12] = PROG[PC]
wire op[4]   = ins[11:8]
wire arg[8]  = ins[7:0]
wire mval[8] = MEM[arg[3:0]]

# ---- 実行
wire result[8] = alu(ACC, op == 9 ? arg : mval, op == 5)
wire jump = op == 6 | (op == 7 & ACC == 0)

reg ACC[8] = op == 1 ? arg : op == 2 ? mval : (op == 4 | op == 5 | op == 9) ? result : ACC
reg PC[5]  = jump ? arg[4:0] : op == 0 ? PC : PC + 1
write MEM[arg[3:0]] = ACC when op == 3
print ACC when op == 8
stop when op == 0
`;

export default {
  id: 'logic',
  name: '論理回路 (HDL)',
  nameEn: 'Digital Logic / HDL',
  category: 'ハードウェア',
  summary: 'ゲート・バス・モジュール・RAM/ROM で回路を記述。全加算器から CPU まで組み立てられる。',
  input: null,
  syntax: `input A, B(1), X[8](5)   入力 (1bit はクリック、バスは数値入力。括弧は初期値)
input CLK = 0110        1bit 入力をクロック毎にパターンで変化
wire  t[4] = A & B      内部配線 ([幅] 省略で 1bit, 最大 32bit)
output Y = t | !C       出力
reg Q[4](0) = Q + 1     レジスタ (クロックで更新, 括弧は初期値)
演算子 (優先順位の低い順): ?:   |   ^   &   == != < > <= >=   << >>   + -   ! ~ -
ビット a[3]  範囲 a[7:4]  連結 {a, b}  複製 {8{s}}  定数 8'hFF 4'b1010
関数 nand(a,b) nor xnor mux(s,a,b) maj(a,b,c)
module 名前(a, b[8]) -> (s, c[8])   ...   出力 = 式   ...   end
  インスタンス: u = 名前(x, y) → u.s で参照 / 出力1つなら 名前(x, y) を式中に直接
ram M[16][8]    rom P[32][12] = 0x10, 0x20, ...   読み出し M[addr]
write M[addr] = data when 条件     print 式 when 条件 (printc で文字)
stop when 条件     show N = Q3 Q2 Q1 Q0 (ビットを並べて数値表示)
行末が , ( { なら次の行へ続きます`,
  examples: [
    {
      name: '全加算器',
      code: `# 1bit 全加算器: 入力ボタンをクリックして試せます
input A, B, Cin
wire  s1 = A ^ B
output Sum  = s1 ^ Cin
output Cout = (A & B) | (s1 & Cin)
`,
    },
    {
      name: 'モジュール: 4bit 加算器',
      code: `# 全加算器を部品 (module) にして 4 個つなぐ (リップルキャリー加算器)
module full_adder(a, b, cin) -> (s, cout)
  wire t = a ^ b
  s = t ^ cin
  cout = (a & b) | (t & cin)
end

module adder4(a[4], b[4], cin) -> (s[4], cout)
  f0 = full_adder(a[0], b[0], cin)
  f1 = full_adder(a[1], b[1], f0.cout)
  f2 = full_adder(a[2], b[2], f1.cout)
  f3 = full_adder(a[3], b[3], f2.cout)
  s = {f3.s, f2.s, f1.s, f0.s}
  cout = f3.cout
end

input A[4](9), B[4](5)
add = adder4(A, B, 0)
output SUM[5] = {add.cout, add.s}
`,
    },
    {
      name: 'ゲートで作る 8bit CPU',
      code: CPU_EXAMPLE,
    },
    {
      name: '4bit カウンタ',
      code: `# 同期式 4bit バイナリカウンタ (ステップ = クロック)
# EN をクリックで 0 にすると停止
input EN(1)
reg Q0 = Q0 ^ EN
reg Q1 = Q1 ^ (EN & Q0)
reg Q2 = Q2 ^ (EN & Q0 & Q1)
reg Q3 = Q3 ^ (EN & Q0 & Q1 & Q2)
output CARRY = EN & Q0 & Q1 & Q2 & Q3
show COUNT = Q3 Q2 Q1 Q0
`,
    },
    {
      name: 'LFSR (疑似乱数)',
      code: `# 4bit 線形帰還シフトレジスタ: 15 周期で一巡
reg S0(1) = S3 ^ S2
reg S1 = S0
reg S2 = S1
reg S3 = S2
show VALUE = S3 S2 S1 S0
`,
    },
    {
      name: '信号機ステートマシン',
      code: `# 2bit 状態: 00 青 → 01 黄 → 10 赤 → 00 ...
input CAR = 1101
reg A = !A & B
reg B = !A & !B & CAR   # 車が来たら黄へ
output GREEN  = !A & !B
output YELLOW = !A & B
output RED    = A & !B
show STATE = A B
`,
    },
    {
      name: 'RAM: スタック',
      code: `# 8 ワードの RAM とスタックポインタでスタックを作る
# PUSH=1 で VAL を積み、POP=1 で取り出す (クロックで実行)
input PUSH(1), POP, VAL[8](7)
ram STK[8][8]
reg SP[4](0) = PUSH & !POP & SP < 8 ? SP + 1 : POP & !PUSH & SP > 0 ? SP - 1 : SP
write STK[SP[2:0]] = VAL when PUSH & !POP & SP < 8
output TOP[8] = SP > 0 ? STK[SP - 1] : 0
output FULL = SP == 8
output EMPTY = SP == 0
`,
    },
    {
      name: 'NAND だけで XOR',
      code: `# NAND は万能ゲート: 4 個で XOR が作れる
input A, B
wire n1 = nand(A, B)
wire n2 = nand(A, n1)
wire n3 = nand(B, n1)
output X = nand(n2, n3)
`,
    },
  ],
  create(code) {
    return new LogicCircuit(compileLogic(code));
  },
};
