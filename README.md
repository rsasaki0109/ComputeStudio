# ComputeStudio

**あらゆる計算アーキテクチャを、ソフトウェア上で組み立てて動かすプレイグラウンド。**
ビルド不要の静的サイトなので、GitHub Pages でそのまま遊べます。

理論モデルからプロセッサ、論理回路、セルオートマトン、量子コンピュータまで、
どれも同じ操作 (コードを書く → リセット → ステップ実行 / 連続実行) で動かせます。

## 収録アーキテクチャ

| カテゴリ | アーキテクチャ | 内容 |
|---|---|---|
| 理論モデル | チューリングマシン | テープ・ヘッド・遷移表を可視化。受理/拒否状態つき |
| | 有限オートマトン | DFA / NFA / ε遷移。状態遷移図を SVG で描画 |
| | ラムダ計算 | 正規順序で簡約。チャーチ数・真偽値を自動判別 |
| プロセッサ | 16bit レジスタ型 CPU | アセンブラつき。レジスタ・フラグ・スタック・メモリを表示 |
| | スタックマシン (Forth) | 定義・再帰・ループ・変数。データ/リターンスタックを表示 |
| | SUBLEQ | 命令が 1 種類だけのチューリング完全な計算機 |
| | 5段パイプライン CPU | IF/ID/EX/MEM/WB。フォワーディング・ロード使用ストール・分岐フラッシュ・CPI |
| メモリ | キャッシュとメモリ階層 | 容量・ブロック・連想度・LRU/FIFO・ライトバック・L2。ミスの 3C 分類 |
| ハードウェア | 論理回路 (HDL) | モジュール・バス・RAM/ROM。**全加算器から 8bit CPU までゲートで組み立て** |
| 並列・自然計算 | セルオートマトン | Game of Life / Wolfram の 1 次元ルール / Wireworld |
| | ペトリネット | トークン・重み付きアーク・抑止アーク。デッドロック検出、クリックで発火 |
| | ニューラルネットワーク | 多層パーセプトロンを誤差逆伝播で学習。決定境界と損失曲線 |
| | 量子コンピュータ | 最大 10 量子ビットの状態ベクトルシミュレータ |
| 難解言語 | Brainfuck | テープと実行位置を表示 |
| カスタム | 自作アーキテクチャ | `init` / `step` / `view` を JavaScript で書けば何でも動く |

ほかにも次の機能があります。

- 各アーキテクチャにサンプルプログラム
- 実行中の行をエディタ上でハイライトし、エラーは行番号つきで表示
- 速度は 1 ステップ/秒から 10 万ステップ/秒まで調整可能
- 🔗 共有ボタンで、プログラムを埋め込んだ URL を作成 (deflate 圧縮)
- 編集中のコードは localStorage に自動保存
- ショートカット: `Ctrl+Enter` で実行/停止、`Ctrl+.` でステップ、`Esc` で停止

## ローカルで動かす

ES Modules を使うため、`file://` ではなく HTTP サーバ経由で開いてください。

```sh
python3 -m http.server 8080   # http://localhost:8080 を開く
npm test                      # 各アーキテクチャのエンジンをテスト (Node 18+)
```

## GitHub Pages で公開する

1. このリポジトリの **Settings → Pages → Build and deployment → Source** で **GitHub Actions** を選ぶ
2. `main` ブランチに push すると `.github/workflows/pages.yml` がテストを実行し、
   `https://<ユーザー名>.github.io/<リポジトリ名>/` にデプロイされます

## 新しいアーキテクチャを追加する

`src/machines/` にモジュールを 1 つ作り、`src/machines/index.js` に登録すれば、サイドバーとホームに自動で表示されます。

```js
export default {
  id: 'mymachine',
  name: '私の計算機', nameEn: 'My Machine', category: 'カスタム',
  summary: '一行説明', syntax: '文法ヘルプ',
  input: { label: '入力' },           // 入力欄が不要なら null
  examples: [{ name: '例', code: '...', input: '' }],
  create(code, input) {                // CompileError(msg, line) を投げられる
    return {
      halted: false, status: '', stepCount: 0, output: '', line: null,
      step() { /* 1 ステップ進める */ },
      render(el, ctx) { /* el に状態を描画。ctx.refresh() で再描画 */ },
    };
  },
};
```

エンジン部分 (`create` / `step`) は DOM に依存しないため、Node のテストからそのまま呼べます。

## 構成

```
index.html, styles.css
src/app.js            UI・実行ループ・ルーティング
src/ui/editor.js      行番号/実行行ハイライト付きエディタ
src/core/             共通ユーティリティ・URL 共有
src/machines/*.js     各アーキテクチャ (パーサ + エンジン + 可視化)
src/machines/*.css    アーキテクチャ固有のスタイル
tests/                node:test によるエンジンのテスト
```
