import { CompileError, esc, parseIntLiteral, rng } from '../core/util.js';

const MAX_ACCESSES = 200000;
const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
const log2 = (n) => Math.round(Math.log2(n));
const hex = (v) => '0x' + v.toString(16).toUpperCase();

// ---------- 小さな式評価器 (数値, ループ変数, + - * / % ( )) ----------
function parseExpr(src, no) {
  const toks = [];
  const re = /\s*(?:(0x[0-9a-f]+|0b[01]+|\d+)|([A-Za-z_]\w*)|([-+*/%()]))/iy;
  let i = 0;
  const s = src.trim();
  while (i < s.length) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) throw new CompileError(`アドレス式を解釈できません: "${s.slice(i)}"`, no);
    i = re.lastIndex;
    toks.push(m[1] ? { n: parseIntLiteral(m[1]) } : m[2] ? { v: m[2] } : { o: m[3] });
  }
  let p = 0;
  const expr = () => {
    let l = term();
    while (toks[p]?.o === '+' || toks[p]?.o === '-') {
      const o = toks[p++].o;
      const r = term();
      const a = l;
      l = o === '+' ? (e) => a(e) + r(e) : (e) => a(e) - r(e);
    }
    return l;
  };
  const term = () => {
    let l = unary();
    while (['*', '/', '%'].includes(toks[p]?.o)) {
      const o = toks[p++].o;
      const r = unary();
      const a = l;
      l = o === '*' ? (e) => a(e) * r(e) : o === '/' ? (e) => Math.floor(a(e) / r(e)) : (e) => a(e) % r(e);
    }
    return l;
  };
  const unary = () => {
    if (toks[p]?.o === '-') {
      p++;
      const a = unary();
      return (e) => -a(e);
    }
    const t = toks[p++];
    if (!t) throw new CompileError('アドレス式が途中で終わっています', no);
    if (t.n !== undefined) return () => t.n;
    if (t.v) {
      const name = t.v;
      return (e) => {
        if (!(name in e)) throw new CompileError(`未定義の変数: ${name}`, no);
        return e[name];
      };
    }
    if (t.o === '(') {
      const e = expr();
      if (toks[p++]?.o !== ')') throw new CompileError(') が必要です', no);
      return e;
    }
    throw new CompileError(`予期しない "${t.o}"`, no);
  };
  const f = expr();
  if (p < toks.length) throw new CompileError('アドレス式の後に余分な記述があります', no);
  return f;
}

function parseCacheParams(pairs, no, defaults) {
  const cfg = { ...defaults };
  for (const [k, v] of pairs) {
    const key = k.toLowerCase();
    if (key === 'size' || key === 'block') {
      const n = parseIntLiteral(v);
      if (!isPow2(n)) throw new CompileError(`${key} は 2 のべき乗です: ${v}`, no);
      cfg[key] = n;
    } else if (key === 'ways') {
      if (/^(full|fa|all)$/i.test(v)) cfg.ways = 'full';
      else {
        const n = parseIntLiteral(v);
        if (!isPow2(n)) throw new CompileError(`ways は 2 のべき乗か full です: ${v}`, no);
        cfg.ways = n;
      }
    } else if (key === 'policy') {
      const p = v.toUpperCase();
      if (!['LRU', 'FIFO', 'RANDOM'].includes(p)) throw new CompileError('policy は LRU / FIFO / RANDOM です', no);
      cfg.policy = p;
    } else if (key === 'write') {
      const w = v.toLowerCase();
      if (!['back', 'through'].includes(w)) throw new CompileError('write は back / through です', no);
      cfg.write = w;
    } else throw new CompileError(`不明な設定: ${k}`, no);
  }
  return cfg;
}

function finishCfg(c, name, no) {
  const ways = c.ways === 'full' ? c.size / c.block : c.ways;
  if (c.block > c.size) throw new CompileError(`${name}: block が size より大きいです`, no);
  if (ways > c.size / c.block) throw new CompileError(`${name}: ways が多すぎます (最大 ${c.size / c.block})`, no);
  return { ...c, ways, sets: c.size / c.block / ways };
}

