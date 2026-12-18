// 行番号・実行行ハイライト付きの軽量エディタ (textarea ベース)

export class Editor {
  constructor(root, { onChange } = {}) {
    this.root = root;
    root.classList.add('editor');
    root.innerHTML = `
      <div class="ed-gutter" aria-hidden="true"></div>
      <div class="ed-main">
        <div class="ed-hl" aria-hidden="true"></div>
        <div class="ed-err" aria-hidden="true"></div>
        <textarea spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" aria-label="ソースコード"></textarea>
      </div>`;
    this.ta = root.querySelector('textarea');
    this.gutter = root.querySelector('.ed-gutter');
    this.hl = root.querySelector('.ed-hl');
    this.err = root.querySelector('.ed-err');
    this.activeLine = null;
    this.errorLine = null;
    this.lineCount = 0;
    this.ta.addEventListener('input', () => {
      this.updateGutter();
      this.setError(null);
      onChange?.(this.value);
    });
    this.ta.addEventListener('scroll', () => this.sync());
    this.ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        document.execCommand?.('insertText', false, '  ') || this.insert('  ');
      }
    });
    new ResizeObserver(() => this.sync()).observe(this.ta);
  }
  insert(text) {
    const { selectionStart: a, selectionEnd: b, value } = this.ta;
    this.ta.value = value.slice(0, a) + text + value.slice(b);
    this.ta.selectionStart = this.ta.selectionEnd = a + text.length;
    this.ta.dispatchEvent(new Event('input'));
  }
  get value() {
    return this.ta.value;
  }
  set value(v) {
    this.ta.value = v;
    this.ta.scrollTop = 0;
    this.updateGutter();
    this.setError(null);
    this.setActiveLine(null);
  }
  get lineHeight() {
    return parseFloat(getComputedStyle(this.ta).lineHeight) || 20;
  }
  get padTop() {
    return parseFloat(getComputedStyle(this.ta).paddingTop) || 0;
  }
  updateGutter() {
    const n = this.ta.value.split('\n').length;
    if (n === this.lineCount) return this.sync();
    this.lineCount = n;
    let s = '';
    for (let i = 1; i <= n; i++) s += `<div data-l="${i}">${i}</div>`;
    this.gutter.innerHTML = s;
    this.sync();
  }
  sync() {
    const top = this.ta.scrollTop;
    this.gutter.style.transform = `translateY(${-top}px)`;
    const place = (el, line) => {
      if (!line) {
        el.style.display = 'none';
        return;
      }
      el.style.display = 'block';
      el.style.top = `${this.padTop + (line - 1) * this.lineHeight - top}px`;
      el.style.height = `${this.lineHeight}px`;
    };
    place(this.hl, this.activeLine);
    place(this.err, this.errorLine);
    this.gutter.querySelectorAll('.err, .active').forEach((d) => d.classList.remove('err', 'active'));
    if (this.errorLine) this.gutter.querySelector(`[data-l="${this.errorLine}"]`)?.classList.add('err');
    if (this.activeLine) this.gutter.querySelector(`[data-l="${this.activeLine}"]`)?.classList.add('active');
  }
  setActiveLine(line, { reveal = false } = {}) {
    if (line === this.activeLine) return;
    this.activeLine = line;
    if (reveal && line) this.reveal(line);
    this.sync();
  }
  setError(line) {
    this.errorLine = line;
    if (line) this.reveal(line);
    this.sync();
  }
  reveal(line) {
    const lh = this.lineHeight;
    const y = this.padTop + (line - 1) * lh;
    const { scrollTop, clientHeight } = this.ta;
    if (y < scrollTop || y + lh > scrollTop + clientHeight) this.ta.scrollTop = Math.max(0, y - clientHeight / 3);
  }
}
