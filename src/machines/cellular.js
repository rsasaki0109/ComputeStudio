import { CompileError, clamp } from '../core/util.js';

const TYPES = ['life', 'elementary', 'wireworld'];

export function compileCA(code) {
  const cfg = { type: 'life', rule: null, width: 64, height: 48, wrap: true, offset: null, pattern: [] };
  const lines = code.split(/\r?\n/);
  let inPattern = false;
  lines.forEach((raw, i) => {
    const no = i + 1;
    if (inPattern) {
      if (raw.trim() === '' && cfg.pattern.length === 0) return;
      cfg.pattern.push(raw.replace(/\s+$/, ''));
      return;
    }
    const text = raw.replace(/#.*/, '').trim();
    if (!text) return;
    const m = text.match(/^(\w+)\s*:\s*(.*)$/);
    if (!m) throw new CompileError(`「キー: 値」の形式で書いてください: "${text}"`, no);
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    switch (key) {
      case 'type':
        if (!TYPES.includes(val)) throw new CompileError(`type は ${TYPES.join(' / ')} のいずれかです`, no);
        cfg.type = val;
        break;
      case 'rule':
        cfg.rule = val;
        break;
      case 'width':
      case 'height': {
        const n = parseInt(val, 10);
        if (!(n >= 4 && n <= 400)) throw new CompileError(`${key} は 4〜400 です`, no);
        cfg[key] = n;
        break;
      }
      case 'wrap':
        cfg.wrap = /^(true|yes|1|on)$/i.test(val);
        break;
      case 'offset': {
        const [x, y] = val.split(/[\s,]+/).map(Number);
        cfg.offset = { x: x | 0, y: y | 0 };
        break;
      }
      case 'pattern':
        inPattern = true;
        if (val) cfg.pattern.push(val);
        break;
      default:
        throw new CompileError(`不明なキー: ${key}`, no);
    }
  });
  while (cfg.pattern.length && cfg.pattern[cfg.pattern.length - 1].trim() === '') cfg.pattern.pop();

  if (cfg.type === 'life') {
    const rule = cfg.rule || 'B3/S23';
    const m = rule.toUpperCase().match(/^B(\d*)\/S(\d*)$/);
    if (!m) throw new CompileError(`Life のルールは B3/S23 の形式です: ${rule}`);
    cfg.birth = new Set([...m[1]].map(Number));
    cfg.survive = new Set([...m[2]].map(Number));
    cfg.ruleText = `B${m[1]}/S${m[2]}`;
  } else if (cfg.type === 'elementary') {
    const n = parseInt(cfg.rule ?? '110', 10);
    if (!(n >= 0 && n <= 255)) throw new CompileError('elementary のルール番号は 0〜255 です');
    cfg.ruleNum = n;
    cfg.ruleText = `Rule ${n}`;
  } else {
    cfg.ruleText = 'Wireworld';
  }
  return cfg;
}

const LIFE_ON = new Set(['O', 'o', '#', '*', '1', 'X', 'x', '@']);
const WW = { '.': 0, ' ': 0, '#': 3, '=': 3, H: 1, h: 1, t: 2, T: 2 };

class CellularAutomaton {
  constructor(cfg) {
    this.cfg = cfg;
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.line = null;
    const { width: w, height: h } = cfg;
    if (cfg.type === 'elementary') {
      this.row = new Uint8Array(w);
      const pat = cfg.pattern[0] ?? '';
      if (!pat.trim()) this.row[w >> 1] = 1;
      else {
        const off = cfg.offset ? cfg.offset.x : Math.max(0, (w - pat.length) >> 1);
        [...pat].forEach((c, i) => {
          if (LIFE_ON.has(c) && off + i < w) this.row[off + i] = 1;
        });
      }
      this.history = [this.row];
    } else {
      this.grid = new Uint8Array(w * h);
      const ph = cfg.pattern.length;
      const pw = Math.max(0, ...cfg.pattern.map((l) => l.length));
      const ox = cfg.offset ? cfg.offset.x : Math.max(0, (w - pw) >> 1);
      const oy = cfg.offset ? cfg.offset.y : Math.max(0, (h - ph) >> 1);
      cfg.pattern.forEach((line, y) => {
        [...line].forEach((c, x) => {
          const gx = ox + x;
          const gy = oy + y;
          if (gx >= w || gy >= h) return;
          const v = cfg.type === 'life' ? (LIFE_ON.has(c) ? 1 : 0) : (WW[c] ?? 0);
          this.grid[gy * w + gx] = v;
        });
      });
    }
    this.updateStatus();
  }
  population() {
    if (this.cfg.type === 'elementary') return this.row.reduce((a, b) => a + b, 0);
    if (this.cfg.type === 'wireworld') return this.grid.reduce((a, v) => a + (v === 1 ? 1 : 0), 0);
    return this.grid.reduce((a, b) => a + b, 0);
  }
  updateStatus() {
    const label = this.cfg.type === 'wireworld' ? '電子数' : '生存セル';
    this.status = `世代 ${this.stepCount} · ${label} ${this.population()} · ${this.cfg.ruleText}`;
  }
  cell(x, y) {
    const { width: w, height: h, wrap } = this.cfg;
    if (wrap) {
      x = (x + w) % w;
      y = (y + h) % h;
    } else if (x < 0 || y < 0 || x >= w || y >= h) return 0;
    return this.grid[y * w + x];
  }
  step() {
    const { width: w, height: h, type, wrap } = this.cfg;
    if (type === 'elementary') {
      const next = new Uint8Array(w);
      for (let x = 0; x < w; x++) {
        const l = x > 0 ? this.row[x - 1] : wrap ? this.row[w - 1] : 0;
        const c = this.row[x];
        const r = x < w - 1 ? this.row[x + 1] : wrap ? this.row[0] : 0;
        next[x] = (this.cfg.ruleNum >> ((l << 2) | (c << 1) | r)) & 1;
      }
      this.row = next;
      this.history.push(next);
      if (this.history.length > this.cfg.height) this.history.shift();
    } else {
      const next = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = this.grid[y * w + x];
          if (type === 'life') {
            let n = 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) n += this.cell(x + dx, y + dy);
            next[y * w + x] = v ? (this.cfg.survive.has(n) ? 1 : 0) : this.cfg.birth.has(n) ? 1 : 0;
          } else {
            // wireworld: 0 空, 1 電子の頭, 2 電子の尾, 3 導線
            if (v === 1) next[y * w + x] = 2;
            else if (v === 2) next[y * w + x] = 3;
            else if (v === 3) {
              let n = 0;
              for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && this.cell(x + dx, y + dy) === 1) n++;
              next[y * w + x] = n === 1 || n === 2 ? 1 : 3;
            }
          }
        }
      }
      this.grid = next;
    }
    this.stepCount++;
    this.updateStatus();
  }
  /** キャンバス上のクリックでセルを編集 */
  toggle(x, y) {
    const { width: w, type } = this.cfg;
    if (type === 'elementary') return;
    const i = y * w + x;
    if (type === 'life') this.grid[i] ^= 1;
    else this.grid[i] = (this.grid[i] + 1) % 4;
    this.updateStatus();
  }
  render(el, ctx) {
    const { width: w, height: h, type } = this.cfg;
    let canvas = el.querySelector('canvas.ca');
    if (!canvas) {
      el.innerHTML = `<div class="panel"><canvas class="ca"></canvas><p class="hint">${type === 'elementary' ? '上から下へ時間が進みます。' : 'セルをクリックして編集できます。'}</p></div>`;
      canvas = el.querySelector('canvas.ca');
      canvas.addEventListener('click', (ev) => {
        const r = canvas.getBoundingClientRect();
        const x = Math.floor(((ev.clientX - r.left) / r.width) * w);
        const y = Math.floor(((ev.clientY - r.top) / r.height) * h);
        this.toggle(clamp(x, 0, w - 1), clamp(y, 0, h - 1));
        ctx?.refresh();
      });
    }
    const cs = clamp(Math.floor(720 / w), 2, 16);
    if (canvas.width !== w * cs || canvas.height !== h * cs) {
      canvas.width = w * cs;
      canvas.height = h * cs;
    }
    const g = canvas.getContext('2d');
    g.fillStyle = '#0b1020';
    g.fillRect(0, 0, canvas.width, canvas.height);
    const gap = cs >= 6 ? 1 : 0;
    const colors = type === 'wireworld' ? [null, '#4fc3f7', '#ef5350', '#c9a227'] : [null, '#7ee787'];
    if (type === 'elementary') {
      g.fillStyle = colors[1];
      this.history.forEach((row, y) => {
        for (let x = 0; x < w; x++) if (row[x]) g.fillRect(x * cs, y * cs, cs - gap, cs - gap);
      });
    } else {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = this.grid[y * w + x];
          if (!v) continue;
          g.fillStyle = colors[v];
          g.fillRect(x * cs, y * cs, cs - gap, cs - gap);
        }
      }
    }
  }
}

