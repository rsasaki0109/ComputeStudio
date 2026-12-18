import { CompileError, esc, sourceLines } from '../core/util.js';

const EPS = new Set(['eps', 'ε', 'epsilon', '']);

export function compileAutomaton(code) {
  let start = null;
  const accept = new Set();
  const states = new Set();
  const trans = []; // {from, sym, to, line}  sym===null -> ε
  for (const { text, no } of sourceLines(code)) {
    const kv = text.match(/^(start|accept)\s*:\s*(.*)$/i);
    if (kv) {
      const vals = kv[2].split(/[\s,]+/).filter(Boolean);
      if (kv[1].toLowerCase() === 'start') start = vals[0];
      else vals.forEach((v) => accept.add(v));
      vals.forEach((v) => states.add(v));
      continue;
    }
    const m = text.match(/^(\S+?)\s*,\s*(\S*)\s*->\s*(\S+)$/);
    if (!m) throw new CompileError(`「状態, 記号 -> 次状態」の形式で書いてください: "${text}"`, no);
    const [, from, syms, to] = m;
    states.add(from);
    states.add(to);
    for (const s of syms.split('|')) {
      if (EPS.has(s.toLowerCase())) trans.push({ from, sym: null, to, line: no });
      else if ([...s].length !== 1) throw new CompileError(`記号は1文字です: "${s}" (複数は a|b のように)`, no);
      else trans.push({ from, sym: s, to, line: no });
    }
    if (start === null) start = from;
  }
  if (start === null) throw new CompileError('遷移がありません');
  return { start, accept, states: [...states], trans };
}

