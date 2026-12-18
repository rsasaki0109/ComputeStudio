import { CompileError, RuntimeError, esc, parseIntLiteral } from '../core/util.js';

const MEM = 256;
const MASK = 0xffff;
const REGS = 8;
const hex = (v, d = 4) => v.toString(16).toUpperCase().padStart(d, '0');
const signed = (v) => (v & 0x8000 ? v - 0x10000 : v);

// オペランド種別: r=レジスタ, v=値(レジスタ/即値/ラベル), m=メモリ, l=ラベル(ジャンプ先)
const ISA = {
  MOV: 'rv', LD: 'rm', ST: 'mv',
  ADD: 'rv', SUB: 'rv', MUL: 'rv', DIV: 'rv', MOD: 'rv',
  AND: 'rv', OR: 'rv', XOR: 'rv', SHL: 'rv', SHR: 'rv',
  NOT: 'r', NEG: 'r', INC: 'r', DEC: 'r', CMP: 'rv',
  JMP: 'l', JZ: 'l', JNZ: 'l', JEQ: 'l', JNE: 'l', JLT: 'l', JGT: 'l', JLE: 'l', JGE: 'l', JC: 'l', JNC: 'l',
  CALL: 'l', RET: '', PUSH: 'v', POP: 'r',
  OUT: 'v', OUTC: 'v', IN: 'r', HLT: '', NOP: '',
};

function splitOperands(s) {
  const out = [];
  let cur = '';
  let q = null;
  for (const ch of s) {
    if (q) {
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '\\') i++;
      else if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ';') return line.slice(0, i);
  }
  return line;
}

function parseString(tok, no) {
  try {
    return JSON.parse(tok.replace(/^'(.*)'$/, '"$1"'));
  } catch {
    throw new CompileError(`文字列リテラルが不正です: ${tok}`, no);
  }
}

