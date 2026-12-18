import { CompileError, RuntimeError, esc } from '../core/util.js';

const MAX_SIZE = 20000;

const V = (n) => ({ t: 'var', n });
const L = (v, b) => ({ t: 'lam', v, b });
const A = (f, a) => ({ t: 'app', f, a });

// ---------- パーサ ----------
function lex(src, line) {
  const toks = [];
  const re = /\s*(?:(λ|\\)|(\.)|(\()|(\))|([A-Za-z0-9_'+*\-?!<>=]+))/y;
  let i = 0;
  src = src.trimEnd();
  while (i < src.length) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new CompileError(`字句エラー: "${src.slice(i, i + 10)}"`, line);
    i = re.lastIndex;
    if (m[1]) toks.push('λ');
    else if (m[2]) toks.push('.');
    else if (m[3]) toks.push('(');
    else if (m[4]) toks.push(')');
    else toks.push(m[5]);
  }
  return toks;
}

function church(n) {
  let body = V('x');
  for (let i = 0; i < n; i++) body = A(V('f'), body);
  return L('f', L('x', body));
}

function parseTerm(src, line) {
  const toks = lex(src, line);
  let p = 0;
  const peek = () => toks[p];
  const expect = (t) => {
    if (toks[p] !== t) throw new CompileError(`"${t}" が必要です (位置 ${p}: ${toks[p] ?? '行末'})`, line);
    p++;
  };
  function term() {
    if (peek() === 'λ') {
      p++;
      const vars = [];
      while (peek() && peek() !== '.') {
        if (/^[()λ]$/.test(peek())) throw new CompileError('λ の後には変数名が必要です', line);
        vars.push(toks[p++]);
      }
      if (!vars.length) throw new CompileError('λ の後には変数名が必要です', line);
      expect('.');
      const body = term();
      return vars.reduceRight((b, v) => L(v, b), body);
    }
    let left = atom();
    while (peek() !== undefined && peek() !== ')') {
      if (peek() === 'λ') {
        left = A(left, term());
        break;
      }
      left = A(left, atom());
    }
    return left;
  }
  function atom() {
    const t = toks[p++];
    if (t === undefined) throw new CompileError('式が途中で終わっています', line);
    if (t === '(') {
      const e = term();
      expect(')');
      return e;
    }
    if (t === ')' || t === '.') throw new CompileError(`予期しない "${t}"`, line);
    if (/^\d+$/.test(t)) return church(parseInt(t, 10));
    return V(t);
  }
  const e = term();
  if (p < toks.length) throw new CompileError(`余分なトークン: ${toks[p]}`, line);
  return e;
}

export function compileLambda(code) {
  const defs = new Map();
  let main = null;
  let mainLine = null;
  code.split(/\r?\n/).forEach((raw, i) => {
    const text = raw.replace(/(--|#).*$/, '').trim();
    if (!text) return;
    const m = text.match(/^(?:let\s+)?([A-Za-z_][\w'+*\-?!]*)\s*=(?!=)(.*)$/);
    if (m) defs.set(m[1], { term: parseTerm(m[2], i + 1), line: i + 1 });
    else {
      if (main) throw new CompileError('評価する式は 1 つだけ書いてください (定義は 名前 = 式)', i + 1);
      main = parseTerm(text, i + 1);
      mainLine = i + 1;
    }
  });
  if (!main) throw new CompileError('評価する式がありません (定義以外の行を 1 つ書いてください)');
  return { defs, main, mainLine };
}

// ---------- 簡約 ----------
function freeVars(t, bound = new Set(), out = new Set()) {
  if (t.t === 'var') {
    if (!bound.has(t.n)) out.add(t.n);
  } else if (t.t === 'lam') {
    const had = bound.has(t.v);
    bound.add(t.v);
    freeVars(t.b, bound, out);
    if (!had) bound.delete(t.v);
  } else {
    freeVars(t.f, bound, out);
    freeVars(t.a, bound, out);
  }
  return out;
}

function fresh(base, avoid) {
  const stem = base.replace(/\d+$/, '');
  for (let i = 1; ; i++) {
    const n = stem + i;
    if (!avoid.has(n)) return n;
  }
}

/** t[x := s] (捕獲回避代入) */
function subst(t, x, s, fvS) {
  if (t.t === 'var') return t.n === x ? s : t;
  if (t.t === 'app') return A(subst(t.f, x, s, fvS), subst(t.a, x, s, fvS));
  if (t.v === x) return t;
  if (!freeVars(t.b).has(x)) return t;
  if (fvS.has(t.v)) {
    const avoid = new Set([...fvS, ...freeVars(t.b)]);
    const nv = fresh(t.v, avoid);
    const body = subst(t.b, t.v, V(nv), new Set([nv]));
    return L(nv, subst(body, x, s, fvS));
  }
  return L(t.v, subst(t.b, x, s, fvS));
}

/** 正規順序 (最左最外) で次に簡約する箇所を探す */
function findRedex(t, defs, bound = new Set()) {
  if (t.t === 'var') return !bound.has(t.n) && defs.has(t.n) ? { node: t, kind: 'δ' } : null;
  if (t.t === 'lam') {
    const had = bound.has(t.v);
    bound.add(t.v);
    const r = findRedex(t.b, defs, bound);
    if (!had) bound.delete(t.v);
    return r;
  }
  if (t.f.t === 'lam') return { node: t, kind: 'β' };
  return findRedex(t.f, defs, bound) || findRedex(t.a, defs, bound);
}

function replaceNode(t, target, repl) {
  if (t === target) return repl;
  if (t.t === 'var') return t;
  if (t.t === 'lam') {
    const b = replaceNode(t.b, target, repl);
    return b === t.b ? t : L(t.v, b);
  }
  const f = replaceNode(t.f, target, repl);
  if (f !== t.f) return A(f, t.a);
  const a = replaceNode(t.a, target, repl);
  return a === t.a ? t : A(t.f, a);
}

function size(t) {
  if (t.t === 'var') return 1;
  if (t.t === 'lam') return 1 + size(t.b);
  return 1 + size(t.f) + size(t.a);
}

// ---------- 表示 ----------
export function show(t, mark = null) {
  const wrap = (node, s) => (node === mark ? `\u0001${s}\u0002` : s);
  function go(t) {
    if (t.t === 'var') return wrap(t, t.n);
    if (t.t === 'lam') {
      const vars = [t.v];
      let b = t.b;
      while (b.t === 'lam' && b !== mark) {
        vars.push(b.v);
        b = b.b;
      }
      return wrap(t, `λ${vars.join(' ')}. ${go(b)}`);
    }
    const f = t.f.t === 'lam' ? `(${go(t.f)})` : go(t.f);
    const a = t.a.t === 'var' ? go(t.a) : `(${go(t.a)})`;
    return wrap(t, `${f} ${a}`);
  }
  return go(t);
}

export function decodeChurch(t) {
  if (t.t !== 'lam' || t.b.t !== 'lam') return null;
  const f = t.v;
  const x = t.b.v;
  if (f === x) return null;
  let n = 0;
  let b = t.b.b;
  while (b.t === 'app' && b.f.t === 'var' && b.f.n === f) {
    n++;
    b = b.a;
  }
  return b.t === 'var' && b.n === x ? n : null;
}

function alphaEq(a, b, env = []) {
  if (a.t !== b.t) return false;
  if (a.t === 'var') {
    for (let i = env.length - 1; i >= 0; i--) {
      const [x, y] = env[i];
      if (x === a.n || y === b.n) return x === a.n && y === b.n;
    }
    return a.n === b.n;
  }
  if (a.t === 'lam') return alphaEq(a.b, b.b, [...env, [a.v, b.v]]);
  return alphaEq(a.f, b.f, env) && alphaEq(a.a, b.a, env);
}

class LambdaMachine {
  constructor(p) {
    this.defs = new Map([...p.defs].map(([k, v]) => [k, v.term]));
    this.defLines = p.defs;
    this.mainLine = p.mainLine;
    this.term = p.main;
    this.stepCount = 0;
    this.betaCount = 0;
    this.output = '';
    this.history = [];
    this.halted = false;
    this.lastKind = null;
    this.redex = findRedex(this.term, this.defs);
    this.status = 'リセット';
    if (!this.redex) this.finish();
  }
  get line() {
    if (this.redex?.kind === 'δ') return this.defLines.get(this.redex.node.n)?.line ?? null;
    return this.halted ? null : this.mainLine;
  }
  interpret(t) {
    const out = [];
    const n = decodeChurch(t);
    if (n !== null) out.push(`チャーチ数 ${n}`);
    for (const [name, d] of this.defs) {
      if (/^\d+$/.test(name)) continue;
      if (alphaEq(t, d)) out.push(name);
    }
    return out;
  }
  finish() {
    this.halted = true;
    const meaning = this.interpret(this.term);
    this.status = `正規形 (β簡約 ${this.betaCount} 回)`;
    this.output += `正規形: ${show(this.term)}\n`;
    if (meaning.length) this.output += `  = ${meaning.join(' = ')}\n`;
  }
  step() {
    if (this.halted) return;
    const { node, kind } = this.redex;
    const before = show(this.term, node);
    let repl;
    if (kind === 'β') {
      repl = subst(node.f.b, node.f.v, node.a, freeVars(node.a));
      this.betaCount++;
    } else repl = this.defs.get(node.n);
    this.term = replaceNode(this.term, node, repl);
    this.lastKind = kind;
    this.history.push({ s: before, kind });
    if (this.history.length > 40) this.history.shift();
    this.stepCount++;
    if (size(this.term) > MAX_SIZE) throw new RuntimeError(`項が大きくなりすぎました (> ${MAX_SIZE} ノード)。発散している可能性があります`);
    this.redex = findRedex(this.term, this.defs);
    this.status = `簡約中 (β ${this.betaCount} 回)`;
    if (!this.redex) this.finish();
  }
  render(el) {
    const fmt = (s) => {
      const t = s.length > 1500 ? s.slice(0, 1500) + ' …' : s;
      return esc(t).replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>') + (t.split('\u0001').length > t.split('\u0002').length ? '</mark>' : '');
    };
    const cur = show(this.term, this.redex?.node);
    const hist = this.history
      .slice(-12)
      .map((h) => `<div class="lc-hist"><span class="kind">${h.kind}</span>${fmt(h.s)}</div>`)
      .join('');
    const meaning = this.halted ? this.interpret(this.term) : [];
    el.innerHTML = `
      <div class="panel"><div class="kv"><span>次の簡約</span><b class="badge">${this.redex ? (this.redex.kind === 'β' ? 'β簡約 (関数適用)' : `δ展開 (${esc(this.redex.node.n)} の定義を展開)`) : '正規形'}</b>
        <span>サイズ</span><b>${size(this.term)}</b></div>
        <div class="lc-term">${fmt(cur)}</div>
        ${meaning.length ? `<div class="lc-meaning">= ${esc(meaning.join(' = '))}</div>` : ''}
      </div>
      <div class="panel"><h4>簡約の履歴 (新しい順は下)</h4>${hist || '<i>まだありません</i>'}</div>`;
  }
}

export default {
  id: 'lambda',
  name: 'ラムダ計算',
  nameEn: 'Lambda Calculus',
  category: '理論モデル',
  summary: '関数の定義と適用だけで全ての計算を表す。関数型言語の理論的基盤。',
  input: null,
  syntax: `λx. 本体  (\\x. も可)   λx y. 本体 = λx. λy. 本体
f a b = (f a) b   (左結合)
名前 = 式         定義 (let 名前 = 式 も可)
数字 n            チャーチ数 λf x. f (f ... x)
定義以外の 1 行が評価する式です。正規順序 (最左最外) で簡約します。
-- または # でコメント`,
  examples: [
    {
      name: 'チャーチ数の掛け算',
      code: `-- チャーチ数: n = λf x. f(f(...x))
SUCC = λn f x. f (n f x)
PLUS = λm n f x. m f (n f x)
MUL  = λm n f. m (n f)

MUL 2 (PLUS 1 2)
`,
    },
    {
      name: '真偽値と条件分岐',
      code: `TRUE  = λt f. t
FALSE = λt f. f
AND   = λp q. p q p
NOT   = λp. p FALSE TRUE
IF    = λc t e. c t e

IF (AND TRUE (NOT FALSE)) 42 0
`,
    },
    {
      name: 'Yコンビネータで階乗',
      code: `-- 再帰は不動点コンビネータで実現する
Y      = λf. (λx. f (x x)) (λx. f (x x))
TRUE   = λt f. t
FALSE  = λt f. f
ISZERO = λn. n (λx. FALSE) TRUE
PRED   = λn f x. n (λg h. h (g f)) (λu. x) (λu. u)
MUL    = λm n f. m (n f)
FACT   = Y (λr n. ISZERO n 1 (MUL n (r (PRED n))))

FACT 3
`,
    },
    {
      name: 'Ω (停止しない)',
      code: `-- 自分自身を適用し続け、正規形を持たない
(λx. x x) (λx. x x)
`,
    },
  ],
  create(code) {
    return new LambdaMachine(compileLambda(code));
  },
};
