import { CompileError, esc, rng, sourceLines } from '../core/util.js';

const POLICIES = ['random', 'first', 'maxparallel'];
const NAME = /^[A-Za-z_][\w]*$/;

function parseArcs(text, no, allowInhibitor) {
  const arcs = [];
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(!)?\s*(?:(\d+)\s*\*\s*)?([A-Za-z_]\w*)$/);
    if (!m) throw new CompileError(`アークを解釈できません: "${part}" (例: P, 2*P, !P)`, no);
    if (m[1] && !allowInhibitor) throw new CompileError('抑止アーク (!) は入力側にだけ書けます', no);
    const w = m[2] ? parseInt(m[2], 10) : 1;
    if (w < 1) throw new CompileError('重みは 1 以上です', no);
    arcs.push({ place: m[3], w, inhibit: !!m[1] });
  }
  return arcs;
}

export function compilePetri(code) {
  let policy = 'random';
  let seed = null;
  const places = [];
  const placeIdx = new Map();
  const trans = [];
  for (const { text, no } of sourceLines(code)) {
    let m;
    if ((m = text.match(/^policy\s*:\s*(\S+)$/i))) {
      const p = m[1].toLowerCase();
      if (!POLICIES.includes(p)) throw new CompileError(`policy は ${POLICIES.join(' / ')} のいずれかです`, no);
      policy = p;
    } else if ((m = text.match(/^seed\s*:\s*(\d+)$/i))) {
      seed = parseInt(m[1], 10);
    } else if ((m = text.match(/^place\s+([A-Za-z_]\w*)\s*(?:=\s*(\d+))?\s*(?:cap\s*(\d+))?$/i))) {
      if (placeIdx.has(m[1])) throw new CompileError(`プレース "${m[1]}" が重複しています`, no);
      const tokens = m[2] ? parseInt(m[2], 10) : 0;
      const cap = m[3] ? parseInt(m[3], 10) : Infinity;
      if (tokens > cap) throw new CompileError('初期トークンが容量を超えています', no);
      placeIdx.set(m[1], places.length);
      places.push({ name: m[1], tokens, cap, line: no });
    } else if ((m = text.match(/^trans\s+([A-Za-z_]\w*)\s*:\s*(.*?)\s*->\s*(.*)$/i))) {
      if (trans.some((t) => t.name === m[1]) || placeIdx.has(m[1])) throw new CompileError(`名前 "${m[1]}" が重複しています`, no);
      trans.push({ name: m[1], ins: parseArcs(m[2], no, true), outs: parseArcs(m[3], no, false), line: no });
    } else {
      throw new CompileError(`解釈できない行です (place / trans / policy / seed): "${text}"`, no);
    }
  }
  if (!trans.length) throw new CompileError('トランジションがありません (trans 名前: 入力 -> 出力)');
  // 未宣言のプレースは 0 トークンで自動作成
  for (const t of trans) {
    for (const a of [...t.ins, ...t.outs]) {
      if (!NAME.test(a.place)) throw new CompileError(`不正な名前: ${a.place}`, t.line);
      if (trans.some((x) => x.name === a.place)) throw new CompileError(`"${a.place}" はトランジション名です`, t.line);
      if (!placeIdx.has(a.place)) {
        placeIdx.set(a.place, places.length);
        places.push({ name: a.place, tokens: 0, cap: Infinity, line: t.line });
      }
      a.p = placeIdx.get(a.place);
    }
  }
  return { policy, seed, places, trans };
}

