# legy-mock-proxy

LINE legy サーバーのモック + MITM proxy。フロー単位（host / path / method /
thrift method）で **通過 (passthrough) / 書き換え (rewrite) / 全mock (mock)**
を混在でき、補助として **tunnel**（TLS終端せず盲目転送）を持つ。
設計は [DESIGN.md](DESIGN.md)、HTTP/2対応は
[HTTP2-DESIGN.md](HTTP2-DESIGN.md)（v0.8.0で第1段階＝下流h2終端を実装）、
`/PUSH/` sync書き換えは `PUSH-REWRITE-DESIGN.md`（v0.9.0で実装）。

対象は2種:

1. root化 Android + 独自root証明書を system trust store に導入済みの
   LINE アプリ（実通信の一部通過・書き換え）
2. linejs-app / linejs クライアント（全mock、plain HTTP）

Node.js >= 22.18、実行時依存ゼロ（Node標準のみ。証明書発行もDER手書き）。
`@evex-dev/linejs-types` を dependencies に持つが、型定義の
`import type` 専用で、実行時には読み込まない。

## 起動

```sh
cd ~/workspace/legy-mock-proxy

# mock backend のみ（linejs-app 表示確認用、従来互換）
npm start                       # http://127.0.0.1:8917

# MITM proxy 込み
node bin/legy-mock-proxy.mjs ca init  # ローカルCA生成 (~/.legy-mock-proxy/)
node bin/legy-mock-proxy.mjs start --preset observe --log
#   mock backend : http://127.0.0.1:8917
#   CONNECT      : http://0.0.0.0:8918
#   TLS直接      : 0.0.0.0:8943（hosts上書き / transparent 用。443へ寄せる場合は
#                  proxyホスト側で iptables REDIRECT 443 -> 8943）
```

`start` の主なオプション:

| オプション | 意味 |
| --- | --- |
| `--preset all-mock\|observe\|hybrid` | プリセット（既定 observe） |
| `--config config.js` | config.js（下記）。`.json` は従来のルール設定ファイル |
| `--no-proxy` | proxyを起動しない（configにproxy節があっても抑止） |
| `--hook hook.mjs` | JS hook（`onRequest(ctx)` / `onResponse(ctx)` / `onSync(ctx)` / `onPushFrame(ctx)` を export。後二者は `/PUSH/` sync書き換え、下記） |
| `--host 0.0.0.0` | bind先（既定 0.0.0.0。LAN公開になるので注意） |
| `--port / --connect-port / --tls-port` | 8917 / 8918 / 8943 |
| `--data-dir ~/.legy-mock-proxy` | CA保存先（秘密鍵0600、git管理外） |
| `--allow 192.168.1.10,...` | クライアントIP allowlist |
| `--capture flows.ndjson` | flowキャプチャ（NDJSON、tokenはマスク） |
| `--capture-bodies` | キャプチャにbodyも含める（リプレイ用） |
| `--capture-thrift-dir rpc-capture/` | thrift RPCをデコード済みJSONで1呼び出し1ファイル保存（下記） |
| `--unmask-tokens` | token類をマスクしない（明示時のみ） |
| `--admin-token TOKEN` | admin APIトークン（`x-admin-token` ヘッダ） |
| `--upstream-insecure` | 上流TLS証明書を検証しない（明示時のみ） |
| `--upstream-map host=http://127.0.0.1:PORT,...` | 上流をローカルmock等へ差し替え（自己完結の通過/書き換え確認用。config JSONの `upstreamMap` でも可） |
| `--log` | flowをstdoutへ（streaming経路は開始時にも `(streaming)` 付きで1行、完了時に通常形式で1行。`/PUSH/` 書き換え有効時は sync応答ごとに即時1行も出す） |

## config.js とライブラリAPI（mock.on）

設計は [CONFIG-DESIGN.md](CONFIG-DESIGN.md)。`--config config.js`
（`.js` / `.mjs`）でmock/proxy設定とRPCハンドラ登録をまとめて書ける。
`.json` は従来どおりproxyルール専用。優先順位は CLIフラグ > config > 既定。
configに `proxy` 節があればサブコマンド無しでもproxyが起動する
（`--no-proxy` で抑止）。

```js
// config.js
import { defineConfig } from "legy-mock-proxy";

export default defineConfig({
  default: "legy",                    // 標準処理: "mock" | "legy"（省略時 mock）
  defaults: { "talk.sendMessage": "mock" },  // service/method単位の上書き
  upstream: { host: "legy-jp.line-apps.com" },
  mock: { port: 8917, log: true },
  proxy: { preset: "all-mock" },      // 全部backendで受けてdefaultで振り分ける
  setup(mock) {
    mock.on("talk.getProfile", async (ctx) => {
      // ctx.args は名前キーstruct（例: { syncReason: "INTERNAL" }）
      const r = await ctx.legy();     // 実legyへ渡してresponseを受ける
      r.success.displayName = "改名"; // 名前キーresultを加工して返せる
      return r;
    });
    mock.on("square.*", async (ctx) => ctx.mock());  // 組み込みmockへ
  },
});
```

Nodeライブラリとしても同じことができる:

```js
import { createLegyMock } from "legy-mock-proxy";

const mock = createLegyMock({ default: "legy" });
const off = mock.on("talk.getProfile", async (ctx) => {
  const r = await ctx.next();         // 次ハンドラ→標準処理（1回だけ実行）
  return r;
});
await mock.listen(8917, "127.0.0.1");
```

- キーは `service.method`（`/S4`→talk、`/SQ1`→square、`/SYNC4`→sync、
  `/P4`→poll、`/CH4`→channel、`/TSHOP4`→shop、`/BP1`→bot、
  `/LIFF1`→liff、ログイン系→auth）。`talk.*` / `*` ワイルドカード可、
  複数登録は登録順チェーン。`on` は解除関数を返し、`mock.off(key, handler)`
  もある。`reset()` でハンドラは消えない。
- ctx: `service/method/path/enc/args/arg1/rawArgs/typed/authToken/state/
  instance/signal/headers` と
  `next/mock/legy/nextRaw/mockRaw/legyRaw/result/exception`。
- 引数と結果は既定で名前キーstructに変換される（`typed: true`）。
  `ctx.args` は名前キー（ネストstruct・list/set/map要素も再帰変換、
  enumは名前文字列で未知値は数値のまま、binaryはBuffer、i64は
  number|bigint）、`ctx.arg1` はfield id 1の値（無ければ `undefined`）、
  `ctx.rawArgs` は変換前のfield idキーstruct。`ctx.mock()` /
  `ctx.legy()` / `ctx.next()` の戻りも名前キーresultで、例外応答は
  throwせず `{ e: { code, reason } }` の形で返る
  （TApplicationExceptionは `{ appException: [message, type] }`）。
  ハンドラの戻り値も名前キーresultを直接返せる（フィールドは任意の
  深さで省略可。`ctx.result({...})` でも同じ）。従来の `RpcResult`
  （`{fields}` NestedArray / `{exception:[code,reason]}` 等）も受理し、
  `ctx.exception(code, reason)` も使える。`undefined` 返却は
  `next()` 素通し、throwは500。