export function assemble(code) {
  const labels = new Map();
  const program = [];
  const data = [];
  const pending = [];
  const rawLines = code.split(/\r?\n/);

  rawLines.forEach((raw, i) => {
    const no = i + 1;
    let text = stripComment(raw).trim();
    while (true) {
      const m = text.match(/^([A-Za-z_][\w]*)\s*:(.*)$/);
      if (!m) break;
      const name = m[1];
      if (labels.has(name)) throw new CompileError(`ラベル "${name}" が重複しています`, no);
      pending.push({ name, no });
      text = m[2].trim();
    }
    if (!text) return;
    const sp = text.search(/\s/);
    const op = (sp < 0 ? text : text.slice(0, sp)).toUpperCase();
    const rest = sp < 0 ? '' : text.slice(sp + 1).trim();
    if (op.startsWith('.')) {
      for (const p of pending) labels.set(p.name, { kind: 'data', addr: data.length, line: p.no });
      pending.length = 0;
      const args = splitOperands(rest);
      if (op === '.WORD') {
        for (const a of args) data.push({ expr: a, line: no });
      } else if (op === '.STRING') {
        const s = parseString(args[0] ?? '', no);
        for (const ch of s) data.push({ value: ch.charCodeAt(0) & MASK, line: no });
        data.push({ value: 0, line: no });
      } else if (op === '.ZERO') {
        const n = parseIntLiteral(args[0]);
        if (!(n > 0)) throw new CompileError('.zero には正の数を指定してください', no);
        for (let k = 0; k < n; k++) data.push({ value: 0, line: no });
      } else throw new CompileError(`不明なディレクティブ: ${op} (.word / .string / .zero)`, no);
      if (data.length > MEM) throw new CompileError(`データが ${MEM} ワードを超えました`, no);
      return;
    }
    if (!(op in ISA)) throw new CompileError(`不明な命令: ${op}`, no);
    for (const p of pending) labels.set(p.name, { kind: 'code', addr: program.length, line: p.no });
    pending.length = 0;
    const args = splitOperands(rest);
    const sig = ISA[op];
    if (args.length !== sig.length) throw new CompileError(`${op} はオペランドを ${sig.length} 個とります`, no);
    program.push({ op, args, sig, line: no, src: text });
  });
  for (const p of pending) labels.set(p.name, { kind: 'code', addr: program.length, line: p.no });

  const value = (tok, no) => {
    const n = parseIntLiteral(tok.replace(/^#/, ''));
    if (!Number.isNaN(n)) return n & MASK;
    const l = labels.get(tok.replace(/^#/, ''));
    if (l) return l.addr;
    throw new CompileError(`未定義のシンボル: ${tok}`, no);
  };
  const reg = (tok) => {
    const m = tok.match(/^R([0-7])$/i);
    if (m) return +m[1];
    if (/^SP$/i.test(tok)) return 'SP';
    return null;
  };

  const decoded = program.map((ins) => {
    const ops = ins.args.map((a, k) => {
      const kind = ins.sig[k];
      if (kind === 'r') {
        const r = reg(a);
        if (r === null || r === 'SP') throw new CompileError(`レジスタ (R0〜R7) を指定してください: ${a}`, ins.line);
        return { t: 'r', r };
      }
      if (kind === 'v') {
        const r = reg(a);
        if (r !== null) return { t: 'r', r };
        return { t: 'i', v: value(a, ins.line) };
      }
      if (kind === 'm') {
        const m = a.match(/^\[\s*(.+?)\s*\]$/);
        if (!m) throw new CompileError(`メモリオペランドは [アドレス] / [Rn] / [Rn+定数] の形式です: ${a}`, ins.line);
        const inner = m[1];
        const rm = inner.match(/^(R[0-7]|SP)\s*([+-])\s*(.+)$/i);
        if (rm) {
          const off = value(rm[3].trim(), ins.line);
          return { t: 'm', r: reg(rm[1]), off: rm[2] === '-' ? -off : off };
        }
        const r = reg(inner);
        if (r !== null) return { t: 'm', r, off: 0 };
        return { t: 'm', r: null, off: value(inner, ins.line) };
      }
      // 'l'
      const l = labels.get(a);
      if (!l) throw new CompileError(`未定義のラベル: ${a}`, ins.line);
      if (l.kind !== 'code') throw new CompileError(`"${a}" はデータラベルです`, ins.line);
      return { t: 'l', v: l.addr };
    });
    return { ...ins, ops };
  });

  const memory = new Uint16Array(MEM);
  data.forEach((d, i) => {
    memory[i] = d.value !== undefined ? d.value : value(d.expr, d.line);
  });
  return { program: decoded, memory, labels, dataSize: data.length };
}

class CPU {
  constructor(prog, input) {
    this.prog = prog;
    this.mem = new Uint16Array(prog.memory);
    this.r = new Uint16Array(REGS);
    this.sp = MEM;
    this.pc = 0;
    this.Z = false;
    this.N = false;
    this.C = false;
    this.stepCount = 0;
    this.output = '';
    this.halted = prog.program.length === 0;
    this.status = this.halted ? '命令がありません' : 'リセット';
    this.inputQueue = (input || '')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((t) => {
        const n = parseIntLiteral(t);
        return Number.isNaN(n) ? t.charCodeAt(0) : n;
      });
    this.lastWrite = -1;
    this.changedRegs = new Set();
  }
  get line() {
    return this.prog.program[this.pc]?.line ?? null;
  }
  get(op) {
    if (op.t === 'i' || op.t === 'l') return op.v;
    if (op.t === 'r') return op.r === 'SP' ? this.sp : this.r[op.r];
    return this.mem[this.addr(op)];
  }
  addr(op) {
    const base = op.r === null ? 0 : op.r === 'SP' ? this.sp : this.r[op.r];
    const a = (base + op.off) & MASK;
    if (a >= MEM) throw new RuntimeError(`メモリ範囲外アクセス: ${a} (0〜${MEM - 1})`, this.line);
    return a;
  }
  setR(i, v) {
    this.r[i] = v & MASK;
    this.changedRegs.add(i);
  }
  flags(res) {
    this.Z = (res & MASK) === 0;
    this.N = (res & 0x8000) !== 0;
  }
  push(v) {
    if (this.sp <= this.prog.dataSize) throw new RuntimeError('スタックオーバーフロー', this.line);
    this.mem[--this.sp] = v & MASK;
    this.lastWrite = this.sp;
  }
  pop() {
    if (this.sp >= MEM) throw new RuntimeError('スタックアンダーフロー', this.line);
    return this.mem[this.sp++];
  }
  step() {
    if (this.halted) return;
    const ins = this.prog.program[this.pc];
    if (!ins) {
      this.halted = true;
      this.status = 'プログラム終端で停止';
      return;
    }
    this.changedRegs = new Set();
    this.lastWrite = -1;
    let next = this.pc + 1;
    const [a, b] = ins.ops;
    const jump = (cond) => {
      if (cond) next = a.v;
    };
    switch (ins.op) {
      case 'MOV': this.setR(a.r, this.get(b)); break;
      case 'LD': this.setR(a.r, this.mem[this.addr(b)]); break;
      case 'ST': {
        const ad = this.addr(a);
        this.mem[ad] = this.get(b);
        this.lastWrite = ad;
        break;
      }
      case 'ADD': {
        const res = this.r[a.r] + this.get(b);
        this.C = res > MASK;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'SUB': case 'CMP': {
        const x = this.r[a.r];
        const y = this.get(b);
        const res = x - y;
        this.C = x < y;
        this.Z = x === y;
        this.N = signed(x) < signed(y);
        if (ins.op === 'SUB') this.setR(a.r, res);
        break;
      }
      case 'MUL': {
        const res = this.r[a.r] * this.get(b);
        this.C = res > MASK;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'DIV': case 'MOD': {
        const y = this.get(b);
        if (y === 0) throw new RuntimeError('ゼロ除算', ins.line);
        const res = ins.op === 'DIV' ? Math.floor(this.r[a.r] / y) : this.r[a.r] % y;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'AND': case 'OR': case 'XOR': case 'SHL': case 'SHR': {
        const x = this.r[a.r];
        const y = this.get(b);
        const res = { AND: x & y, OR: x | y, XOR: x ^ y, SHL: x << y, SHR: x >>> y }[ins.op];
        if (ins.op === 'SHL') this.C = (res & 0x10000) !== 0;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'NOT': this.flags(~this.r[a.r]); this.setR(a.r, ~this.r[a.r]); break;
      case 'NEG': this.flags(-this.r[a.r]); this.setR(a.r, -this.r[a.r]); break;
      case 'INC': {
        const res = this.r[a.r] + 1;
        this.C = res > MASK;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'DEC': {
        const res = this.r[a.r] - 1;
        this.C = res < 0;
        this.flags(res);
        this.setR(a.r, res);
        break;
      }
      case 'JMP': jump(true); break;
      case 'JZ': case 'JEQ': jump(this.Z); break;
      case 'JNZ': case 'JNE': jump(!this.Z); break;
      case 'JLT': jump(this.N); break;
      case 'JGE': jump(!this.N); break;
      case 'JGT': jump(!this.N && !this.Z); break;
      case 'JLE': jump(this.N || this.Z); break;
      case 'JC': jump(this.C); break;
      case 'JNC': jump(!this.C); break;
      case 'CALL': this.push(next); next = a.v; break;
      case 'RET': next = this.pop(); break;
      case 'PUSH': this.push(this.get(a)); break;
      case 'POP': this.setR(a.r, this.pop()); break;
      case 'OUT': this.output += `${signed(this.get(a))}\n`; break;
      case 'OUTC': this.output += String.fromCharCode(this.get(a)); break;
      case 'IN': {
        const v = this.inputQueue.length ? this.inputQueue.shift() : 0;
        this.setR(a.r, v);
        this.Z = this.inputQueue.length === 0 && v === 0;
        break;
      }
      case 'HLT':
        this.halted = true;
        this.status = `HLT で停止 (${this.stepCount + 1} ステップ)`;
        this.stepCount++;
        return;
      case 'NOP': break;
    }
    this.pc = next;
    this.stepCount++;
    this.status = '実行中';
    if (this.pc >= this.prog.program.length) {
      this.halted = true;
      this.status = 'プログラム終端で停止';
    }
  }
  render(el) {
    const regs = [...this.r]
      .map((v, i) => `<div class="reg${this.changedRegs.has(i) ? ' changed' : ''}"><span>R${i}</span><b>${hex(v)}</b><small>${signed(v)}</small></div>`)
      .join('');
    const flag = (n, v) => `<span class="flag${v ? ' on' : ''}">${n}</span>`;
    const lo = Math.max(0, this.pc - 8);
    const hi = Math.min(this.prog.program.length, lo + 18);
    const codeLabels = new Map();
    for (const [name, l] of this.prog.labels) if (l.kind === 'code') codeLabels.set(l.addr, name);
    let listing = '';
    for (let i = lo; i < hi; i++) {
      const ins = this.prog.program[i];
      const lab = codeLabels.get(i);
      listing += `<div class="asm${i === this.pc ? ' cur' : ''}"><span class="addr">${hex(i, 3)}</span><span class="lab">${lab ? esc(lab) + ':' : ''}</span><span>${esc(ins.src)}</span></div>`;
    }
    const dataLabels = new Map();
    for (const [name, l] of this.prog.labels) if (l.kind === 'data') dataLabels.set(l.addr, name);
    let mem = '<div class="mem-row head"><span></span>' + [...Array(16)].map((_, i) => `<span>${i.toString(16).toUpperCase()}</span>`).join('') + '</div>';
    for (let row = 0; row < MEM / 16; row++) {
      mem += `<div class="mem-row"><span class="addr">${hex(row * 16, 2)}</span>`;
      for (let c = 0; c < 16; c++) {
        const a = row * 16 + c;
        const v = this.mem[a];
        const cls = [a === this.lastWrite ? 'w' : '', a >= this.sp && this.sp < MEM ? 'stack' : '', a < this.prog.dataSize ? 'data' : '', v ? '' : 'zero'].join(' ');
        const title = dataLabels.has(a) ? ` title="${esc(dataLabels.get(a))}"` : '';
        mem += `<span class="${cls}"${title}>${hex(v)}</span>`;
      }
      mem += '</div>';
    }
    el.innerHTML = `
      <div class="panel"><h4>レジスタ</h4>
        <div class="regs">${regs}
          <div class="reg"><span>PC</span><b>${hex(this.pc, 3)}</b></div>
          <div class="reg"><span>SP</span><b>${hex(this.sp, 3)}</b></div>
          <div class="reg flags">${flag('Z', this.Z)}${flag('N', this.N)}${flag('C', this.C)}</div>
        </div>
      </div>
      <div class="panel"><h4>プログラム</h4><div class="listing">${listing}</div></div>
      <div class="panel"><h4>メモリ (256 ワード × 16bit)</h4><div class="mem">${mem}</div>
        <p class="hint"><span class="legend lg-data"></span>データ <span class="legend lg-stack"></span>スタック <span class="legend lg-w"></span>直前の書き込み</p></div>`;
  }
}

export default {
  id: 'cpu',
  name: 'レジスタ型CPU',
  nameEn: '16-bit RISC CPU',
  category: 'プロセッサ',
  summary: '8本の汎用レジスタ・フラグ・スタックを持つ16bit CPU。アセンブラ付き。',
  input: { label: '入力 (IN 命令で読む数値列)', placeholder: '例: 5 3 9 1' },
  syntax: `レジスタ: R0〜R7 (16bit), PC, SP, フラグ Z N C / データメモリ 256 ワード
転送   MOV Rd, src   LD Rd, [addr]   ST [addr], src
       addr = 定数 | ラベル | Rn | Rn+定数
演算   ADD SUB MUL DIV MOD AND OR XOR SHL SHR  Rd, src
       NOT NEG INC DEC Rd     CMP Ra, src
分岐   JMP JZ JNZ JEQ JNE JLT JGT JLE JGE JC JNC  label
       CALL label / RET / PUSH src / POP Rd
入出力 OUT src (数値)  OUTC src (文字)  IN Rd  HLT  NOP
データ label: .word 1, 2, 3   .string "Hi"   .zero 8
src = レジスタ / 数値 (10進, 0x, 0b, 'A', #5) / ラベル.   ; 以降はコメント`,
  examples: [
    {
      name: 'Hello, World!',
      code: `; 文字列を 1 文字ずつ出力
        MOV R0, msg        ; R0 = 文字列の先頭アドレス
loop:   LD  R1, [R0]
        CMP R1, 0
        JZ  done
        OUTC R1
        INC R0
        JMP loop
done:   HLT

msg:    .string "Hello, World!\\n"
`,
    },
    {
      name: 'フィボナッチ数列',
      code: `; F(0)..F(20) を出力
        MOV R0, 0      ; a
        MOV R1, 1      ; b
        MOV R2, 21     ; 回数
loop:   OUT R0
        MOV R3, R0
        ADD R3, R1     ; t = a + b
        MOV R0, R1
        MOV R1, R3
        DEC R2
        JNZ loop
        HLT
`,
    },
    {
      name: '再帰で階乗 (CALL/RET)',
      code: `; fact(n) を再帰で計算 (n = 1..7, 8! は 16bit を超える)
        MOV R4, 1
next:   MOV R0, R4
        CALL fact
        OUT R1
        INC R4
        CMP R4, 8
        JLT next
        HLT

; 引数 R0, 戻り値 R1
fact:   CMP R0, 1
        JGT rec
        MOV R1, 1
        RET
rec:    PUSH R0
        DEC R0
        CALL fact
        POP R0
        MUL R1, R0
        RET
`,
    },
    {
      name: 'バブルソート',
      code: `; 配列をメモリ上でソートして出力
        MOV R5, 10          ; 要素数
outer:  MOV R0, 0           ; i
        MOV R6, 0           ; 交換フラグ
inner:  MOV R1, R0
        INC R1
        CMP R1, R5
        JGE check
        LD  R2, [R0+arr]
        LD  R3, [R1+arr]
        CMP R3, R2
        JGE skip
        ST  [R0+arr], R3    ; 交換
        ST  [R1+arr], R2
        MOV R6, 1
skip:   INC R0
        JMP inner
check:  CMP R6, 0
        JNZ outer

        MOV R0, 0           ; 出力
print:  LD  R1, [R0+arr]
        OUT R1
        INC R0
        CMP R0, R5
        JLT print
        HLT

arr:    .word 42, 7, 19, 3, 88, 25, 61, 1, 50, 14
`,
    },
    {
      name: '入力の合計',
      input: '10 20 30 40',
      code: `; 入力欄の数値を全部足す
        MOV R1, 0
loop:   IN  R0
        JZ  done        ; 入力が尽きたら終了
        ADD R1, R0
        JMP loop
done:   OUT R1
        HLT
`,
    },
  ],
  create(code, input) {
    return new CPU(assemble(code), input);
  },
};
