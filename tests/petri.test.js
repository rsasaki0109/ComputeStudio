import { test } from 'node:test';
import assert from 'node:assert/strict';
import petri, { compilePetri } from '../src/machines/petri.js';

const run = (code, seed = '1', limit = 10000) => {
  const m = petri.create(code, seed);
  let n = 0;
  while (!m.halted && n++ < limit) m.step();
  return m;
};
const tok = (m, name) => m.m[m.p.places.findIndex((p) => p.name === name)];

test('すべてのサンプルがコンパイル・実行できる', () => {
  for (const ex of petri.examples) {
    const m = petri.create(ex.code, ex.input ?? '');
    for (let i = 0; i < 500 && !m.halted; i++) m.step();
    assert.equal(typeof m.status, 'string');
  }
});

test('P 不変量: 相互排除とトークン総数の保存', () => {
  const m = petri.create(petri.examples[2].code, '5'); // 相互排除 (maxparallel)
  for (let i = 0; i < 300; i++) {
    m.step();
    assert.equal(tok(m, 'Mutex') + tok(m, 'CritA') + tok(m, 'CritB'), 1, '同時に 1 つしか入れない');
    assert.equal(tok(m, 'IdleA') + tok(m, 'CritA'), 1);
    assert.equal(tok(m, 'IdleB') + tok(m, 'CritB'), 1);
  }
  // 入出力の重みが等しいネットではトークン総数が保存される
  const ring = petri.create('policy: random\nplace A = 3\ntrans T1: A -> B\ntrans T2: B -> C\ntrans T3: C -> A', '2');
  for (let i = 0; i < 200; i++) {
    ring.step();
    assert.equal(ring.m.reduce((a, b) => a + b, 0), 3);
  }
});

test('足し算ネットは C=7 でデッドロックする', () => {
  const m = run(petri.examples[3].code);
  assert.ok(m.halted);
  assert.match(m.status, /デッドロック/);
  assert.equal(tok(m, 'C'), 7);
  assert.equal(m.stepCount, 7);
});

test('抑止アーク: B が空になるまで MoveA は発火しない', () => {
  const m = petri.create(petri.examples[4].code, '1');
  const moveA = m.p.trans.findIndex((t) => t.name === 'MoveA');
  while (tok(m, 'B') > 0) {
    assert.ok(!m.enabledList().includes(moveA));
    m.step();
  }
  assert.ok(m.enabledList().includes(moveA));
  while (!m.halted) m.step();
  assert.equal(tok(m, 'Out'), 2);
});

test('重み付きアークと容量', () => {
  const m = run('policy: first\nplace P = 5\nplace Q cap 4\ntrans T: 2*P -> 3*Q');
  // 1 回目で Q=3、2 回目は Q=6 > 4 になるので発火できない
  assert.equal(tok(m, 'Q'), 3);
  assert.equal(tok(m, 'P'), 3);
  assert.ok(m.halted);
});

test('maxparallel は競合しないトランジションを同時発火する', () => {
  const code = 'policy: maxparallel\nplace A = 1\nplace B = 1\nplace S = 1\ntrans TA: A -> A2\ntrans TB: B -> B2\ntrans X1: S -> S1\ntrans X2: S -> S2';
  const m = petri.create(code, '7');
  m.step();
  assert.equal(m.lastFired.length, 3, 'TA, TB と X1/X2 のどちらか');
  assert.equal(tok(m, 'S1') + tok(m, 'S2'), 1);
  assert.ok(m.halted);
});

test('同じシードなら同じ発火列 (決定的)', () => {
  const seq = (seed) => {
    const m = petri.create(petri.examples[0].code, seed);
    const out = [];
    for (let i = 0; i < 50; i++) {
      m.step();
      out.push(m.lastFired.join());
    }
    return out.join('|');
  };
  assert.equal(seq('11'), seq('11'));
  assert.notEqual(seq('11'), seq('12'));
});

test('手動発火は発火可能なときだけ成功する', () => {
  const m = petri.create('place P = 1\ntrans T: P -> Q\ntrans U: Q -> P', '1');
  assert.equal(m.fireManual(1), false);
  assert.equal(m.fireManual(0), true);
  assert.equal(tok(m, 'Q'), 1);
});

test('コンパイルエラーは行番号を持つ', () => {
  assert.throws(() => compilePetri('place P = 1\ntrans T: P -> -> Q'), (e) => e.name === 'CompileError' && e.line === 2);
  assert.throws(() => compilePetri('place P = 1\ntrans T: P -> !Q'), /抑止アーク/);
  assert.throws(() => compilePetri('place P = 1'), /トランジションがありません/);
});
