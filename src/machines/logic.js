import { CompileError, esc } from '../core/util.js';

// ---------- 式パーサ ----------
// 優先順位: not > and > xor > or
const FUNCS = {
  nand: [2, (a, b) => 1 - (a & b)],
  nor: [2, (a, b) => 1 - (a | b)],
  xnor: [2, (a, b) => 1 - (a ^ b)],
  mux: [3, (s, a, b) => (s ? b : a)],
  maj: [3, (a, b, c) => (a + b + c >= 2 ? 1 : 0)],
};

function lexExpr(s, line) {
  const toks = [];
  const re = /\s*(?:([A-Za-z_]\w*)|([01])|(&&?|\|\|?|\^|!|~|\(|\)|,))/y;
  let i = 0;
  s = s.trim();
  while (i < s.length) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) throw new CompileError(`式を解釈できません: "${s.slice(i)}"`, line);
    i = re.lastIndex;
    if (m[1]) {
      const w = m[1].toLowerCase();
      if (['and', 'or', 'xor', 'not'].includes(w)) toks.push({ op: w });
      else toks.push({ id: m[1] });
    } else if (m[2]) toks.push({ num: +m[2] });
    else {
      const map = { '&': 'and', '&&': 'and', '|': 'or', '||': 'or', '^': 'xor', '!': 'not', '~': 'not' };
      toks.push(map[m[3]] ? { op: map[m[3]] } : { p: m[3] });
    }
  }
  return toks;
}

function parseExpr(s, line) {
  const toks = lexExpr(s, line);
  let p = 0;
  const isOp = (o) => toks[p]?.op === o;
  const bin = (sub, op) => () => {
    let l = sub();
    while (isOp(op)) {
      p++;
      l = { op, a: l, b: sub() };
    }
    return l;
  };
  const unary = () => {
    if (isOp('not')) {
      p++;
      return { op: 'not', a: unary() };
    }
    return primary();
  };
  const andE = bin(unary, 'and');
  const xorE = bin(andE, 'xor');
  const orE = bin(xorE, 'or');
  function primary() {
    const t = toks[p++];
    if (!t) throw new CompileError('式が途中で終わっています', line);
    if (t.num !== undefined) return { c: t.num };
    if (t.p === '(') {
      const e = orE();
      if (toks[p++]?.p !== ')') throw new CompileError(') が必要です', line);
      return e;
    }
    if (t.id) {
      const f = FUNCS[t.id.toLowerCase()];
      if (f && toks[p]?.p === '(') {
        p++;
        const args = [orE()];
        while (toks[p]?.p === ',') {
          p++;
          args.push(orE());
        }
        if (toks[p++]?.p !== ')') throw new CompileError(') が必要です', line);
        if (args.length !== f[0]) throw new CompileError(`${t.id} の引数は ${f[0]} 個です`, line);
        return { fn: t.id.toLowerCase(), args };
      }
      return { ref: t.id };
    }
    throw new CompileError(`予期しないトークン`, line);
  }
  const e = orE();
  if (p < toks.length) throw new CompileError('式の後に余分な記述があります', line);
  return e;
}

function refs(e, out = new Set()) {
  if (e.ref) out.add(e.ref);
  if (e.a) refs(e.a, out);
  if (e.b) refs(e.b, out);
  if (e.args) e.args.forEach((x) => refs(x, out));
  return out;
}

function evalExpr(e, env) {
  if (e.c !== undefined) return e.c;
  if (e.ref) return env[e.ref];
  if (e.fn) return FUNCS[e.fn][1](...e.args.map((x) => evalExpr(x, env)));
  const a = evalExpr(e.a, env);
  if (e.op === 'not') return 1 - a;
  const b = evalExpr(e.b, env);
  return e.op === 'and' ? a & b : e.op === 'or' ? a | b : a ^ b;
}

