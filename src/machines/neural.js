import { CompileError, esc, rng } from '../core/util.js';

const ACTS = {
  sigmoid: { f: (x) => 1 / (1 + Math.exp(-x)), d: (y) => y * (1 - y), lo: 0, hi: 1 },
  tanh: { f: Math.tanh, d: (y) => 1 - y * y, lo: -1, hi: 1 },
  relu: { f: (x) => (x > 0 ? x : 0), d: (y) => (y > 0 ? 1 : 0), lo: 0, hi: 1 },
};

export function compileNeural(code) {
  const cfg = { layers: null, activation: 'tanh', lr: 0.5, seed: 1, epochs: 5000, target: 0.01, batch: 0, data: [] };
  let inData = false;
  code.split(/\r?\n/).forEach((raw, i) => {
    const no = i + 1;
    const text = raw.replace(/#.*/, '').trim();
    if (!text) return;
    if (inData) {
      const m = text.match(/^(.*?)->(.*)$/);
      if (!m) throw new CompileError(`データ行は「入力... -> 出力...」の形式です: "${text}"`, no);
      const x = m[1].trim().split(/[\s,]+/).filter(Boolean).map(Number);
      const y = m[2].trim().split(/[\s,]+/).filter(Boolean).map(Number);
      if ([...x, ...y].some((v) => !Number.isFinite(v))) throw new CompileError('データに数値以外が含まれています', no);
      cfg.data.push({ x, y, line: no });
      return;
    }
    const m = text.match(/^(\w+)\s*:\s*(.*)$/);
    if (!m) throw new CompileError(`「キー: 値」の形式で書いてください: "${text}"`, no);
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    const num = (lo, hi) => {
      const v = Number(val);
      if (!Number.isFinite(v) || v < lo || v > hi) throw new CompileError(`${key} は ${lo}〜${hi} の数値です`, no);
      return v;
    };
    switch (key) {
      case 'layers': {
        const ls = val.split(/[\s,]+/).filter(Boolean).map(Number);
        if (ls.length < 2 || ls.some((n) => !Number.isInteger(n) || n < 1 || n > 32)) throw new CompileError('layers は 1〜32 の整数を 2 個以上 (入力 … 出力)', no);
        cfg.layers = ls;
        break;
      }
      case 'activation':
        if (!ACTS[val]) throw new CompileError(`activation は ${Object.keys(ACTS).join(' / ')} です`, no);
        cfg.activation = val;
        break;
      case 'lr': cfg.lr = num(1e-6, 100); break;
      case 'seed': cfg.seed = Math.floor(num(0, 2 ** 32)); break;
      case 'epochs': cfg.epochs = Math.floor(num(1, 1e7)); break;
      case 'target': cfg.target = num(0, 10); break;
      case 'batch': cfg.batch = val === 'full' ? 0 : Math.floor(num(0, 1e6)); break;
      case 'data':
        inData = true;
        break;
      default:
        throw new CompileError(`不明なキー: ${key}`, no);
    }
  });
  if (!cfg.layers) throw new CompileError('layers: 入力数 隠れ層... 出力数 を指定してください');
  if (!cfg.data.length) throw new CompileError('data: の後に学習データを書いてください');
  const nIn = cfg.layers[0];
  const nOut = cfg.layers[cfg.layers.length - 1];
  for (const d of cfg.data) {
    if (d.x.length !== nIn) throw new CompileError(`入力の数が layers の先頭 (${nIn}) と一致しません`, d.line);
    if (d.y.length !== nOut) throw new CompileError(`出力の数が layers の末尾 (${nOut}) と一致しません`, d.line);
  }
  return cfg;
}

export class Network {
  constructor(layers, activation, seed) {
    this.layers = layers;
    this.act = ACTS[activation];
    this.out = ACTS.sigmoid;
    const r = rng(seed);
    // W[l][j][i]: 層 l の i から層 l+1 の j への重み, B[l][j]: バイアス
    this.W = [];
    this.B = [];
    for (let l = 0; l < layers.length - 1; l++) {
      const a = layers[l];
      const b = layers[l + 1];
      const s = Math.sqrt(6 / (a + b));
      this.W.push(Array.from({ length: b }, () => Array.from({ length: a }, () => (r() * 2 - 1) * s)));
      this.B.push(Array.from({ length: b }, () => (r() * 2 - 1) * 0.1));
    }
  }
  forward(x) {
    const acts = [x.slice()];
    for (let l = 0; l < this.W.length; l++) {
      const f = l === this.W.length - 1 ? this.out.f : this.act.f;
      const prev = acts[l];
      acts.push(this.W[l].map((row, j) => f(row.reduce((s, w, i) => s + w * prev[i], this.B[l][j]))));
    }
    return acts;
  }
  predict(x) {
    const a = this.forward(x);
    return a[a.length - 1];
  }
  loss(data) {
    let s = 0;
    for (const d of data) {
      const y = this.predict(d.x);
      y.forEach((v, k) => (s += (v - d.y[k]) ** 2));
    }
    return s / data.length;
  }
  /** バッチに対する勾配降下 1 回 (平均二乗誤差) */
  train(batch, lr) {
    const L = this.W.length;
    const gW = this.W.map((m) => m.map((row) => row.map(() => 0)));
    const gB = this.B.map((v) => v.map(() => 0));
    for (const d of batch) {
      const a = this.forward(d.x);
      let delta = a[L].map((y, k) => 2 * (y - d.y[k]) * this.out.d(y));
      for (let l = L - 1; l >= 0; l--) {
        const prev = a[l];
        for (let j = 0; j < delta.length; j++) {
          gB[l][j] += delta[j];
          for (let i = 0; i < prev.length; i++) gW[l][j][i] += delta[j] * prev[i];
        }
        if (l > 0) {
          delta = prev.map((y, i) => this.act.d(y) * delta.reduce((s, dj, j) => s + dj * this.W[l][j][i], 0));
        }
      }
    }
    const k = lr / batch.length;
    for (let l = 0; l < L; l++) {
      for (let j = 0; j < this.W[l].length; j++) {
        this.B[l][j] -= k * gB[l][j];
        for (let i = 0; i < this.W[l][j].length; i++) this.W[l][j][i] -= k * gW[l][j][i];
      }
    }
  }
}

class NeuralMachine {
  constructor(cfg) {
    this.cfg = cfg;
    this.net = new Network(cfg.layers, cfg.activation, cfg.seed);
    this.shuffleRand = rng(cfg.seed ^ 0x9e3779b9);
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.line = null;
    this.selected = 0;
    this.lossValue = this.net.loss(cfg.data);
    this.lossHist = [this.lossValue];
    this.histStride = 1;
    this.status = `初期損失 ${this.lossValue.toExponential(3)}`;
  }
  get epoch() {
    return this.stepCount;
  }
  batches() {
    const { data, batch } = this.cfg;
    if (!batch || batch >= data.length) return [data];
    const idx = data.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(this.shuffleRand() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const out = [];
    for (let i = 0; i < idx.length; i += batch) out.push(idx.slice(i, i + batch).map((k) => data[k]));
    return out;
  }
  accuracy() {
    let ok = 0;
    for (const d of this.cfg.data) {
      const y = this.net.predict(d.x);
      if (y.every((v, k) => (v >= 0.5 ? 1 : 0) === (d.y[k] >= 0.5 ? 1 : 0))) ok++;
    }
    return ok / this.cfg.data.length;
  }
  step() {
    if (this.halted) return;
    for (const b of this.batches()) this.net.train(b, this.cfg.lr);
    this.stepCount++;
    this.lossValue = this.net.loss(this.cfg.data);
    if (this.stepCount % this.histStride === 0) {
      this.lossHist.push(this.lossValue);
      if (this.lossHist.length > 400) {
        this.lossHist = this.lossHist.filter((_, i) => i % 2 === 0);
        this.histStride *= 2;
      }
    }
    const acc = this.accuracy();
    this.status = `エポック ${this.stepCount} · 損失 ${this.lossValue.toExponential(3)} · 正解率 ${(acc * 100).toFixed(0)}%`;
    if (this.stepCount % 1000 === 0) this.output += `epoch ${this.stepCount}: loss=${this.lossValue.toExponential(3)} acc=${(acc * 100).toFixed(0)}%\n`;
    if (this.lossValue < this.cfg.target) this.finish(`収束 (損失 < ${this.cfg.target})`);
    else if (this.stepCount >= this.cfg.epochs) this.finish('最大エポックに到達');
  }
  finish(msg) {
    this.halted = true;
    this.status = `${msg} · ${this.stepCount} エポック · 正解率 ${(this.accuracy() * 100).toFixed(0)}%`;
    this.output += `${msg}: ${this.stepCount} エポック, loss=${this.lossValue.toExponential(3)}\n`;
    for (const d of this.cfg.data) {
      this.output += `  ${d.x.join(' ')} -> ${this.net.predict(d.x).map((v) => v.toFixed(3)).join(' ')}  (正解 ${d.y.join(' ')})\n`;
    }
  }
  // ---------- 描画 ----------
  netSvg() {
    const { layers } = this.cfg;
    const d = this.cfg.data[this.selected] ?? this.cfg.data[0];
    const acts = this.net.forward(d.x);
    const W = 480;
    const maxN = Math.max(...layers);
    const H = Math.max(160, maxN * 34 + 30);
    const pos = layers.map((n, l) => Array.from({ length: n }, (_, i) => ({ x: 40 + (l * (W - 80)) / (layers.length - 1), y: ((i + 1) * H) / (n + 1) })));
    let maxW = 1e-9;
    this.net.W.forEach((m) => m.forEach((row) => row.forEach((w) => (maxW = Math.max(maxW, Math.abs(w))))));
    let edges = '';
    this.net.W.forEach((m, l) =>
      m.forEach((row, j) =>
        row.forEach((w, i) => {
          const a = pos[l][i];
          const b = pos[l + 1][j];
          const t = Math.abs(w) / maxW;
          edges += `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${w >= 0 ? '#7ee787' : '#ff7b72'}" stroke-opacity="${(0.15 + 0.75 * t).toFixed(2)}" stroke-width="${(0.5 + 3.5 * t).toFixed(2)}"><title>w = ${w.toFixed(3)}</title></line>`;
        }),
      ),
    );
    let nodes = '';
    pos.forEach((col, l) =>
      col.forEach((p, i) => {
        const v = acts[l][i];
        const isOut = l === layers.length - 1;
        const a = l === 0 ? { lo: 0, hi: 1 } : isOut ? ACTS.sigmoid : this.net.act;
        const t = Math.max(0, Math.min(1, (v - a.lo) / (a.hi - a.lo || 1)));
        const fill = `hsl(${200 - 160 * t} 70% ${18 + 42 * t}%)`;
        nodes += `<g class="nn-node"><circle cx="${p.x}" cy="${p.y}" r="13" fill="${fill}"/><text x="${p.x}" y="${p.y + 4}">${v.toFixed(2)}</text>${l > 0 ? `<title>bias = ${this.net.B[l - 1][i].toFixed(3)}</title>` : ''}</g>`;
      }),
    );
    return `<svg class="nn-svg" viewBox="0 0 ${W} ${H}">${edges}${nodes}</svg>`;
  }
  lossSvg() {
    const h = this.lossHist;
    const W = 480;
    const H = 120;
    const lg = h.map((v) => Math.log10(Math.max(v, 1e-12)));
    const max = Math.max(...lg);
    const min = Math.min(...lg, Math.log10(Math.max(this.cfg.target, 1e-12)));
    const span = max - min || 1;
    const y = (v) => 8 + ((max - v) / span) * (H - 16);
    const pts = lg.map((v, i) => `${(h.length > 1 ? (i * W) / (h.length - 1) : 0).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    const ty = y(Math.log10(Math.max(this.cfg.target, 1e-12)));
    return `<svg class="nn-loss" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${ty}" y2="${ty}" class="nn-target"/><polyline points="${pts}"/></svg>`;
  }
  table() {
    const rows = this.cfg.data
      .map((d, i) => {
        const y = this.net.predict(d.x);
        const ok = y.every((v, k) => (v >= 0.5 ? 1 : 0) === (d.y[k] >= 0.5 ? 1 : 0));
        return `<tr class="nn-row${i === this.selected ? ' next' : ''}" data-row="${i}"><td>${d.x.map((v) => +v.toFixed(3)).join(' ')}</td><td>${d.y.join(' ')}</td><td>${y.map((v) => v.toFixed(3)).join(' ')}</td><td class="${ok ? 'nn-ok' : 'nn-ng'}">${ok ? '✓' : '✗'}</td></tr>`;
      })
      .join('');
    return `<table class="grid-table nn-table"><thead><tr><th>入力</th><th>正解</th><th>出力</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  drawBoundary(canvas) {
    const N = 40;
    const xs = this.cfg.data.map((d) => d.x[0]);
    const ys = this.cfg.data.map((d) => d.x[1]);
    const pad = (a) => {
      const lo = Math.min(...a);
      const hi = Math.max(...a);
      const m = (hi - lo || 1) * 0.15;
      return [lo - m, hi + m];
    };
    const [x0, x1] = pad(xs);
    const [y0, y1] = pad(ys);
    const S = 240;
    canvas.width = S;
    canvas.height = S;
    const g = canvas.getContext('2d');
    const c = S / N;
    for (let gy = 0; gy < N; gy++) {
      for (let gx = 0; gx < N; gx++) {
        const x = x0 + ((gx + 0.5) / N) * (x1 - x0);
        const y = y1 - ((gy + 0.5) / N) * (y1 - y0);
        const v = this.net.predict([x, y])[0];
        g.fillStyle = `hsl(${210 - 170 * v} 60% ${16 + 30 * Math.abs(v - 0.5) * 2}%)`;
        g.fillRect(gx * c, gy * c, c + 0.5, c + 0.5);
      }
    }
    this.cfg.data.forEach((d, i) => {
      const px = ((d.x[0] - x0) / (x1 - x0)) * S;
      const py = ((y1 - d.x[1]) / (y1 - y0)) * S;
      g.beginPath();
      g.arc(px, py, i === this.selected ? 6 : 4.5, 0, Math.PI * 2);
      g.fillStyle = d.y[0] >= 0.5 ? '#f0b429' : '#79c0ff';
      g.fill();
      g.lineWidth = i === this.selected ? 2.5 : 1.5;
      g.strokeStyle = '#0b1020';
      g.stroke();
    });
  }
  render(el, ctx) {
    const two = this.cfg.layers[0] === 2 && this.cfg.layers[this.cfg.layers.length - 1] >= 1;
    el.innerHTML = `
      <div class="panel"><div class="kv"><span>構成</span><b class="badge">${this.cfg.layers.join('-')}</b><span>活性化</span><b>${esc(this.cfg.activation)}</b><span>学習率</span><b>${this.cfg.lr}</b><span>損失</span><b>${this.lossValue.toExponential(3)}</b></div>
        ${this.netSvg()}
        <p class="hint">ノードの色と数値は選択中のデータ (表で強調表示) に対する活性値。線は緑 = 正の重み, 赤 = 負の重み, 太さ = 大きさ。</p></div>
      <div class="cols">
        <div class="panel"><h4>予測 (行をクリックで選択)</h4>${this.table()}</div>
        ${two ? '<div class="panel"><h4>決定境界 (出力 0)</h4><canvas class="nn-boundary"></canvas></div>' : ''}
      </div>
      <div class="panel"><h4>損失の推移 (対数, 点線 = 目標)</h4>${this.lossSvg()}</div>`;
    if (two) this.drawBoundary(el.querySelector('canvas.nn-boundary'));
    el.onclick = (ev) => {
      const r = ev.target.closest('[data-row]');
      if (!r) return;
      this.selected = +r.dataset.row;
      ctx?.refresh();
    };
  }
}

export default {
  id: 'neural',
  name: 'ニューラルネットワーク',
  nameEn: 'Neural Network (MLP)',
  category: '並列・自然計算',
  summary: 'ニューロンの重みを誤差逆伝播で学習し、データから計算を獲得する。',
  input: null,
  syntax: `layers: 2 4 1          入力数 隠れ層... 出力数
activation: tanh       隠れ層の活性化 sigmoid | tanh | relu (出力層は sigmoid)
lr: 0.5   seed: 1      学習率 / 重み初期化の乱数シード
epochs: 5000           最大エポック数   target: 0.01  目標損失 (MSE)
batch: full            ミニバッチサイズ (full = 全データ)
data:                  以降の行が学習データ  入力... -> 出力...
  0 1 -> 1
1 ステップ = 1 エポック。損失が target を下回ると停止します。`,
  examples: [
    {
      name: 'XOR (2-4-1)',
      code: `# 線形分離できない XOR を隠れ層で解く
layers: 2 4 1
activation: tanh
lr: 0.5
seed: 1
epochs: 5000
target: 0.005
data:
0 0 -> 0
0 1 -> 1
1 0 -> 1
1 1 -> 0
`,
    },
    {
      name: 'XOR (2-2-1, 最小構成)',
      code: `# 隠れニューロン 2 個でも XOR は解ける。
# ただし初期値次第で局所解に陥る: seed を 3 にすると損失が 0.125 で止まる
layers: 2 2 1
activation: sigmoid
lr: 2
seed: 4
epochs: 20000
target: 0.01
data:
0 0 -> 0
0 1 -> 1
1 0 -> 1
1 1 -> 0
`,
    },
    {
      name: 'AND (単純パーセプトロン)',
      code: `# 隠れ層なし: AND は線形分離可能なので 1 層で学習できる
# (同じ構成で XOR を試すと収束しない)
layers: 2 1
lr: 2
seed: 1
epochs: 5000
target: 0.01
data:
0 0 -> 0
0 1 -> 0
1 0 -> 0
1 1 -> 1
`,
    },
    {
      name: '円の内側/外側 (2D 分類)',
      code: `# 原点からの距離が 1 未満なら 1。決定境界が円に近づく様子を見よう
layers: 2 8 1
activation: tanh
lr: 0.3
seed: 2
epochs: 8000
target: 0.01
data:
0 0 -> 1
0.5 0.2 -> 1
-0.4 0.5 -> 1
0.3 -0.6 -> 1
-0.6 -0.3 -> 1
0.1 0.8 -> 1
-0.8 0.1 -> 1
0.6 0.6 -> 1
-0.2 -0.2 -> 1
0.7 -0.3 -> 1
1.5 0 -> 0
-1.5 0.2 -> 0
0 1.5 -> 0
0.2 -1.6 -> 0
1.1 1.1 -> 0
-1.1 1.0 -> 0
1.2 -1.0 -> 0
-1.0 -1.2 -> 0
1.6 0.9 -> 0
-1.4 -0.8 -> 0
`,
    },
    {
      name: '3bit パリティ',
      code: `# 1 の個数が奇数なら 1。XOR を 3 入力に拡張した難しい問題
layers: 3 6 1
activation: tanh
lr: 0.5
seed: 4
epochs: 20000
target: 0.01
data:
0 0 0 -> 0
0 0 1 -> 1
0 1 0 -> 1
0 1 1 -> 0
1 0 0 -> 1
1 0 1 -> 0
1 1 0 -> 0
1 1 1 -> 1
`,
    },
  ],
  create(code) {
    return new NeuralMachine(compileNeural(code));
  },
};
