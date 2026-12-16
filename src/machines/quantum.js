import { CompileError, esc, rng, sourceLines } from '../core/util.js';

const MAX_QUBITS = 10;
const S2 = Math.SQRT1_2;
// 1 量子ビットゲート: [[a, b], [c, d]] を複素数 [re, im] で
const c = (re, im = 0) => [re, im];
const FIXED = {
  X: [[c(0), c(1)], [c(1), c(0)]],
  Y: [[c(0), c(0, -1)], [c(0, 1), c(0)]],
  Z: [[c(1), c(0)], [c(0), c(-1)]],
  H: [[c(S2), c(S2)], [c(S2), c(-S2)]],
  S: [[c(1), c(0)], [c(0), c(0, 1)]],
  SDG: [[c(1), c(0)], [c(0), c(0, -1)]],
  T: [[c(1), c(0)], [c(0), c(S2, S2)]],
  TDG: [[c(1), c(0)], [c(0), c(S2, -S2)]],
  SX: [[c(0.5, 0.5), c(0.5, -0.5)], [c(0.5, -0.5), c(0.5, 0.5)]],
  I: [[c(1), c(0)], [c(0), c(1)]],
};
const PARAM = {
  RX: (t) => [[c(Math.cos(t / 2)), c(0, -Math.sin(t / 2))], [c(0, -Math.sin(t / 2)), c(Math.cos(t / 2))]],
  RY: (t) => [[c(Math.cos(t / 2)), c(-Math.sin(t / 2))], [c(Math.sin(t / 2)), c(Math.cos(t / 2))]],
  RZ: (t) => [[c(Math.cos(t / 2), -Math.sin(t / 2)), c(0)], [c(0), c(Math.cos(t / 2), Math.sin(t / 2))]],
  P: (t) => [[c(1), c(0)], [c(0), c(Math.cos(t), Math.sin(t))]],
};
// 制御付きゲート: 名前 -> [制御ビット数, 基本ゲート]
const CONTROLLED = { CX: [1, 'X'], CNOT: [1, 'X'], CY: [1, 'Y'], CZ: [1, 'Z'], CH: [1, 'H'], CCX: [2, 'X'], TOFFOLI: [2, 'X'], CCZ: [2, 'Z'] };

function evalAngle(s, line) {
  const src = s.replace(/π/g, 'pi').trim();
  if (!src || !/^[0-9.+\-*/() ]*$/.test(src.replace(/pi/gi, ''))) throw new CompileError(`角度の式が不正です: ${s}`, line);
  // 数字・演算子・pi のみを許可した上で評価する
  const v = Function(`"use strict"; const pi = Math.PI, PI = Math.PI; return (${src});`)();
  if (!Number.isFinite(v)) throw new CompileError(`角度が数値になりません: ${s}`, line);
  return v;
}

