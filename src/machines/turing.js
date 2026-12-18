import { CompileError, esc, sourceLines } from '../core/util.js';

const MOVES = { L: -1, '<': -1, R: 1, '>': 1, S: 0, N: 0, '-': 0 };

export function compileTuring(code) {
  const rules = new Map(); // key `${state}\u0000${sym}` -> rule
  const list = [];
  let start = null;
  let blank = '_';
  const accept = new Set();
  const reject = new Set();

  for (const { text, no } of sourceLines(code)) {
    const kv = text.match(/^(start|blank|accept|reject)\s*:\s*(.*)$/i);
    if (kv) {
      const key = kv[1].toLowerCase();
      const vals = kv[2].split(/[\s,]+/).filter(Boolean);
      if (key === 'start') start = vals[0];
      else if (key === 'blank') {
        if (!vals[0] || vals[0].length !== 1) throw new CompileError('blank には1文字を指定してください', no);
        blank = vals[0];
      } else if (key === 'accept') vals.forEach((v) => accept.add(v));
      else vals.forEach((v) => reject.add(v));
      continue;
    }
    const parts = text.split('->');
    if (parts.length !== 2) throw new CompileError(`解釈できない行です: "${text}"`, no);
    const lhs = parts[0].split(/[\s,]+/).filter(Boolean);
    const rhs = parts[1].split(/[\s,]+/).filter(Boolean);
    if (lhs.length !== 2) throw new CompileError('左辺は「状態, 読む記号」です', no);
    if (rhs.length !== 3) throw new CompileError('右辺は「次状態, 書く記号, 移動(L/R/S)」です', no);
    const [state, read] = lhs;
    const [next, write, mv] = rhs;
    if (read.length !== 1 || write.length !== 1) throw new CompileError('記号は1文字です (* はワイルドカード)', no);
    const move = MOVES[mv.toUpperCase()];
    if (move === undefined) throw new CompileError(`移動方向 "${mv}" は L / R / S のいずれかです`, no);
    const key = `${state}\u0000${read}`;
    if (rules.has(key)) throw new CompileError(`(${state}, ${read}) の遷移が重複しています (決定性違反)`, no);
    const rule = { state, read, next, write, move, line: no };
    rules.set(key, rule);
    list.push(rule);
    if (start === null) start = state;
  }
  if (start === null) throw new CompileError('遷移規則がありません');
  return { rules, list, start, blank, accept, reject };
}

