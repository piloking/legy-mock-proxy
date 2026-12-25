# legy-mock-proxy config.js / ライブラリAPI 設計

状態: 実装済み v0.6.0（2026-12-23）。
実装時の確定・逸脱: ctx.mockは委譲関数、本体はctx.instance（下記ctx定義の
重複を解消）。compact（/CA5・/ECA5）は非thrift形式のためハンドラ対象外。
型付きthrift変換（名前キーstructのargs/戻り値、`MockCtx<Args, Results>` 型）は
v0.7.0で実装。設計は [TYPED-THRIFT-DESIGN.md](TYPED-THRIFT-DESIGN.md)
（ただし有効化は同書のopt-in案ではなく `typed` 既定trueで、
`typed: false` のときfield id形式）。本書のctx・戻り値に関する
field id形式の記述は、`typed: false` 時およびスキーマに無い
メソッド時の形として読む。

## 目的

1. CLIに `config.js` のパスを指定できるようにする
   （現行 `--config rules.json` はproxyルールJSON専用で、mock側の設定・
   ハンドラ登録ができない）。
2. Nodeライブラリとして import し、`mock.on("service.method", handler)`
   でRPCをハンドル（上書き・ラップ）できるようにする。
3. `config.js` 側で型が付く（補完・型チェック）ようにする。

現状の前提:

- `createLegyMock(options)` / `LegyMock` クラスは既に export 済み
  （package exports `"."` → `src/server.mjs`）。ただし型定義（.d.ts）は無く、
  RPCハンドラを外から差し込む口も無い。dispatchは `#rpc(path, name, args, …)`
  の巨大switch（method名のみで分岐、pathはほぼ未使用）。
- proxy側には既に `--hook hook.mjs`（`onRequest`/`onResponse`）と
  `--config rules.json`（ルールJSON）がある。これらは壊さない。
- runtime依存ゼロ、JSDoc + linejs-types（dependenciesにあるが
  `import type` のみ）で型チェックする現行方式を維持する。

## ライブラリAPI

```js
import { createLegyMock } from "legy-mock-proxy";

const mock = createLegyMock({ log: true });

mock.on("talk.getProfile", async (ctx) => {
  const result = await ctx.legy();      // 実legyへ渡してresponseを受ける
  // result.fields を加工して返す
  return result;
});

mock.on("talk.getSettings", async (ctx) => {
  const result = await ctx.mock();      // 組み込みmock実装へ渡す
  return result;
});

mock.on("square.sendMessage", async (ctx) => {
  return ctx.exception(404, "mock: blocked by handler");
});

await mock.listen(8917, "127.0.0.1");
```

### service 名

`service.method` の service はRPCのpathから決める（method名だけでは
`sendMessage` がTalk/Squareで衝突するため）。

| service | path |
| --- | --- |
| `talk` | `/S4` |
| `square` | `/SQ1` |
| `sync` | `/SYNC4` |
| `poll` | `/P4` |
| `channel` | `/CH4` |
| `shop` | `/TSHOP4` |
| `bot` | `/BP1` |
| `liff` | `/LIFF1` |
| `auth` | `/acct/lgn/sq/v1` 等のログイン系 |
| `compact` | `/CA5` `/ECA5`（平文compact送信） |

表に無いpathは service 名をpath先頭セグメントから機械的に作る
（例 `/EXT/auth/tokenrefresh/v1` → `ext.refresh` のような形にはせず、
登録キーと一致しなければ組み込みへ落ちるだけ。正確な対応表は実装時に
`#rpc` の全caseとpath対応を洗い出して確定する）。

マッチ規則:

- `"talk.getProfile"` 完全一致
- `"talk.*"` service内全method
- `"*"` 全RPC
- 同一キーに複数登録可。登録順にチェーンし、`ctx.next()` で次へ進む。
  最後の `next()` は「標準処理」（下記 `default` 設定。既定はmock）。
- `mock.on(...)` は解除関数を返す。`mock.off(key, handler)` も用意。
- `reset()`（admin API含む）でハンドラは消えない（状態ではなく登録）。

### ctx

```js
ctx = {
  service,        // "talk"
  method,         // "getProfile"
  path,           // "/S4"（/enc 経由なら復号後の内側path）
  enc,            // "/enc" 経由かどうか
  args,           // decode済み引数struct（field id キーのオブジェクト）
  arg1,           // args[1] ?? {}（大半のRPCの第1引数）
  authToken,      // x-line-access（値はハンドラ内でのみ。ログには出さない）
  state,          // mock内部状態（seed・messages等。直接触れる）
  instance,       // LegyMock 本体（inject系メソッド等）
  signal,         // AbortSignal（クライアント切断）
  headers,        // 元リクエストのヘッダ（legy転送に使う。値はログに出さない）
  next,           // () => Promise<RpcResult> 次ハンドラ/標準処理
  mock,           // () => Promise<RpcResult> 組み込みmock実装へ渡す
  legy,           // () => Promise<RpcResult> 実legyへ転送してresponseを受ける
  result,         // (fields) => ({ fields })
  exception,      // (code, reason) => ({ exception: [code, reason] })
}
```