export default {
  id: 'cellular',
  name: 'セルオートマトン',
  nameEn: 'Cellular Automata',
  category: '並列・自然計算',
  summary: '局所ルールの並列更新で計算する。Game of Life / Rule 110 / Wireworld はチューリング完全。',
  input: null,
  syntax: `type: life | elementary | wireworld
rule: B3/S23 (life)  /  0〜255 (elementary)
width: 64   height: 48   wrap: true
offset: x, y          (パターン配置位置。省略時は中央)
pattern:              (以降の行はすべてパターン。コメント不可)
  life: O # * で生存, . で死
  elementary: 1行目が初期行 (省略で中央1セル)
  wireworld: # 導線, H 電子の頭, t 電子の尾, . 空`,
  examples: [
    {
      name: 'Game of Life: グライダー銃',
      code: `type: life
rule: B3/S23
width: 64
height: 40
wrap: false
offset: 2, 2
pattern:
........................O...........
......................O.O...........
............OO......OO............OO
...........O...O....OO............OO
OO........O.....O...OO..............
OO........O...O.OO....O.O...........
..........O.....O.......O...........
...........O...O....................
............OO......................
`,
    },
    {
      name: 'Rule 110 (チューリング完全)',
      code: `type: elementary
rule: 110
width: 160
height: 100
pattern:
...............................................................................................................................................................O
`,
    },
    {
      name: 'Rule 30 (乱数生成)',
      code: `type: elementary
rule: 30
width: 161
height: 80
`,
    },
    {
      name: 'Wireworld: クロックとダイオード',
      code: `# Wireworld: 電子 (青=頭, 赤=尾) が導線 (黄) を流れる
# 左端のループがクロック。上の線のダイオードは順方向なので通し、
# 下の線は逆向きのダイオードなので電子が止まる。
type: wireworld
width: 44
height: 14
wrap: false
offset: 2, 3
pattern:
.tH.............##......................
#..##############.#############.........
.##.............##......................
........................................
........................................
.tH.............##......................
#..#############.##############.........
.##.............##......................
`,
    },
  ],
  create(code) {
    return new CellularAutomaton(compileCA(code));
  },
};
