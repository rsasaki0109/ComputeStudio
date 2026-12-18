import { CompileError, RuntimeError, esc } from '../core/util.js';

const PRIMS = {
  '+': (s) => s.bin((a, b) => a + b),
  '-': (s) => s.bin((a, b) => a - b),
  '*': (s) => s.bin((a, b) => a * b),
  '/': (s) => s.bin((a, b) => {
    if (b === 0) throw new RuntimeError('ゼロ除算');
    return Math.trunc(a / b);
  }),
  mod: (s) => s.bin((a, b) => {
    if (b === 0) throw new RuntimeError('ゼロ除算');
    return a % b;
  }),
  negate: (s) => s.push(-s.pop()),
  abs: (s) => s.push(Math.abs(s.pop())),
  min: (s) => s.bin(Math.min),
  max: (s) => s.bin(Math.max),
  '=': (s) => s.bin((a, b) => (a === b ? -1 : 0)),
  '<>': (s) => s.bin((a, b) => (a !== b ? -1 : 0)),
  '<': (s) => s.bin((a, b) => (a < b ? -1 : 0)),
  '>': (s) => s.bin((a, b) => (a > b ? -1 : 0)),
  '<=': (s) => s.bin((a, b) => (a <= b ? -1 : 0)),
  '>=': (s) => s.bin((a, b) => (a >= b ? -1 : 0)),
  '0=': (s) => s.push(s.pop() === 0 ? -1 : 0),
  and: (s) => s.bin((a, b) => a & b),
  or: (s) => s.bin((a, b) => a | b),
  xor: (s) => s.bin((a, b) => a ^ b),
  invert: (s) => s.push(~s.pop()),
  dup: (s) => { const a = s.pop(); s.push(a); s.push(a); },
  drop: (s) => s.pop(),
  swap: (s) => { const b = s.pop(); const a = s.pop(); s.push(b); s.push(a); },
  over: (s) => { const b = s.pop(); const a = s.pop(); s.push(a); s.push(b); s.push(a); },
  rot: (s) => { const c = s.pop(); const b = s.pop(); const a = s.pop(); s.push(b); s.push(c); s.push(a); },
  nip: (s) => { const b = s.pop(); s.pop(); s.push(b); },
  tuck: (s) => { const b = s.pop(); const a = s.pop(); s.push(b); s.push(a); s.push(b); },
  '2dup': (s) => { const b = s.pop(); const a = s.pop(); s.push(a); s.push(b); s.push(a); s.push(b); },
  '2drop': (s) => { s.pop(); s.pop(); },
  '.': (s) => { s.output += s.pop() + ' '; },
  emit: (s) => { s.output += String.fromCharCode(s.pop()); },
  cr: (s) => { s.output += '\n'; },
  space: (s) => { s.output += ' '; },
  '.s': (s) => { s.output += `<${s.ds.length}> ${s.ds.join(' ')} `; },
  '@': (s) => s.push(s.load(s.pop())),
  '!': (s) => { const a = s.pop(); const v = s.pop(); s.store(a, v); },
  '+!': (s) => { const a = s.pop(); const v = s.pop(); s.store(a, s.load(a) + v); },
  true: (s) => s.push(-1),
  false: (s) => s.push(0),
  i: (s) => s.push(s.loopIndex(0)),
  j: (s) => s.push(s.loopIndex(1)),
  '>r': (s) => s.rs.push({ v: s.pop() }),
  'r>': (s) => { const f = s.rs.pop(); if (!f || f.ret !== undefined) throw new RuntimeError('リターンスタックが不正です'); s.push(f.v); },
};

function tokenize(code) {
  const toks = [];
  const lines = code.split(/\r?\n/);
  let inParen = false;
  lines.forEach((line, li) => {
    const re = /\S+/g;
    let m;
    while ((m = re.exec(line))) {
      const w = m[0];
      if (inParen) {
        if (w.endsWith(')')) inParen = false;
        continue;
      }
      if (w === '\\') break;
      if (w === '(') {
        inParen = true;
        continue;
      }
      if (w === '."' || w === 's"') {
        const end = line.indexOf('"', re.lastIndex + 1);
        if (end < 0) throw new CompileError('文字列が閉じていません', li + 1);
        toks.push({ w: '."', str: line.slice(re.lastIndex + 1, end), line: li + 1 });
        re.lastIndex = end + 1;
        continue;
      }
      toks.push({ w: w.toLowerCase(), raw: w, line: li + 1 });
    }
  });
  return toks;
}