### mock / legy への委譲とresponse加工

- `ctx.mock()` は組み込みmock実装（現行 `#rpc` switch）を実行し、
  その `RpcResult` を返す。`ctx.legy()` は元リクエスト（path・ヘッダ・
  thrift body）を実legyへ転送し、responseをdecodeした `RpcResult`
  （`{ fields }` / `{ exception }` / `{ appException }`）を返す。
  どちらも戻り値の `fields`（NestedArray）を加工してから return できる。
- 呼び出し回数に制限は無い（mockとlegyの両方を呼んで比較・合成も可）。
  ただし `ctx.legy()` は毎回実リクエストが飛ぶ（副作用のあるRPCは注意）。
  `ctx.next()` の結果は1回だけ実行され、複数回呼んでも同じPromiseを返す
  （二重実行防止）。
- 引数を書き換えてから渡したい場合は `ctx.mock({ args })` /
  `ctx.legy({ args })` で差し替え引数（field id キーstruct）を渡せる。
  legy側は差し替え引数でthrift bodyを再encodeして送る。
- legy転送先は `upstream` 設定（既定 `legy-jp.line-apps.com:443` https）。
  proxy経由で来たフローは元のhostを転送先に使う。
  mock単体起動（proxy無し）でも `ctx.legy()` は使える
  （backend自身がupstreamへHTTPSで転送する）。
- `/enc` 経由は例外: 実アプリの `/enc` は内側を復号できないため
  ハンドラ自体が呼ばれず素通し（現行どおり）。mock鍵で復号できた
  `/enc`（mockクライアント分）はハンドラが効くが、`ctx.legy()` は
  実legy向けに再暗号化できないためエラーになる（`ctx.mock()` は可）。
- legy転送の失敗（接続不可・タイムアウト・非thrift応答）は
  throw としてハンドラに伝わる。握り潰してmockへ落とす等の
  フォールバックは自動ではしない（ハンドラ側で書く）。

### 標準処理（default）の設定

ハンドラが無いRPC、およびチェーン末端の `ctx.next()` がどちらへ行くかを
設定できる。

```js
export default defineConfig({
  default: "mock",          // "mock" | "legy"（全体の既定。省略時 "mock"）
  defaults: {               // service / service.method 単位の上書き
    "square": "legy",
    "talk.sendMessage": "mock",
  },
  upstream: { host: "legy-jp.line-apps.com" },
  setup(mock) { /* ... */ },
});
```

- ライブラリ利用時は `createLegyMock({ default: "legy", defaults: {...} })`。
- `default: "legy"` の場合、ハンドラ未登録のRPCも実legyへ転送される
  （＝mock backendが素のproxyとして振る舞い、登録したmethodだけ
  割り込める）。proxyのルール（preset / defaultAction）とは独立で、
  proxyがmock backendへ回したフローに対して適用される。
  proxy側でpassthroughされたフローはbackendに来ないためハンドラも効かない。
  「全部backendで受けてdefaultで振り分ける」運用ではproxy presetを
  `all-mock` にする。

### ハンドラの戻り値

- `RpcResult`（`{ fields }` / `{ exception: [code, reason] }` /
  `{ exceptionFields }` / `{ appException }`）を返すとそれが応答になる。
  `fields` は現行組み込みと同じ NestedArray
  （`[thriftType, fieldId, value]` の配列）。
- `undefined` を返すと `ctx.next()` を呼んだものとして次へ進む
  （観測だけしたいハンドラ用）。
- 例外を throw したら 500 + ログ（テスト用mockなので黙って組み込みへ
  落とさない）。thrift例外を返したい場合は `ctx.exception(...)` を返す。
- `/enc` 経由のRPCにも同じハンドラが効く（復号後にdispatchへ合流する
  現行構造のまま）。

### スコープ外（第1段階）

- REST系（note/album/OBS/LIFF api）のハンドラ登録。thrift RPCのみ。
  必要になったら `mock.onHttp("POST", "/ext/note/...", handler)` を別途設計。
- 戻り値を型付きstructオブジェクトで書く形は第2段階として
  [TYPED-THRIFT-DESIGN.md](TYPED-THRIFT-DESIGN.md) で設計し、v0.7.0で
  実装済み（名前キーargs/戻り値、`typed` 既定true）。

## config.js