- 引数差し替えは `ctx.mock({args})` / `ctx.legy({args})` に名前キー
  structを渡す（legyは再encodeして転送）。field idキーで渡す場合は
  `{rawArgs}`。従来のNestedArray形式の結果が要る場合は
  `ctx.mockRaw()` / `ctx.legyRaw()` / `ctx.nextRaw()`。
- スキーマに無いメソッド（未知・compact・対応表に無いpath）と
  args変換に失敗した場合はfield id形式のままハンドラが呼ばれる
  （`ctx.typed === false` で判別。ワイルドカード登録でも実メソッドに
  スキーマがあれば変換される）。スキーマに無いfield idは数字キーの
  まま併記して保持され、戻り値に含めればそのままwireへ戻る。
  名前キー戻り値にスキーマに無い名前キーを含めるとエラー、型不一致も
  throwして500になる。
- `createLegyMock({ typed: false })` / `defineConfig({ typed: false, ... })`
  で全体をfield id形式にする。`ctx.args` はfield idキー、
  `ctx.arg1` は `args[1] ?? {}`、戻り値は `RpcResult`、
  `ctx.mock()` 等は `ctx.mockRaw()` 等と同一になる。
- `default: "legy"` では未登録RPCも実legyへ転送される。転送失敗はthrowで
  伝わり、自動でmockへは落ちない。proxy側でpassthroughされたフローは
  backendに来ないためハンドラも効かない（全部受けるならpreset `all-mock`）。
- `/enc`: 実アプリ分は復号不可で素通し（ハンドラ不発火）。mock鍵で復号
  できた分はハンドラ可だが `ctx.legy()` は再暗号化不可でエラー。
  compact（`/CA5`・`/ECA5`）は非thrift形式のためハンドラ対象外。
- 型定義同梱（`types/index.d.ts`）。`mock.on` のキーは既知111キーの
  unionで補完が効く（未知キーも許容）。配線済みメソッドのキーでは
  handlerのctxがキーから `MockCtx<Args, Results>` に推論され、
  `ctx.args` のフィールド名・`ctx.mock()` の戻り・名前キー戻り値が
  型チェックされる（struct型は `@evex-dev/linejs-types` の
  `import type`。対応表は `types/rpc-typed.d.ts`、キー一覧は
  `types/rpc-keys.d.ts`、どちらも生成物）。ワイルドカード・未知キーは
  field id形式の `RpcContext` 型になる。JS+JSDocでも推論が効き、
  `MockCtx<Args, Results>` の明示注釈も書ける。

## プリセットとルール

- `all-mock`: 全て mock backend へ（linejs-app 用）
- `observe`: 全て passthrough + ログ
- `hybrid`: CDN tunnel、`/SYNC4` `/P4` `/enc` obs は passthrough、他は passthrough

ルール設定（JSON、first match wins）:

```jsonc
{
  "defaultAction": "passthrough",
  "rules": [
    { "match": { "host": "*.line-scdn.net" }, "action": "tunnel" },
    { "match": { "host": "legy-jp.line-apps.com", "path": "/S4",
                 "thriftMethod": "getProfile" },
      "action": "mock" },
    { "match": { "thriftMethod": "sendMessage" },
      "action": "rewrite",
      "rewrite": { "request": [
        { "op": "thriftSet", "field": "message.text", "value": "[rewritten]" }
      ] } },
    { "match": { "path": "/blocked" }, "action": "block", "blockStatus": 403 },
    { "match": { "path": "/P4" }, "action": "delay", "delayMs": 5000 }
  ]
}
```

- match: `host`（glob）、`path`（prefix、または `/正規表現/`）、`method`、
  `header`、`thriftMethod`（decodeできた場合）
- action: `mock` / `passthrough` / `tunnel` / `rewrite` / `block` / `delay`
  （rewrite/delay は `"target": "mock"` で mock backend 宛にもできる）
- rewrite op: `headerSet` / `headerDelete` / `statusSet` /
  `bodyReplace`（正規表現）/ `jsonSet` / `jsonDelete`（`$.a.b[0]` 形式）/
  `thriftSet` / `thriftDelete`（field は fidパス `"2.10"` か
  `message.text` 等のエイリアス）。thrift は未知fieldを落とさない
  genericツリーで lossless に再encodeする。
- rewrite 対象は 8 MiB 以下のみバッファ。超えたら passthrough に落ちて
  flowログに残る。push/long-poll（`/P4` `/SYNC4` `/PUSH/`）と OBS
  大容量はストリーミング転送（`onResponse` hookやrewrite ruleが
  あっても全バッファしない。その代わりstreaming経路に
  `onRequest` / `onResponse` hookやrewrite ruleは効かない。
  例外は `/PUSH/` 専用の `onSync` / `onPushFrame` hook で、
  フレーム単位の変換器経由で書き換えられる。下記
  「/PUSH/ sync書き換え」節）。

### 見える範囲（正直な線引き）

| 対象 | 通過 | 書き換え |
| --- | --- | --- |
| Thrift RPC（`/S4` 等、平文） | ○ | ○ |
| JSON API | ○ | ○ |
| `/enc`（LEGY暗号化）実アプリ分 | ○（body不透明） | × |
| `/enc` mockクライアント分（mock鍵ペア） | ○ | ○ |
| E2EE chunk | ○（不透明） | × |
| `/PUSH/` sync（Talk Operation / Squareイベント） | ○ | ○（`onSync` / `onPushFrame` hookのみ。E2EE本文は不透明） |
| OBS binary | ○ | △（ヘッダ/メタデータのみ） |

実アプリの `/enc` は AES鍵が LINE 公開鍵で RSA-OAEP wrap されており
秘密鍵が無いため内側は復号不可。HTTP層の素通しのみ。


### thrift RPCキャプチャ（`--capture-thrift-dir`）

`--capture-thrift-dir <dir>`（config.js では `proxy.captureThriftDir`）
で、thrift RPC 1呼び出しごとにデコード済みJSONを1ファイル保存する。
フォルダが無ければ作成する。`--capture` / `--capture-bodies`
（NDJSON flowログ、bodyはbase64）とは独立で併用できる。

- ファイル名: `YYYYMMDDTHHMMSS.mmm_<service>.<method>.json`
  （ローカル時刻。例 `20261227T011424.118_talk.getProfile.json`）。
  同一ミリ秒で衝突したら `_2`, `_3`, ... の連番サフィックス。
  service はpath対応表（`/S4` talk、`/SQ1` square、`/RE4` relation
  等。未知pathは先頭セグメント由来の名前）。
- 内容: `{ at, host, path, service, method, status, durationMs,
  typed, args, result }`。宣言例外/app例外は `result` の代わりに
  `exception`。応答がthriftでない（上流エラー等）場合は
  `result: null` + `error`。args/result は typed変換（名前キー、
  enumは名前文字列）済みで、schemaが無い・変換に失敗したRPCは
  fidキー形式で `typed: false` が付く。binary fieldは
  `{ "$binary": "<base64>" }`、安全整数に収まらないi64は10進文字列。
  token類ヘッダは含めない（ヘッダ自体を保存しない）。