export function compileForth(code) {
  const toks = tokenize(code);
  const defs = new Map();
  const vars = new Map();
  const main = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.w === ':') {
      const name = toks[++i];
      if (!name) throw new CompileError(': の後に名前が必要です', t.line);
      const body = [];
      while (++i < toks.length && toks[i].w !== ';') body.push(toks[i]);
      if (i >= toks.length) throw new CompileError(`定義 "${name.w}" が ; で閉じていません`, t.line);
      defs.set(name.w, { body, line: name.line });
    } else if (t.w === 'variable') {
      const name = toks[++i];
      if (!name) throw new CompileError('variable の後に名前が必要です', t.line);
      vars.set(name.w, vars.size);
    } else main.push(t);
  }

  const code_ = [];
  const calls = [];
  const emit = (o) => code_.push(o);
  const compileBody = (body, selfName) => {
    const cs = []; // 制御構造スタック
    for (const t of body) {
      const { w, line } = t;
      if (w === '."') emit({ op: 'str', s: t.str, line, label: `." ${t.str}"` });
      else if (/^-?\d+$/.test(w)) emit({ op: 'lit', v: parseInt(w, 10), line, label: w });
      else if (/^'.'$/.test(t.raw ?? '')) emit({ op: 'lit', v: t.raw.charCodeAt(1), line, label: t.raw });
      else if (w === 'if') { cs.push({ k: 'if', at: code_.length }); emit({ op: 'jz', line, label: 'if' }); }
      else if (w === 'else') {
        const c = cs.pop();
        if (c?.k !== 'if') throw new CompileError('else に対応する if がありません', line);
        cs.push({ k: 'if', at: code_.length });
        emit({ op: 'jmp', line, label: 'else' });
        code_[c.at].to = code_.length;
      } else if (w === 'then') {
        const c = cs.pop();
        if (c?.k !== 'if') throw new CompileError('then に対応する if がありません', line);
        code_[c.at].to = code_.length;
      } else if (w === 'begin') cs.push({ k: 'begin', at: code_.length });
      else if (w === 'until') {
        const c = cs.pop();
        if (c?.k !== 'begin') throw new CompileError('until に対応する begin がありません', line);
        emit({ op: 'jz', to: c.at, line, label: 'until' });
      } else if (w === 'while') {
        const c = cs[cs.length - 1];
        if (c?.k !== 'begin') throw new CompileError('while に対応する begin がありません', line);
        c.whileAt = code_.length;
        emit({ op: 'jz', line, label: 'while' });
      } else if (w === 'repeat' || w === 'again') {
        const c = cs.pop();
        if (c?.k !== 'begin') throw new CompileError(`${w} に対応する begin がありません`, line);
        emit({ op: 'jmp', to: c.at, line, label: w });
        if (c.whileAt !== undefined) code_[c.whileAt].to = code_.length;
      } else if (w === 'do' || w === '?do') {
        cs.push({ k: 'do', doIdx: code_.length, at: code_.length + 1 });
        emit({ op: 'do', q: w === '?do', line, label: w });
      } else if (w === 'loop' || w === '+loop') {
        const c = cs.pop();
        if (c?.k !== 'do') throw new CompileError(`${w} に対応する do がありません`, line);
        emit({ op: w === 'loop' ? 'loop' : '+loop', to: c.at, line, label: w });
        code_[c.doIdx].end = code_.length;
      } else if (w === 'exit') emit({ op: 'ret', line, label: 'exit' });
      else if (w === 'recurse') {
        if (!selfName) throw new CompileError('recurse は定義の中でのみ使えます', line);
        calls.push(code_.length);
        emit({ op: 'call', name: selfName, line, label: selfName });
      } else if (defs.has(w)) {
        calls.push(code_.length);
        emit({ op: 'call', name: w, line, label: w });
      } else if (vars.has(w)) emit({ op: 'lit', v: vars.get(w), line, label: w });
      else if (w in PRIMS) emit({ op: 'prim', name: w, line, label: w });
      else throw new CompileError(`未定義のワード: ${t.raw ?? w}`, line);
    }
    if (cs.length) throw new CompileError(`${cs[cs.length - 1].k} が閉じていません`, body[body.length - 1]?.line);
  };

  compileBody(main, null);
  emit({ op: 'halt', line: null, label: '(終了)' });
  const entries = new Map();
  for (const [name, d] of defs) {
    entries.set(name, code_.length);
    code_.push({ op: 'nop', line: d.line, label: `: ${name}`, def: name });
    compileBody(d.body, name);
    emit({ op: 'ret', line: d.line, label: ';' });
  }
  for (const at of calls) code_[at].to = entries.get(code_[at].name);
  return { code: code_, vars, defs: [...defs.keys()] };
}

