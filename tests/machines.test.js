import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machines, byId } from '../src/machines/index.js';

const run = (id, code, input = '', limit = 1e6) => {
  const m = byId.get(id).create(code, input);
  let n = 0;
  while (!m.halted && n++ < limit) m.step();
  return m;
};

test('すべてのアーキテクチャが必須フィールドを持つ', () => {
  const ids = new Set();
  for (const m of machines) {
    assert.ok(m.id && !ids.has(m.id), `id 重複: ${m.id}`);
    ids.add(m.id);
    for (const k of ['name', 'nameEn', 'category', 'summary', 'syntax']) assert.equal(typeof m[k], 'string', `${m.id}.${k}`);
    assert.ok(m.examples.length > 0, `${m.id} にサンプルがない`);
    assert.equal(typeof m.create, 'function');
  }
});

test('すべてのサンプルがコンパイル・実行できる', () => {
  for (const m of machines) {
    for (const ex of m.examples) {
      const inst = m.create(ex.code, ex.input ?? '');
      for (let i = 0; i < 2000 && !inst.halted; i++) inst.step();
      assert.equal(typeof inst.stepCount, 'number', `${m.id}/${ex.name}`);
      assert.equal(typeof inst.status, 'string', `${m.id}/${ex.name}`);
    }
  }
});

test('チューリングマシン: 2進インクリメントとビジービーバー', () => {
  const tm = byId.get('turing');
  const inc = run('turing', tm.examples[0].code, '1011');
  assert.equal(inc.tapeString(), '1100');
  assert.match(inc.status, /受理/);
  const bb = run('turing', tm.examples[3].code, '');
  assert.equal(bb.stepCount, 14);
  assert.equal(bb.tapeString(), '111111');
  assert.match(run('turing', tm.examples[1].code, 'abba').status, /受理/);
  assert.match(run('turing', tm.examples[1].code, 'abab').status, /拒否/);
});

test('有限オートマトン: 3の倍数', () => {
  const code = byId.get('automaton').examples[0].code;
  for (let n = 0; n < 40; n++) {
    const m = run('automaton', code, n.toString(2));
    assert.equal(m.accepting, n % 3 === 0, `n=${n}`);
  }
});

test('ラムダ計算: チャーチ数と Y コンビネータ', () => {
  const ex = byId.get('lambda').examples;
  assert.match(run('lambda', ex[0].code).output, /チャーチ数 6/);
  assert.match(run('lambda', ex[1].code).output, /チャーチ数 42/);
  assert.match(run('lambda', ex[2].code).output, /チャーチ数 6/);
  // 変数捕獲の回避: (λx y. x) y → λy1. y (λy. y にならない)
  assert.match(run('lambda', '(λx y. x) y').output, /λy1\. y/);
});

test('CPU: 全サンプルの出力', () => {
  const ex = byId.get('cpu').examples;
  assert.equal(run('cpu', ex[0].code).output, 'Hello, World!\n');
  assert.equal(run('cpu', ex[1].code).output.split('\n')[20], '6765');
  assert.equal(run('cpu', ex[2].code).output, '1\n2\n6\n24\n120\n720\n5040\n');
  assert.equal(run('cpu', ex[3].code).output, '1\n3\n7\n14\n19\n25\n42\n50\n61\n88\n');
  assert.equal(run('cpu', ex[4].code, '10 20 30 40').output, '100\n');
});

test('CPU: コンパイルエラーは行番号を持つ', () => {
  assert.throws(() => byId.get('cpu').create('MOV R0, 1\nFOO R1\n'), (e) => e.name === 'CompileError' && e.line === 2);
  assert.throws(() => byId.get('cpu').create('JMP nowhere'), /未定義のラベル/);
});

test('スタックマシン: FizzBuzz と素数', () => {
  const ex = byId.get('stack').examples;
  assert.match(run('stack', ex[1].code).output, /^1 \n2 \nFizz\n4 \nBuzz\n/);
  assert.match(run('stack', ex[3].code).output, /素数の個数: 25/);
});

test('SUBLEQ: Hello World と加算', () => {
  const ex = byId.get('subleq').examples;
  assert.equal(run('subleq', ex[0].code).output, 'Hello, World!\n');
  const add = run('subleq', ex[1].code);
  assert.equal(add.mem[add.p.labels.get('res')], 42);
});

test('Brainfuck', () => {
  const ex = byId.get('brainfuck').examples;
  assert.equal(run('brainfuck', ex[0].code).output, 'Hello World!\n');
  assert.equal(run('brainfuck', ex[1].code, 'stressed').output, 'desserts');
});

test('論理回路: 全加算器とカウンタ', () => {
  const ex = byId.get('logic').examples;
  const fa = byId.get('logic').create(ex[0].code);
  for (let v = 0; v < 8; v++) {
    const [a, b, c] = [(v >> 2) & 1, (v >> 1) & 1, v & 1];
    fa.env.A = a;
    fa.env.B = b;
    fa.env.Cin = c;
    fa.settle();
    assert.equal(fa.env.Sum + 2 * fa.env.Cout, a + b + c);
  }
  const cnt = byId.get('logic').create(ex.find((e) => e.name.includes('カウンタ')).code);
  for (let i = 0; i < 21; i++) cnt.step();
  assert.equal(cnt.showValue(cnt.p.shows[0]), 21 % 16);
  assert.throws(() => byId.get('logic').create('wire a = b\nwire b = a'), /ループ/);
});

test('セルオートマトン: ブリンカーは周期2', () => {
  const m = byId.get('cellular').create('type: life\nwidth: 8\nheight: 8\npattern:\nOOO\n');
  const g0 = [...m.grid];
  m.step();
  assert.notDeepEqual([...m.grid], g0);
  m.step();
  assert.deepEqual([...m.grid], g0);
});

test('量子回路: ベル状態とグローバー', () => {
  const q = byId.get('quantum');
  const bell = q.create('qubits 2\nH 0\nCX 0 1', '1');
  bell.step();
  bell.step();
  const p = (m, i) => m.re[i] ** 2 + m.im[i] ** 2;
  assert.ok(Math.abs(p(bell, 0) - 0.5) < 1e-9 && Math.abs(p(bell, 3) - 0.5) < 1e-9);
  const g = run('quantum', q.examples[2].code, '1');
  assert.ok(p(g, 3) > 0.999, 'Grover で |11⟩ が確率 1');
  // 測定結果は 2 ビットで一致する
  for (let seed = 0; seed < 10; seed++) {
    const m = run('quantum', q.examples[0].code, String(seed));
    assert.equal(m.classical[0], m.classical[1]);
  }
});

test('自作アーキテクチャ', () => {
  const ex = byId.get('custom').examples;
  assert.match(run('custom', ex[0].code, '10').output, /55/);
  assert.match(run('custom', ex[1].code, '5').output, /b = 10/);
  assert.throws(() => byId.get('custom').create('return 1'), /init/);
});