export function compileLogic(code) {
  const inputs = [];
  const wires = []; // {name, expr, kind:'wire'|'output', line}
  const regs = [];
  const shows = [];
  const names = new Map();
  const declare = (n, kind, line) => {
    if (names.has(n)) throw new CompileError(`"${n}" が重複して宣言されています`, line);
    if (FUNCS[n.toLowerCase()] || ['and', 'or', 'xor', 'not'].includes(n.toLowerCase())) throw new CompileError(`"${n}" は予約語です`, line);
    names.set(n, kind);
  };
  code.split(/\r?\n/).forEach((raw, i) => {
    const no = i + 1;
    const text = raw.replace(/(#|\/\/).*$/, '').trim();
    if (!text) return;
    let m;
    if ((m = text.match(/^input\s+(.+)$/i))) {
      for (const part of m[1].split(',')) {
        const pm = part.trim().match(/^([A-Za-z_]\w*)(?:\s*\(\s*([01])\s*\))?(?:\s*=\s*([01]+))?$/);
        if (!pm) throw new CompileError(`入力の宣言が不正です: ${part}`, no);
        declare(pm[1], 'input', no);
        inputs.push({ name: pm[1], init: +(pm[2] ?? 0), pattern: pm[3] ?? null, line: no });
      }
    } else if ((m = text.match(/^(wire|output)\s+([A-Za-z_]\w*)\s*=\s*(.+)$/i))) {
      declare(m[2], m[1].toLowerCase(), no);
      wires.push({ name: m[2], kind: m[1].toLowerCase(), expr: parseExpr(m[3], no), line: no });
    } else if ((m = text.match(/^reg\s+([A-Za-z_]\w*)\s*(?:\(\s*([01])\s*\))?\s*=\s*(.+)$/i))) {
      declare(m[1], 'reg', no);
      regs.push({ name: m[1], init: +(m[2] ?? 0), expr: parseExpr(m[3], no), line: no });
    } else if ((m = text.match(/^show\s+([A-Za-z_]\w*)\s*=\s*(.+)$/i))) {
      shows.push({ name: m[1], bits: m[2].trim().split(/[\s,]+/), line: no });
    } else throw new CompileError(`解釈できない行です (input / wire / output / reg / show): "${text}"`, no);
  });

  // 参照チェック & 組合せ回路のトポロジカルソート
  const all = [...wires, ...regs];
  for (const w of all) {
    for (const r of refs(w.expr)) if (!names.has(r)) throw new CompileError(`未定義の信号: ${r}`, w.line);
  }
  for (const s of shows) for (const b of s.bits) if (!names.has(b)) throw new CompileError(`未定義の信号: ${b}`, s.line);
  const byName = new Map(wires.map((w) => [w.name, w]));
  const order = [];
  const state = new Map();
  const visit = (w, chain) => {
    const st = state.get(w.name);
    if (st === 2) return;
    if (st === 1) throw new CompileError(`組合せ回路にループがあります: ${[...chain, w.name].join(' → ')} (状態を持たせるには reg を使います)`, w.line);
    state.set(w.name, 1);
    for (const r of refs(w.expr)) if (byName.has(r)) visit(byName.get(r), [...chain, w.name]);
    state.set(w.name, 2);
    order.push(w);
  };
  wires.forEach((w) => visit(w, []));
  if (!inputs.length && !regs.length && !wires.length) throw new CompileError('回路が空です');
  return { inputs, wires: order, wireDecl: wires, regs, shows };
}

class LogicCircuit {
  constructor(p) {
    this.p = p;
    this.env = {};
    p.inputs.forEach((i) => (this.env[i.name] = i.pattern ? +i.pattern[0] : i.init));
    p.regs.forEach((r) => (this.env[r.name] = r.init));
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.line = null;
    this.wave = [];
    this.settle();
    this.record();
    this.status = p.regs.length ? 'クロック 0' : '組合せ回路 (入力をクリックで切替)';
  }
  settle() {
    for (const w of this.p.wires) this.env[w.name] = evalExpr(w.expr, this.env);
  }
  signals() {
    return [...this.p.inputs.map((i) => i.name), ...this.p.regs.map((r) => r.name), ...this.p.wireDecl.filter((w) => w.kind === 'output').map((w) => w.name)];
  }
  record() {
    const snap = {};
    for (const s of this.signals()) snap[s] = this.env[s];
    this.wave.push(snap);
    if (this.wave.length > 40) this.wave.shift();
  }
  showValue(s) {
    return s.bits.reduce((acc, b) => acc * 2 + this.env[b], 0);
  }
  step() {
    // クロックの立ち上がり: 全レジスタを同時に更新
    const next = this.p.regs.map((r) => evalExpr(r.expr, this.env));
    this.p.regs.forEach((r, k) => (this.env[r.name] = next[k]));
    this.stepCount++;
    for (const i of this.p.inputs) if (i.pattern) this.env[i.name] = +i.pattern[this.stepCount % i.pattern.length];
    this.settle();
    this.record();
    this.status = `クロック ${this.stepCount}`;
    if (this.p.shows.length) this.output += `t=${this.stepCount}: ${this.p.shows.map((s) => `${s.name}=${this.showValue(s)}`).join(' ')}\n`;
    if (this.output.length > 20000) this.output = this.output.slice(-10000);
  }
  toggle(name) {
    this.env[name] ^= 1;
    this.settle();
    this.wave[this.wave.length - 1] = Object.fromEntries(this.signals().map((s) => [s, this.env[s]]));
  }
  truthTable() {
    const ins = this.p.inputs;
    if (this.p.regs.length || ins.length === 0 || ins.length > 6) return '';
    const outs = this.p.wireDecl.filter((w) => w.kind === 'output');
    const env = { ...this.env };
    let rows = '';
    for (let v = 0; v < 1 << ins.length; v++) {
      ins.forEach((inp, k) => (env[inp.name] = (v >> (ins.length - 1 - k)) & 1));
      for (const w of this.p.wires) env[w.name] = evalExpr(w.expr, env);
      const cur = ins.every((inp) => env[inp.name] === this.env[inp.name]);
      rows += `<tr class="${cur ? 'next' : ''}">${ins.map((i) => `<td>${env[i.name]}</td>`).join('')}<td class="sep"></td>${outs.map((o) => `<td class="o${env[o.name]}">${env[o.name]}</td>`).join('')}</tr>`;
    }
    return `<div class="panel"><h4>真理値表</h4><table class="grid-table tt"><thead><tr>${ins.map((i) => `<th>${esc(i.name)}</th>`).join('')}<th class="sep"></th>${outs.map((o) => `<th>${esc(o.name)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  waveform() {
    const sigs = this.signals();
    if (!sigs.length) return '';
    const cw = 16;
    const rh = 26;
    const lw = 70;
    const W = lw + 40 * cw + 4;
    const H = sigs.length * rh + 6;
    let svg = '';
    sigs.forEach((s, k) => {
      const y0 = k * rh + 6;
      svg += `<text x="4" y="${y0 + 14}" class="wv-label">${esc(s)}</text>`;
      let d = '';
      this.wave.forEach((snap, t) => {
        const y = y0 + (snap[s] ? 2 : 18);
        const x = lw + t * cw;
        d += t === 0 ? `M${x},${y}` : `L${x},${y}`;
        d += ` L${x + cw},${y}`;
      });
      svg += `<path d="${d}" class="wv-line"/>`;
    });
    return `<div class="panel"><h4>タイミングチャート</h4><svg class="wave" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet">${svg}</svg></div>`;
  }
  render(el, ctx) {
    const led = (n, kind, clickable) =>
      `<button class="led ${this.env[n] ? 'on' : ''} ${kind}" ${clickable ? `data-toggle="${esc(n)}"` : 'disabled'}><i></i>${esc(n)}<b>${this.env[n]}</b></button>`;
    const ins = this.p.inputs.map((i) => led(i.name, 'in', !i.pattern)).join('');
    const regs = this.p.regs.map((r) => led(r.name, 'reg', false)).join('');
    const outs = this.p.wireDecl.filter((w) => w.kind === 'output').map((w) => led(w.name, 'out', false)).join('');
    const wires = this.p.wireDecl.filter((w) => w.kind === 'wire').map((w) => led(w.name, 'wire', false)).join('');
    const shows = this.p.shows.map((s) => `<div class="show"><span>${esc(s.name)}</span><b>${this.showValue(s)}</b><small>${s.bits.map((b) => this.env[b]).join('')}</small></div>`).join('');
    el.innerHTML = `
      <div class="panel logic">
        ${ins ? `<div class="row"><h4>入力</h4>${ins}</div>` : ''}
        ${regs ? `<div class="row"><h4>レジスタ</h4>${regs}</div>` : ''}
        ${wires ? `<div class="row"><h4>内部配線</h4>${wires}</div>` : ''}
        ${outs ? `<div class="row"><h4>出力</h4>${outs}</div>` : ''}
        ${shows ? `<div class="row">${shows}</div>` : ''}
      </div>
      ${this.truthTable()}
      ${this.waveform()}`;
    el.onclick = (ev) => {
      const b = ev.target.closest('[data-toggle]');
      if (!b) return;
      this.toggle(b.dataset.toggle);
      ctx?.refresh();
    };
  }
}

export default {
  id: 'logic',
  name: '論理回路',
  nameEn: 'Digital Logic Circuit',
  category: 'ハードウェア',
  summary: '論理ゲートとフリップフロップで回路を組む。ステップ = クロック1周期。',
  input: null,
  syntax: `input A, B(1)       入力 (クリックで切替, 括弧は初期値)
input CLK = 0110    パターン指定でクロック毎に自動変化
wire  t = A & B     内部配線
output Y = t | !C   出力
reg Q(0) = !Q       D フリップフロップ (クロックで更新, 初期値)
show N = Q3 Q2 Q1 Q0  ビット列を数値として表示
演算子: !  &  ^  |   (not/and/xor/or も可)  優先順位 ! > & > ^ > |
関数: nand(a,b) nor(a,b) xnor(a,b) mux(s,a,b) maj(a,b,c)`,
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