class StackMachine {
  constructor(p) {
    this.p = p;
    this.pc = 0;
    this.ds = [];
    this.rs = [];
    this.mem = new Array(Math.max(1, p.vars.size)).fill(0);
    this.output = '';
    this.stepCount = 0;
    this.halted = false;
    this.status = 'リセット';
  }
  get line() {
    return this.p.code[this.pc]?.line ?? null;
  }
  push(v) {
    if (this.ds.length > 1000) throw new RuntimeError('データスタックオーバーフロー');
    this.ds.push(v | 0);
  }
  pop() {
    if (!this.ds.length) throw new RuntimeError('スタックアンダーフロー');
    return this.ds.pop();
  }
  bin(f) {
    const b = this.pop();
    const a = this.pop();
    this.push(f(a, b));
  }
  load(a) {
    if (!(a >= 0 && a < this.mem.length)) throw new RuntimeError(`不正なアドレス ${a}`);
    return this.mem[a];
  }
  store(a, v) {
    this.load(a);
    this.mem[a] = v | 0;
  }
  loopIndex(depth) {
    const loops = this.rs.filter((f) => f.loop);
    const f = loops[loops.length - 1 - depth];
    if (!f) throw new RuntimeError('do ループの外で i / j が使われました');
    return f.i;
  }
  step() {
    if (this.halted) return;
    const ins = this.p.code[this.pc];
    let next = this.pc + 1;
    try {
      switch (ins.op) {
        case 'lit': this.push(ins.v); break;
        case 'str': this.output += ins.s; break;
        case 'prim': PRIMS[ins.name](this); break;
        case 'jz': if (this.pop() === 0) next = ins.to; break;
        case 'jmp': next = ins.to; break;
        case 'call':
          if (this.rs.length > 500) throw new RuntimeError('リターンスタックオーバーフロー (再帰が深すぎます)');
          this.rs.push({ ret: next });
          next = ins.to;
          break;
        case 'ret': {
          while (this.rs.length && this.rs[this.rs.length - 1].loop) this.rs.pop();
          const f = this.rs.pop();
          if (!f) { this.halted = true; this.status = '終了'; break; }
          next = f.ret;
          break;
        }
        case 'do': {
          const start = this.pop();
          const limit = this.pop();
          if (ins.q && start === limit) next = ins.end;
          else this.rs.push({ loop: true, i: start, limit });
          break;
        }
        case 'loop': case '+loop': {
          const f = this.rs[this.rs.length - 1];
          const inc = ins.op === 'loop' ? 1 : this.pop();
          f.i += inc;
          const after = f.i - f.limit;
          if (inc >= 0 ? after >= 0 : after < 0) this.rs.pop();
          else next = ins.to;
          break;
        }
        case 'nop': break;
        case 'halt': this.halted = true; this.status = `終了 (${this.stepCount + 1} ステップ)`; break;
      }
    } catch (e) {
      if (e instanceof RuntimeError) e.line = ins.line;
      throw e;
    }
    this.stepCount++;
    if (!this.halted) {
      this.pc = next;
      this.status = '実行中';
    }
  }
  render(el) {
    const ds = this.ds.length
      ? this.ds.map((v, i) => `<div class="stk${i === this.ds.length - 1 ? ' top' : ''}">${v}</div>`).reverse().join('')
      : '<div class="empty">(空)</div>';
    const rs = this.rs.length
      ? this.rs.map((f) => `<div class="stk">${f.loop ? `do i=${f.i} 上限=${f.limit}` : `戻り ${f.ret}`}</div>`).reverse().join('')
      : '<div class="empty">(空)</div>';
    const lo = Math.max(0, this.pc - 8);
    const hi = Math.min(this.p.code.length, lo + 20);
    let list = '';
    for (let i = lo; i < hi; i++) {
      const o = this.p.code[i];
      const target = o.to !== undefined ? ` → ${o.to}` : '';
      list += `<div class="asm${i === this.pc ? ' cur' : ''}${o.def ? ' def' : ''}"><span class="addr">${i}</span><span>${esc(o.label)}${target}</span></div>`;
    }
    const vars = [...this.p.vars].map(([n, a]) => `<span class="var">${esc(n)} = <b>${this.mem[a]}</b></span>`).join('');
    el.innerHTML = `
      <div class="cols">
        <div class="panel"><h4>データスタック</h4><div class="stack">${ds}</div></div>
        <div class="panel"><h4>リターンスタック</h4><div class="stack">${rs}</div></div>
        <div class="panel wide"><h4>コンパイル済みコード</h4><div class="listing">${list}</div></div>
      </div>
      ${vars ? `<div class="panel"><h4>変数</h4>${vars}</div>` : ''}`;
  }
}