export function compileQuantum(code) {
  let n = null;
  const ops = [];
  for (const { text, no } of sourceLines(code)) {
    const qm = text.match(/^qubits?\s*:?\s*(\d+)$/i);
    if (qm) {
      n = +qm[1];
      if (n < 1 || n > MAX_QUBITS) throw new CompileError(`量子ビット数は 1〜${MAX_QUBITS} です`, no);
      continue;
    }
    if (n === null) throw new CompileError('最初に「qubits N」で量子ビット数を宣言してください', no);
    const m = text.match(/^([A-Za-z]+)\s*(?:\(([^)]*)\))?\s*(.*)$/);
    if (!m) throw new CompileError(`解釈できない行です: ${text}`, no);
    const name = m[1].toUpperCase();
    const args = m[3].split(/[\s,]+/).filter(Boolean);
    const qs = args.map((a) => {
      const q = parseInt(a.replace(/^q/i, ''), 10);
      if (!(q >= 0 && q < n)) throw new CompileError(`量子ビット番号 ${a} は 0〜${n - 1} の範囲外です`, no);
      return q;
    });
    if (new Set(qs).size !== qs.length) throw new CompileError('同じ量子ビットを重複して指定しています', no);
    const need = (k) => {
      if (qs.length !== k) throw new CompileError(`${name} は量子ビットを ${k} 個とります`, no);
    };
    if (name === 'MEASURE' || name === 'M') {
      ops.push({ kind: 'measure', qs: qs.length ? qs : [...Array(n).keys()], line: no, label: 'M' });
    } else if (name === 'BARRIER') {
      ops.push({ kind: 'barrier', qs: [...Array(n).keys()], line: no, label: '|' });
    } else if (name === 'SWAP') {
      need(2);
      ops.push({ kind: 'swap', qs, line: no, label: '×' });
    } else if (FIXED[name]) {
      need(1);
      ops.push({ kind: 'u', U: FIXED[name], target: qs[0], controls: [], qs, line: no, label: name });
    } else if (PARAM[name]) {
      if (m[2] === undefined) throw new CompileError(`${name}(角度) の形で角度を指定してください`, no);
      need(1);
      const t = evalAngle(m[2], no);
      ops.push({ kind: 'u', U: PARAM[name](t), target: qs[0], controls: [], qs, line: no, label: `${name}(${m[2].trim()})` });
    } else if (CONTROLLED[name]) {
      const [k, base] = CONTROLLED[name];
      need(k + 1);
      ops.push({ kind: 'u', U: FIXED[base], target: qs[k], controls: qs.slice(0, k), qs, line: no, label: base });
    } else if (name.startsWith('C') && PARAM[name.slice(1)]) {
      if (m[2] === undefined) throw new CompileError(`${name}(角度) の形で角度を指定してください`, no);
      need(2);
      const base = name.slice(1);
      ops.push({ kind: 'u', U: PARAM[base](evalAngle(m[2], no)), target: qs[1], controls: [qs[0]], qs, line: no, label: `${base}(${m[2].trim()})` });
    } else throw new CompileError(`不明なゲート: ${name}`, no);
  }
  if (n === null) throw new CompileError('「qubits N」で量子ビット数を宣言してください');
  return { n, ops };
}

