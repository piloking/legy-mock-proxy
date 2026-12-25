# 型付きthrift変換 仕様書（案）

> v0.7.0で実装済み。ただし有効化は本書のopt-in案でなく **typed既定true**
> （`typed: false` で従来fid形式）。以下の「opt-in」「既定false」記述は
> 提案時のもので、実装は既定が逆である点だけ異なる。

legy-mock-proxy v0.6.0（`1b18647`）の次段階。`mock.on("talk.getProfile", handler)` で
ctx が `MockCtx<getProfile_args, getProfile_result>` 型を持ち、args / 戻り値 /
`ctx.mock()` / `ctx.legy()` の結果がフィールド名キーで受け渡しできるようにする。
現行は `ctx.args` が fid 数字キー、`RpcResult.fields` が `[ttype, fid, value]` の
NestedArray で、型は全キー共通の `RpcContext`（キーから絞られない）。

本書は仕様のみ。未確定点は末尾に選択肢+推奨で列挙する。

## 1. linejs thrift の実物（調査結果）

正本は linejs `packages/types/thrift.ts`（556KB、browser-standard `7cd5679`）。
TypeScript 型ではなく**実行時メタデータ** `export const Thrift` 1個。

- キー 2,844件: struct系 2,521件（通常struct 1,481 / `_args` 501 / `_result` 539）、
  enum 323件。フィールド総数 6,314件、各 `{fid, name, type?|struct?|list?|set?|map?+key?, binary?}`
- 命名は `<method>_args` と **`<method>_result`（単数形）**。`_results` は存在しない。
  例: `getProfile_args: [{fid:1, name:"syncReason", struct:"Pb1_V7"}]`、
  `getProfile_result: [{fid:0, name:"success", struct:"Profile"}, {fid:1, name:"e", struct:"TalkException"}]`
- 原則 service 接頭辞なし。例外は Square 系のみ `SquareService_<method>_args/_result` 113組
  （wire 上のメソッド名は接頭辞なし。path `/SQ1` のとき補う）
- 同名メソッドは service 間でスキーマを共有する（`getProfile` は Talk `/S4` と
  MultiProfile `/PFS4` で同一 `_args/_result`）。複数serviceに跨る同名は24件。
  対応表のキーはメソッド名単独ではなく `(requestPath, method)` で、スキーマキーへは多対1
- service 定義・requestPath: `scripts/services/endpoints.json`（38 service、methods明示は
  30 service・131件）と `packages/linejs/base/service/<name>/mod.ts` 38個
  （`requestPath` と `LINEStruct.<key>_args` 呼び出し）。配線済みは `(path, method)` 406件、
  ユニークなスキーマキー369件。`_args` 501件中132件はどの service からも未使用
- TS型は `packages/types/line_types.ts`（430KB、`thrift.ts` から生成、interface 2,521件）。
  fid 情報は持たないので変換器の入力にはならない。型付けの材料はこちら
- npm `@evex-dev/linejs-types` は型のみでなく実行時コードを含む:
  `.` は `enums` 定数、`./thrift` は `Thrift` スキーマ全体+`parseEnum`。
  legy-mock-proxy は既に devDependency に持つ（3.6.14）

型表現と注意点:

- プリミティブは ttype 数値のみ（2 bool / 3 byte / 4 double / 6 i16 / 8 i32 / 10 i64 / 11 string・binary）
- `struct: "名前"` は struct参照・enum参照・参照先欠落（108フィールド、`any` 化）が混在。
  参照先を引いて初めて判別できる。**未知参照・未知fidの素通しが必須**
- enum は逆引き `{"0":"NAME"}` のみ。linejs の rename は数値→名前文字列
  （未知値は数値のまま）、writer は文字列→数値。ただし list/set/map 内の enum 要素は
  rename で変換されず数値のまま残る
- union の区別なし。exception も通常struct。result は `0:success, 1:e` が427件、
  e のみ（void+例外）65件、fid 0 無し69件。Thrift EXCEPTION（mtype 3）は
  `_result` でなく TApplicationException `{1:message, 2:type}`
- binary/string は wire 上どちらも ttype 11。`binary:true` マーカーは4件のみ
  （`Message.chunks` 等）。他は「UTF-8として妥当なら string、否なら Uint8Array」の
  ヒューリスティック（現行コーデックも同方式）
- i64 は `number | bigint`（安全整数範囲内 number、超えたら bigint）
- map/set/list の要素は ttype か名前参照のみで、ネストしたコンテナ型は表現できない
  （異常フィールド5件あり）。map キーは 11/8/10 のみ、JSオブジェクト化で数値キーは文字列化