```js
// config.js
import { defineConfig } from "legy-mock-proxy";

export default defineConfig({
  default: "mock",            // 標準処理: "mock" | "legy"
  defaults: { "square": "legy" },
  upstream: { host: "legy-jp.line-apps.com" },
  mock: {
    port: 8917,
    host: "127.0.0.1",
    qrPinCode: "123456",
    email: "mock@example.invalid",
    password: "mock-password",
    log: true,
    acceptQrCertificate: false,
    forceRefreshOnce: false,
  },
  proxy: {                    // 省略時はproxyを起動しない
    preset: "observe",        // all-mock | observe | hybrid
    host: "0.0.0.0",
    connectPort: 8918,
    tlsPort: 8943,
    rules: [ /* 現行rules.jsonの rules 配列そのまま */ ],
    defaultAction: "passthrough",
    hook: { onRequest(ctx) {}, onResponse(ctx) {} },
    allow: ["192.168.1.10"],
    capture: "flows.ndjson",
  },
  setup(mock) {
    mock.on("talk.getProfile", async (ctx) => ctx.next());
  },
});
```

- `defineConfig` は恒等関数。JSDoc型（後述）で補完・型チェックを効かせる。
- `setup(mock)` はlisten前に呼ばれる。async可。
- 優先順位: CLIフラグ > config.js > 既定値。
- configの自動リロード（watch）は第1段階では無し。再起動で反映。

### CLI

```sh
legy-mock-proxy --config config.js          # mockのみ（proxy節があればproxyも）
legy-mock-proxy start --config config.js    # proxyも起動
legy-mock-proxy start --config rules.json   # 従来どおり（JSONはルール専用）
```

- `--config` の拡張子で分岐: `.js` / `.mjs` → config.js として import、
  `.json` → 従来のルールJSON。パスはcwd相対。
- `proxy` 節がある config をサブコマンド無しで渡したらproxyも起動する
  （書いたのに起動しない、を避ける）。`--no-proxy` で抑止可。
- 既存 `--hook` / `--preset` / `--upstream-map` 等はそのまま使え、
  configより優先。

## 型付け

runtime依存ゼロのまま、型は2層で付ける。

1. **パッケージ型定義**: `types/index.d.ts` を新設し package.json の
   `exports["."].types` に指す。`createLegyMock` / `LegyMock` /
   `defineConfig` / `MockConfig` / `RpcContext` / `RpcResult` を宣言。
   本体はJSDocのまま（.d.tsは手書きで最小限に保ち、実装と乖離したら
   typecheckで気づけるよう `tsc` 対象に含める）。
2. **キー補完**: `mock.on` の第1引数を
   `"talk.getProfile" | "talk.sendMessage" | ... | (string & {})`
   のunionにする。リテラル一覧は `#rpc` のcase一覧 + service対応表から
   生成し、実装時にスクリプトで `types/rpc-keys.d.ts` へ書き出す
   （手書きで腐らせない）。未知キーも `(string & {})` で許容
   （未実装methodを先回りでハンドルできる）。
3. config.js側は `defineConfig` の引数型で補完が効く。
   エディタが型を拾うには利用側で `npm i -D legy-mock-proxy` 相当の
   参照が要るが、repo内・相対importでも `// @ts-check` で効く。

ctx.args / 戻り値の中身の型付け（methodごとのargs/result struct型への
対応付け、`mock.on` キーからの `MockCtx<Args, Results>` 推論）は
第2段階として [TYPED-THRIFT-DESIGN.md](TYPED-THRIFT-DESIGN.md) で
設計し、v0.7.0で実装済み。対応表は生成物の `types/rpc-typed.d.ts`
（`RpcTypeMap` / `TypedRpcKey`）で、struct型は
`@evex-dev/linejs-types` から `import type` する（そのため同パッケージは
devDependencyからdependenciesへ移した。実行時importはしない）。
ワイルドカード・未知キーと `typed: false` 時は従来の `RpcContext`
（field id形式）の型になる。

## 実装手順（案）

1. service対応表 + `#dispatchRpc` にハンドラチェーンを挿入
   （組み込み `#rpc` はチェーン末端）。`mock.on/off` 実装。
2. `defineConfig` + config読込をCLIへ（拡張子分岐、優先順位、
   proxy節の扱い）。既存JSON/hook/presetの回帰確認。
3. `types/index.d.ts` + キー一覧生成スクリプト + package exports。
4. テスト追加: ハンドラ上書き/ラップ（next）/ワイルドカード/解除/
   undefined素通し/throw時500、ctx.mock()/ctx.legy()委譲とresponse加工
   （upstream役は別mockインスタンスで自己完結。実legyへは接続しない）、
   default/defaults振り分け、config.js経由起動（mockのみ・proxy付き）、
   従来rules.json互換。README更新。
5. version bump（0.6.0想定）してpush。

## 決定点（推奨つき）

1. ハンドラ戻り値は NestedArray の `RpcResult`（現行内部形式そのまま）。
   型付きstruct戻りは第2段階（[TYPED-THRIFT-DESIGN.md](TYPED-THRIFT-DESIGN.md)、
   v0.7.0実装済み）。→ 推奨: この形で第1段階。
2. REST系ハンドラは第1段階スコープ外。→ 推奨: thriftのみ。
3. `proxy` 節のあるconfigはサブコマンド無しでもproxy起動。
   → 推奨: 起動する（`--no-proxy` で抑止）。
4. config watch/自動リロード無し。→ 推奨: 無し（必要なら後付け）。
