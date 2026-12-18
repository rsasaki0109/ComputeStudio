import { test } from 'node:test';
import assert from 'node:assert/strict';
import logic from '../src/machines/logic.js';

const ex = (name) => logic.examples.find((e) => e.name.includes(name)).code;
const run = (code, limit = 1000) => {
  const m = logic.create(code);
  for (let i = 0; i < limit && !m.halted; i++) m.step();
  return m;
};

test('HDL: ゲートで作った 8bit CPU がフィボナッチ数を出力して停止する', () => {
  const m = run(ex('8bit CPU'));
  assert.ok(m.halted);
  assert.equal(m.output, '0\n1\n1\n2\n3\n5\n8\n13\n21\n34\n55\n89\n144\n');
});

test('HDL: モジュール化した 4bit 加算器が全入力で正しい', () => {
  const m = logic.create(ex('4bit 加算器'));
  for (let a = 0; a < 16; a++) {
    for (let b = 0; b < 16; b++) {
      m.set('A', a);
      m.set('B', b);
      assert.equal(m.get('SUM'), a + b, `${a}+${b}`);
    }
  }
});

test('HDL: バス演算・スライス・連結・複製・定数', () => {
  const m = logic.create(`input X[8](0xA5)
output HI[4] = X[7:4]
output LO[4] = X[3:0]
output SW[8] = {X[3:0], X[7:4]}
output REP[8] = {8{X[0]}}
output INV[8] = ~X
output SUM[8] = X + 8'hFF
output SUB[8] = X - 0xA6
output B3 = X[3]
output CMP = X > 100 & X != 0
`);
  assert.equal(m.get('HI'), 0xa);
  assert.equal(m.get('LO'), 0x5);
  assert.equal(m.get('SW'), 0x5a);
  assert.equal(m.get('REP'), 0xff);
  assert.equal(m.get('INV'), 0x5a);
  assert.equal(m.get('SUM'), 0xa4);
  assert.equal(m.get('SUB'), 0xff);
  assert.equal(m.get('B3'), 0);
  assert.equal(m.get('CMP'), 1);
});

test('HDL: 出力 1 個のモジュールは式中で直接呼べる', () => {
  const m = logic.create(`module inv(a) -> y
  y = !a
end
input A
output Y = inv(inv(inv(A)))
`);
  assert.equal(m.get('Y'), 1);
  m.set('A', 1);
  assert.equal(m.get('Y'), 0);
});

test('HDL: RAM の書き込みと読み出し', () => {
  const m = run(ex('スタック'), 3);
  assert.equal(m.get('SP'), 3);
  assert.equal(m.get('TOP'), 7);
  m.set('PUSH', 0);
  m.set('POP', 1);
  m.step();
  assert.equal(m.get('SP'), 2);
});

test('HDL: コンパイルエラー', () => {
  const bad = (code, re) => assert.throws(() => logic.create(code), re);
  bad('output Y = foo(1)', /未定義のモジュール/);
  bad('module m(a) -> (x, y)\n  x = a\nend\ninput A\noutput Y = m(A).x', /出力 y に代入されていません/);
  bad('module r(a) -> y\n  y = r(a)\nend\ninput A\noutput Y = r(A)', /深すぎ/);
  bad('wire a = b\nwire b = a', /ループ/);
  bad('input X[4]\noutput Y = X[5]', /範囲外/);
  bad('rom P[4][8] = 1\nwrite P[0] = 1', /rom/);
  bad('module m(a) -> y\n  y = a\n', /end/);
});