- optional/required・デフォルト値のメタデータなし。全フィールド任意として扱う
- スキーマの汚れ: 空struct 198件、fid重複1件（`MentionableBot` fid 3 が2フィールド）、
  args に `success`/`e` が混入したもの6件。生成時に除外・補正が要る

現行 legy-mock-proxy 側の変換経路（非対称が要点）:

- 入力: `readMessage` → struct が `{fid: value}` の plain object（型情報喪失。
  list/set→素の配列、map→文字列キーobject、string/binary→string|Buffer、
  i64→number|bigint）。`ctx.args` はその参照そのまま
- 出力: `RpcResult.fields`（NestedArray、型番号付き）→ `writeMessage`。
  null/undefined フィールド・空struct・要素undefinedのlist/mapは省略される
- `ctx.mock({args})` は fidキー plain を組み込み実装へ直接渡す（再エンコードなし）。
  `ctx.legy({args})` は元bodyを型テンプレートに plain→tree 変換して再エンコード、
  応答は tree→NestedArray。`ctx.next()` は引数差し替え不可
- service は path のみで決まる（talk=`/S4`, square=`/SQ1`, sync=`/SYNC4`, poll=`/P4`,
  channel=`/CH4`, shop=`/TSHOP4`, bot=`/BP1`, liff=`/LIFF1`, auth=ログイン系+`/acct/`、
  compact=`/CA5`,`/ECA5`）。既知キー111件は実装走査で生成（スキーマ由来でない）

## 2. 変換方式の選択肢と推奨

| 案 | 内容 | 依存ゼロ方針 | 備考 |
|---|---|---|---|
| (a) ランタイム依存 | `@evex-dev/linejs-types/thrift` を実行時 import | 崩れる | スキーマ更新が依存更新で済む。型も同梱物と一致 |
| (b) 生成して同梱（推奨） | devDep の linejs-types から生成スクリプトでスキーマ+対応表を生成し、生成物をリポジトリに同梱 | 維持 | 生成物は JSON 化で全体435KB。args/result 501組から到達可能な範囲に絞れば概ね半分以下。更新は生成スクリプト再実行 |
| (c) optional peer / 動的import | 有れば変換、無ければ従来fid形式 | 維持（条件付き） | 挙動が環境で変わり、型と実行時の不一致が起きやすい。テスト面も2倍 |

推奨は **(b)**。linejs thrift を利用する点は生成元として満たし、ランタイム依存ゼロ
（現行の売り）を保つ。生成物には生成元バージョン（linejs-types 3.6.14 等）を刻み、
`npm run gen:thrift-schema` で再生成、差分をレビュー可能にする。

生成物の範囲（決定点）:

- 全 `_args/_result` 501組+到達可能struct/enumの閉包（推奨）。handler は未知メソッドも
  先回り登録できる現行仕様のため、既知111キー分だけに絞ると登録可能範囲が縮む
- 既知111キー分のみ（最小サイズ、ただし未実装メソッドの handler は fid 形式に落ちる）

対応表 `(mockService, method) → スキーマキー` の生成:

- mock の service は粗い10種（talk/square/auth等）で、linejs の38 service とは粒度が違う。
  path→mockService の現行表（`serviceForPath`）と、linejs 側 `(requestPath, method)→キー`
  （endpoints.json + service mod.ts 静的解析）を合成する
- Square 系は `square.<method>` → `SquareService_<method>_args/_result`
- 同一 `(mockService, method)` に複数キーが衝突する場合は生成時に検出して報告し、
  手書き上書き表で解決する（auth 配下の `createSession` 等は同一キー共有なので衝突しない見込み）

## 3. API形

### 有効化（opt-in）

型は常時付くが、実行時変換は opt-in とする（決定点）:

```js
const mock = createLegyMock({ typed: true });
// config.js: defineConfig({ typed: true, setup(mock) { ... } })
```

- `typed: false`（既定）: 現行どおり fid 形式。既存 handler 無変更で動く
- `typed: true`: 下記の名前キー形式。スキーマに無いメソッドは自動で fid 形式に落ちる
  （`ctx.typed === false` で判別可能）
- 将来メジャーで既定化を判断する

### ctx（typed 時）

```js
mock.on("talk.getProfile", async (ctx) => {
  ctx.args;     // getProfile_args: { syncReason?: "INTERNAL" | ... }
  ctx.arg1;     // fid 1 フィールドの値（無ければ undefined）
  ctx.rawArgs;  // 従来の fid キー plain object（参照は変換前データ）
  ctx.typed;    // true
});
```