class QuantumComputer {
  constructor(p, seed) {
    this.p = p;
    this.n = p.n;
    const N = 1 << p.n;
    this.re = new Float64Array(N);
    this.im = new Float64Array(N);
    this.re[0] = 1;
    this.pc = 0;
    this.stepCount = 0;
    this.output = '';
    this.classical = new Array(p.n).fill(null);
    this.rand = rng(seed);
    this.halted = p.ops.length === 0;
    this.status = this.halted ? 'ゲートがありません' : `|${'0'.repeat(p.n)}⟩ に初期化`;
  }
  get line() {
    return this.p.ops[this.pc]?.line ?? null;
  }
  applyU(U, t, controls) {
    const [[a, b], [cc, d]] = U;
    const bit = 1 << t;
    let cmask = 0;
    for (const q of controls) cmask |= 1 << q;
    const { re, im } = this;
    for (let i = 0; i < re.length; i++) {
      if (i & bit || (i & cmask) !== cmask) continue;
      const j = i | bit;
      const r0 = re[i], i0 = im[i], r1 = re[j], i1 = im[j];
      re[i] = a[0] * r0 - a[1] * i0 + b[0] * r1 - b[1] * i1;
      im[i] = a[0] * i0 + a[1] * r0 + b[0] * i1 + b[1] * r1;
      re[j] = cc[0] * r0 - cc[1] * i0 + d[0] * r1 - d[1] * i1;
      im[j] = cc[0] * i0 + cc[1] * r0 + d[0] * i1 + d[1] * r1;
    }
  }
  measure(q) {
    const bit = 1 << q;
    let p1 = 0;
    for (let i = 0; i < this.re.length; i++) if (i & bit) p1 += this.re[i] ** 2 + this.im[i] ** 2;
    const r = this.rand() < p1 ? 1 : 0;
    const norm = Math.sqrt(r ? p1 : 1 - p1) || 1;
    for (let i = 0; i < this.re.length; i++) {
      if (((i & bit) !== 0) !== (r === 1)) {
        this.re[i] = 0;
        this.im[i] = 0;
      } else {
        this.re[i] /= norm;
        this.im[i] /= norm;
      }
    }
    this.classical[q] = r;
    this.output += `測定 q${q} → ${r}  (P(1) = ${p1.toFixed(3)})\n`;
  }
  step() {
    if (this.halted) return;
    const op = this.p.ops[this.pc];
    if (op.kind === 'u') this.applyU(op.U, op.target, op.controls);
    else if (op.kind === 'swap') {
      const [a, b] = op.qs;
      this.applyU(FIXED.X, b, [a]);
      this.applyU(FIXED.X, a, [b]);
      this.applyU(FIXED.X, b, [a]);
    } else if (op.kind === 'measure') op.qs.forEach((q) => this.measure(q));
    this.pc++;
    this.stepCount++;
    this.status = `${this.pc}/${this.p.ops.length} ゲート適用`;
    if (this.pc >= this.p.ops.length) {
      this.halted = true;
      this.status = '回路の実行完了';
    }
  }
  ket(i) {
    return i.toString(2).padStart(this.n, '0');
  }
  circuitSvg() {
    const { n } = this;
    const ops = this.p.ops;
    const colW = 46;
    const rowH = 36;
    const x0 = 40;
    const W = x0 + Math.max(1, ops.length) * colW + 20;
    const H = n * rowH + 10;
    const yOf = (q) => 20 + (n - 1 - q) * rowH;
    let s = '';
    for (let q = 0; q < n; q++) {
      s += `<text x="4" y="${yOf(q) + 4}" class="qc-label">q${q}</text><line x1="${x0 - 8}" y1="${yOf(q)}" x2="${W - 6}" y2="${yOf(q)}" class="qc-wire"/>`;
    }
    ops.forEach((op, k) => {
      const x = x0 + k * colW + colW / 2;
      const cls = k < this.pc ? 'done' : k === this.pc ? 'cur' : '';
      s += `<g class="qc-op ${cls}">`;
      if (op.kind === 'barrier') {
        s += `<line x1="${x}" y1="6" x2="${x}" y2="${H - 4}" class="qc-barrier"/>`;
      } else if (op.kind === 'swap') {
        const [a, b] = op.qs;
        s += `<line x1="${x}" y1="${yOf(a)}" x2="${x}" y2="${yOf(b)}" class="qc-ctrl"/>`;
        for (const q of op.qs) s += `<text x="${x}" y="${yOf(q) + 5}" class="qc-swap">×</text>`;
      } else if (op.kind === 'measure') {
        for (const q of op.qs) s += `<rect x="${x - 15}" y="${yOf(q) - 13}" width="30" height="26" rx="4"/><text x="${x}" y="${yOf(q) + 4}">M</text>`;
      } else {
        if (op.controls.length) {
          const ys = op.qs.map(yOf);
          s += `<line x1="${x}" y1="${Math.min(...ys)}" x2="${x}" y2="${Math.max(...ys)}" class="qc-ctrl"/>`;
          for (const q of op.controls) s += `<circle cx="${x}" cy="${yOf(q)}" r="5" class="qc-dot"/>`;
        }
        if (op.controls.length && op.label === 'X') {
          s += `<circle cx="${x}" cy="${yOf(op.target)}" r="11" class="qc-oplus"/><line x1="${x - 11}" y1="${yOf(op.target)}" x2="${x + 11}" y2="${yOf(op.target)}" class="qc-ctrl"/><line x1="${x}" y1="${yOf(op.target) - 11}" x2="${x}" y2="${yOf(op.target) + 11}" class="qc-ctrl"/>`;
        } else {
          const lab = op.label.split('(')[0];
          const w = Math.max(28, lab.length * 9 + 8);
          s += `<rect x="${x - w / 2}" y="${yOf(op.target) - 13}" width="${w}" height="26" rx="4"><title>${esc(op.label)}</title></rect><text x="${x}" y="${yOf(op.target) + 4}">${esc(lab)}</text>`;
        }
      }
      s += '</g>';
    });
    return `<svg class="qc" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${s}</svg>`;
  }
  render(el) {
    let rows = '';
    const N = this.re.length;
    const showAll = N <= 32;
    for (let i = 0; i < N; i++) {
      const p = this.re[i] ** 2 + this.im[i] ** 2;
      if (!showAll && p < 1e-9) continue;
      const phase = Math.atan2(this.im[i], this.re[i]);
      const hue = Math.round(((phase / (2 * Math.PI)) * 360 + 360) % 360);
      const amp = `${this.re[i].toFixed(3)}${this.im[i] < 0 ? '−' : '+'}${Math.abs(this.im[i]).toFixed(3)}i`;
      rows += `<div class="amp${p < 1e-9 ? ' zero' : ''}"><code>|${this.ket(i)}⟩</code><span class="bar"><i style="width:${(p * 100).toFixed(1)}%;background:hsl(${hue} 75% 60%)"></i></span><span class="p">${(p * 100).toFixed(1)}%</span><small>${amp}</small></div>`;
    }
    const cl = this.classical.map((v, q) => `<span class="flag${v === 1 ? ' on' : ''}">c${q}=${v ?? '-'}</span>`).reverse().join('');
    el.innerHTML = `
      <div class="panel"><h4>量子回路</h4><div class="qc-wrap">${this.circuitSvg()}</div></div>
      <div class="panel"><h4>状態ベクトル (確率 · 色 = 位相)</h4>
        <p class="hint">ケットの右端が q0 です。${showAll ? '' : '確率 0 の基底は省略しています。'}</p>
        <div class="amps">${rows}</div></div>
      <div class="panel"><h4>古典ビット (測定結果)</h4>${cl}</div>`;
  }
}