class TuringMachine {
  constructor(prog, input) {
    this.p = prog;
    this.tape = new Map();
    [...input].forEach((ch, i) => {
      const c = ch === ' ' ? prog.blank : ch;
      if (c !== prog.blank) this.tape.set(i, c);
    });
    this.head = 0;
    this.state = prog.start;
    this.stepCount = 0;
    this.halted = false;
    this.status = '実行可能';
    this.output = '';
    this.minPos = 0;
    this.maxPos = Math.max(0, input.length - 1);
    this.lastRule = null;
    this.checkHalt();
  }
  read(pos = this.head) {
    return this.tape.get(pos) ?? this.p.blank;
  }
  findRule() {
    const s = this.read();
    return this.p.rules.get(`${this.state}\u0000${s}`) || this.p.rules.get(`${this.state}\u0000*`) || null;
  }
  get line() {
    return this.findRule()?.line ?? null;
  }
  checkHalt() {
    if (this.p.accept.has(this.state)) return this.halt('受理 (accept)');
    if (this.p.reject.has(this.state)) return this.halt('拒否 (reject)');
    if (!this.findRule()) return this.halt(this.p.accept.size ? `拒否 (遷移なし: ${this.state}, ${this.read()})` : '停止');
  }
  halt(msg) {
    this.halted = true;
    this.status = msg;
    this.output += `${msg} — ${this.stepCount} ステップ\nテープ: ${this.tapeString()}\n`;
  }
  tapeString() {
    let s = '';
    for (let i = this.minPos; i <= this.maxPos; i++) s += this.read(i);
    return s.replace(new RegExp(`^\\${this.p.blank}+|\\${this.p.blank}+$`, 'g'), '') || '(空)';
  }
  step() {
    if (this.halted) return;
    const r = this.findRule();
    const sym = r.write === '*' ? this.read() : r.write;
    if (sym === this.p.blank) this.tape.delete(this.head);
    else this.tape.set(this.head, sym);
    this.head += r.move;
    this.minPos = Math.min(this.minPos, this.head);
    this.maxPos = Math.max(this.maxPos, this.head);
    this.state = r.next;
    this.lastRule = r;
    this.stepCount++;
    this.status = '実行中';
    this.checkHalt();
  }
  render(el) {
    const W = 15;
    let cells = '';
    for (let i = this.head - W; i <= this.head + W; i++) {
      const s = this.read(i);
      cells += `<div class="tm-cell${i === this.head ? ' head' : ''}${s === this.p.blank ? ' blank' : ''}"><span>${esc(s)}</span><small>${i}</small></div>`;
    }
    const cur = this.halted ? null : this.findRule();
    const rows = this.p.list
      .map((r) => {
        const cls = r === cur ? 'next' : r === this.lastRule ? 'last' : '';
        const mv = r.move < 0 ? 'L' : r.move > 0 ? 'R' : 'S';
        return `<tr class="${cls}"><td>${esc(r.state)}</td><td>${esc(r.read)}</td><td>→</td><td>${esc(r.next)}</td><td>${esc(r.write)}</td><td>${mv}</td></tr>`;
      })
      .join('');
    el.innerHTML = `
      <div class="panel">
        <div class="kv"><span>状態</span><b class="badge">${esc(this.state)}</b><span>ヘッド</span><b>${this.head}</b></div>
        <div class="tm-tape">${cells}</div>
      </div>
      <div class="panel"><h4>遷移表</h4>
        <table class="grid-table"><thead><tr><th>状態</th><th>読</th><th></th><th>次</th><th>書</th><th>移動</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;
  }
}

export default {
  id: 'turing',
  name: 'チューリングマシン',
  nameEn: 'Turing Machine',
  category: '理論モデル',
  summary: '無限長テープと有限状態制御。計算可能性の基礎となるモデル。',
  input: { label: '初期テープ', placeholder: '例: 1011' },
  syntax: `start: 初期状態        (省略時は最初の規則の状態)
blank: _              (空白記号)
accept: 受理状態, ...   reject: 拒否状態, ...
状態, 読む記号 -> 次状態, 書く記号, 移動(L/R/S)
  * は「任意の記号」(読む) / 「そのまま」(書く)
# 以降はコメント。遷移がなくなると停止します。`,
  examples: [
    {
      name: '2進数インクリメント',
      input: '1011',
      code: `# 2進数に 1 を足す
start: right
accept: done

right, 0 -> right, 0, R
right, 1 -> right, 1, R
right, _ -> carry, _, L
carry, 1 -> carry, 0, L
carry, 0 -> done, 1, S
carry, _ -> done, 1, S
`,
    },
    {
      name: '回文判定',
      input: 'abbaabba',
      code: `# a,b からなる文字列が回文かを判定
start: q0
accept: yes
reject: no

q0, a -> qa, _, R
q0, b -> qb, _, R
q0, _ -> yes, _, S

# 右端まで移動
qa, * -> qa, *, R
qa, _ -> ca, _, L
qb, * -> qb, *, R
qb, _ -> cb, _, L

# 右端の文字を確認
ca, a -> back, _, L
ca, _ -> yes, _, S
ca, b -> no, b, S
cb, b -> back, _, L
cb, _ -> yes, _, S
cb, a -> no, a, S

# 左端へ戻る
back, * -> back, *, L
back, _ -> q0, _, R
`,
    },
    {
      name: '単進数の加算',
      input: '111+11',
      code: `# 1^m + 1^n  ->  1^(m+n)
start: s
s, 1 -> s, 1, R
s, + -> t, 1, R
t, 1 -> t, 1, R
t, _ -> e, _, L
e, 1 -> halt, _, S
`,
    },
    {
      name: 'ビジービーバー (3状態)',
      input: '',
      code: `# 3状態2記号のビジービーバー: 14 ステップで 1 を 6 個書く
blank: 0
start: A
A, 0 -> B, 1, R
A, 1 -> H, 1, R
B, 0 -> C, 0, R
B, 1 -> B, 1, R
C, 0 -> C, 1, L
C, 1 -> A, 1, L
`,
    },
  ],
  create(code, input) {
    return new TuringMachine(compileTuring(code), input ?? '');
  },
};
