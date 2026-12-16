import { machines, byId } from './machines/index.js';
import { Editor } from './ui/editor.js';
import { encodeShare, decodeShare } from './core/share.js';
import { esc } from './core/util.js';

const $ = (s) => document.querySelector(s);
const SPEEDS = [1, 2, 5, 10, 30, 60, 200, 1000, 5000, 20000, 100000];
const FRAME_BUDGET_MS = 12;

const S = {
  def: null,
  inst: null,
  dirty: true,
  running: false,
  raf: 0,
  carry: 0,
  last: 0,
  needsTrust: false,
  messages: '',
  shownOutput: null,
};

const editor = new Editor($('#editor'), {
  onChange: (code) => {
    S.dirty = true;
    if (S.def) localStorage.setItem(`cs:${S.def.id}:code`, code);
  },
});

// ---------- サイドバー / ホーム ----------
function categories() {
  const cats = new Map();
  for (const m of machines) {
    if (!cats.has(m.category)) cats.set(m.category, []);
    cats.get(m.category).push(m);
  }
  return cats;
}

function renderSidebar() {
  let html = `<a class="nav-home" href="#/">ホーム</a>`;
  for (const [cat, ms] of categories()) {
    html += `<div class="nav-cat">${esc(cat)}</div>`;
    for (const m of ms) html += `<a class="nav-item" data-id="${m.id}" href="#/${m.id}">${esc(m.name)}</a>`;
  }
  $('#sidebar').innerHTML = html;
}

function renderHome() {
  let html = '';
  for (const [cat, ms] of categories()) {
    html += `<h3 class="cards-cat">${esc(cat)}</h3><div class="cards-row">`;
    for (const m of ms) {
      html += `<a class="card" href="#/${m.id}"><span class="card-en">${esc(m.nameEn)}</span><b>${esc(m.name)}</b><p>${esc(m.summary)}</p><span class="card-ex">サンプル ${m.examples.length} 個 →</span></a>`;
    }
    html += '</div>';
  }
  $('#cards').innerHTML = html;
}

// ---------- マシンの読み込み ----------
function openMachine(def, shared) {
  stop();
  S.def = def;
  S.inst = null;
  S.messages = '';
  S.needsTrust = false;
  document.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.id === def.id));
  document.title = `${def.name} — ComputeStudio`;
  $('#m-cat').textContent = `${def.category} · ${def.nameEn}`;
  $('#m-name').textContent = def.name;
  $('#m-summary').textContent = def.summary;
  $('#syntax').textContent = def.syntax;
  $('#example-select').innerHTML =
    `<option value="">— サンプルを選択 —</option>` + def.examples.map((ex, i) => `<option value="${i}">${esc(ex.name)}</option>`).join('');

  const inputRow = $('#input-row');
  inputRow.hidden = !def.input;
  if (def.input) {
    $('#input-label').textContent = def.input.label;
    $('#input-field').placeholder = def.input.placeholder ?? '';
  }

  let code;
  let input;
  if (shared) {
    code = shared.c;
    input = shared.i ?? '';
    S.needsTrust = !!def.unsafe;
  } else {
    code = localStorage.getItem(`cs:${def.id}:code`);
    input = localStorage.getItem(`cs:${def.id}:input`);
    if (code === null) {
      code = def.examples[0].code;
      input = def.examples[0].input ?? '';
      $('#example-select').value = '0';
    }
  }
  editor.value = code;
  $('#input-field').value = input ?? '';
  build();
}

function loadExample(i) {
  const ex = S.def.examples[i];
  if (!ex) return;
  editor.value = ex.code;
  $('#input-field').value = ex.input ?? '';
  localStorage.setItem(`cs:${S.def.id}:code`, ex.code);
  localStorage.setItem(`cs:${S.def.id}:input`, ex.input ?? '');
  S.needsTrust = false;
  build();
}

// ---------- 実行制御 ----------
function build() {
  stop();
  S.inst = null;
  S.messages = '';
  S.shownOutput = null;
  editor.setError(null);
  if (S.needsTrust) {
    const ok = confirm('このリンクには JavaScript で書かれた自作アーキテクチャが含まれています。\nコードの内容を確認しましたか? 実行してよければ OK を押してください。');
    if (!ok) {
      S.messages = '⚠ 共有されたコードの実行を保留しました。内容を確認してから「リセット」を押してください。\n';
      S.dirty = true;
      draw();
      return false;
    }
    S.needsTrust = false;
  }
  try {
    S.inst = S.def.create(editor.value, $('#input-field').value);
    S.dirty = false;
  } catch (e) {
    S.dirty = true;
    reportError(e, 'コンパイルエラー');
  }
  draw();
  return !!S.inst;
}

function reportError(e, kind) {
  const where = e.line ? ` (${e.line} 行目)` : '';
  S.messages += `✖ ${kind}${where}: ${e.message}\n`;
  if (e.line) editor.setError(e.line);
  if (!(e.name === 'CompileError' || e.name === 'RuntimeError')) console.error(e);
}

function ensureBuilt() {
  if (S.dirty || !S.inst) return build();
  return true;
}

function runSteps(n) {
  const inst = S.inst;
  const t0 = performance.now();
  try {
    for (let i = 0; i < n && !inst.halted; i++) {
      inst.step();
      if ((i & 255) === 255 && performance.now() - t0 > FRAME_BUDGET_MS) break;
    }
  } catch (e) {
    stop();
    reportError(e, '実行時エラー');
    inst.halted = true;
    inst.status = 'エラーで停止';
  }
}