export default {
  id: 'quantum',
  name: '量子コンピュータ',
  nameEn: 'Quantum Circuit',
  category: '並列・自然計算',
  summary: '量子ビットの重ね合わせとエンタングルメントを状態ベクトルでシミュレート。',
  input: { label: '測定の乱数シード', placeholder: '例: 42' },
  syntax: `qubits N                量子ビット数 (1〜10)
H 0   X 1   Y Z S T SDG TDG SX I
RX(pi/2) 0   RY(θ) RZ(θ) P(θ)   角度は pi を使った式
CX 0 1  (CNOT: 制御 0, 標的 1)   CY CZ CH   CP(θ) CRX(θ) CRY(θ) CRZ(θ)
CCX 0 1 2 (Toffoli)   CCZ   SWAP 0 1
MEASURE 0  (省略で全ビット)   BARRIER
状態 |...q1 q0⟩ の右端が q0`,
  examples: [
    {
      name: 'ベル状態 (エンタングルメント)',
      code: `# 2つの量子ビットをもつれさせる
qubits 2
H 0
CX 0 1
# |00⟩ と |11⟩ が 50% ずつ。片方を測るともう片方も決まる
MEASURE 0
MEASURE 1
`,
    },
    {
      name: 'GHZ 状態 (3量子ビット)',
      code: `qubits 3
H 0
CX 0 1
CX 1 2
`,
    },
    {
      name: 'グローバー探索 (|11⟩ を探す)',
      code: `# 4 通りの中から目的の解を 1 回の反復で見つける
qubits 2
H 0
H 1
BARRIER
# オラクル: |11⟩ の位相を反転
CZ 0 1
BARRIER
# 拡散演算子
H 0
H 1
X 0
X 1
CZ 0 1
X 0
X 1
H 0
H 1
`,
    },
    {
      name: '量子フーリエ変換 (3量子ビット)',
      code: `qubits 3
X 0          # 入力 |001⟩
BARRIER
H 2
CP(pi/2) 1 2
CP(pi/4) 0 2
H 1
CP(pi/2) 0 1
H 0
SWAP 0 2
`,
    },
    {
      name: 'ドイチュ・ジョサ (均衡関数)',
      code: `# f(x) = x0 xor x1 (均衡)。測定結果が 00 以外 → 均衡と 1 回で判定
qubits 3
X 2
H 0
H 1
H 2
BARRIER
CX 0 2
CX 1 2
BARRIER
H 0
H 1
MEASURE 0
MEASURE 1
`,
    },
  ],
  create(code, input) {
    const seed = parseInt(input, 10);
    return new QuantumComputer(compileQuantum(code), Number.isFinite(seed) ? seed : (Math.random() * 2 ** 32) >>> 0);
  },
};