- `ctx.args` は名前キー struct。ネスト struct・list/set/map 要素も再帰変換
- スキーマに無い fid は**数字キーのまま併記**して保持する（捨てない）。
  戻り値に含めればそのまま wire へ戻る
- enum は名前文字列（未知値は数値のまま）。list/set/map 内の enum 要素も変換する
  （linejs rename との差異。理想形を取る。決定点）
- binary は Buffer のまま、string は string。i64 は number|bigint のまま
- `ctx.arg1` は fid 1 の値。現行 `args[1] ?? {}` と違い、無ければ `undefined`
  （typed 時のみ。fid 形式では現行維持）

### handler 戻り値（typed 時）

名前キー result struct を直接返せる。従来 `RpcResult` も受理する（判別は
`fields`/`exception`/`exceptionFields`/`appException` キーの有無）:

```js
mock.on("talk.getProfile", async (ctx) => {
  const res = await ctx.mock();          // getProfile_result 名前キー
  res.success.displayName = "改名";
  return res;                            // { success: {...} }
  // return { e: { code: 1, reason: "..." } };  // 例外も名前キーで
});
```

- `ctx.result(namedResult)` は名前キー result を包む補助（素の戻りと等価）。
  `ctx.exception(code, reason)` は現行維持（service 別ワイヤ形）
- 名前→fid 変換でスキーマに無い名前キーはエラー（typo 検出。数字キーは素通し）。
  型不一致（string フィールドに number 等）は変換器が検出して throw → 500
- `undefined` 返却 = next 扱いは現行維持

### ctx.mock() / legy() / next()

- 戻りは名前キー result（`Promise<Results>`）。例外応答は throw せず `{ e: {...} }` で返る。
  TApplicationException は `{ appException: [message, type] }` のまま
- `{args}` 差し替えは名前キー Args を受ける。fid 形式で渡したい場合は `{rawArgs}` を新設
- 従来 NestedArray が要る場合用に `ctx.mockRaw()` / `ctx.legyRaw()` / `ctx.nextRaw()` を
  併設する（現行 `mock()` 等の戻りそのまま）。typed 無効時は `mock()` = `mockRaw()`
- `ctx.legy()` の応答変換は、転送先応答の fid を result スキーマで名前化する。
  未知 fid は数字キー併記。`{args}` 再エンコードは名前→fid 変換後に現行経路へ合流
- `ctx.next()` は引数差し替え不可の現行仕様を維持（戻りだけ名前化）

### フォールバックと失敗時

- スキーマに無いメソッド（未知・compact・対応表に無い path）: fid 形式のまま
  handler を呼ぶ。`ctx.typed === false`、`ctx.args` は fid キー、戻りは RpcResult
- ワイルドカード（`talk.*` / `*`）登録でも、実メソッドにスキーマがあれば変換する。
  型は付けられない（後述）
- args 変換の失敗（スキーマと wire の型不一致等）: fid 形式に落として handler を呼び、
  警告ログを出す（fail-open。決定点）。戻り値変換の失敗は throw → 500（fail-closed。
  自分のコードの誤りなので気付ける形にする）

## 4. 型設計

```ts
export interface MockCtx<Args = ThriftStruct, Results = RpcResult> {
  args: Args;
  arg1: Args extends Record<string, any> ? Args[keyof Args] : any; // 実装は生成側で具体化
  rawArgs: ThriftStruct;
  typed: boolean;
  mock(options?: { args?: Args; rawArgs?: ThriftStruct }): Promise<Results>;
  legy(options?: { args?: Args; rawArgs?: ThriftStruct }): Promise<Results>;
  next(): Promise<Results>;
  mockRaw(...): Promise<RpcResult>;
  result(r: Results): Results;
  exception(code: number, reason: string): RpcResult;
  // service/method/path/enc/authToken/state/instance/signal/headers は現行維持
}
```

- `mock.on` はキー→型マッピングで絞る:

```ts
interface RpcTypeMap {
  "talk.getProfile": [getProfile_args, getProfile_result];
  "square.fetchMyEvents": [SquareService_fetchMyEvents_args, SquareService_fetchMyEvents_result];
  // ... 生成
}
on<K extends keyof RpcTypeMap>(key: K, handler: (ctx: MockCtx<RpcTypeMap[K][0], RpcTypeMap[K][1]>) => ...): () => void;
on(key: RpcKey, handler: (ctx: RpcContext) => ...): () => void; // ワイルドカード・未知キー
```

- Args/Results 型の出所（決定点）:
  - (i) `@evex-dev/linejs-types` から `import type`（推奨）。型が常にスキーマと一致。
    ただし利用者のエディタ解決には同パッケージのインストールが要るため、
    devDependency から **dependencies へ移す**（型のみ利用、実行時 import はしない。
    「ランタイム依存ゼロ」は実行時コードの意味で維持、package.json 上は依存が付く）
  - (ii) interface を生成して同梱（430KB級の .d.ts）。依存は付かないが二重管理
  - (iii) optional peer。未インストール時は型が any に落ちる
