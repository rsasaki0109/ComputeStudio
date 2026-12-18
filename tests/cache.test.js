import { test } from 'node:test';
import assert from 'node:assert/strict';
import cache, { compileCache } from '../src/machines/cache.js';

const run = (code) => {
  const m = cache.create(code);
  while (!m.halted) m.step();
  return m;
};

test('全サンプルが最後まで実行できる', () => {
  for (const ex of cache.examples) {
    const m = run(ex.code);
    assert.ok(m.l1.stats.access > 0, ex.name);
    assert.equal(m.l1.stats.hit + m.l1.stats.miss, m.l1.stats.access);
  }
});

test('逐次スキャン: 16B ブロックに 4B ずつ → ミス 16 / 64', () => {
  const m = run('size: 256\nblock: 16\nways: 1\nloop i 0 256 4\n R i\nend');
  assert.equal(m.l1.stats.access, 64);
  assert.equal(m.l1.stats.miss, 16);
  assert.equal(m.miss3c['初期参照'], 16);
});

test('ダイレクトマップの競合ミスは 2 ウェイで消える', () => {
  const trace = 'repeat 10\n R 0\n R 64\nend';
  const dm = run(`size: 64\nblock: 16\nways: 1\n${trace}`);
  assert.equal(dm.l1.stats.miss, 20);
  assert.equal(dm.miss3c['競合'], 18);
  const sa = run(`size: 64\nblock: 16\nways: 2\n${trace}`);
  assert.equal(sa.l1.stats.miss, 2);
});

test('LRU と FIFO の違い (完全連想 2 ライン: A B A C A)', () => {
  const trace = 'R 0\nR 16\nR 0\nR 32\nR 0';
  const lru = run(`size: 32\nblock: 16\nways: full\npolicy: LRU\n${trace}`);
  const fifo = run(`size: 32\nblock: 16\nways: full\npolicy: FIFO\n${trace}`);
  assert.equal(lru.l1.stats.miss, 3);
  assert.equal(fifo.l1.stats.miss, 4);
});

test('ライトバックとライトスルー', () => {
  // 同じブロックに 4 回書いた後、競合で追い出す
  const trace = 'W 0\nW 4\nW 8\nW 12\nR 64';
  const wb = run(`size: 64\nblock: 16\nways: 1\nwrite: back\n${trace}`);
  assert.equal(wb.l1.mem.write, 1);
  assert.equal(wb.l1.stats.writeback, 1);
  const wt = run(`size: 64\nblock: 16\nways: 1\nwrite: through\n${trace}`);
  assert.equal(wt.l1.mem.write, 4);
  assert.equal(wt.l1.stats.miss, 5); // no-write-allocate なので書き込みは全てミス
});

test('L2: L1 のミスだけが L2 に届く', () => {
  const m = run('size: 32\nblock: 16\nways: 1\nl2: size=256 block=16 ways=4\nrepeat 4\n R 0\n R 32\nend');
  assert.equal(m.l1.stats.miss, 8);
  assert.equal(m.l2.stats.access, 8);
  assert.equal(m.l2.stats.miss, 2);
  assert.equal(m.l2.mem.read, 2);
});

test('report は区間の統計を出力し、ループ式が評価される', () => {
  const m = run('size: 64\nblock: 16\nloop i 0 2\n loop j 0 4\n  R (i*4 + j) * 4\n end\nend\nreport "区間"');
  assert.match(m.output, /区間: 8 アクセス, ヒット 6, ミス 2/);
});

test('設定エラー', () => {
  assert.throws(() => compileCache('size: 100\nR 0'), /2 のべき乗/);
  assert.throws(() => compileCache('loop i 0 4\nR i'), /end/);
  assert.throws(() => compileCache('size: 64\nblock: 16\nways: 8\nR 0'), /ways/);
  assert.throws(() => compileCache('R x + 1'), /未定義の変数/);
});