function step() {
  if (S.running) stop();
  if (!ensureBuilt()) return;
  if (S.inst.halted) {
    toast('停止しています。「リセット」で最初から実行できます');
    return;
  }
  runSteps(1);
  draw({ reveal: true });
}

function run() {
  if (!ensureBuilt()) return;
  if (S.inst.halted) build();
  if (!S.inst || S.inst.halted) return draw();
  S.running = true;
  S.carry = 0;
  S.last = performance.now();
  $('#btn-run').textContent = '⏸ 停止';
  $('#btn-run').classList.add('running');
  S.raf = requestAnimationFrame(loop);
}

function stop() {
  S.running = false;
  cancelAnimationFrame(S.raf);
  $('#btn-run').textContent = '▶ 実行';
  $('#btn-run').classList.remove('running');
}

function loop(ts) {
  if (!S.running) return;
  const dt = Math.min(100, ts - S.last);
  S.last = ts;
  const rate = SPEEDS[+$('#speed').value];
  const budget = S.carry + (rate * dt) / 1000;
  const n = Math.floor(budget);
  S.carry = budget - n;
  if (n > 0) {
    runSteps(n);
    draw();
  }
  if (S.inst?.halted) {
    stop();
    draw({ reveal: true });
    return;
  }
  S.raf = requestAnimationFrame(loop);
}

const ctx = { refresh: () => draw() };

function draw({ reveal = false } = {}) {
  const inst = S.inst;
  const view = $('#view');
  if (inst) {
    try {
      inst.render(view, ctx);
    } catch (e) {
      view.innerHTML = `<pre class="err">描画エラー: ${esc(e.message)}</pre>`;
      console.error(e);
    }
    $('#st-status').textContent = inst.status ?? '';
    $('#st-status').className = `status${inst.halted ? ' halted' : S.running ? ' running' : ''}`;
    $('#st-steps').textContent = inst.stepCount.toLocaleString();
    editor.setActiveLine(inst.halted ? null : inst.line, { reveal: reveal || (!S.running && !!inst.line) });
  } else {
    view.innerHTML = '<div class="placeholder">コードを修正して「リセット」を押してください</div>';
    $('#st-status').textContent = 'エラー';
    $('#st-status').className = 'status error';
    $('#st-steps').textContent = '0';
    editor.setActiveLine(null);
  }
  const out = S.messages + (inst?.output ?? '');
  if (out !== S.shownOutput) {
    const con = $('#console');
    const stick = con.scrollTop + con.clientHeight >= con.scrollHeight - 4;
    con.textContent = out.length > 30000 ? '…' + out.slice(-30000) : out;
    con.classList.toggle('has-error', S.messages.includes('✖'));
    if (stick) con.scrollTop = con.scrollHeight;
    S.shownOutput = out;
  }
}

// ---------- 共有 ----------
async function share() {
  try {
    const enc = await encodeShare({ c: editor.value, i: $('#input-field').value });
    const url = `${location.origin}${location.pathname}#/${S.def.id}/${enc}`;
    history.replaceState(null, '', url);
    try {
      await navigator.clipboard.writeText(url);
      toast('共有リンクをコピーしました');
    } catch {
      prompt('このリンクをコピーしてください', url);
    }
  } catch (e) {
    toast(`共有に失敗しました: ${e.message}`);
  }
}

let toastTimer = 0;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

// ---------- ルーティング ----------
async function route() {
  document.body.classList.remove('menu-open');
  const [, id, payload] = location.hash.replace(/^#\/?/, '#').split(/[#/]/);
  const def = id && byId.get(id);
  if (!def) {
    stop();
    S.def = null;
    $('#home').hidden = false;
    $('#bench').hidden = true;
    document.title = 'ComputeStudio — あらゆる計算アーキテクチャをブラウザで';
    document.querySelectorAll('.nav-item').forEach((a) => a.classList.remove('active'));
    return;
  }
  $('#home').hidden = true;
  $('#bench').hidden = false;
  let shared = null;
  if (payload) {
    try {
      shared = await decodeShare(payload);
    } catch {
      toast('共有リンクを読み込めませんでした');
    }
  }
  if (S.def === def && !shared) return;
  openMachine(def, shared);
}

// ---------- イベント ----------
$('#btn-build').addEventListener('click', build);
$('#btn-step').addEventListener('click', step);
$('#btn-run').addEventListener('click', () => (S.running ? stop() : run()));
$('#btn-share').addEventListener('click', share);
$('#btn-clear').addEventListener('click', () => {
  S.messages = '';
  if (S.inst) S.inst.output = '';
  draw();
});
$('#example-select').addEventListener('change', (e) => {
  if (e.target.value !== '') loadExample(+e.target.value);
});
$('#input-field').addEventListener('input', (e) => {
  S.dirty = true;
  if (S.def) localStorage.setItem(`cs:${S.def.id}:input`, e.target.value);
});
$('#input-field').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') build();
});
const updateSpeedLabel = () => {
  const v = SPEEDS[+$('#speed').value];
  $('#speed-label').textContent = v >= 1000 ? `${v / 1000}k/秒` : `${v}/秒`;
};
$('#speed').addEventListener('input', updateSpeedLabel);
$('#menu-btn').addEventListener('click', () => document.body.classList.toggle('menu-open'));
document.addEventListener('keydown', (e) => {
  if (!S.def || $('#bench').hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    S.running ? stop() : run();
  } else if ((e.ctrlKey || e.metaKey) && e.key === '.') {
    e.preventDefault();
    step();
  } else if (e.key === 'Escape' && S.running) stop();
});
window.addEventListener('hashchange', route);

renderSidebar();
renderHome();
updateSpeedLabel();
route();