export function compileCache(code) {
  const DEF = { size: 256, block: 16, ways: 1, policy: 'LRU', write: 'back' };
  let l1 = { ...DEF };
  let l2 = null;
  let seed = 1;
  const root = [];
  const stack = [{ body: root, kind: 'root' }];
  code.split(/\r?\n/).forEach((raw, i) => {
    const no = i + 1;
    const text = raw.replace(/(#|\/\/).*$/, '').trim();
    if (!text) return;
    let m;
    const cur = stack[stack.length - 1].body;
    if ((m = text.match(/^(size|block|ways|policy|write)\s*:\s*(\S+)$/i))) {
      l1 = parseCacheParams([[m[1], m[2]]], no, l1);
    } else if ((m = text.match(/^seed\s*:\s*(\d+)$/i))) {
      seed = +m[1];
    } else if ((m = text.match(/^l2\s*:\s*(.*)$/i))) {
      const pairs = m[1].split(/[\s,]+/).filter(Boolean).map((kv) => {
        const [k, v] = kv.split('=');
        if (!v) throw new CompileError(`l2 の設定は key=value です: ${kv}`, no);
        return [k, v];
      });
      l2 = { cfg: parseCacheParams(pairs, no, { size: 1024, block: 16, ways: 4, policy: 'LRU', write: 'back' }), line: no };
    } else if ((m = text.match(/^([RW])\s+(.+)$/i))) {
      cur.push({ t: 'acc', op: m[1].toUpperCase(), addr: parseExpr(m[2], no), line: no });
    } else if ((m = text.match(/^loop\s+([A-Za-z_]\w*)\s+(\S+)\s+(\S+)(?:\s+(\S+))?$/i))) {
      const node = { t: 'loop', v: m[1], from: parseExpr(m[2], no), to: parseExpr(m[3], no), by: m[4] ? parseExpr(m[4], no) : () => 1, body: [], line: no };
      cur.push(node);
      stack.push({ body: node.body, kind: 'loop', line: no });
    } else if ((m = text.match(/^repeat\s+(\d+)$/i))) {
      const node = { t: 'repeat', n: +m[1], body: [], line: no };
      cur.push(node);
      stack.push({ body: node.body, kind: 'repeat', line: no });
    } else if (/^end$/i.test(text)) {
      if (stack.length === 1) throw new CompileError('対応する loop / repeat がない end です', no);
      stack.pop();
    } else if ((m = text.match(/^report(?:\s+(.*))?$/i))) {
      cur.push({ t: 'report', label: (m[1] ?? '').replace(/^"(.*)"$/, '$1'), line: no });
    } else throw new CompileError(`解釈できない行です: "${text}"`, no);
  });
  if (stack.length > 1) throw new CompileError(`${stack[stack.length - 1].kind} が end で閉じていません`, stack[stack.length - 1].line);

  const trace = [];
  const run = (body, env) => {
    for (const n of body) {
      if (n.t === 'acc') {
        const addr = n.addr(env);
        if (!Number.isFinite(addr) || addr < 0) throw new CompileError(`アドレスが不正です: ${addr}`, n.line);
        trace.push({ op: n.op, addr: Math.floor(addr), line: n.line });
        if (trace.length > MAX_ACCESSES) throw new CompileError(`アクセス数が ${MAX_ACCESSES} を超えました`, n.line);
      } else if (n.t === 'report') trace.push({ op: 'REPORT', label: n.label, line: n.line });
      else if (n.t === 'repeat') for (let k = 0; k < n.n; k++) run(n.body, env);
      else {
        const from = n.from(env);
        const to = n.to(env);
        const by = n.by(env);
        if (!by) throw new CompileError('loop のステップが 0 です', n.line);
        for (let v = from; by > 0 ? v < to : v > to; v += by) run(n.body, { ...env, [n.v]: v });
      }
    }
  };
  run(root, {});
  if (!trace.some((t) => t.op !== 'REPORT')) throw new CompileError('アクセス (R / W) がありません');
  return { l1: finishCfg(l1, 'L1', null), l2: l2 ? finishCfg(l2.cfg, 'L2', l2.line) : null, trace, seed };
}

// ---------- キャッシュ本体 ----------
export class Cache {
  constructor(cfg, name, next, rand) {
    Object.assign(this, cfg);
    this.name = name;
    this.next = next; // 下位の Cache または null (メインメモリ)
    this.rand = rand;
    this.offBits = log2(this.block);
    this.idxBits = log2(this.sets);
    this.lines = Array.from({ length: this.sets }, () =>
      Array.from({ length: this.ways }, () => ({ valid: false, tag: 0, dirty: false, used: 0, born: 0 })),
    );
    this.clock = 0;
    this.stats = { access: 0, hit: 0, miss: 0, writeback: 0 };
    this.mem = { read: 0, write: 0 };
  }
  split(addr) {
    const blockNo = Math.floor(addr / this.block);
    return { offset: addr % this.block, index: blockNo % this.sets, tag: Math.floor(blockNo / this.sets), blockNo };
  }
  lower(op, addr) {
    if (this.next) return this.next.access(op, addr);
    if (op === 'R') this.mem.read++;
    else this.mem.write++;
    return null;
  }
  victim(set) {
    const free = set.findIndex((l) => !l.valid);
    if (free >= 0) return free;
    if (this.policy === 'RANDOM') return Math.floor(this.rand() * set.length);
    const key = this.policy === 'LRU' ? 'used' : 'born';
    let best = 0;
    set.forEach((l, k) => {
      if (l[key] < set[best][key]) best = k;
    });
    return best;
  }
  access(op, addr) {
    this.clock++;
    this.stats.access++;
    const { index, tag, blockNo } = this.split(addr);
    const set = this.lines[index];
    const way = set.findIndex((l) => l.valid && l.tag === tag);
    const r = { op, addr, index, tag, way, hit: way >= 0, evicted: null, filled: false, lower: null, lowerWB: null };
    if (r.hit) {
      this.stats.hit++;
      set[way].used = this.clock;
      if (op === 'W') {
        if (this.write === 'back') set[way].dirty = true;
        else r.lower = this.lower('W', addr);
      }
      return r;
    }
    this.stats.miss++;
    if (op === 'W' && this.write === 'through') {
      // ライトスルー: 書き込みミスは割り当てない (no-write-allocate)
      r.lower = this.lower('W', addr);
      return r;
    }
    const v = this.victim(set);
    const line = set[v];
    if (line.valid) {
      r.evicted = { tag: line.tag, dirty: line.dirty };
      if (line.dirty) {
        this.stats.writeback++;
        r.lowerWB = this.lower('W', (line.tag * this.sets + index) * this.block);
      }
    }
    r.lower = this.lower('R', blockNo * this.block);
    Object.assign(line, { valid: true, tag, dirty: op === 'W', used: this.clock, born: this.clock });
    r.way = v;
    r.filled = true;
    return r;
  }
}

/** 3C 分類用: 同容量の完全連想 LRU の影キャッシュ */
class Shadow {
  constructor(blocks) {
    this.cap = blocks;
    this.order = new Map(); // blockNo -> true (挿入順 = LRU 順)
    this.seen = new Set();
  }
  classify(blockNo, hit) {
    const first = !this.seen.has(blockNo);
    this.seen.add(blockNo);
    const faHit = this.order.has(blockNo);
    if (faHit) this.order.delete(blockNo);
    this.order.set(blockNo, true);
    if (this.order.size > this.cap) this.order.delete(this.order.keys().next().value);
    if (hit) return null;
    return first ? '初期参照' : faHit ? '競合' : '容量';
  }
}

class CacheSim {
  constructor(p) {
    this.p = p;
    const rand = rng(p.seed);
    this.l2 = p.l2 ? new Cache(p.l2, 'L2', null, rand) : null;
    this.l1 = new Cache(p.l1, 'L1', this.l2, rand);
    this.shadow = new Shadow(p.l1.size / p.l1.block);
    this.pos = 0;
    this.stepCount = 0;
    this.output = '';
    this.halted = false;
    this.last = null;
    this.log = [];
    this.miss3c = { 初期参照: 0, 容量: 0, 競合: 0 };
    this.mark = { access: 0, hit: 0 };
    this.status = 'リセット';
    this.skipReports();
  }
  get line() {
    return this.p.trace[this.pos]?.line ?? null;
  }
  get hitRate() {
    const s = this.l1.stats;
    return s.access ? s.hit / s.access : 0;
  }
  skipReports() {
    while (this.p.trace[this.pos]?.op === 'REPORT') {
      const t = this.p.trace[this.pos++];
      const s = this.l1.stats;
      const n = s.access - this.mark.access;
      const h = s.hit - this.mark.hit;
      this.output += `${t.label || 'report'}: ${n} アクセス, ヒット ${h}, ミス ${n - h}, ヒット率 ${n ? ((h / n) * 100).toFixed(1) : '—'}%\n`;
      this.mark = { access: s.access, hit: s.hit };
    }
    if (this.pos >= this.p.trace.length) this.finish();
  }
  finish() {
    if (this.halted) return;
    this.halted = true;
    const s = this.l1.stats;
    this.status = `完了 — ヒット率 ${(this.hitRate * 100).toFixed(1)}% (${s.hit}/${s.access})`;
    const mem = this.l2 ? this.l2.mem : this.l1.mem;
    this.output += `L1: ${s.access} アクセス, ヒット ${s.hit}, ミス ${s.miss} (初期参照 ${this.miss3c['初期参照']} / 容量 ${this.miss3c['容量']} / 競合 ${this.miss3c['競合']}), ライトバック ${s.writeback}\n`;
    if (this.l2) this.output += `L2: ${this.l2.stats.access} アクセス, ヒット ${this.l2.stats.hit}, ミス ${this.l2.stats.miss}\n`;
    this.output += `メインメモリ: 読み出し ${mem.read}, 書き込み ${mem.write}\n`;
  }
  step() {
    if (this.halted) return;
    const t = this.p.trace[this.pos++];
    const r = this.l1.access(t.op, t.addr);
    const kind = this.shadow.classify(Math.floor(t.addr / this.l1.block), r.hit);
    if (kind) this.miss3c[kind]++;
    r.kind = kind;
    this.last = r;
    this.log.push(r);
    if (this.log.length > 14) this.log.shift();
    this.stepCount++;
    this.status = `${this.stepCount}/${this.p.trace.filter((x) => x.op !== 'REPORT').length} アクセス · ヒット率 ${(this.hitRate * 100).toFixed(1)}%`;
    this.skipReports();
  }

  gridHtml(c, cur) {
    const maxRows = 32;
    let lo = 0;
    if (c.sets > maxRows) lo = Math.max(0, Math.min(c.sets - maxRows, (cur?.index ?? 0) - maxRows / 2));
    const hi = Math.min(c.sets, lo + maxRows);
    let head = '<th>セット</th>';
    for (let w = 0; w < c.ways; w++) head += `<th>way ${w}</th>`;
    let rows = '';
    for (let s = lo; s < hi; s++) {
      const set = c.lines[s];
      const ranks = [...set].map((l, k) => [k, c.policy === 'FIFO' ? l.born : l.used]).filter(([k]) => set[k].valid).sort((a, b) => b[1] - a[1]);
      let tds = '';
      set.forEach((l, w) => {
        const isCur = cur && cur.index === s && cur.way === w;
        const cls = [l.valid ? '' : 'inv', isCur ? (cur.hit ? 'hit' : 'miss') : ''].join(' ');
        const age = ranks.findIndex(([k]) => k === w);
        const ev = isCur && cur.evicted ? `<em>追出: ${hex(cur.evicted.tag)}${cur.evicted.dirty ? ' (WB)' : ''}</em>` : '';
        tds += l.valid
          ? `<td class="cc-line ${cls}"><b>${hex(l.tag)}</b>${l.dirty ? '<i class="d">D</i>' : ''}${c.ways > 1 && c.policy !== 'RANDOM' ? `<small>${c.policy === 'FIFO' ? '古さ' : 'LRU'} ${age}</small>` : ''}${ev}</td>`
          : `<td class="cc-line ${cls}">—${ev}</td>`;
      });
      rows += `<tr class="${cur && cur.index === s ? 'cur' : ''}"><th>${s}</th>${tds}</tr>`;
    }
    const more = c.sets > maxRows ? `<p class="hint">セット ${lo}〜${hi - 1} を表示中 (全 ${c.sets} セット)</p>` : '';
    return `<table class="grid-table cc-grid"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>${more}`;
  }
  render(el) {
    const c = this.l1;
    const r = this.last;
    let breakdown = '<p class="hint">まだアクセスしていません。「ステップ」で 1 アクセスずつ進みます。</p>';
    const nxt = this.p.trace[this.pos];
    if (r) {
      const tagBits = Math.max(1, 16 - c.idxBits - c.offBits);
      const bin = r.addr.toString(2).padStart(tagBits + c.idxBits + c.offBits, '0');
      const tb = bin.slice(0, bin.length - c.idxBits - c.offBits);
      const ib = bin.slice(bin.length - c.idxBits - c.offBits, bin.length - c.offBits);
      const ob = bin.slice(bin.length - c.offBits);
      breakdown = `
        <div class="kv"><span>直前のアクセス</span><b class="badge">${r.op} ${hex(r.addr)}</b>
          <b class="cc-res ${r.hit ? 'hit' : 'miss'}">${r.hit ? 'ヒット' : `ミス (${r.kind})`}</b>
          ${r.evicted ? `<span>追い出し: tag ${hex(r.evicted.tag)}${r.evicted.dirty ? ' → ライトバック' : ''}</span>` : ''}
          ${r.lower ? `<span>L2: ${r.lower.hit ? 'ヒット' : 'ミス'}</span>` : ''}</div>
        <div class="cc-addr"><span class="t" title="タグ">${tb}</span><span class="i" title="インデックス">${ib}</span><span class="o" title="オフセット">${ob}</span></div>
        <div class="cc-addr-legend"><span class="t">タグ ${hex(r.tag)}</span><span class="i">セット ${r.index}</span><span class="o">オフセット ${r.addr % c.block}</span></div>`;
    }
    const s = c.stats;
    const rate = (this.hitRate * 100).toFixed(1);
    const log = [...this.log]
      .reverse()
      .map((x) => `<div class="cc-log ${x.hit ? 'hit' : 'miss'}"><code>${x.op} ${hex(x.addr)}</code><span>set ${x.index}</span><b>${x.hit ? 'HIT' : 'MISS'}</b><small>${x.kind ?? ''}${x.evicted ? ' 追出' : ''}</small></div>`)
      .join('');
    el.innerHTML = `
      <div class="panel">
        <div class="kv"><span>L1</span><b>${c.size}B · ブロック ${c.block}B · ${c.ways === c.size / c.block ? '完全連想' : c.ways === 1 ? 'ダイレクトマップ' : c.ways + 'ウェイ'} · ${c.sets} セット · ${c.policy} · ライト${c.write === 'back' ? 'バック' : 'スルー'}</b></div>
        ${breakdown}
        ${nxt && nxt.op !== 'REPORT' ? `<p class="hint">次: ${nxt.op} ${hex(nxt.addr)}</p>` : ''}
      </div>
      <div class="panel"><h4>ヒット率</h4>
        <div class="cc-rate"><div class="cc-bar"><i style="width:${rate}%"></i></div><b>${rate}%</b></div>
        <div class="cc-stats"><span>ヒット <b>${s.hit}</b></span><span>ミス <b>${s.miss}</b></span>
          <span>初期参照 <b>${this.miss3c['初期参照']}</b></span><span>容量 <b>${this.miss3c['容量']}</b></span><span>競合 <b>${this.miss3c['競合']}</b></span>
          <span>ライトバック <b>${s.writeback}</b></span>
          <span>メモリ R/W <b>${(this.l2 ?? c).mem.read}/${(this.l2 ?? c).mem.write}</b></span></div>
      </div>
      <div class="cols">
        <div class="panel wide"><h4>L1 キャッシュ (タグ · D=ダーティ)</h4>${this.gridHtml(c, r)}</div>
        <div class="panel"><h4>アクセス履歴</h4>${log || '<span class="empty">(なし)</span>'}</div>
      </div>
      ${this.l2 ? `<div class="panel"><h4>L2 キャッシュ — ${this.l2.size}B · ${this.l2.ways}ウェイ · ヒット ${this.l2.stats.hit}/${this.l2.stats.access}</h4>${this.gridHtml(this.l2, r?.lower ?? null)}</div>` : ''}`;
  }
}

export default {
  id: 'cache',
  name: 'キャッシュとメモリ階層',
  nameEn: 'Cache & Memory Hierarchy',
  category: 'メモリ',
  summary: 'アクセス列を流してキャッシュのヒット/ミスを観察。連想度・置換方式・書き込み方式を比較できる。',
  input: null,
  syntax: `設定 (L1)
  size: 256   block: 16   (バイト, 2のべき乗)
  ways: 1 | 2 | 4 ... | full   (1 = ダイレクトマップ, full = 完全連想)
  policy: LRU | FIFO | RANDOM   write: back | through   seed: 1
  l2: size=1024 block=16 ways=4 policy=LRU   (省略可)
アクセス列 (1 行 = 1 ステップ)
  R 0x1a0        W 64        R 0x1000 + i*4   (式: + - * / % と括弧)
  loop i 0 64 4 ... end   (i = 0, 4, ..., 60)
  repeat 3 ... end
  report "ラベル"   直前の report からの統計を出力
ライトバックは書き込み割り当てあり、ライトスルーは割り当てなし。
ミスは 3C (初期参照 / 容量 / 競合) に分類して表示します。`,
  examples: [
    {
      name: '逐次スキャン (空間局所性)',
      code: `# 4 バイトずつ順番に読む: 1 ブロック (16B) に 4 回アクセス → ヒット率 75%
size: 256
block: 16
ways: 1

loop i 0 256 4
  R i
end
`,
    },
    {
      name: '行優先 vs 列優先 (行列走査)',
      code: `# 16x16 の int 行列 (行あたり 64B) を 2 通りの順序で走査
size: 256
block: 16
ways: 2

loop i 0 16
  loop j 0 16
    R 0x1000 + (i*16 + j)*4
  end
end
report "行優先 (row-major)"

loop j 0 16
  loop i 0 16
    R 0x2000 + (i*16 + j)*4
  end
end
report "列優先 (column-major)"
`,
    },
    {
      name: '競合ミス (ダイレクトマップ)',
      code: `# 0x000 と 0x100 は同じセットに写る。ways: 2 に変えるとミスが消える
size: 256
block: 16
ways: 1

repeat 8
  R 0x000
  R 0x100
end
`,
    },
    {
      name: 'LRU vs FIFO',
      code: `# 完全連想 4 ライン。A を何度も使いつつ他を流す
# policy: FIFO に変えて比べてみよう (FIFO はよく使う A も追い出す)
size: 64
block: 16
ways: full
policy: LRU

repeat 6
  R 0x000
  R 0x100
  R 0x000
  R 0x200
  R 0x000
  R 0x300
  R 0x000
  R 0x400
end
`,
    },
    {
      name: '2 階層キャッシュとライトバック',
      code: `# 小さな L1 と大きな L2。書き込みはダーティになり追い出し時にライトバック
size: 64
block: 16
ways: 2
write: back
l2: size=512 block=16 ways=4

repeat 3
  loop i 0 8
    W 0x100 + i*16
  end
end
`,
    },
  ],
  create(code) {
    return new CacheSim(compileCache(code));
  },
};
