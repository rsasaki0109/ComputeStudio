// 共通ユーティリティ (DOM 非依存)

export class CompileError extends Error {
  constructor(message, line = null) {
    super(message);
    this.name = 'CompileError';
    this.line = line;
  }
}

export class RuntimeError extends Error {
  constructor(message, line = null) {
    super(message);
    this.name = 'RuntimeError';
    this.line = line;
  }
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

/**
 * ソースを行に分割し、コメント除去・trim した上で空行を除いて返す。
 * @returns {{text:string, no:number}[]}
 */
export function sourceLines(code, commentMarkers = ['#', '//']) {
  const out = [];
  code.split(/\r?\n/).forEach((raw, i) => {
    let text = raw;
    for (const m of commentMarkers) {
      const idx = text.indexOf(m);
      if (idx >= 0) text = text.slice(0, idx);
    }
    text = text.trim();
    if (text) out.push({ text, no: i + 1 });
  });
  return out;
}

/** 決定的な乱数 (mulberry32) */
export function rng(seed = 0x2f6b1d3) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function parseIntLiteral(tok) {
  const t = String(tok).trim();
  if (/^[-+]?0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  if (/^[-+]?0b[01]+$/i.test(t)) return (t.startsWith('-') ? -1 : 1) * parseInt(t.replace(/^[-+]?0b/i, ''), 2);
  if (/^[-+]?\d+$/.test(t)) return parseInt(t, 10);
  if (/^'.'$/.test(t)) return t.charCodeAt(1);
  return NaN;
}

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
