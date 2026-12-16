import { CompileError, RuntimeError, esc, parseIntLiteral } from '../core/util.js';

const MAX_MEM = 4096;

function tokenize(rest) {
  const out = [];
  const re = /"(?:[^"\\]|\\.)*"|[^\s,]+/g;
  let m;
  while ((m = re.exec(rest))) out.push(m[0]);
  return out;
}

export function assembleSubleq(code) {
  const items = []; // {kind:'ins'|'data', toks, line, addr}
  const labels = new Map();
  let addr = 0;
  code.split(/\r?\n/).forEach((raw, i) => {
    const no = i + 1;
    let text = raw.replace(/(^|\s)(#|;).*$/, '').trim();
    while (true) {
      const m = text.match(/^([A-Za-z_]\w*)\s*:(.*)$/);
      if (!m) break;
      if (labels.has(m[1])) throw new CompileError(`ラベル "${m[1]}" が重複しています`, no);
      labels.set(m[1], addr);
      text = m[2].trim();
    }
    if (!text) return;
    if (/^\.(data|word)\b/i.test(text)) {
      const toks = tokenize(text.replace(/^\.\w+/, ''));
      items.push({ kind: 'data', toks, line: no, addr });
      addr += toks.length;
    } else if (/^\.string\b/i.test(text)) {
      const lit = text.replace(/^\.string/i, '').trim();
      let s;
      try {
        s = JSON.parse(lit);
      } catch {
        throw new CompileError('.string "..." の形式で書いてください', no);
      }
      const toks = [...s].map((c) => String(c.charCodeAt(0))).concat('0');
      items.push({ kind: 'data', toks, line: no, addr });
      addr += toks.length;
    } else {
      const toks = tokenize(text);
      if (toks.length < 2 || toks.length > 3) throw new CompileError('命令は「A B [C]」(オペランド2〜3個)です', no);
      if (toks.length === 2) toks.push('?');
      items.push({ kind: 'ins', toks, line: no, addr });
      addr += 3;
    }
    if (addr > MAX_MEM) throw new CompileError(`メモリが ${MAX_MEM} ワードを超えました`, no);
  });

  const mem = new Array(addr).fill(0);
  const lineOf = new Array(addr).fill(null);
  const resolve = (tok, it) => {
    if (tok === '?') return it.addr + 3;
    const m = tok.match(/^([A-Za-z_]\w*)\s*([+-]\s*\d+)?$/);
    if (m) {
      if (!labels.has(m[1])) throw new CompileError(`未定義のラベル: ${m[1]}`, it.line);
      return labels.get(m[1]) + (m[2] ? parseInt(m[2].replace(/\s/g, ''), 10) : 0);
    }
    const n = parseIntLiteral(tok);
    if (Number.isNaN(n)) throw new CompileError(`値を解釈できません: ${tok}`, it.line);
    return n;
  };
  for (const it of items) {
    it.toks.forEach((t, k) => {
      mem[it.addr + k] = resolve(t, it);
      lineOf[it.addr + k] = it.line;
    });
  }
  const insStarts = new Set(items.filter((x) => x.kind === 'ins').map((x) => x.addr));
  return { mem, lineOf, labels, insStarts };
}

class Subleq {
  constructor(p, input) {
    this.p = p;
    this.mem = [...p.mem];
    this.pc = 0;
    this.input = [...(input ?? '')].map((c) => c.charCodeAt(0));
    this.stepCount = 0;
    this.output = '';
    this.halted = this.mem.length < 3;
    this.status = this.halted ? 'プログラムが空です' : 'リセット';
    this.lastWrite = -1;
    this.lastBranch = null;
  }
  get line() {
    return this.p.lineOf[this.pc] ?? null;
  }
  rd(a) {
    if (a < 0 || a >= this.mem.length) throw new RuntimeError(`範囲外アドレス ${a}`, this.line);
    return this.mem[a];
  }
  step() {
    if (this.halted) return;
    const pc = this.pc;
    if (pc < 0 || pc + 2 >= this.mem.length) {
      this.halted = true;
      this.status = `停止 (PC=${pc})`;
      return;
    }
    const [a, b, c] = [this.mem[pc], this.mem[pc + 1], this.mem[pc + 2]];
    this.lastWrite = -1;
    this.stepCount++;
    if (b === -1) {
      this.output += String.fromCharCode(this.rd(a));
      this.pc = pc + 3;
    } else if (a === -1) {
      this.rd(b);
      this.mem[b] = this.input.length ? this.input.shift() : 0;
      this.lastWrite = b;
      this.pc = pc + 3;
    } else {
      const v = this.rd(b) - this.rd(a);
      this.mem[b] = v;
      this.lastWrite = b;
      this.lastBranch = v <= 0;
      this.pc = v <= 0 ? c : pc + 3;
    }
    this.status = '実行中';
    if (this.pc < 0) {
      this.halted = true;
      this.status = `負のアドレスへのジャンプで停止 (${this.stepCount} ステップ)`;
    }
  }
  render(el) {
    const names = new Map();
    for (const [k, v] of this.p.labels) names.set(v, names.has(v) ? names.get(v) + ',' + k : k);
    let cells = '';
    for (let i = 0; i < this.mem.length; i++) {
      const inPC = i >= this.pc && i < this.pc + 3;
      const cls = [inPC ? 'pc' : '', i === this.lastWrite ? 'w' : '', this.p.insStarts.has(i) ? 'ins' : ''].join(' ');
      const lab = names.get(i);
      cells += `<div class="sq-cell ${cls}"><small>${i}${lab ? ' ' + esc(lab) : ''}</small><b>${this.mem[i]}</b></div>`;
    }
    const [a, b, c] = [this.mem[this.pc], this.mem[this.pc + 1], this.mem[this.pc + 2]];
    let desc = '—';
    if (!this.halted && a !== undefined) {
      if (b === -1) desc = `出力: mem[${a}] = ${this.mem[a]} ('${esc(String.fromCharCode(this.mem[a] ?? 0))}')`;
      else if (a === -1) desc = `入力: mem[${b}] ← 1 文字`;
      else desc = `mem[${b}] ← mem[${b}] − mem[${a}] = ${this.mem[b]} − ${this.mem[a]} = ${this.mem[b] - this.mem[a]};  ≤ 0 なら ${c} へ`;
    }
    el.innerHTML = `
      <div class="panel"><div class="kv"><span>PC</span><b class="badge">${this.pc}</b><span>次の命令</span><code>${desc}</code></div></div>
      <div class="panel"><h4>メモリ (命令とデータは同じ空間)</h4><div class="sq-mem">${cells}</div></div>`;
  }
}

export default {
  id: 'subleq',
  name: 'SUBLEQ (単一命令計算機)',
  nameEn: 'One Instruction Set Computer',
  category: 'プロセッサ',
  summary: '命令は「引いて0以下なら分岐」の1種類だけ。それでもチューリング完全。',
  input: { label: '入力文字列', placeholder: '' },
  syntax: `A B C   :  mem[B] -= mem[A];  結果 ≤ 0 なら C へ分岐
A B     :  C 省略時は次の命令
? = 次の命令のアドレス, label+n も可
B = -1  : mem[A] を文字として出力
A = -1  : 入力から 1 文字読み mem[B] へ
負のアドレスへ分岐すると停止
label: .data 1 2 3   /   .string "text"   # ; はコメント`,
  examples: [
    {
      name: 'Hello, World! (自己書き換え)',
      code: `# ポインタを持たないので命令自身を書き換えて文字列を走査する
loop:  t t            # t = 0
p1:    msg z          # z = -mem[msg]     (A 欄を書き換えて進める)
       z t            # t = 文字コード
       z z            # z = 0
       zero t end     # t <= 0 (終端の 0) なら end へ
p2:    msg -1         # 文字を出力         (A 欄を書き換えて進める)
       m1 p1          # p1 の A 欄 += 1
       m1 p2          # p2 の A 欄 += 1
       z z loop       # 無条件ジャンプ
end:   z z -1         # 停止

z:     .data 0
zero:  .data 0
t:     .data 0
m1:    .data -1
msg:   .string "Hello, World!\\n"
`,
    },
    {
      name: '足し算 a + b',
      code: `# SUBLEQ には ADD がないので 2 回引いて足し算を作る
       a z            # z = -a
       z b            # b = b - (-a) = a + b
       z z            # z = 0
       b out          # 結果を確認しやすい場所へコピー: out = -(a+b)
       out res        # res = a + b
       z z -1         # 停止

a:     .data 7
b:     .data 35
z:     .data 0
out:   .data 0
res:   .data 0
`,
    },
  ],
  create(code, input) {
    return new Subleq(assembleSubleq(code), input);
  },
};