- 対象は passthrough / rewrite / mock いずれのthrift RPCも
  （保存内容は書き換え後の最終形）。`/enc` の内側は復号できない
  ため対象外。streaming経路（long-poll等）も対象外だが、
  `/PUSH/` のsync応答は `talk.sync` / `square.fetchMyEvents` として
  保存される（hook未設定でも変換器が観測専用で有効化され、
  フレームは無加工で流れる。`status: null`、argsは観測できた
  sign-on要求、dropされた応答は保存しない）。
- サイズ上限は無い。大きなresultもそのまま書く（応答は配信と並行に
  メモリへ保持される）ため、長時間の観測ではフォルダが急速に
  育ち得る。保存失敗（書き込みエラー等）でproxyは落ちない
  （fail-open。初回失敗はstderrへ、以降は `--log` 時のみ）。

### HTTP/2（下流終端、第1段階）

v0.8.0から下流（実アプリ側）ALPN `h2, http/1.1` が既定ON。CONNECT後・
TLS直接のどちらでも、h2で来た接続を終端して既存のflow単位処理
（passthrough / rewrite / mock振り分け / block / delay）に流す。
上流（実legy側）とmock backendは **HTTP/1.1へ翻訳** する
（第2段階で `/PUSH/` + streaming経路の上流h2化を予定。通常RPC・OBSは
h1上流のままにする想定）。flowログには下流の `httpVersion`
（`"2.0"` / `"1.1"`）が記録される。

- `/PUSH/` の全二重ストリームは下流h2 stream ↔ 上流h1 chunked
  全二重で中継する。streamのcancelは上流リクエストへ伝播する。
- h1↔h2変換では疑似ヘッダ（`:authority` 等からhostを導出）と
  connection系ヘッダ（`connection` / `transfer-encoding` / `te` /
  `trailer` / `upgrade` 等）を正規化し、flowのheadersにも疑似ヘッダは
  混ぜない。
- 実測（2026-12-27、ユーザー実機、h1降格時）: `/PUSH/1/subs` は
  h1でも即拒否されず、約236秒維持された1件があった一方、別の
  17件は全て502 `socket hang up` で、`durationMs` が全て
  120〜121秒に一致した（legy-us.aws 11件・legy-backup 6件、開始は
  約1.5秒間隔で並行）。proxy側timeoutは無効化済みのため、上流の
  120秒idleタイムアウトとみられる。h2のPINGに相当するkeepaliveが
  上流h1へ伝わらないため、アプリ側pingが来ず切られる可能性がある。
  236秒の1件は途中のsync活動でidleが延びた形と整合する。
  **第1段階（下流h2終端・上流h1）ではこの上流側idle切断は
  解消しない**（上流がh1のままではPINGを送れないため）。
  解消は第2段階の上流h2化による。
- 未検証: 実アプリがALPNで何を提示するか、h2終端を実アプリが
  受理するか（証明書pinningの有無を含む）は実機確認待ち。
  QUIC / HTTP/3 は範囲外で、UDP 443 DROPによるTCP/TLS fallback前提を
  維持する。

### /PUSH/ sync書き換え（hook `onSync` / `onPushFrame`、v0.9.0）

設計は `PUSH-REWRITE-DESIGN.md`。passthrough の `/PUSH/` ストリームを
フレーム単位で書き換えられる。Talk のイベントは type 4 push では来ず、
sign-on request（sync）の応答フレーム（type 3）で Operation 列として
届く。Square は `fetchMyEvents` の応答フレーム（type 3）と type 4 の
wakeup 通知（subscriptionId のみで、イベント本体は `/SQ1`
`fetchMyEvents` 再取得）で届く。

- **有効化条件**: hook に `onSync` / `onPushFrame` のどちらかがある
  場合のみフレーム変換器が挟まる。無ければ従来どおり pipe 素通し
  （遅延・互換性に影響なし）。preset とは独立で、**passthrough flow
  に対して効く**。all-mock 等で mock backend に寄る `/PUSH/` は
  対象外（mock backend 側の `/PUSH` 自体が未実装で、配送は
  `/SYNC4` / `fetchMyEvents` ポーリング）。
- 入口は config.js の `proxy.hook` か `--hook hook.mjs` の export
  （`onRequest` / `onResponse` と同居可）。型は `types/index.d.ts` の
  `ProxyHook` / `PushSyncContext` / `PushFrameContext`。
- `onRequest` / `onResponse` や rewrite ルールがあっても streaming
  path（`/PUSH/` `/SYNC4` `/P4`）を全バッファすることはなく、
  streaming 応答の書き換えはこの変換器経由のみ。宣言的 rewrite
  ルール（thriftSet 等）の list 要素指定は未対応で、書き換えは
  hook で書く。

```js
// config.js（--hook なら onSync / onPushFrame を export する形）
import { defineConfig } from "legy-mock-proxy";

export default defineConfig({
  proxy: {
    preset: "observe", // passthrough flow が対象
    hook: {
      async onSync(ctx) {
        if (ctx.service !== "talk") return; // Square は別形（下記）
        const resp = ctx.result.success?.operationResponse;
        if (!resp?.operations) return;
        // 応答ごと破棄: この sync 応答フレームをクライアントへ渡さない
        if (resp.operations.some((op) => op.message?.text === "drop-all")) {
          return null;
        }
        // 書き換え: in-place 変更がそのまま反映される
        for (const op of resp.operations) {
          if (op.message?.text) {
            op.message.text = op.message.text.replaceAll("foo", "bar");
          }
        }
        // drop: 配列から除去
        resp.operations = resp.operations.filter(
          (op) => op.message?.text !== "drop-me",
        );
        // 注入: 配列へ追加（既存 op の複製が無難。revision の整合は
        // 利用者責任で、message id 等も含め実物に合わせて調整する）
        // if (resp.operations[0]) {
        //   const base = resp.operations[0];
        //   resp.operations.push({
        //     ...base,
        //     message: { ...base.message, text: "injected" },
        //   });
        // }
      },
      async onPushFrame(ctx) {
        // type 4 の Square wakeup を破棄すると再取得が止まる
        if (ctx.frameType === 4 && ctx.serviceType === 3) return null;
      },
    },
  },
});
```

`onSync(ctx)` の ctx（type 3 sign-on 応答を再構成・decode したもの）:

| フィールド | 内容 |
| --- | --- |
| `host` / `path` | 接続先 host と `/PUSH/...` path |
| `service` | `"talk"`（serviceType 5 / 8）/ `"square"`（serviceType 3） |
| `serviceType` | sign-on request から観測した service 番号 |
| `requestId` | sign-on の requestId（接続内単調増加） |
| `request` | 観測できた場合の sign-on request 名前キー struct（Talk なら `lastRevision` / `count` 等）。観測できなければ `undefined` |
| `result` | 名前キー（typed）result。Talk は `sync_result`（`result.success.operationResponse.operations` / `fullSyncResponse` / `partialFullSyncResponse`）、Square は `SquareService_fetchMyEvents_result`（events の drop/注入・`syncToken` 改変も同じ形） |
| `raw` | 変換前の field id キー result |

`onPushFrame(ctx)` の ctx は生フレームで
`{ host, path, frameType, serviceType?, pushId?, payload: Buffer }`
（type 4 の `serviceType` / `pushId` は payload 先頭から読めた場合）。

戻り値規約（どちらも async 可、in-place 変更可）:

| 戻り値 | `onSync` | `onPushFrame` |
| --- | --- | --- |
| `undefined` | そのまま送出（`ctx.result` の in-place 変更は反映） | そのまま送出（`payload` の in-place 変更は反映） |
| オブジェクト / `Buffer`・`Uint8Array` | result 差し替えとして送出 | payload 差し替えとして送出 |
| `null` | この sync 応答を破棄（送らない） | このフレームを破棄（送らない） |

- `ctx.result` の変換規則は mock.on と同じ: ネスト・list 要素も
  再帰変換、enum は名前文字列（未知値は数値のまま）、binary は
  Buffer、i64 は number|bigint。スキーマに無い field id は数字キー
  併記で保持され、残せばそのまま wire へ戻る。E2EE chunks を含む
  message は本文が暗号文のため、書き換え可能なのはメタデータ
  部分のみ（chunks 自体は無加工で保持）。
- **revision の整合は利用者責任**。op を落とす/差し込むと
  クライアントの次回 sign-on の `lastRevision`（Square は
  `syncToken`）がその値で進み、**偽 revision の注入は実イベントの
  取りこぼしや gap 誤検出に直結する**。注入 op の revision を
  既存最大値に合わせる等のヘルパーは置いていない。
- Talk 応答は TMoreCompact（Huffman 圧縮系）の場合がある。
  decode して**書き換えた応答は TCompact で再送出**する（フレームは
  payload 上限に合わせて再分割し、元の分割位置とは一致しない。
  クライアントは連結するだけなので分割位置は任意）。**無変更の
  応答は元のバイト列のまま**流れるため、無損失性が保たれる。
  Square 応答は TCompact 前提。
- **fail-open**: フレーム/thrift の decode 失敗（TMoreCompact でも
  TCompact でも読めない応答は hook を呼ばず元バイト列のまま）、
  hook の例外、再構成後 thrift が 8 MiB（REWRITE_LIMIT）超の
  場合は、その応答/フレームを無加工で流してログに残す（切断
  しない）。フレーム境界が壊れて再同期できない接続は、以降
  生 pipe に降格して素通しを続ける。ping/ack 等の制御フレームと
  未知 type は無加工で即流し、**フレーム順序は保持**される
  （type 3 処理中の ping も追い越さない）。
- ログ: `--log` は PUSH 接続開始時に1行、以降 **sync 応答ごとに
  即時1行**（service、operations 件数、revision 範囲、書き換え
  有無）を出す。flowLog は接続単位に集約（frames/bytes/rewritten
  等のカウンタ）し、**書き換えが発生したフレームのみ個別記録**
  する（admin `/__proxy__/flows` の保持上限をフレームで埋めない
  ため）。capture は書き換え後を正とし、changed に変更種別を記録。
- **未検証**（実機/実アカウント確認待ち）:
  - TCompact で再送出した Talk 応答を実アプリが受理するか
    （linejs は TMoreCompact 失敗時に TCompact へフォールバック
    するので読める想定）。
  - 実 TMoreCompact 応答の実物での decode（テストベクタは
    linejs 側の形式から生成した自己完結検証のみ）。
  - 上流 h1 の 120秒 idle 切断は**未解消**。実測（2026-12-27）で
    17件が 120〜121秒で切断、236秒維持されたものが1件あった
    （上記「HTTP/2」節）。上流 h2 化は第2段階で、それまでは
    長寿命 PUSH 接続が約120秒周期で切断・再接続を繰り返し得る
    （切断中の欠落は再接続後の sync で補完される前提）。

## admin API（proxy、loopbackのみ）

```
GET  http://127.0.0.1:8918/__proxy__/health
GET  http://127.0.0.1:8918/__proxy__/rules
POST http://127.0.0.1:8918/__proxy__/rules    { defaultAction, rules }
POST http://127.0.0.1:8918/__proxy__/preset   { preset: "all-mock" }
GET  http://127.0.0.1:8918/__proxy__/flows?limit=100
POST http://127.0.0.1:8918/__proxy__/replay   { target: "mock"|"upstream", limit }
```

flowログの token類（`x-line-access` 等）は既定でマスク。

## Android 側手順

1. CA生成と export:
   ```sh
   node bin/legy-mock-proxy.mjs ca init
   node bin/legy-mock-proxy.mjs ca export   # ~/.legy-mock-proxy/export/<hash>.0
   ```
2. root で system trust store へ導入する。user store だけではアプリが
   信頼しない場合があるため system store 前提。
   - Android 13以前: `/system/etc/security/cacerts/<hash>.0` へ配置
     （所有者 root:root、権限 0644、SELinux context
     `u:object_r:system_file:s0`）。
   - Android 14以降: APEX conscrypt store（`/apex/com.android.conscrypt/cacerts/`）
     が使われるため、Magisk モジュール方式か、起動時に tmpfs を
     bind mount して既存CA + 独自CAを載せる方式が必要。
   - 再起動後、ブラウザで proxy 経由 HTTPS が警告なしで開くことを確認。
3. 入口方式を選択（優先順位 hosts上書き > transparent > CONNECT）:
   - **hosts上書き（推奨）**: 端末 `/etc/hosts` で対象hostを proxy IP へ。
     アプリは 443 へ接続するので proxy 側 443 で受けるか
     `iptables REDIRECT 443 -> 8943` する。
     ```
     192.168.x.x  legy-jp.line-apps.com legy.line-apps.com legy-backup.line-apps.com
     192.168.x.x  gf.line.naver.jp obs.line-apps.com
     ```
   - **transparent**: 端末 `iptables -t nat OUTPUT -p tcp --dport 443 -j REDIRECT --to-ports <proxy>`
     で全TLSを寄せ、SNIで判別。allowlist外は tunnel ルールにしておく。
   - **Wi-Fi proxy（CONNECT）**: Wi-Fi設定で proxy host:8918 を指定。
     アプリが system proxy を尊重するかは未検証。
4. **Private DNS を無効化**（DoTは hosts を迂回しないが検証条件を揃える。
   アプリ内DoHがあると hosts が迂回される）。
5. **QUIC (UDP 443) を DROP** して TCP/TLS へ fallback させる
   （proxyできない。通話の PLANET UDP は対象外）。
6. LINE アプリを再起動し、`observe` プリセットで flow が見えるか確認。
   証明書提示直後の切断が続く host は pinning 疑いとして自動で
   tunnel へ fallback し、flowログに `tunnel-fallback` と残る。
   **pinning回避そのものは実装範囲外。**
7. 目的に応じて hybrid / カスタムルールへ切り替える
   （admin APIで実行時切替可）。

上流解決は hosts汚染回避のため DoH（既定 1.1.1.1 dns-json）で行い、
SNI/Host は元のhostのまま送る。ALPNは下流 `h2, http/1.1`（既定ON）、
上流は http/1.1 のみ（第1段階。第2段階で `/PUSH/` 等の上流h2化を予定）。

## mock backend（全mock / linejs-app 用）

plain HTTP `http://127.0.0.1:8917`。linejs-app からは base URL として
これを渡し、ブックマークレット起動ページは `http://127.0.0.1:8917/sn`
（同一オリジン。CORSヘッダは付けない）。