class Automaton {
  constructor(p, input) {
    this.p = p;
    this.input = [...input];
    this.pos = 0;
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.lastEdges = [];
    this.active = this.closure(new Set([p.start]));
    this.deterministic = this.isDeterministic();
    this.updateStatus();
    if (this.input.length === 0) this.finish();
  }
  isDeterministic() {
    const seen = new Set();
    for (const t of this.p.trans) {
      if (t.sym === null) return false;
      const k = `${t.from}\u0000${t.sym}`;
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  }
  closure(set) {
    const stack = [...set];
    while (stack.length) {
      const s = stack.pop();
      for (const t of this.p.trans) {
        if (t.from === s && t.sym === null && !set.has(t.to)) {
          set.add(t.to);
          stack.push(t.to);
        }
      }
    }
    return set;
  }
  get accepting() {
    return [...this.active].some((s) => this.p.accept.has(s));
  }
  get line() {
    if (this.halted) return null;
    const c = this.input[this.pos];
    return this.p.trans.find((t) => this.active.has(t.from) && t.sym === c)?.line ?? null;
  }
  updateStatus() {
    this.status = `${this.accepting ? '受理状態' : '非受理状態'} (${this.pos}/${this.input.length} 文字)`;
  }
  finish() {
    this.halted = true;
    const ok = this.accepting;
    this.status = ok ? '受理 (accept)' : '拒否 (reject)';
    this.output += `入力 "${this.input.join('')}" → ${ok ? '受理' : '拒否'}\n`;
  }
  step() {
    if (this.halted) return;
    const c = this.input[this.pos++];
    const next = new Set();
    this.lastEdges = [];
    for (const t of this.p.trans) {
      if (this.active.has(t.from) && t.sym === c) {
        next.add(t.to);
        this.lastEdges.push(t);
      }
    }
    this.active = this.closure(next);
    this.stepCount++;
    this.updateStatus();
    if (this.active.size === 0) {
      this.output += `'${c}' で遷移先がありません\n`;
      this.finish();
    } else if (this.pos >= this.input.length) this.finish();
  }
  render(el) {
    const { states } = this.p;
    const n = states.length;
    const W = 520;
    const H = n <= 2 ? 220 : 380;
    const R = n <= 2 ? 0 : Math.min(150, 40 + n * 16);
    const pos = {};
    states.forEach((s, i) => {
      const a = n <= 2 ? 0 : (i / n) * 2 * Math.PI - Math.PI;
      pos[s] = n <= 2 ? { x: W / 2 + (i - (n - 1) / 2) * 220, y: H / 2 } : { x: W / 2 + R * Math.cos(a), y: H / 2 + R * Math.sin(a) };
    });
    const edges = new Map();
    for (const t of this.p.trans) {
      const k = `${t.from}\u0000${t.to}`;
      if (!edges.has(k)) edges.set(k, { from: t.from, to: t.to, labels: [], hot: false });
      const e = edges.get(k);
      e.labels.push(t.sym ?? 'ε');
      if (this.lastEdges.includes(t)) e.hot = true;
    }
    const r = 22;
    let svg = '';
    for (const e of edges.values()) {
      const a = pos[e.from];
      const b = pos[e.to];
      const cls = `fa-edge${e.hot ? ' hot' : ''}`;
      const label = esc([...new Set(e.labels)].join(','));
      if (e.from === e.to) {
        // 自己ループ: 中心から外向きに描く
        const dx = a.x - W / 2;
        const dy = a.y - H / 2;
        const len = Math.hypot(dx, dy) || 1;
        const ux = n <= 2 ? 0 : dx / len;
        const uy = n <= 2 ? -1 : dy / len;
        const px = -uy;
        const py = ux;
        const s1 = { x: a.x + (ux * r + px * 10), y: a.y + (uy * r + py * 10) };
        const s2 = { x: a.x + (ux * r - px * 10), y: a.y + (uy * r - py * 10) };
        const c1 = { x: a.x + ux * 70 + px * 30, y: a.y + uy * 70 + py * 30 };
        const c2 = { x: a.x + ux * 70 - px * 30, y: a.y + uy * 70 - py * 30 };
        svg += `<path class="${cls}" d="M${s1.x},${s1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${s2.x},${s2.y}" marker-end="url(#arr${e.hot ? 'h' : ''})"/>`;
        svg += `<text class="fa-label" x="${a.x + ux * 66}" y="${a.y + uy * 66 + 4}">${label}</text>`;
      } else {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;
        const bend = 26;
        const mx = (a.x + b.x) / 2 + nx * bend;
        const my = (a.y + b.y) / 2 + ny * bend;
        const sx = a.x + ux * r + nx * 6;
        const sy = a.y + uy * r + ny * 6;
        const ex = b.x - ux * (r + 2) + nx * 6;
        const ey = b.y - uy * (r + 2) + ny * 6;
        svg += `<path class="${cls}" d="M${sx},${sy} Q${mx},${my} ${ex},${ey}" marker-end="url(#arr${e.hot ? 'h' : ''})"/>`;
        svg += `<text class="fa-label" x="${mx + nx * 8}" y="${my + ny * 8 + 4}">${label}</text>`;
      }
    }
    for (const s of states) {
      const { x, y } = pos[s];
      const act = this.active.has(s);
      svg += `<g class="fa-state${act ? ' active' : ''}${this.p.accept.has(s) ? ' accept' : ''}">`;
      if (s === this.p.start) {
        // 自己ループ (外向き) と重ならないよう、外向きを 90° 回した方向から矢印を入れる
        const dx = x - W / 2;
        const dy = y - H / 2;
        const len = Math.hypot(dx, dy) || 1;
        const [ox, oy] = n <= 2 ? [0, -1] : [dx / len, dy / len];
        const [ax, ay] = [oy, -ox];
        svg += `<path class="fa-edge" d="M${x + ax * (r + 30)},${y + ay * (r + 30)} L${x + ax * (r + 2)},${y + ay * (r + 2)}" marker-end="url(#arr)"/>`;
      }
      svg += `<circle cx="${x}" cy="${y}" r="${r}"/>`;
      if (this.p.accept.has(s)) svg += `<circle cx="${x}" cy="${y}" r="${r - 4}"/>`;
      svg += `<text x="${x}" y="${y + 4}">${esc(s)}</text></g>`;
    }
    const tape = this.input.map((c, i) => `<span class="${i < this.pos ? 'done' : i === this.pos ? 'cur' : ''}">${esc(c)}</span>`).join('');
    el.innerHTML = `
      <div class="panel">
        <div class="kv"><span>種類</span><b>${this.deterministic ? 'DFA (決定性)' : 'NFA (非決定性)'}</b>
        <span>活性状態</span><b class="badge">{${esc([...this.active].join(', '))}}</b></div>
        <div class="fa-input">${tape || '<i>(空文字列)</i>'}</div>
      </div>
      <div class="panel"><svg class="fa-svg" viewBox="0 0 ${W} ${H}">
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="fa-arrow"/></marker>
          <marker id="arrh" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="fa-arrow hot"/></marker>
        </defs>${svg}</svg></div>`;
  }
}

export default {
  id: 'automaton',
  name: '有限オートマトン',
  nameEn: 'Finite Automaton (DFA/NFA)',
  category: '理論モデル',
  summary: '有限個の状態だけで文字列を受理/拒否する。ε遷移つきNFAにも対応。',
  input: { label: '入力文字列', placeholder: '例: 0110' },
  syntax: `start: 初期状態
accept: 受理状態, ...
状態, 記号 -> 次状態
  記号は 1 文字。a|b で複数、eps (ε) で空遷移
同じ (状態, 記号) に複数の遷移を書くと NFA になります。`,
  examples: [
    {
      name: '3の倍数 (2進数)',
      input: '1001',
      code: `# 2進数として読んだ値が 3 の倍数なら受理
start: r0
accept: r0
r0, 0 -> r0
r0, 1 -> r1
r1, 0 -> r2
r1, 1 -> r0
r2, 0 -> r1
r2, 1 -> r2
`,
    },
    {
      name: '"ab" で終わる (NFA)',
      input: 'babab',
      code: `start: s
accept: f
s, a|b -> s
s, a -> p
p, b -> f
`,
    },
    {
      name: 'ε遷移: a* b* ',
      input: 'aaabb',
      code: `start: A
accept: B
A, a -> A
A, eps -> B
B, b -> B
`,
    },
  ],
  create(code, input) {
    return new Automaton(compileAutomaton(code), input ?? '');
  },
};