- マッピングの範囲: 既知111キー分だけか、配線済み406件分まで広げるか（決定点）。
  推奨は406件分を生成し、`KnownRpcKey`（実装由来111件、補完用）とは別に
  `TypedRpcKey` として持つ。handler 登録自体は現行どおり任意キー可
- config.js（JS+JSDoc）: `/** @type {import("legy-mock-proxy").MockCtx<...> } */` の
  明示注釈でも、`mock.on` のジェネリクス推論でも効く形にする。TS 利用者は推論のみで足りる
- 現行の型不一致（`off()` 実装は boolean を返すが型は void）はこの機会に型へ寄せる

## 5. 互換性

- 既定 `typed: false` の間は破壊的変更なし。既存 handler・config.js は無変更
- `typed: true` 時も戻り値の RpcResult 受理・`rawArgs`・`*Raw()` で逃げ道を残す。
  移行は「args 読みを名前キーへ」「fields 加工を名前キーへ」の置換で済む
- バージョン: opt-in 追加として v0.7.0（minor）。既定化する場合はメジャー
- スキーマ生成物の更新でフィールド名が変わる可能性（APK 追随）は、生成差分レビューで拾う

## 6. 実装計画

作業分割（並列可）:

1. **スキーマ生成**: `scripts/gen-thrift-schema.mjs`。devDep linejs-types の `./thrift` と
   endpoints.json 相当（対応表の材料は linejs リポジトリ側にあるため、生成入力として
   どう取り込むか要決定: 生成時に linejs チェックアウトを読む / 対応表だけ手書き+検証）
   から `src/thrift-schema.mjs`（生成物）と `types/rpc-typed.d.ts`（マッピング）を出す。
   汚れ補正（args の success/e 混入6件、fid重複、異常フィールド）を含む
2. **変換器**: `src/typed.mjs`。fid plain ⇄ 名前キー struct の再帰変換
   （struct/enum/list/set/map/binary/i64/未知fid素通し）。コーデック本体は不変
3. **配線**: `#dispatchRpc` に typed 分岐（args 変換、戻り判別、`mock/legy/next` の
   名前化と `{args}`/`{rawArgs}`、`*Raw()`、`ctx.typed`）。`createLegyMock({typed})` と
   config.js `typed` キー
4. **型**: `MockCtx<Args, Results>`、`mock.on` オーバーロード、JSDoc typedef 同期
5. **ドキュメント**: README に typed 例、CONFIG-DESIGN.md の第2段階記述を本書へ差し替え

検証:

- 往復変換: 全 `_args/_result` スキーマで生成したサンプル値の
  名前→fid→名前・fid→名前→fid 一致（未知fid・未知enum値・i64極値・binary含む）
- 代表RPC: getProfile（enum引数+struct結果）、sendMessage（ネスト+list）、
  fetchMyEvents（Square接頭辞）、例外応答（`{e}`）、appException
- ctx.mock()/legy() 加工の名前キー版（既存 handlers.test の typed 版を追加。
  legy は第2インスタンスを upstream にする現行方式）
- 既存テスト全件（typed 既定offで無変更のはず）+ typecheck（型マッピングの
  コンパイル時検証を含む）
- 実 legy 転送の変換は未検証として明記（現行と同じ扱い）

## 7. 未確定点（選択肢+推奨）

1. スキーマ同梱の範囲: 全501組の閉包（推奨）/ 既知111キー分のみ
2. 対応表の生成入力: linejs チェックアウトを読む生成スクリプト（推奨、生成は開発時のみ）/
   対応表を手書きして検証テストで担保
3. 有効化: `typed: true` opt-in（推奨）/ 常時変換（破壊的、メジャー）/
   handler 単位 opt-in（`mock.onTyped` 新設）
4. Args/Results 型の出所: linejs-types を dependencies へ移して `import type`（推奨）/
   型を生成同梱 / optional peer
5. 型マッピングの範囲: 配線済み406件（推奨）/ 既知111キー分のみ
6. list/set/map 内 enum 要素: 名前化する（推奨、linejs rename と差異）/ 数値のまま（linejs互換）
7. args 変換失敗時: fid 形式へ fail-open+警告（推奨）/ throw して 500
8. `ctx.arg1` の typed 時定義: fid 1 の値・無ければ undefined（推奨）/ args 全体 /
   arg1 自体を typed 時は廃止