- エラーページ再現: `GET /sn` `/eg` `/ext/note/nt` → 400 nginx風HTML、
  `/hm` → 400、`/api/v3p/rs` `/api/v4p/rs` `/api/v3/TalkService.do` →
  404 `NOT ALLOWED`。CSP/X-Frame-Optionsなし。
- Thrift RPC: `/S4` `/SYNC4` `/P4` `/RE4` `/acct/lgn/sq/v1`
  `/EXT/auth/tokenrefresh/v1` 等。QRログイン（legacy opaque token /
  Token V3 両経路、deviceで切替）、emailログイン（loginZ/loginV2）、
  getProfile、friends/chats/履歴、sendMessage、既読、react、unsend、
  sync。E2EEメッセージ1件（chunks付き、復号はlinejs担当）を含む。
  非友達ユーザーseed（`NON_FRIEND_MID`、v0.6.1）は `getContact` /
  `getContacts` / `getContactsV2` / `getContactsV3` でのみ引け、
  `getAllContactIds` / `getUserFriendIds` / チャット一覧には出ない
  （プロフィールポップアップの非友達表示QA用。未知midは応答から欠ける）。
  user ticket / 友達追加: Talk `/S4` `generateUserTicket`
  （`expirationTime` / `maxUseCount` をecho、再発行でid変化）+
  Relation `/RE4` `findContactBySearchIdOrTicketV3`
  （searchIdはseed userid照合、ticketは発行済みticket照合 →
  `GetContactV3Response`、`friendDetail` は未追加なら `notFriend`、
  不明は例外）+ `addFriendByMid`（非友達seedをfriendsへ移動し
  `getUserFriendIds` / `getContactsV3` / `getAllContactIds` に反映、
  再追加は冪等、不明midは例外、`trackingMeta` のfid/hintと
  `reference` は `/__mock__/requests` に残る）。seed ticket
  `mock-user-ticket-1` と発行ticketはどちらも非友達seedへ解決する
  ので、生成→解決→追加の一周QAが通る（実サーバーでは自分のticketは
  自分へ解決するはずで、これはmockの都合。旧ticketの無効化有無・
  `expirationTime` の単位は未検証）。`addFriendByMid` はtyped
  schema登録済み（`re4.addFriendByMid`）、
  `findContactBySearchIdOrTicketV3` は linejs-types にschemaが無い
  ためhandlerではfid形式のまま。
- LEGY `/enc`: mock鍵ペアで復号・暗号化応答。公開鍵は
  `GET /__mock__/legy-public-key`。**無改変linejsはLINE公開鍵へ暗号化する
  ため復号できず、実サーバー同様に空404を返す**（mockクライアントは
  `src/client-fetch.mjs` の `createMockFetch(baseUrl, { legyPublicKeyPem })`
  を使い、linejs側は `legy: { encrypted: false }` にすること）。
- Square RPC `/SQ1`: `getJoinedSquares` / `getJoinedSquareChats` /
  `getSquareChatMembers`（continuationTokenページング付き）、
  `fetchSquareChatEvents`（BACKWARD履歴は syncToken カーソル
  `mock-sq-before-<messageId>`、FORWARDはイベントログ）、
  `fetchMyEvents`（syncToken/continuationToken/limit。syncTokenなしは
  先頭から再生し、`NOTIFIED_CREATE_SQUARE_MEMBER` /
  `NOTIFIED_CREATE_SQUARE_CHAT_MEMBER` から参加中Square/SquareChatを
  再構成できる bootstrap 仕様。linejs-appは `getJoinedSquares` /
  `getJoinedSquareChats` を呼ばない）、
  `sendMessage` / `markAsRead` / `reactToMessage` / `unsendMessage`
  （+ `getSquare` / `getSquareChat` / `getSquareMember` /
  `destroyMessage`）。seedは参加中Square 2件（`s...`）+ 招待ticket
  から参加できる未参加Square 3件（joinMethod NONE/APPROVAL/CODE）、
  SquareChat 参加中3件+未参加3件
  （`m...`、未読・既読数・リアクション付き履歴）、メンバーは自分含め
  `p...` の squareMemberMid。送信・既読・リアクション（MUTATE_MESSAGE）・
  取り消し（NOTIFIED_DESTROY_MESSAGE）は状態とイベントログに反映され、
  `fetchMyEvents` / `fetchSquareChatEvents` で新着として取れる。
  例外は SquareException 形式（404 NOT_FOUND 等）。
- プロフィール/グループ/Square管理（v0.5.15）: Talk `/S4`
  `updateProfileAttributes`（部分更新。PICTURE削除含む）+
  OBS `POST /r/talk/p/<mid>`（アイコン、`getProfile.picturePath`へ反映）、
  グループ `inviteIntoChat` / `cancelChatInvitation` /
  `acceptChatInvitation` / `rejectChatInvitation` /
  `deleteSelfFromChat` / `deleteOtherFromChat` /
  `reissueChatTicket`（旧ticket無効化）/ `findChatByTicket` /
  `acceptChatInvitationByTicket`（seed: 参加中グループに
  `invitationTicket`、招待中グループは `getAllChatMids.invitedChatMids`
  のみに出る）。Square `/SQ1` `updateSquareMember` /
  `updateSquareMembers`（`updatedAttrs` のみ適用。表示名・
  MEMBERSHIP_STATEでのBAN/解除・ROLEでの共同管理者指定/解除）/
  `searchSquareMembers`（state/roles絞り込み・continuationToken・
  totalCount）/ `approveSquareMembers` / `rejectSquareMembers` /
  `leaveSquare` / `leaveSquareChat` / `getInvitationTicketUrl` /
  `inviteToSquare`（招待者は JOIN_REQUESTED になり承認で参加）/
  `createSquare`（`{reqSeq, square{name,desc,searchable,joinMethod,
  categoryId,...}, creator{displayName}}` →
  `{square,creator,authority,status,featureSet,noteStatus,
  squareChat,squareChatStatus,squareChatMember,
  squareChatFeatureSet}`。作成したSquare・ADMINのcreator・
  Square名のSQUARE_DEFAULTチャットが状態に materialize し、
  `getJoinedSquares` / `getJoinedSquareChats` / 招待ticket解決に
  出て、`fetchMyEvents` には `NOTIFIED_CREATE_SQUARE_MEMBER` +
  `NOTIFIED_CREATE_SQUARE_CHAT_MEMBER` が載る。CODEでコード未指定
  の場合はmockコードを生成しcreator（ADMIN）に見せる。空名・
  不正joinMethodは ILLEGAL_ARGUMENT）/
  `joinSquare` / `findSquareByInvitationTicketV2` /
  `getSquareAuthority` / `getSquareEmid` + OBS
  `POST /r/g2/member/<squareMemberMid>`（Square内アイコン）。
  seedに JOIN_REQUESTED 2人・BANNED 1人・CO_ADMIN 1人
  （参加中memberCountには数えない）。`getConfigurations` の
  configMap に `function.square.left_square_members_webview.scheme`
  （mock LIFF URL）を含む。
