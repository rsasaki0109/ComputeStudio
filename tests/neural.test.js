import { test } from 'node:test';
import assert from 'node:assert/strict';
import neural, { compileNeural, Network } from '../src/machines/neural.js';

const train = (code) => {
  const m = neural.create(code);
  while (!m.halted) m.step();
  return m;
};

test('すべてのサンプルが目標損失まで収束する', () => {
  for (const ex of neural.examples) {
    const m = train(ex.code);
    assert.ok(m.lossValue < m.cfg.target, `${ex.name}: loss=${m.lossValue}`);
    assert.equal(m.accuracy(), 1, ex.name);
  }
});

test('XOR を学習できる', () => {
  const m = train(neural.examples[0].code);
  const p = (a, b) => m.net.predict([a, b])[0];
  assert.ok(p(0, 0) < 0.5 && p(1, 1) < 0.5 && p(0, 1) > 0.5 && p(1, 0) > 0.5);
});

test('隠れ層なしでは XOR を学習できない (線形分離不可能)', () => {
  const code = 'layers: 2 1\nlr: 2\nepochs: 3000\ndata:\n0 0 -> 0\n0 1 -> 1\n1 0 -> 1\n1 1 -> 0';
  const m = train(code);
  assert.ok(m.lossValue > 0.1);
  assert.ok(m.accuracy() < 1);
});

test('同じシードなら同じ結果 (決定的)', () => {
  const a = train(neural.examples[0].code);
  const b = train(neural.examples[0].code);
  assert.equal(a.stepCount, b.stepCount);
  assert.deepEqual(a.net.W, b.net.W);
  const c = train(neural.examples[0].code.replace('seed: 1', 'seed: 2'));
  assert.notDeepEqual(a.net.W, c.net.W);
});

test('ミニバッチ学習', () => {
  const code = neural.examples[0].code.replace('epochs: 5000', 'epochs: 5000\nbatch: 2');
  const m = train(code);
  assert.ok(m.lossValue < m.cfg.target);
});

test('勾配は数値微分と一致する', () => {
  const net = new Network([2, 3, 1], 'tanh', 5);
  const data = [{ x: [0.3, -0.7], y: [1] }];
  const eps = 1e-6;
  const w0 = net.W[0][1][0];
  net.W[0][1][0] = w0 + eps;
  const lp = net.loss(data);
  net.W[0][1][0] = w0 - eps;
  const lm = net.loss(data);
  net.W[0][1][0] = w0;
  const numeric = (lp - lm) / (2 * eps);
  const lr = 1e-3;
  net.train(data, lr);
  const analytic = (w0 - net.W[0][1][0]) / lr;
  assert.ok(Math.abs(numeric - analytic) < 1e-6, `${numeric} vs ${analytic}`);
});

test('構文エラー', () => {
  assert.throws(() => compileNeural('layers: 2 1\ndata:\n0 0 1 -> 0'), (e) => e.name === 'CompileError' && e.line === 3);
  assert.throws(() => compileNeural('data:\n0 0 -> 0'), /layers/);
  assert.throws(() => compileNeural('layers: 2 1\nactivation: foo'), /activation/);
});
