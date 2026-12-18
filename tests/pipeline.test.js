import { test } from 'node:test';
import assert from 'node:assert/strict';
import pipeline, { referenceRun } from '../src/machines/pipeline.js';

const run = (code) => {
  const m = pipeline.create(code);
  let n = 0;
  while (!m.halted && n++ < 1e5) m.step();
  assert.ok(m.halted, '停止しない');
  return m;
};
const withFwd = (code, on) => code.replace(/forwarding:\s*\w+/, `forwarding: ${on ? 'on' : 'off'}`);

test('全サンプル: パイプライン実行結果が逐次実行と一致 (フォワーディング on/off)', () => {
  for (const ex of pipeline.examples) {
    for (const on of [true, false]) {
      const code = withFwd(ex.code, on);
      const m = run(code);
      const ref = referenceRun(code);
      assert.equal(m.output.split('---')[0], ref.output, `${ex.name} fwd=${on}`);
      assert.deepEqual([...m.reg], [...ref.reg], `${ex.name} fwd=${on}`);
      assert.deepEqual([...m.mem], [...ref.mem], `${ex.name} fwd=${on}`);
      assert.equal(m.retired, ref.instructions, `${ex.name} 完了命令数`);
    }
  }
});

test('配列の合計 = 31, ロード使用ハザードで 8 回ストール', () => {
  const m = run(pipeline.examples[0].code);
  assert.match(m.output, /^31\n/);
  assert.equal(m.stalls, 8);
  assert.equal(m.flushes, 14); // 成立した分岐 7 回 × 2
});

test('フォワーディングありの方が CPI が小さい', () => {
  for (const ex of pipeline.examples) {
    const on = run(withFwd(ex.code, true));
    const off = run(withFwd(ex.code, false));
    assert.ok(on.cpi < off.cpi, `${ex.name}: ${on.cpi} < ${off.cpi}`);
    assert.equal(off.forwards, 0);
  }
});

test('ハザードのない直線コードは 命令数 + 4 サイクル', () => {
  const m = run('forwarding: on\nADDI R1, R0, 1\nADDI R2, R0, 2\nADDI R3, R0, 3\nNOP\nHLT');
  assert.equal(m.cycle, 5 + 4);
  assert.equal(m.stalls, 0);
});

test('依存のある ADD は EX/MEM から転送され、ストールしない', () => {
  const m = run('forwarding: on\nADDI R1, R0, 7\nADD R2, R1, R1\nOUT R2\nHLT');
  assert.equal(m.output.split('---')[0], '14\n');
  assert.equal(m.stalls, 0);
  assert.ok(m.forwards >= 2);
});

test('フォワーディング off: 直前の結果を使うと 2 サイクルストール', () => {
  const m = run('forwarding: off\nADDI R1, R0, 7\nADD R2, R1, R1\nHLT');
  assert.equal(m.stalls, 2);
  assert.equal(m.reg[2], 14);
});

test('R0 は常に 0', () => {
  const m = run('ADDI R0, R0, 5\nADD R1, R0, R0\nHLT');
  assert.equal(m.reg[0], 0);
  assert.equal(m.reg[1], 0);
});

test('HLT の後ろの命令は実行されない / 分岐で飛び越えた命令も実行されない', () => {
  const m = run('ADDI R1, R0, 1\nHLT\nSW R1, 0(R0)\nADDI R2, R0, 9');
  assert.equal(m.mem[0], 0);
  assert.equal(m.reg[2], 0);
  const b = run('ADDI R1, R0, 1\nBEQ R0, R0, skip\nADDI R2, R0, 9\nSW R1, 5(R0)\nskip: HLT');
  assert.equal(b.reg[2], 0);
  assert.equal(b.mem[5], 0);
  assert.equal(b.flushes, 2);
});

test('コンパイルエラーは行番号を持つ', () => {
  assert.throws(() => pipeline.create('ADD R1, R2\n'), (e) => e.name === 'CompileError' && e.line === 1);
  assert.throws(() => pipeline.create('NOP\nJ nowhere'), (e) => e.line === 2);
  assert.throws(() => pipeline.create('forwarding: maybe'), /on \/ off/);
});