- オープンチャット参加方式（joinMethod 3種）: ticket参加可能seedは
  NONE `mock-square-ticket-joinable` / APPROVAL
  `mock-square-ticket-approval`（質問文「参加理由を教えてください
  （モック）」が `square.joinMethod.value.approvalValue.message` に
  載り、`joinSquare` の回答は `joinMessage` に保存され
  JOIN_REQUESTED）/ CODE `mock-square-ticket-code`（正コード
  `mock-join-code`。プレビューにコード自体は載せず type のみ。
  `checkJoinCode` が joinToken を発行し、`joinSquare` の
  `codeValue.code` に joinToken（単回使用）か正コードで JOINED、
  不正は FORBIDDEN）。
- SquareBot RPC `/BP1`: `getSquareBot`（`{botMid}` →
  `{squareBot:{botMid,active,displayName,profileImageObsHash,
  iconType,lastModifiedAt,expiredIn}}`）。seed bot 1体
  （`v...`「お知らせBot（モック）」）がメイン雑談に発言1件を持ち、
  `fetchMyEvents` bootstrap で `NOTIFIED_ADD_BOT` も再生される
  （botは SquareMember ではないので `getSquareChatMembers` には
  出ない。名前/アイコンは `getSquareBot` でのみ解決）。
  `profileImageObsHash` はダミーhash（`mock-square-bot-icon-1`。
  実CDNでは404、URL生成の確認用）。未知botMidは BotException
  `BOT_NOT_FOUND`（実形式未検証、enum名は linejs-types 由来）。
  request log（`/__mock__/requests`）に `{rpc:"getSquareBot",
  path:"/BP1", botMid}` が残る。
- note mock: channel token発行 `issueChannelToken` /
  `approveChannelAndIssueChannelToken`（`/CH4`）。戻り値の field1
  `token: "mock-channel-token-<channelId>"` と field5
  `channelAccessToken: "mock-channel-access-token-<channelId>"` は
  別値で、note REST の認証は channelAccessToken の方を使う。
  グループnoteは **実測で vyline 形式が正**（HOMEチャンネル
  `1341209850` の channelAccessToken + `homeId` クエリ +
  `/ext/note/nt/api/v57/{post,comment,like}/...json` で実サーバー
  一覧が code 0。旧形式 NOTE=`1655599932` + token + `chatMid` は
  code 401 だったため mock でも弾く）。endpointは
  `post/list.json?homeId=&sourceType=GROUPHOME&likeLimit=&commentLimit=&showVideoPostsOnly=&postLimit=`
  （GET、応答 `result:{homeInfo:{homeId},posts:[{post:{postInfo,contents}}]}`
  新しい順。空なら実測通り `posts` 省略で homeInfo のみ）/
  `post/get.json?homeId=&postId=`（GET、`result:{post:{postInfo,contents}}`）/
  `post/create.json?homeId=&sourceType=GROUPHOME&ruid=`
  `{postInfo:{readPermission:{homeID,type:"ALL",gids:[]}},contents:{text,...},sourceType:"GROUPHOME",relatedContents:{}}` /
  `post/update.json?homeId=` `{postInfo:{postId,editableContents:["ALL"],readPermission:{homeID}},contents:{text,...}}` /
  `post/delete.json?homeId=&postId=`（bodyなし、`result:{deleted:true}`）/
  `comment/getList.json?contentId=&homeId=&sourceType=GROUPHOME_END`（GET、
  `result:{comments:[{commentId,contentId,commentText,createdTime,authorMid,authorName}]}` 古い順）/
  `comment/create.json?sourceType=GROUPHOME_END&homeId=`
  `{commentText,contentId,contentsList:[]}`（`result:{comment:{...}}`）/
  `like/create.json?homeId=` `{sourceType:"GROUPHOME_END",likeType:"1003",contentId}` /
  `like/cancel.json?homeId=&sourceType=GROUPHOME_END&contentId=`（bodyなし。
  いいね・取消とも冪等で `result:{post:{...}}` を返す）。
  `contents.text` は内部 title/body へ分割（最初の行=title、残り=body、
  空行区切り想定、1行のみなら body 空）して保持し、返す text は
  `title+"\n\n"+body`（どちらか空ならある方）で再構成する。
  postInfo は `{postId,homeId,createdTime,updatedTime,authorMid,
  authorName,likeCount,likedByMe,commentCount,readPermission,
  editableContents}`、contents は `{text,textMeta:[],sticonMetas:[],
  contentsStyle,stickers:[],locations:[],media:[]}`。
  **author/count 系フィールド名（postInfo の authorMid 等とコメント形）は
  実サーバー未検証の plausible 形**（実測済みなのは空一覧の
  homeInfo のみ形状と認証・endpoint 形式）。
  Square noteは `/sn/api/v57/...` 配下の **APK形式**（2026-12-21
  APK調査。**実サーバー未検証**。グループと同一Note APIで、homeIdの
  先頭文字で宛先が切り替わる。認証は
  `mock-channel-access-token-1657618623`）。homeIdは Square本体mid
  （`s...`）で、SquareChat mid（`m...`）ではない。endpointは
  `post/list.json?homeId=&sourceType=SQUARE_POST_LIST&likeLimit=0&commentLimit=0&postLimit=`
  （GET、応答 `result:{feeds:[{post:{userInfo,postInfo,contents}}]}`
  新しい順。空は `feeds:[]` と仮定）/
  `post/get.json?homeId=&postId=&likeLimit=-1&commentLimit=-1`
  （GET、`result:{feed:{post:{...,comments,statisticInfo}}}`）/
  `post/create.json?homeId=&sourceType=SQUARE_POST_LIST&ruid=`
  `{postInfo:{readPermission:{homeID,type:"ALL",gids:[]}},contents:{text,...},sourceType,relatedContents:{}}` /
  `post/update.json?homeId=&sourceType=SQUARE_POST_LIST`
  `{postInfo:{postId,editableContents:["ALL"],readPermission:{homeID}},contents:{text,...}}` /
  `post/delete.json?homeId=&postId=`（APKはGET。mockはグループと同じ
  legy gateway形式 POST + `x-lhm: GET`、bodyなし、`result:{deleted:true}`）/
  `comment/getList.json?homeId=&contentId=`（GET、actorId/scrollId/limitは
  受理して無視。`result:{comments:[{commentId,commentText,contentsList,userInfo,postId,liked,likeCount,createdTime}]}` 古い順）/
  `comment/create.json?homeId=&sourceType=POST_END&ruid=`
  `{commentText,contentId,contentsList:[]}`（`result:{comment:{...}}`）/
  `like/create.json?homeId=&sourceType=POST_END&ruid=`
  `{contentId,likeType:"1003"}` /
  `like/cancel.json?homeId=&sourceType=POST_END&contentId=`（APKはGET。
  mockは POST + `x-lhm: POST`、bodyなし。いいね・取消とも冪等で
  `result:{post:{...}}`）。post内はグループと同じ実形
  （userInfo/postInfo/contents、authorは squareMemberMid）。
  sourceTypeは一覧の `SQUARE_POST_LIST` のみAPK確定で、作成/編集の
  `SQUARE_POST_LIST` とコメント/いいねの `POST_END` は推測
  （linejsと対で固定し、mockは不一致を400で弾く）。旧フラット形式
  （`chatMid` クエリ / `{chatMid,title,body}` ボディ）は廃止。
  両側とも認証は `X-Line-ChannelToken: mock-channel-access-token-...`
  必須（field1 token や旧チャンネルは401 JSON）。応答 envelope は
  `{code:0, message:"success", result:{...}}`。未知の homeId/post は
  `{code:<status>, message, result:null}` のエラー envelope
  （401/400/404、HTTP status = code）。noteリクエストは request log
  （`/__mock__/requests`）に `{noteApi, square, method, lhm, homeId,
  sourceType, hasRuid, bodyKeys}` で残る（tokenは含まない）。
  `GET /sn` と `GET /ext/note/nt` 自体は従来通りエラーページ。
  seedはグループchatに3件（うち1件メディアのみ）、Square本体
  （モック開発スクエア）に2件、コメント・いいね付き。
