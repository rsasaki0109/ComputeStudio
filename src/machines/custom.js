import { CompileError, RuntimeError, esc } from '../core/util.js';

function lineFromStack(err) {
  // new Function 内のエラー位置 (<anonymous>:行:列) から行番号を推定 (先頭 2 行はラッパー)
  const m = String(err?.stack ?? '').match(/<anonymous>:(\d+):\d+/);
  return m ? Math.max(1, +m[1] - 2) : null;
}

export function compileCustom(code) {
  let def;
  try {
    def = new Function('input', code)('');
  } catch (e) {
    throw new CompileError(`定義の評価に失敗: ${e.message}`, lineFromStack(e));
  }
  if (!def || typeof def.init !== 'function' || typeof def.step !== 'function') {
    throw new CompileError('return { init(input) {...}, step(state, io) {...} } の形でマシンを返してください');
  }
  return def;
}

class CustomMachine {
  constructor(def, input) {
    this.def = def;
    this.output = '';
    this.stepCount = 0;
    this.halted = false;
    this.status = 'リセット';
    this.line = null;
    this.io = {
      input: input ?? '',
      out: (...xs) => {
        this.output += xs.join(' ');
      },
      print: (...xs) => {
        this.output += xs.join(' ') + '\n';
      },
      halt: (msg) => {
        this.halted = true;
        this.status = msg ? String(msg) : '停止';
      },
    };
    try {
      this.state = def.init(input ?? '', this.io);
    } catch (e) {
      throw new RuntimeError(`init() でエラー: ${e.message}`, lineFromStack(e));
    }
  }
  step() {
    if (this.halted) return;
    try {
      const r = this.def.step(this.state, this.io);
      if (r !== undefined) this.state = r;
    } catch (e) {
      throw new RuntimeError(`step() でエラー: ${e.message}`, lineFromStack(e));
    }
    this.stepCount++;
    if (!this.halted) this.status = '実行中';
    if (this.output.length > 50000) this.output = this.output.slice(-25000);
  }
  render(el) {
    let body;
    if (typeof this.def.view === 'function') {
      try {
        body = `<pre class="custom-view">${esc(String(this.def.view(this.state)))}</pre>`;
      } catch (e) {
        body = `<pre class="err">view() でエラー: ${esc(e.message)}</pre>`;
      }
    } else {
      let json;
      try {
        json = JSON.stringify(this.state, null, 2) ?? String(this.state);
      } catch {
        json = String(this.state);
      }
      body = `<pre class="custom-view">${esc(json.length > 20000 ? json.slice(0, 20000) + '\n…' : json)}</pre>`;
    }
    el.innerHTML = `<div class="panel"><h4>状態${typeof this.def.view === 'function' ? ' (view)' : ' (JSON)'}</h4>${body}</div>`;
  }
}

