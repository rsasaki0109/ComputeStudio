import { CompileError, RuntimeError, esc } from '../core/util.js';

const TAPE = 30000;

export function compileBF(code) {
  const ops = [];
  const stack = [];
  let line = 1;
  let col = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '\n') {
      line++;
      col = 0;
      continue;
    }
    col++;
    if (!'+-<>.,[]'.includes(c)) continue;
    const op = { c, line, src: i };
    if (c === '[') stack.push(ops.length);
    else if (c === ']') {
      if (!stack.length) throw new CompileError(`対応する [ がない ] (${line}行 ${col}列)`, line);
      const j = stack.pop();
      op.match = j;
      ops[j].match = ops.length;
    }
    ops.push(op);
  }
  if (stack.length) throw new CompileError('[ が閉じていません', ops[stack.pop()].line);
  return { ops, code };
}

class Brainfuck {
  constructor(p, input) {
    this.p = p;
    this.tape = new Uint8Array(TAPE);
    this.ptr = 0;
    this.ip = 0;
    this.input = [...(input ?? '')].map((c) => c.charCodeAt(0) & 255);
    this.output = '';
    this.stepCount = 0;
    this.halted = p.ops.length === 0;
    this.status = 'リセット';
    this.maxPtr = 0;
  }
  get line() {
    return this.p.ops[this.ip]?.line ?? null;
  }
  step() {
    if (this.halted) return;
    const op = this.p.ops[this.ip];
    switch (op.c) {
      case '+': this.tape[this.ptr]++; break;
      case '-': this.tape[this.ptr]--; break;
      case '>':
        if (++this.ptr >= TAPE) throw new RuntimeError('テープの右端を超えました', op.line);
        this.maxPtr = Math.max(this.maxPtr, this.ptr);
        break;
      case '<':
        if (--this.ptr < 0) throw new RuntimeError('テープの左端を超えました', op.line);
        break;
      case '.': this.output += String.fromCharCode(this.tape[this.ptr]); break;
      case ',': this.tape[this.ptr] = this.input.length ? this.input.shift() : 0; break;
      case '[': if (!this.tape[this.ptr]) this.ip = op.match; break;
      case ']': if (this.tape[this.ptr]) this.ip = op.match; break;
    }
    this.ip++;
    this.stepCount++;
    this.status = '実行中';
    if (this.ip >= this.p.ops.length) {
      this.halted = true;
      this.status = `終了 (${this.stepCount} ステップ)`;
    }
  }
  render(el) {
    const lo = Math.max(0, Math.min(this.ptr - 8, this.maxPtr - 15));
    let cells = '';
    for (let i = lo; i < lo + 20; i++) {
      const v = this.tape[i];
      const ch = v >= 32 && v < 127 ? String.fromCharCode(v) : '';
      cells += `<div class="tm-cell${i === this.ptr ? ' head' : ''}${v ? '' : ' blank'}"><span>${v}</span><small>${i}${ch ? ' ' + esc(ch) : ''}</small></div>`;
    }
    const op = this.p.ops[this.ip];
    const src = this.p.code;
    let snippet = '';
    if (op) {
      const a = Math.max(0, op.src - 60);
      const b = Math.min(src.length, op.src + 60);
      snippet = esc(src.slice(a, op.src)) + `<mark>${esc(src[op.src])}</mark>` + esc(src.slice(op.src + 1, b));
    }
    el.innerHTML = `
      <div class="panel"><div class="kv"><span>ポインタ</span><b class="badge">${this.ptr}</b><span>命令位置</span><b>${this.ip}/${this.p.ops.length}</b></div>
      <div class="tm-tape">${cells}</div></div>
      <div class="panel"><h4>実行位置</h4><pre class="snippet">${snippet || '(終了)'}</pre></div>`;
  }
}

export default {
  id: 'brainfuck',
  name: 'Brainfuck',
  nameEn: 'Brainfuck',
  category: '難解言語',
  summary: '8個の命令だけのチューリング完全な言語。テープ上のバイトを操作する。',
  input: { label: '入力 (, で読む文字列)', placeholder: '' },
  syntax: `>  ポインタを右へ     <  ポインタを左へ
+  値を +1             -  値を -1   (8bit, 循環)
.  値を文字として出力  ,  入力から 1 文字読む
[  値が 0 なら対応する ] の後へ
]  値が 0 でなければ対応する [ の後へ
他の文字はすべてコメント`,
  examples: [
    {
      name: 'Hello World!',
      code: `++++++++[>++++[>++>+++>+++>+<<<<-]>+>+>->>+[<]<-]>>.>---.+++++++..+++.>>.<-.<.+++.------.--------.>>+.>++.`,
    },
    {
      name: '入力を逆順に出力',
      input: 'stressed',
      code: `入力を全部読み込んでから逆順に出力する
>,[>,]<[.<]`,
    },
    {
      name: '足し算 (2 + 5)',
      code: `++       セル0 = 2
> +++++  セル1 = 5
[<+>-]   セル1 をセル0 に足し込む
++++++++[<++++++>-]<.  48 を足して数字として出力`,
    },
  ],
  create(code, input) {
    return new Brainfuck(compileBF(code), input);
  },
};