- album mock: `/ext/album/...` REST JSON（チャンネル `1375220249` の
  channelAccessToken + `X-Line-Chat-Id`、HTTP POST + `x-lhm`、
  `{code,message,result}` envelope。**vyline観測形式で実サーバー未検証**）。
  全アルバム一覧 `/moa/v2/albums`、チャット別一覧・preview・作成
  （`modifyDuplicateTitle` 対応）・名前変更・削除・共有（記録のみ、
  トークへ投稿しない）・メディア一覧/追加/削除。seedはグループに
  アルバム2件（メディア3件付き+空）。メディア実体はOBS
  `svc=album`/`sid=a|v`: ULはクライアント生成oidを保持
  （`POST /r/album/{a,v}/<oid>`）、DLは `POST /oa/r/album/...` と
  `GET /r/album/a/<oid>/m1200` 両対応。いいねAPIは未発見のため無し。
- shop RPC `/TSHOP4`: `getOwnedProductSummaries` / `getProductByVersion`
  （所有スタンプ2パッケージ+LINE絵文字1パッケージのseed。
  結果構造体がlinejs-typesのthrift defに無いため数値fid形状。
  **実サーバーのwire形状は未検証**）。
- 履歴seed: Talk（佐藤 花）・Square（メイン雑談）に各120件の履歴+
  メンション（MENTION）・replacee（REPLACE）・Flex（contentType 22、
  悪意ある例含む）seed。Talkは `getPreviousMessagesV2WithRequest`、
  Squareは `fetchSquareChatEvents` BACKWARDで全件遡れる。
  グループ中盤（最終メッセージ・未読は不変）に CONTACT
  （contentType 13: 友達形 / 非友達形 `NON_FRIEND_MID` / vCard形）と
  RICH（contentType 17: 基本=canvas+draw+web listener /
  `javascript:` linkUri / sendMessage+postback / 壊れた
  `MARKUP_JSON` / `ALT_TEXT` のみ）seedもある。RICH画像URL
  （`DOWNLOAD_URL` / `MARKUP_JSON` の `imageUrl`）はmockサーバーの
  baseUrlへ置換されて `/mock/rich/*`（1x1 PNG）に到達するが、
  **http**（`http://127.0.0.1:<port>/mock/rich/...`）なので、
  httpsのみ許可するクライアント側画像ポリシーとは衝突する
  （その場合はフォールバック表示のQAになる）。
- compact送信 `/CA5`（平文）/ `/ECA5`（E2EE）。
- OBS: `POST /r/{talk,g2}/m/reqseq`（平文メディア、メッセージ作成）、
  `POST /r/talk/m/<id>`（予約IDへ添付）、
  `POST /r/talk/{emi,emv,ema,emf}/<tempId>`（E2EE暗号文を不透明保存、
  `__ud-preview` / `__ud-hash` sidecar付き、x-obs-oidは数値ID）、
  `GET /r/{talk,g2}/m/<id>[/preview|/object_info.obs]`、
  `GET /r/talk/{emi,emv,ema,emf}/<oid>` ダウンロード
  （Range 206 / HEAD対応）。スタンプ/画像プレースホルダ
  `GET /stickers/*`（1x1 PNG、`<img>` 用）。
- encrypted access token: Talk RPC `acquireEncryptedAccessToken`
  （`/S4`、引数 `featureType`: 1=`OBS_VIDEO` / 2=`OBS_GENERAL` /
  3=`OBS_RINGBACK_TONE`）が実形式 `<ttlSeconds>\x1e<token>` で発行
  （既定ttl 3600秒、トークンは `mock-encrypted-access-<featureType>-<hex>`）。
  OBS（`/obs/*`・`/r/*` のupload/download）は公式クライアント同様、
  通常authTokenを401で拒否する。認証は二択:
  `x-line-channeltoken: mock-channel-access-token-...`（channel token経路。
  ある場合はそちらだけを検証し `x-line-access` は無視）か、
  `x-line-access: <発行済み・未失効・期限内のencrypted token>`
  （通常経路は `OBS_GENERAL`、 `playback.obs` は `OBS_VIDEO` で
  `Cookie: la=<token>` も可）。未発行・失効・期限切れ・用途違いは401。
  例外はseedオブジェクト（`mock-image-1` / `mock-square-image-1` /
  `mock-file-1`）のダウンロードのみで、`<img>` 直接取得（ヘッダを
  付けられない）でのseed画像表示QAのため認証不要にしている。
  実行時アップロード分は全て認証必須。トークン実値はログ・admin API
  ともに出力しない。
- LIFF: `/LIFF1` issueLiffView mock（view.url=`/liff-app/<liffId>`、
  mockトークン群・scopes。`mock-consent-required` は
  CONSENT_REQUIRED例外）、テストLIFFページ `/liff-app/<liffId>`
  （hashトークン読取・getProfile/sendMessages fetch・
  window._liffブリッジ呼び出し。遷移トリガーとして
  `liff://` 同一アプリ（`#liff-scheme-link` /
  `#liff-scheme-assign`、無視される）・別アプリ
  （`#liff-scheme-link-other`）と、オープンチャット作成への
  `line://square/createSquare?octid=mock-ref`
  （`#line-scheme-link` / `#line-scheme-assign`。octidは固定
  ダミー）を持つ）、api.line.me代替
  `/mock-api/v2/profile`・`/mock-api/message/v3/share`
  （Bearer mockトークン必須、送信はadmin stateのliffSharesに記録）。
- mockログイン情報: QR PIN `123456` /
  email `mock@example.invalid` + `mock-password`（pincode `114514`）。
  tokenは `mock-legacy-token-...` / JWT `alg:none` + `mock:true` で
  mockと分かる形式。

### mock管理API

