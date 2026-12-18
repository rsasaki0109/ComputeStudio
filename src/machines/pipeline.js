import { CompileError, RuntimeError, esc, parseIntLiteral } from '../core/util.js';

// MIPS 風 5 段パイプライン (IF ID EX MEM WB)
// R0 は常に 0 (書き込みは無視)。データメモリは 64 ワード (ワードアドレス)。

const MEM = 64;
const NREG = 8;
const RTYPE = ['ADD', 'SUB', 'AND', 'OR', 'XOR', 'SLT'];
const OPS = new Set([...RTYPE, 'ADDI', 'LW', 'SW', 'BEQ', 'BNE', 'J', 'OUT', 'NOP', 'HLT']);
const ALU = {
  ADD: (a, b) => (a + b) | 0,
  SUB: (a, b) => (a - b) | 0,
  AND: (a, b) => a & b,
  OR: (a, b) => a | b,
  XOR: (a, b) => a ^ b,
  SLT: (a, b) => (a < b ? 1 : 0),
};

function stripComment(line) {
  const i = line.search(/[;#]/);
  return i < 0 ? line : line.slice(0, i);
}

export function assemblePipeline(code) {
  const labels = new Map();
  const raw = [];
  const data = [];
  let forwarding = true;
  code.split(/\r?\n/).forEach((src, i) => {
    const no = i + 1;
    let text = stripComment(src).trim();
    const cfg = text.match(/^forwarding\s*:\s*(\S+)$/i);
    if (cfg) {
      const v = cfg[1].toLowerCase();
      if (!['on', 'off', 'true', 'false', 'yes', 'no'].includes(v)) throw new CompileError('forwarding は on / off です', no);
      forwarding = ['on', 'true', 'yes'].includes(v);
      return;
    }
    const pend = [];
    let m;
    while ((m = text.match(/^([A-Za-z_]\w*)\s*:(.*)$/))) {
      if (labels.has(m[1])) throw new CompileError(`ラベル "${m[1]}" が重複しています`, no);
      pend.push(m[1]);
      text = m[2].trim();
    }
    if (!text) {
      pend.forEach((l) => labels.set(l, { kind: 'code', addr: raw.length, line: no }));
      return;
    }
    if (/^\.word\b/i.test(text)) {
      pend.forEach((l) => labels.set(l, { kind: 'data', addr: data.length, line: no }));
      for (const t of text.replace(/^\.word/i, '').split(',').map((s) => s.trim()).filter(Boolean)) {
        const v = parseIntLiteral(t);
        if (Number.isNaN(v)) throw new CompileError(`数値ではありません: ${t}`, no);
        data.push(v | 0);
      }
      if (data.length > MEM) throw new CompileError(`データが ${MEM} ワードを超えました`, no);
      return;
    }
    if (/^\.zero\b/i.test(text)) {
      pend.forEach((l) => labels.set(l, { kind: 'data', addr: data.length, line: no }));
      const n = parseIntLiteral(text.replace(/^\.zero/i, '').trim());
      if (!(n > 0)) throw new CompileError('.zero には正の数を指定してください', no);
      for (let k = 0; k < n; k++) data.push(0);
      if (data.length > MEM) throw new CompileError(`データが ${MEM} ワードを超えました`, no);
      return;
    }
    pend.forEach((l) => labels.set(l, { kind: 'code', addr: raw.length, line: no }));
    const sp = text.search(/\s/);
    const op = (sp < 0 ? text : text.slice(0, sp)).toUpperCase();
    const args = sp < 0 ? [] : text.slice(sp + 1).split(',').map((s) => s.trim()).filter(Boolean);
    if (!OPS.has(op)) throw new CompileError(`不明な命令: ${op}`, no);
    raw.push({ op, args, line: no, text: text.replace(/\s+/g, ' ') });
  });

  const reg = (t, no) => {
    const m = String(t ?? '').match(/^R([0-7])$/i);
    if (!m) throw new CompileError(`レジスタ (R0〜R7) を指定してください: ${t ?? '(なし)'}`, no);
    return +m[1];
  };
  const imm = (t, no) => {
    const v = parseIntLiteral(t);
    if (!Number.isNaN(v)) return v | 0;
    const l = labels.get(t);
    if (l?.kind === 'data') return l.addr;
    throw new CompileError(`即値またはデータラベルが必要です: ${t}`, no);
  };
  const target = (t, no) => {
    const l = labels.get(t);
    if (!l || l.kind !== 'code') throw new CompileError(`未定義のラベル: ${t}`, no);
    return l.addr;
  };
  const mem = (t, no) => {
    const m = String(t ?? '').match(/^(.*?)\s*\(\s*(R[0-7])\s*\)$/i);
    if (m) return { off: m[1] ? imm(m[1].trim(), no) : 0, base: reg(m[2], no) };
    return { off: imm(t, no), base: 0 };
  };
  const need = (ins, n) => {
    if (ins.args.length !== n) throw new CompileError(`${ins.op} はオペランドを ${n} 個とります`, ins.line);
  };

  const program = raw.map((ins) => {
    const { op, line } = ins;
    const a = ins.args;
    const d = { op, line, text: ins.text, rd: 0, rs: 0, rt: 0, imm: 0, writes: false, srcs: [] };
    if (RTYPE.includes(op)) {
      need(ins, 3);
      Object.assign(d, { rd: reg(a[0], line), rs: reg(a[1], line), rt: reg(a[2], line), writes: true });
      d.srcs = [d.rs, d.rt];
    } else if (op === 'ADDI') {
      need(ins, 3);
      Object.assign(d, { rd: reg(a[0], line), rs: reg(a[1], line), imm: imm(a[2], line), writes: true });
      d.srcs = [d.rs];
    } else if (op === 'LW') {
      need(ins, 2);
      const m = mem(a[1], line);
      Object.assign(d, { rd: reg(a[0], line), rs: m.base, imm: m.off, writes: true });
      d.srcs = [d.rs];
    } else if (op === 'SW') {
      need(ins, 2);
      const m = mem(a[1], line);
      Object.assign(d, { rt: reg(a[0], line), rs: m.base, imm: m.off });
      d.srcs = [d.rs, d.rt];
    } else if (op === 'BEQ' || op === 'BNE') {
      need(ins, 3);
      Object.assign(d, { rs: reg(a[0], line), rt: reg(a[1], line), target: target(a[2], line) });
      d.srcs = [d.rs, d.rt];
    } else if (op === 'J') {
      need(ins, 1);
      d.target = target(a[0], line);
    } else if (op === 'OUT') {
      need(ins, 1);
      d.rs = reg(a[0], line);
      d.srcs = [d.rs];
    } else need(ins, 0);
    if (d.writes && d.rd === 0) d.writes = false; // R0 への書き込みは無効
    d.srcs = d.srcs.filter((r) => r !== 0);
    return d;
  });
  const memory = new Int32Array(MEM);
  data.forEach((v, i) => (memory[i] = v));
  return { program, memory, forwarding, labels };
}

/** 非パイプラインの参照実装 (テスト・検証用) */
export function referenceRun(code, limit = 1e6) {
  const { program, memory } = assemblePipeline(code);
  const reg = new Int32Array(NREG);
  const mem = new Int32Array(memory);
  let pc = 0;
  let output = '';
  let count = 0;
  while (pc < program.length && count++ < limit) {
    const i = program[pc++];
    const a = i.rs ? reg[i.rs] : 0;
    const b = i.rt ? reg[i.rt] : 0;
    let res = null;
    if (RTYPE.includes(i.op)) res = ALU[i.op](a, b);
    else if (i.op === 'ADDI') res = (a + i.imm) | 0;
    else if (i.op === 'LW') res = mem[a + i.imm];
    else if (i.op === 'SW') mem[a + i.imm] = b;
    else if (i.op === 'BEQ' && a === b) pc = i.target;
    else if (i.op === 'BNE' && a !== b) pc = i.target;
    else if (i.op === 'J') pc = i.target;
    else if (i.op === 'OUT') output += `${a}\n`;
    else if (i.op === 'HLT') break;
    if (i.writes && res !== null) reg[i.rd] = res;
  }
  return { reg, mem, output, instructions: count };
}

const STAGES = ['IF', 'ID', 'EX', 'MEM', 'WB'];

class PipelineCPU {
  constructor(p) {
    this.p = p;
    this.fwd = p.forwarding;
    this.reg = new Int32Array(NREG);
    this.mem = new Int32Array(p.memory);
    this.pc = 0;
    this.ifid = null;
    this.idex = null;
    this.exmem = null;
    this.memwb = null;
    this.pending = null; // ストール中に IF にいる命令
    this.fetchStopped = false;
    this.cycle = 0;
    this.stepCount = 0;
    this.retired = 0;
    this.stalls = 0;
    this.flushes = 0;
    this.forwards = 0;
    this.output = '';
    this.trace = [];
    this.seq = 0;
    this.events = [];
    this.lastWrite = -1;
    this.halted = p.program.length === 0;
    this.status = this.halted ? '命令がありません' : `リセット (フォワーディング ${this.fwd ? 'ON' : 'OFF'})`;
  }
  get line() {
    return this.ifid?.line ?? this.p.program[this.pc]?.line ?? null;
  }
  get cpi() {
    return this.retired ? this.cycle / this.retired : 0;
  }
  newDyn(pc) {
    const d = { ...this.p.program[pc], pc, id: ++this.seq, cells: {} };
    this.trace.push(d);
    if (this.trace.length > 300) this.trace.shift();
    return d;
  }
  mark(i, stage, cls = '') {
    i.cells[this.cycle] = { s: stage, cls };
  }
  addr(i, a) {
    const ad = (a + i.imm) | 0;
    if (ad < 0 || ad >= MEM) throw new RuntimeError(`メモリ範囲外アクセス: ${ad} (0〜${MEM - 1})`, i.line);
    return ad;
  }
  step() {
    if (this.halted) return;
    this.cycle++;
    this.stepCount++;
    this.events = [];
    this.lastWrite = -1;
    const { ifid, idex, exmem, memwb } = this;
    let newIfid = null;
    let newIdex = null;
    let newExmem = null;
    let newMemwb = null;
    let halting = false;

    // ---- WB (クロック前半でレジスタに書く) ----
    if (memwb) {
      const i = memwb;
      if (i.writes) this.reg[i.rd] = i.result;
      if (i.op === 'OUT') this.output += `${i.outVal}\n`;
      this.retired++;
      this.mark(i, 'WB');
      if (i.op === 'HLT') halting = true;
    }
    // ---- MEM ----
    if (exmem) {
      const i = exmem;
      if (i.op === 'LW') i.result = this.mem[i.addr];
      else if (i.op === 'SW') {
        this.mem[i.addr] = i.storeVal;
        this.lastWrite = i.addr;
      }
      newMemwb = i;
      this.mark(i, 'MEM');
    }
    // ---- EX (分岐はここで確定) ----
    let flushTo = null;
    if (idex) {
      const i = idex;
      i.fwdInfo = [];
      const val = (r, readVal) => {
        if (r === 0) return 0;
        if (this.fwd) {
          if (exmem && exmem.writes && exmem.rd === r && exmem.op !== 'LW') {
            this.forwards++;
            i.fwdInfo.push(`R${r} ← EX/MEM`);
            this.events.push(`フォワーディング: R${r} を EX/MEM から (${exmem.text})`);
            return exmem.result;
          }
          if (memwb && memwb.writes && memwb.rd === r) {
            this.forwards++;
            i.fwdInfo.push(`R${r} ← MEM/WB`);
            this.events.push(`フォワーディング: R${r} を MEM/WB から (${memwb.text})`);
            return memwb.result;
          }
        }
        return readVal;
      };
      const a = val(i.rs, i.rsVal);
      const b = val(i.rt, i.rtVal);
      i.a = a;
      i.b = b;
      if (RTYPE.includes(i.op)) i.result = ALU[i.op](a, b);
      else if (i.op === 'ADDI') i.result = (a + i.imm) | 0;
      else if (i.op === 'LW') i.addr = this.addr(i, a);
      else if (i.op === 'SW') {
        i.addr = this.addr(i, a);
        i.storeVal = b;
      } else if (i.op === 'OUT') i.outVal = a;
      else if (i.op === 'BEQ' || i.op === 'BNE') {
        i.taken = i.op === 'BEQ' ? a === b : a !== b;
        if (i.taken) {
          flushTo = i.target;
          this.events.push(`分岐成立 → ${i.target} 番地。後続 2 命令をフラッシュ`);
        }
      }
      newExmem = i;
      this.mark(i, 'EX');
    }
    // ---- ID (ハザード検出・レジスタ読み出し) ----
    let stall = false;
    let jumpTo = null;
    if (flushTo !== null) {
      if (ifid) {
        this.flushes++;
        this.mark(ifid, 'ID', 'flush');
      }
    } else if (ifid) {
      const i = ifid;
      const hazards = this.fwd
        ? [idex].filter((x) => x && x.op === 'LW' && x.writes && i.srcs.includes(x.rd))
        : [idex, exmem].filter((x) => x && x.writes && i.srcs.includes(x.rd));
      if (hazards.length) {
        stall = true;
        this.stalls++;
        this.mark(i, 'ID', 'stall');
        this.events.push(`ストール: R${hazards[0].rd} が未確定 (${hazards[0].text})${this.fwd ? ' — ロード使用ハザード' : ''}`);
        newIfid = i;
      } else {
        i.rsVal = i.rs ? this.reg[i.rs] : 0;
        i.rtVal = i.rt ? this.reg[i.rt] : 0;
        newIdex = i;
        this.mark(i, 'ID');
        if (i.op === 'J') {
          jumpTo = i.target;
          this.events.push(`ジャンプ → ${i.target} 番地。後続 1 命令をフラッシュ`);
        }
        if (i.op === 'HLT') this.fetchStopped = true;
      }
    }
    // ---- IF ----
    const fetch = () => {
      if (this.pc < 0 || this.pc >= this.p.program.length) return null;
      const d = this.pending ?? this.newDyn(this.pc);
      this.pending = null;
      return d;
    };
    if (flushTo !== null || jumpTo !== null) {
      if (!this.fetchStopped || flushTo !== null) {
        const d = fetch();
        if (d) {
          this.flushes++;
          this.mark(d, 'IF', 'flush');
        }
      }
      this.pending = null;
      this.pc = flushTo ?? jumpTo;
      if (flushTo !== null) this.fetchStopped = false;
    } else if (stall) {
      if (!this.fetchStopped) {
        const d = fetch();
        if (d) {
          this.pending = d;
          this.mark(d, 'IF', 'stall');
        }
      }
    } else if (!this.fetchStopped) {
      const d = fetch();
      if (d) {
        newIfid = d;
        this.mark(d, 'IF');
        this.pc++;
      }
    }

    this.ifid = newIfid;
    this.idex = newIdex;
    this.exmem = newExmem;
    this.memwb = newMemwb;

    if (halting) {
      this.halted = true;
      this.status = `HLT で停止 — ${this.cycle} サイクル / ${this.retired} 命令 (CPI ${this.cpi.toFixed(2)})`;
      this.output += `--- ${this.cycle} サイクル, ${this.retired} 命令, CPI ${this.cpi.toFixed(2)}, ストール ${this.stalls}, フラッシュ ${this.flushes}\n`;
    } else if (!newIfid && !newIdex && !newExmem && !newMemwb && !this.pending && (this.fetchStopped || this.pc >= this.p.program.length || this.pc < 0)) {
      this.halted = true;
      this.status = `プログラム終端で停止 — ${this.cycle} サイクル (CPI ${this.cpi.toFixed(2)})`;
    } else this.status = `サイクル ${this.cycle}`;
  }

  latchHtml(name, i, fields) {
    if (!i) return `<div class="pl-latch"><h5>${name}</h5><div class="pl-bubble">(バブル)</div></div>`;
    const rows = fields
      .map(([k, v]) => (v === undefined || v === null ? '' : `<div><span>${k}</span><b>${esc(v)}</b></div>`))
      .join('');
    return `<div class="pl-latch"><h5>${name}</h5><div class="pl-ins">${esc(i.text)}</div>${rows}</div>`;
  }
  render(el) {
    const W = 16;
    const c1 = this.cycle;
    const c0 = Math.max(1, c1 - W + 1);
    const rows = this.trace.filter((d) => Object.keys(d.cells).some((c) => c >= c0)).slice(-14);
    let head = '<th class="pl-name">命令</th>';
    for (let c = c0; c < c0 + W; c++) head += `<th class="${c === c1 ? 'now' : ''}">${c}</th>`;
    let body = '';
    for (const d of rows) {
      let tds = '';
      for (let c = c0; c < c0 + W; c++) {
        const cell = d.cells[c];
        if (!cell) tds += `<td class="${c === c1 ? 'now' : ''}"></td>`;
        else {
          const label = cell.cls === 'flush' ? '×' : cell.cls === 'stall' ? `${cell.s}·` : cell.s;
          tds += `<td class="st st-${cell.s} ${cell.cls}${c === c1 ? ' now' : ''}" title="${cell.s}${cell.cls ? ' (' + (cell.cls === 'stall' ? 'ストール' : 'フラッシュ') + ')' : ''}">${label}</td>`;
        }
      }
      body += `<tr><td class="pl-name">${esc(d.text)}</td>${tds}</tr>`;
    }
    const ifInst = this.pending ?? (this.fetchStopped ? null : this.p.program[this.pc]);
    const latches = [
      this.latchHtml('IF/ID', this.ifid, [['PC', this.ifid?.pc]]),
      this.latchHtml('ID/EX', this.idex, [
        ['rs', this.idex?.rs ? `R${this.idex.rs}=${this.idex.rsVal}` : null],
        ['rt', this.idex?.rt ? `R${this.idex.rt}=${this.idex.rtVal}` : null],
        ['imm', this.idex && ['ADDI', 'LW', 'SW'].includes(this.idex.op) ? this.idex.imm : null],
      ]),
      this.latchHtml('EX/MEM', this.exmem, [
        ['ALU', this.exmem?.result ?? this.exmem?.addr],
        ['書込値', this.exmem?.op === 'SW' ? this.exmem.storeVal : null],
        ['分岐', this.exmem && 'taken' in this.exmem ? (this.exmem.taken ? '成立' : '不成立') : null],
        ['転送', this.exmem?.fwdInfo?.length ? this.exmem.fwdInfo.join(', ') : null],
      ]),
      this.latchHtml('MEM/WB', this.memwb, [
        ['結果', this.memwb?.writes ? `R${this.memwb.rd} ← ${this.memwb.result}` : null],
        ['出力', this.memwb?.op === 'OUT' ? this.memwb.outVal : null],
      ]),
    ].join('');
    const regs = [...this.reg].map((v, i) => `<div class="reg"><span>R${i}</span><b>${v}</b></div>`).join('');
    const memCells = [...this.mem]
      .map((v, i) => `<span class="${i === this.lastWrite ? 'w' : v ? '' : 'zero'}" title="${i}">${v}</span>`)
      .join('');
    const stat = (k, v) => `<div class="pl-stat"><span>${k}</span><b>${v}</b></div>`;
    el.innerHTML = `
      <div class="panel"><div class="pl-stats">
        ${stat('サイクル', this.cycle)}${stat('完了命令', this.retired)}${stat('CPI', this.retired ? this.cpi.toFixed(2) : '—')}
        ${stat('ストール', this.stalls)}${stat('フラッシュ', this.flushes)}${stat('フォワード', this.forwards)}
        ${stat('フォワーディング', this.fwd ? 'ON' : 'OFF')}
      </div>
      ${this.events.length ? `<ul class="pl-events">${this.events.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}</div>
      <div class="panel"><h4>パイプライン図 (横 = クロックサイクル)</h4>
        <div class="pl-diagram"><table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td class="pl-name">—</td></tr>`}</tbody></table></div>
        <p class="hint"><span class="pl-key st-IF">IF</span><span class="pl-key st-ID">ID</span><span class="pl-key st-EX">EX</span><span class="pl-key st-MEM">MEM</span><span class="pl-key st-WB">WB</span>
        <span class="pl-key stall">ID·</span>ストール <span class="pl-key flush">×</span>フラッシュ</p></div>
      <div class="panel"><h4>パイプラインレジスタ</h4>
        <div class="pl-latches"><div class="pl-latch"><h5>IF (PC=${this.pc})</h5><div class="pl-ins">${ifInst ? esc(ifInst.text) : '—'}</div></div>${latches}</div></div>
      <div class="cols">
        <div class="panel"><h4>レジスタ (R0 は常に 0)</h4><div class="regs">${regs}</div></div>
        <div class="panel"><h4>データメモリ (64 ワード)</h4><div class="pl-mem">${memCells}</div></div>
      </div>`;
  }
}

export default {
  id: 'pipeline',
  name: '5段パイプラインCPU',
  nameEn: '5-Stage Pipelined CPU',
  category: 'プロセッサ',
  summary: 'IF/ID/EX/MEM/WB を重ねて実行。データハザード・フォワーディング・分岐フラッシュを可視化。',
  input: null,
  syntax: `forwarding: on | off     フォワーディングの有無 (既定 on)
R 形式   ADD SUB AND OR XOR SLT  Rd, Rs, Rt
即値     ADDI Rd, Rs, 即値 (データラベルも可)
メモリ   LW Rd, off(Rs)    SW Rt, off(Rs)    (off はデータラベルも可)
分岐     BEQ/BNE Rs, Rt, label (EX で確定, 不成立予測)   J label (ID で確定)
その他   OUT Rs (WB で出力)  NOP  HLT
データ   label: .word 1, 2, 3   .zero n
R0 は常に 0。1 ステップ = 1 クロック。; # はコメント
on: EX/MEM・MEM/WB → EX へ転送。ロード直後の使用のみ 1 サイクルストール
off: 値が WB で書かれるまでストール (前半書き込み・後半読み出し)`,
  examples: [
    {
      name: '配列の合計 (ロード使用ハザード)',
      code: `; LW の直後にその値を使うと 1 サイクルのストールが入る
forwarding: on

        ADDI R1, R0, 0       ; i
        ADDI R2, R0, 0       ; sum
        ADDI R3, R0, 8       ; n
loop:   LW   R4, arr(R1)
        ADD  R2, R2, R4      ; ← R4 をすぐ使う: ストール
        ADDI R1, R1, 1
        BNE  R1, R3, loop    ; 成立するたびに 2 命令フラッシュ
        OUT  R2
        HLT

arr:    .word 3, 1, 4, 1, 5, 9, 2, 6
`,
    },
    {
      name: 'フォワーディング ON/OFF 比較',
      code: `; 依存が連続する命令列。forwarding を off にして CPI を比べてみよう
forwarding: on

        ADDI R1, R0, 5
        ADD  R2, R1, R1      ; R1 を直前の命令から転送
        SUB  R3, R2, R1      ; R2 は EX/MEM, R1 は MEM/WB から
        XOR  R4, R3, R2
        AND  R5, R4, R3
        OR   R6, R5, R4
        SLT  R7, R1, R6
        OUT  R2
        OUT  R3
        OUT  R6
        OUT  R7
        HLT
`,
    },
    {
      name: '分岐だらけ (コラッツ)',
      code: `; n から 1 になるまでのコラッツ数列。分岐ごとのフラッシュに注目
forwarding: on

        ADDI R1, R0, 6       ; n
        ADDI R5, R0, 1
loop:   OUT  R1
        BEQ  R1, R5, done
        AND  R2, R1, R5      ; n & 1
        BEQ  R2, R0, even
        ADD  R3, R1, R1      ; 奇数: n = 3n + 1
        ADD  R1, R3, R1
        ADDI R1, R1, 1
        J    loop
even:   ADDI R3, R0, 0       ; 偶数: n = n / 2 (引き算で計算)
half:   SLT  R4, R3, R1
        BEQ  R4, R0, gotit
        ADDI R3, R3, 1
        SUB  R1, R1, R5
        J    half
gotit:  ADD  R1, R3, R0
        J    loop
done:   HLT
`,
    },
  ],
  create(code) {
    return new PipelineCPU(assemblePipeline(code));
  },
};