class PetriNet {
  constructor(p, seed) {
    this.p = p;
    this.m = p.places.map((pl) => pl.tokens);
    this.fired = new Array(p.trans.length).fill(0);
    this.rand = rng(seed);
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.lastFired = [];
    this.history = [this.m.slice()];
    this.status = `方針: ${p.policy}`;
    this.checkDeadlock();
  }
  get line() {
    return this.lastFired.length === 1 ? this.p.trans[this.lastFired[0]].line : null;
  }
  /** marking 上でトランジション t が発火可能か (inhibitBase は抑止判定に使うマーキング) */
  enabledIn(t, marking, inhibitBase = marking) {
    const tr = this.p.trans[t];
    for (const a of tr.ins) {
      if (a.inhibit) {
        if (inhibitBase[a.p] >= a.w) return false;
      } else if (marking[a.p] < a.w) return false;
    }
    // 容量チェック (発火後のトークン数)
    const delta = new Map();
    for (const a of tr.ins) if (!a.inhibit) delta.set(a.p, (delta.get(a.p) ?? 0) - a.w);
    for (const a of tr.outs) delta.set(a.p, (delta.get(a.p) ?? 0) + a.w);
    for (const [pi, d] of delta) if (marking[pi] + d > this.p.places[pi].cap) return false;
    return true;
  }
  enabledList() {
    const out = [];
    for (let t = 0; t < this.p.trans.length; t++) if (this.enabledIn(t, this.m)) out.push(t);
    return out;
  }
  consume(t, marking) {
    for (const a of this.p.trans[t].ins) if (!a.inhibit) marking[a.p] -= a.w;
  }
  produce(t, marking) {
    for (const a of this.p.trans[t].outs) marking[a.p] += a.w;
  }
  checkDeadlock() {
    if (this.enabledList().length === 0) {
      this.halted = true;
      this.status = `デッドロック (発火可能なトランジションなし, ${this.stepCount} ステップ)`;
      this.output += `デッドロック: マーキング ${this.markingString()}\n`;
      return true;
    }
    return false;
  }
  markingString() {
    return this.p.places.map((pl, i) => `${pl.name}=${this.m[i]}`).join(' ');
  }
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.rand() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  fireSet(ts) {
    for (const t of ts) this.consume(t, this.m);
    for (const t of ts) {
      this.produce(t, this.m);
      this.fired[t]++;
    }
    this.lastFired = ts;
    this.stepCount++;
    this.history.push(this.m.slice());
    if (this.history.length > 60) this.history.shift();
    this.status = `発火: ${ts.map((t) => this.p.trans[t].name).join(', ')}`;
    this.checkDeadlock();
  }
  step() {
    if (this.halted) return;
    const en = this.enabledList();
    const { policy } = this.p;
    if (policy === 'first') return this.fireSet([en[0]]);
    if (policy === 'random') return this.fireSet([en[Math.floor(this.rand() * en.length)]]);
    // maxparallel: 競合しない発火可能トランジションの極大集合を同時に発火
    const remaining = this.m.slice();
    const chosen = [];
    for (const t of this.shuffle(en.slice())) {
      if (!this.enabledIn(t, remaining, this.m)) continue;
      this.consume(t, remaining);
      chosen.push(t);
    }
    // 容量: 同時発火の出力が容量を超えるなら外していく
    const final = this.m.slice();
    for (const t of chosen) this.consume(t, final);
    for (const t of chosen) this.produce(t, final);
    while (chosen.length > 1 && final.some((v, i) => v > this.p.places[i].cap)) {
      const t = chosen.pop();
      for (const a of this.p.trans[t].ins) if (!a.inhibit) final[a.p] += a.w;
      for (const a of this.p.trans[t].outs) final[a.p] -= a.w;
    }
    this.fireSet(chosen.sort((a, b) => a - b));
  }
  /** 手動発火 (UI からのクリック) */
  fireManual(t) {
    if (this.halted || !this.enabledIn(t, this.m)) return false;
    this.fireSet([t]);
    return true;
  }
  layout() {
    const P = this.p.places.length;
    const T = this.p.trans.length;
    // ノード: 0..P-1 プレース, P..P+T-1 トランジション
    const succ = Array.from({ length: P + T }, () => []);
    this.p.trans.forEach((tr, t) => {
      for (const a of tr.ins) succ[a.p].push(P + t);
      for (const a of tr.outs) succ[P + t].push(a.p);
    });
    const layer = new Array(P + T).fill(-1);
    const roots = [];
    this.p.places.forEach((pl, i) => pl.tokens > 0 && roots.push(i));
    if (!roots.length) roots.push(0);
    const queue = [];
    for (const r of roots) {
      layer[r] = 0;
      queue.push(r);
    }
    const bfs = () => {
      while (queue.length) {
        const u = queue.shift();
        for (const v of succ[u]) {
          if (layer[v] < 0) {
            layer[v] = layer[u] + 1;
            queue.push(v);
          }
        }
      }
    };
    bfs();
    for (let i = 0; i < P + T; i++) {
      if (layer[i] < 0) {
        layer[i] = i < P ? 0 : 1;
        queue.push(i);
        bfs();
      }
    }
    const cols = new Map();
    layer.forEach((l, i) => {
      if (!cols.has(l)) cols.set(l, []);
      cols.get(l).push(i);
    });
    const nCols = Math.max(...cols.keys()) + 1;
    const maxRows = Math.max(...[...cols.values()].map((c) => c.length));
    const W = Math.max(420, nCols * 110 + 60);
    const H = Math.max(220, maxRows * 90 + 50);
    const pos = [];
    for (const [l, nodes] of cols) {
      nodes.forEach((n, k) => {
        pos[n] = { x: 50 + (l * (W - 100)) / Math.max(1, nCols - 1), y: ((k + 1) * H) / (nodes.length + 1) };
      });
    }
    return { pos, W, H, P };
  }
  svg() {
    const { pos, W, H, P } = this.layout();
    const en = new Set(this.halted ? [] : this.enabledList());
    const last = new Set(this.lastFired);
    const R = 20;
    let edges = '';
    let nodes = '';
    const arc = (from, to, w, cls, fromR, toR) => {
      const a = pos[from];
      const b = pos[to];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy * 14;
      const ny = ux * 14;
      const sx = a.x + ux * fromR;
      const sy = a.y + uy * fromR;
      const ex = b.x - ux * toR;
      const ey = b.y - uy * toR;
      const mx = (sx + ex) / 2 + nx;
      const my = (sy + ey) / 2 + ny;
      const marker = cls.includes('inhibit') ? 'url(#pn-dot)' : 'url(#pn-arr)';
      edges += `<path class="pn-arc ${cls}" d="M${sx},${sy} Q${mx},${my} ${ex},${ey}" marker-end="${marker}"/>`;
      if (w > 1) edges += `<text class="pn-w" x="${mx}" y="${my - 4}">${w}</text>`;
    };
    this.p.trans.forEach((tr, t) => {
      const hot = last.has(t) ? ' hot' : '';
      for (const a of tr.ins) arc(a.p, P + t, a.w, (a.inhibit ? 'inhibit' : '') + hot, R, 10);
      for (const a of tr.outs) arc(P + t, a.p, a.w, hot, 10, R + 2);
    });
    this.p.places.forEach((pl, i) => {
      const { x, y } = pos[i];
      const n = this.m[i];
      let tok = '';
      if (n > 0 && n <= 6) {
        const layouts = {
          1: [[0, 0]],
          2: [[-5, 0], [5, 0]],
          3: [[-6, 4], [6, 4], [0, -6]],
          4: [[-5, -5], [5, -5], [-5, 5], [5, 5]],
          5: [[-6, -6], [6, -6], [0, 0], [-6, 6], [6, 6]],
          6: [[-7, -5], [0, -5], [7, -5], [-7, 5], [0, 5], [7, 5]],
        };
        const pts = layouts[n];
        tok = pts.map(([dx, dy]) => `<circle class="pn-tok" cx="${x + dx}" cy="${y + dy}" r="3.5"/>`).join('');
      } else if (n > 6) tok = `<text class="pn-num" x="${x}" y="${y + 5}">${n}</text>`;
      const cap = Number.isFinite(pl.cap) ? `<text class="pn-cap" x="${x + R}" y="${y - R + 2}">≤${pl.cap}</text>` : '';
      nodes += `<g class="pn-place"><circle cx="${x}" cy="${y}" r="${R}"/>${tok}${cap}<text class="pn-name" x="${x}" y="${y + R + 14}">${esc(pl.name)}</text></g>`;
    });
    this.p.trans.forEach((tr, t) => {
      const { x, y } = pos[P + t];
      const cls = `${en.has(t) ? ' enabled' : ''}${last.has(t) ? ' last' : ''}`;
      nodes += `<g class="pn-trans${cls}" data-fire="${t}"><rect x="${x - 7}" y="${y - 20}" width="14" height="40" rx="2"/><text class="pn-name" x="${x}" y="${y - 26}">${esc(tr.name)}</text><title>${en.has(t) ? 'クリックで発火' : '発火不可'}</title></g>`;
    });
    return `<svg class="pn-svg" viewBox="0 0 ${W} ${H}">
      <defs>
        <marker id="pn-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="pn-head"/></marker>
        <marker id="pn-dot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8"><circle cx="5" cy="5" r="4" class="pn-inhib-head"/></marker>
      </defs>${edges}${nodes}</svg>`;
  }
  sparkline(i) {
    const vals = this.history.map((h) => h[i]);
    const max = Math.max(1, ...vals);
    const w = 120;
    const h = 22;
    const step = vals.length > 1 ? w / (vals.length - 1) : 0;
    const pts = vals.map((v, k) => `${(k * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(' ');
    return `<svg class="pn-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline points="${pts}"/></svg>`;
  }
  render(el, ctx) {
    const rows = this.p.places
      .map((pl, i) => `<tr><td>${esc(pl.name)}</td><td><b>${this.m[i]}</b></td><td>${Number.isFinite(pl.cap) ? pl.cap : '∞'}</td><td>${this.sparkline(i)}</td></tr>`)
      .join('');
    const en = new Set(this.halted ? [] : this.enabledList());
    const fires = this.p.trans
      .map((tr, t) => `<tr class="${this.lastFired.includes(t) ? 'last' : en.has(t) ? 'next' : ''}"><td>${esc(tr.name)}</td><td>${this.fired[t]}</td><td>${en.has(t) ? '可' : '—'}</td></tr>`)
      .join('');
    el.innerHTML = `
      <div class="panel"><div class="kv"><span>方針</span><b class="badge">${this.p.policy}</b><span>発火可能</span><b>${en.size}</b></div>
        <div class="pn-wrap">${this.svg()}</div>
        <p class="hint">緑のトランジションは発火可能です。クリックすると手動で発火できます。</p></div>
      <div class="cols">
        <div class="panel"><h4>トークン数 (推移)</h4><table class="grid-table"><thead><tr><th>プレース</th><th>数</th><th>容量</th><th>履歴</th></tr></thead><tbody>${rows}</tbody></table></div>
        <div class="panel"><h4>発火回数</h4><table class="grid-table"><thead><tr><th>トランジション</th><th>回数</th><th>状態</th></tr></thead><tbody>${fires}</tbody></table></div>
      </div>`;
    el.onclick = (ev) => {
      const g = ev.target.closest('[data-fire]');
      if (!g) return;
      if (this.fireManual(+g.dataset.fire)) ctx?.refresh();
    };
  }
}

export default {
  id: 'petri',
  name: 'ペトリネット',
  nameEn: 'Petri Net',
  category: '並列・自然計算',
  summary: 'トークンの流れで並行システムを表す。同期・競合・デッドロックを可視化。',
  input: { label: '乱数シード (random / maxparallel)', placeholder: '例: 1' },
  syntax: `place 名前 = 初期トークン数 [cap 容量]   (省略時 0 個, 容量無制限)
trans 名前: 入力, ... -> 出力, ...
  2*P  重み 2 のアーク      !P  抑止アーク (P が空のときだけ発火)
  入力または出力は空でもよい (例: trans Gen: -> P)
policy: random | first | maxparallel
  random      発火可能なものから 1 つをランダムに発火
  first       宣言順で最初の 1 つを発火
  maxparallel 競合しない極大集合を同時に発火
seed: 数値  (入力欄が空のときのシード)
発火可能なトランジションがなくなるとデッドロックで停止します。`,
  examples: [
    {
      name: '生産者・消費者 (有限バッファ)',
      input: '1',
      code: `# 容量 3 のバッファを介した生産者と消費者
policy: random
place Ready = 1        # 生産者: 生産可能
place Made             # 生産者: 製品あり
place Buffer cap 3     # 共有バッファ
place Idle = 1         # 消費者: 待機
place Got              # 消費者: 取り出し済み

trans Produce: Ready -> Made
trans Put:     Made -> Ready, Buffer
trans Take:    Idle, Buffer -> Got
trans Consume: Got -> Idle
`,
    },
    {
      name: '食事する哲学者 (デッドロック)',
      input: '37',
      code: `# 3 人の哲学者と 3 本のフォーク。全員が左のフォークを取るとデッドロック
# シード 37 では 33 ステップ目、シード 3 ではすぐに行き詰まる
policy: random
place F0 = 1
place F1 = 1
place F2 = 1
place Think0 = 1
place Think1 = 1
place Think2 = 1

trans TakeL0: Think0, F0 -> Hold0
trans TakeL1: Think1, F1 -> Hold1
trans TakeL2: Think2, F2 -> Hold2
trans TakeR0: Hold0, F1 -> Eat0
trans TakeR1: Hold1, F2 -> Eat1
trans TakeR2: Hold2, F0 -> Eat2
trans Done0: Eat0 -> Think0, F0, F1
trans Done1: Eat1 -> Think1, F1, F2
trans Done2: Eat2 -> Think2, F2, F0
`,
    },
    {
      name: '相互排除 (セマフォ)',
      input: '2',
      code: `# 2 つのプロセスが 1 つのクリティカルセクションを交互に使う
policy: maxparallel
place Mutex = 1
place IdleA = 1
place IdleB = 1

trans EnterA: IdleA, Mutex -> CritA
trans LeaveA: CritA -> IdleA, Mutex
trans EnterB: IdleB, Mutex -> CritB
trans LeaveB: CritB -> IdleB, Mutex
`,
    },
    {
      name: '足し算 (A + B → C)',
      code: `# トークンを C に移すだけで 3 + 4 を計算する。終わるとデッドロックで停止
policy: first
place A = 3
place B = 4
place C

trans MoveA: A -> C
trans MoveB: B -> C
`,
    },
    {
      name: '抑止アーク: B が空になってから A を移す',
      code: `policy: first
place A = 2
place B = 3

trans DrainB: B -> Trash
trans MoveA:  A, !B -> Out
`,
    },
  ],
  create(code, input) {
    const prog = compilePetri(code);
    const n = parseInt(input, 10);
    const seed = Number.isFinite(n) ? n : prog.seed ?? 1;
    return new PetriNet(prog, seed);
  },
};