```
GET  /__mock__/health
GET  /__mock__/state            profile/friends/chats/messages/squares/
                                squareChats/squareMembers/squareBots/
                                squareMessages/notes/revision
GET  /__mock__/requests         直近のリクエスト/RPCログ
GET  /__mock__/legy-public-key  { publicKeyPem }
POST /__mock__/reset
POST /__mock__/inject-message   { from?, to?, text, contentType?, e2ee? }
POST /__mock__/inject-square-message { from?, to?, text, contentType? }
                                Square新着注入（to=squareChatMid、fromは
                                squareMemberMid か user mid）
POST /__mock__/inject-unsend    { to?, messageId?, square? }
                                送信取消注入（Talk 65 / Square 5。
                                to=chatMid/squareChatMid、messageId
                                省略時は最新。履歴には本文クリア済み
                                （Squareは state=UNSENT）で残る）
POST /__mock__/inject-square-read { from?, to?, messageId? }
                                Square既読注入（NOTIFIED_MARK_AS_READ。
                                from=既読者 squareMemberMid か user mid、
                                省略時は自分以外の先頭メンバー。
                                messageId省略時は最新メッセージまで。
                                対象メッセージの readCount も増える）
POST /__mock__/force-refresh    次の/S4で MUST_REFRESH_V3_TOKEN を1回返す
GET  /__mock__/qr-login         QRログイン制御の現在値
                                { mode, pinMode, longPollingMaxCount,
                                longPollingIntervalSec, pending:{qr,pin},
                                armed:{qr,pin}, counts:{checkQrCodeVerified,
                                checkPinCodeVerified, aborted} }
                                （stateにも qrLogin として入る）
POST /__mock__/qr-login         { mode?, pinMode?, longPollingMaxCount?,
                                longPollingIntervalSec? }
                                mode/pinMode は checkQrCodeVerified /
                                checkPinCodeVerified の承認方式:
                                "immediate"（既定、即承認）/ "manual"
                                （approveまで保留）/ "expired"（毎回
                                Timeout例外 status=408。linejsは
                                longPollingMaxCount 回で TimeoutError）。
                                longPolling* は createQrCodeForSecure の
                                戻り値（既定 12 / 1秒。小さくすると
                                期限切れを速く再現できる。manual待ちは
                                intervalSec を長めに）。nullで既定へ戻す。
                                immediate/expired への切替は保留中チェックを
                                それぞれ承認/Timeoutで解放する
POST /__mock__/qr-login/approve { target?: "qr"|"pin"|"both" }（既定both）
                                保留中チェックを承認して解放。保留が無い
                                場合は次のチェック1回分を武装（armed）する
                                （QR読み取り待ち中断・期限切れ再発行QA用。
                                中断時は保留が消え、requestsログの該当行に
                                outcome:"aborted" / aborted:true が残る。
                                通常時も outcome は immediate/approved/
                                timeout、保留中は pending:true）。
                                reset で制御状態も初期化され、保留中
                                チェックは Timeout で解放される
GET  /__mock__/encrypted-access-tokens
                                { ttlSeconds, issueCount, issued[] }
                                （issuedは featureType/issuedAt/ttlSeconds/
                                revoked/expired のみ、トークン値は出さない。
                                stateにも要約 ttlSeconds/issueCount/
                                activeCount が入る）
POST /__mock__/encrypted-access-token-ttl { ttlSeconds }
                                以後の発行ttlを変更（0=即期限切れ発行、
                                null=既定3600へ戻す）
POST /__mock__/revoke-encrypted-access-tokens { featureType? }
                                発行済みを失効（OBS 401→再発行リトライ検証用）
```

Node から linejs で接続する例（テスト参照）:

```js
import { createMockFetch } from "./src/client-fetch.mjs";
// linejs: endpoint "legy-mock-proxy.local", fetch: createMockFetch(baseUrl),
//         legy: { encrypted: false }
```

## 型チェック（JSDoc + linejs-types）

runtime依存はゼロのまま、`@evex-dev/linejs-types`（dependenciesに
あるが `import type` のみで実行時は読み込まない）をJSDocの型として使う。
内部struct型は `src/types.mjs` に集約し
（`MockMessage` / `MockSquare` / `MockNote` 等、linejs-types の
`Message` / `Square` / `Profile` 等を基に内部都合の差分を明記）、
seed・server の struct生成と RPCハンドラ、thrift codec の入出力に
`@param` / `@returns` / `@typedef {import(...)}` を付けている。
エディタ補完は `tsconfig.json`（`src/` + `bin/` を include）で効く。

```sh
npm install        # 依存（型のみ）とdevDependencyを取得
npm run typecheck  # tsc --noEmit（allowJs + checkJs）
```

`strict` は現時点では無効（既存JSへの後付けのため）。checkJs は
型を付けた箇所の形状不整合を検出する。`test/` は linejs の
TypeScript ソースを直接 import するため typecheck 対象外。

## テスト

```sh
npm test
```

実サーバー・実アカウントには接続しない自己完結構成。上流役に別インスタンスの
mockを立て、curl `--cacert` / Nodeクライアントを proxy 経由で通し、
passthrough・部分mock・thrift field書き換え・tunnel・pinning fallback・
admin切替を検証する。HTTP/2は `test/http2.test.mjs` で、CONNECT後
socketを `http2.connect` の `createConnection` に渡すh2クライアントから
thrift passthrough（flow `httpVersion="2.0"`）・rewrite・mock振り分け・
`/PUSH/` 全二重のh1上流中継・h1回帰（`httpVersion="1.1"`）・
ヘッダ正規化（connection系除去、`:authority` host導出）・cancel伝播・
`onResponse` 設定時もstreaming応答が逐次届くこと・`--log` の
streaming開始行を検証する。`/PUSH/` sync書き換えは上流役に素の
httpサーバを置き、フレームの分割・結合、type 3 再構成・再分割、
`onSync` での書き換え/drop/注入/応答破棄、type 4 wakeup 破棄、
ping 素通し・順序保持、decode 失敗・hook 例外時の fail-open、
TMoreCompact decode → TCompact 再送出、無変更時の元バイト列保持を
検証する。linejs結合テスト（QR/emailログイン、profile〜送信〜
新着、`/enc` 経由、token refresh、OBS、compact送信、Square RPC一式、
channel token発行〜note REST一式、proxy経由の Square/note）も含む。

## 安全ガード / 既知の制限

- bindは LAN/localhost のみ想定。インターネットへ公開しないこと。
  `--allow` で端末IPに絞れる。admin APIは loopback のみ
  （+ 任意でトークン）。
- proxyは token と平文（E2EE・実 `/enc` 内側を除く）を見る立場になる。
  CA秘密鍵（`~/.legy-mock-proxy/ca-key.pem`、0600）とキャプチャの保管に注意。
- 未検証: LINEアプリの pinning 有無、system proxy 尊重の有無、
  実アプリのALPN提示と下流h2終端の受理（いずれも実機確認待ち）。
  h1降格時の `/PUSH/1/subs` は上流120秒idleタイムアウトとみられる
  切断が実測されており、第1段階（上流h1）では解消しない
  （上記「HTTP/2」節）。`/PUSH/` sync書き換えの TCompact 再送出を
  実アプリが受理するか、実 TMoreCompact 応答の decode も未検証
  （上記「/PUSH/ sync書き換え」節）。
- 通話（PLANET UDP）と QUIC / HTTP/3 は対象外。上流TLS
  フィンガープリントは実アプリと異なる。
- mock backend: call/timeline/LIFF なし、Squareは上記RPCのみ
  （スレッド・announcement・SquareChat作成/削除等は
  NOT_IMPLEMENTED）、
  note REST契約は実サーバー未検証、group E2EE鍵は
  `E2EE_RETRY_PLAIN`、状態はメモリ内のみ。mock backend自体の
  push `/PUSH` 配信は未実装で sync polling を使う（proxyの下流h2
  終端・上流h1中継とは別）。