export default {
  id: 'stack',
  name: 'スタックマシン (Forth)',
  nameEn: 'Stack Machine / Forth',
  category: 'プロセッサ',
  summary: 'レジスタを持たず、すべての演算をスタック上で行う。JVM や WebAssembly と同系統。',
  input: null,
  syntax: `数値はスタックに積まれ、ワードがスタックを操作します (逆ポーランド記法)
算術  + - * / mod negate abs min max
比較  = <> < > <= >= 0=   (真 = -1, 偽 = 0)
論理  and or xor invert
操作  dup drop swap over rot nip tuck 2dup 2drop >r r>
出力  .  emit  cr  space  .s  ." 文字列"
定義  : 名前 ... ;    recurse  exit
制御  if ... else ... then   begin ... until
      begin ... while ... repeat   上限 開始 do ... loop / +loop (i, j)   ?do は回数0回を許す
変数  variable x   x @   値 x !   値 x +!
コメント  ( ... )  と  \\ 行末まで`,
  examples: [
    {
      name: '四則演算',
      code: `\\ (3 + 4) * 5 を逆ポーランド記法で
3 4 + 5 * .  cr
." 10 / 3 = " 10 3 / . cr
." 2の10乗 = " 1 10 0 do 2 * loop . cr
`,
    },
    {
      name: 'FizzBuzz',
      code: `: fizzbuzz ( n -- )
  dup 15 mod 0= if drop ." FizzBuzz" exit then
  dup 3 mod 0= if drop ." Fizz" exit then
  dup 5 mod 0= if drop ." Buzz" exit then
  . ;

21 1 do i fizzbuzz cr loop
`,
    },
    {
      name: '再帰フィボナッチ',
      code: `: fib ( n -- fib[n] )
  dup 2 < if exit then
  dup 1 - recurse
  swap 2 - recurse + ;

15 0 do i fib . loop cr
`,
    },
    {
      name: '素数 (変数とループ)',
      code: `variable count

: prime? ( n -- flag )
  dup 2 < if drop false exit then
  true swap
  dup 2 ?do
    dup i mod 0= if swap drop false swap then
  loop drop ;

0 count !
100 2 do
  i prime? if i . 1 count +! then
loop cr
." 素数の個数: " count @ . cr
`,
    },
  ],
  create(code) {
    return new StackMachine(compileForth(code));
  },
};