export default {
  id: 'custom',
  name: '自作アーキテクチャ',
  nameEn: 'Define Your Own (JavaScript)',
  category: 'カスタム',
  summary: 'init と step を JavaScript で書けば、どんな計算モデルでも動かせる。',
  input: { label: '入力 (init の引数)', placeholder: '' },
  unsafe: true,
  syntax: `JavaScript で次のオブジェクトを return します:
return {
  init(input, io) { return 初期状態 },
  step(state, io) { 状態を更新 (新しい状態を return してもよい) },
  view(state)     { return 表示用の文字列 },   // 省略時は JSON 表示
};
io.out(...) / io.print(...)  出力     io.halt(メッセージ)  停止
io.input  入力文字列
※ コードはこのブラウザ上でそのまま実行されます。`,
  examples: [
    {
      name: 'アキュムレータマシン',
      code: `// 命令セットを自分で設計した最小限の CPU
// ACC (アキュムレータ) 1 本と メモリだけを持つ
const program = [
  ['LOAD', 'n'],     // 0
  ['JZ', 8],         // 1  n == 0 なら終了
  ['LOAD', 'acc'],   // 2
  ['ADD', 'n'],      // 3  acc += n
  ['STORE', 'acc'],  // 4
  ['LOAD', 'n'],     // 5
  ['SUBI', 1],       // 6  n -= 1
  ['STORE', 'n', 0], // 7  → 0 番地へ戻る
  ['HALT'],          // 8
];

return {
  init(input) {
    return { pc: 0, ACC: 0, mem: { n: Number(input) || 10, acc: 0 } };
  },
  step(s, io) {
    const [op, arg, jump] = program[s.pc];
    let next = s.pc + 1;
    switch (op) {
      case 'LOAD':  s.ACC = s.mem[arg]; break;
      case 'STORE': s.mem[arg] = s.ACC; if (jump !== undefined) next = jump; break;
      case 'ADD':   s.ACC += s.mem[arg]; break;
      case 'SUBI':  s.ACC -= arg; break;
      case 'JZ':    if (s.ACC === 0) next = arg; break;
      case 'HALT':  io.print('1..n の和 =', s.mem.acc); io.halt('HALT'); return;
    }
    s.pc = next;
  },
  view(s) {
    const listing = program.map((ins, i) => (i === s.pc ? '▶ ' : '  ') + i + ': ' + ins.join(' ')).join('\\n');
    return 'PC=' + s.pc + '  ACC=' + s.ACC + '\\nmem = ' + JSON.stringify(s.mem) + '\\n\\n' + listing;
  },
};
`,
      input: '10',
    },
    {
      name: 'ミンスキー・レジスタマシン',
      code: `// カウンタ 2 本 + INC / DEC(0なら分岐) だけでチューリング完全
// 例: a を b に移しつつ 2 倍する (b = 2a)
const prog = [
  ['DEC', 'a', 3],   // 0: a>0 なら a--, 次へ。a==0 なら 3 へ
  ['INC', 'b'],      // 1
  ['INC', 'b', 0],   // 2: b++ して 0 へ
  ['HALT'],          // 3
];

return {
  init(input) {
    return { pc: 0, reg: { a: Number(input) || 5, b: 0 } };
  },
  step(s, io) {
    const [op, r, j] = prog[s.pc];
    if (op === 'HALT') { io.print('b =', s.reg.b); return io.halt('HALT'); }
    if (op === 'INC') { s.reg[r]++; s.pc = j ?? s.pc + 1; }
    if (op === 'DEC') {
      if (s.reg[r] === 0) s.pc = j;
      else { s.reg[r]--; s.pc++; }
    }
  },
  view(s) {
    const bar = (n) => '●'.repeat(n) || '·';
    return 'PC=' + s.pc + '  ' + prog[s.pc].join(' ') + '\\n\\n' +
      Object.entries(s.reg).map(([k, v]) => k + ' = ' + String(v).padStart(3) + '  ' + bar(v)).join('\\n');
  },
};
`,
      input: '5',
    },
    {
      name: 'タグシステム (コラッツ)',
      code: `// 2-タグシステム: 先頭を読んで規則の語を末尾に足し、先頭 2 文字を消す
// この規則は aⁿ からコラッツ数列をたどる (De Mol, 2008)
const rules = { a: 'bc', b: 'a', c: 'aaa' };
const m = 2;

return {
  init(input) {
    const n = Number(input) || 7;
    return { word: 'a'.repeat(n), history: [] };
  },
  step(s, io) {
    if (/^a+$/.test(s.word)) io.print('aⁿ: n =', s.word.length);
    if (s.word === 'a') return io.halt('n = 1 に到達');
    if (s.word.length < m) return io.halt('語が短くなり停止');
    s.word = s.word.slice(m) + rules[s.word[0]];
  },
  view(s) {
    return '語の長さ: ' + s.word.length + '\\n' + s.word;
  },
};
`,
      input: '7',
    },
  ],
  create(code, input) {
    return new CustomMachine(compileCustom(code), input);
  },
};
