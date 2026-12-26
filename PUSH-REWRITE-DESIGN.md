# /PUSH sync書き換え 設計書

> 実装済み: v0.9.0（2026-12-27）。§7の決定点8件は全て推奨採用。
> 前提更新: v0.8.0で下流h2終端（ALPN h2/http1.1、上流h1翻訳）、
> streaming全バッファ除外、--log開始行は実装済み。フレーム変換器は
> transport非依存で下流h2/h1両経路で効く。実測: h1上流では/PUSH/が
> 120秒idleで切断（17件120〜121秒）、236秒維持1件。上流h2（第2段階）
> で解消予定で、本実装では未解消。ctx.result/requestはstruct全体
> （`result.success.operationResponse.operations`）。

legy-mock-proxy v0.7.0（`d65b641`）の次段階として設計した。MITM proxy 経由の `/PUSH/`
ストリームを素通しでなく、フレーム単位で sync イベント（Talk Operation 列 /
Square イベント）を書き換えられるようにする。

現行は `src/proxy.mjs:16` の `STREAMING_PATHS` に `/PUSH/` が含まれ、
リクエストはバッファせず pipe、応答も rewrite/hook が無ければ pipe 素通し。
ただし応答側の bufferable 判定（proxy.mjs:449-453）に streaming 除外が無く、
`hook.onResponse` や response rewrite ルールがあると chunked の PUSH 応答を
接続終了（または 8MiB 超過）まで全バッファしてしまう。現状のままでは
PUSH 書き換えはハングする（bufferable判定のstreaming除外はv0.8.0で実装済み）。未確定点は末尾に選択肢+推奨。

## 1. /PUSH/ の実形式（調査結果）

正本は linejs（browser-standard `7cd5679`）の push 実装。APK census 資産に
フレーム形式レベルの記述は無い。

### 購読とフレーム

- `POST https://{endpoint}/PUSH/1/subs?m={bitmask}`。`m` は service 番号
  `s` に対し `1 << (s-1)` の OR。既定購読 `[3, 8]` で `m=132`
  （`packages/linejs/base/push/connManager.ts:28-32,184-209`）。
- リクエスト・レスポンスとも終わらない全二重ストリーム（fetch body に
  ReadableStream + `duplex:"half"`、`base/push/conn.ts:141-150,225-245`）。
- フレーム形式（両方向共通）:

  ```
  [u16be payloadLen][u8 frameType][payload × payloadLen]
  ```

  境界は HTTP chunk / h2 DATA フレームと無関係で、任意位置で分割・結合
  され得る。payload 上限は u16 幅から 65535byte。

| type | 方向 | 意味 | payload |
|---|---|---|---|
| 0 | C→S | status | `[0, FLAG=0, pingInterval=30]` 3byte（各byte意味未解明） |
| 1 | S→C | ping | `[pingType][u16be pingId]`。pingType=2（ACK必須）のみ実装 |
| 1 | C→S | ping ack | `[1][u16be pingId]` |
| 2 | C→S | sign-on request | `[u16be requestId][u8 serviceType][u8 0][u16be thriftLen][thrift]` |
| 3 | S→C | sign-on response | `[u16be (isFin<<15 \| requestId)][thrift断片]` |
| 4 | S→C | push | `[pushType][serviceType][u32be pushId][payload]` |
| 4 | C→S | push ack | `[1][serviceType][u32be pushId]` |

- 未知 type/pingType/pushType は linejs が例外→切断→再接続する。proxy が
  ping/ack を握り潰すとサーバー死活判定に落ちる可能性がある（推測）ため、
  制御フレームは素通しが前提。

### sync イベントの配送方式

Talk イベントは type=4 では来ない。**sign-on request（sync）を繰り返し
発行し、その応答（type=3）で Operation 列を受け取る**方式。

- serviceType: 3 = Square `fetchMyEvents`、5 / 8 = Talk `sync`。
  `m` に含まれる 6, 9, 10 は sign-on を送らず無視される（意味不明）。
- request 側 thrift は TCompact + メソッド名ヘッダ。応答 type=3 は
  isFin ビットで分割再構成（requestId ごとに蓄積、fin で連結）。
  応答には serviceType が載らないので、requestId ⇔ serviceType の対応表を
  接続ごとに保持しないと応答を解釈できない。requestId は接続内単調増加。
- Talk は応答を受けるたび更新済み revision で次の sync sign-on を即再発行
  （count=100）。サーバー側でイベント発生まで保留されるロングポール相当
  （クライアント構造からの推測、サーバー挙動未確認）。
- type=4 push は Square（serviceType=3）のみ処理され、payload は
  fid1 = subscriptionId の wakeup 通知。イベント本体は通常 RPC `/SQ1` の
  `fetchMyEvents` 再取得で得る。他サービスの type=4 は ack のみで破棄。

### thrift 形式と struct

- Square 応答は TCompact（`SquareService_fetchMyEvents_result`）。
- **Talk 応答は TMoreCompactProtocol（Huffman 圧縮系）前提でパースされ、
  例外時のみ TCompact にフォールバック**（connManager.ts:349-368）。
  ワイヤ上の判別マーカーは無く「TMC として読めるか」で判定している。
  ここが書き換え設計の最大の難所（§2.3）。
- struct（fid 表は `packages/types/thrift.ts`、legy-mock-proxy の
  `src/thrift-schema.mjs` にも同梱済み）:
  - `sync_result` fid0 `success: Pb1_X7`（「SyncResponse」という名前は無い。
    難読化名）: 1 `operationResponse` / 2 `fullSyncResponse` /
    3 `partialFullSyncResponse`
  - `OperationResponse`: 1 `operations: list<Pb1_C13154r6>` / 2 `hasMoreOps` /
    3 `globalEvents` / 4 `individualEvents`（後二者は 1 `events`, 2 `lastRevision`）
  - Operation = `Pb1_C13154r6`: 1 `revision` i64 / 2 `createdTime` / 3 `type`
    (OpType) / 4 `reqSeq` / 5 `checksum` / 7 `status` / 10-12 `param1-3` /
    20 `message: Message`
  - `SyncRequest`: 1 `lastRevision` / 2 `count` / 3 `lastGlobalRevision` /
    4 `lastIndividualRevision` / 5 `fullSyncRequestReason` / 6 map
  - `SquareEvent`: 2 `createdTime` / 3 `type` / 4 `payload` / 5 `syncToken` /
    6 `eventStatus`（fid1 無し）
- 通常 RPC `/SYNC4` も同じ `sync` メソッド・同一 struct。ただし `/SYNC4`
  応答が TMC か TCompact かは未確認。

### revision・再接続

- カーソルは Talk `revision / globalRev / individualRev` と Square
  `syncToken`。永続化され、sign-on 前に復元される。更新は
  fullSyncResponse.nextRevision、各 lastRevision、operations の各 revision
  （最後の op が勝つ）。
- 欠落検出は「revision は 1 ずつ増える」ヒューリスティックで、跳ぶと
  ログ + `onSyncGap` のみ。自動再 sync はしない。
- 再接続は指数バックオフ（4秒→上限120秒）。sign-on sync がカーソル以降を
  返すので切断中の欠落は補完される前提。
- **書き換えへの含意**: op を差し込む/落とすとクライアントの次回 sign-on
  `lastRevision` がその値で進む。偽 revision の注入は実イベントの
  取りこぼしや gap 誤検出に直結する。mock の revision（1始まり連番）と
  実サーバーの revision は別空間。

### HTTP/2 制約

- linejs は Node で PUSH 専用に `allowH2: true`（「Node PUSH requires
  HTTP/2」）。ブラウザでは fetch の交渉任せで ALPN 結果を検査しない。
- 現行 proxy は両側 ALPN `http/1.1` 強制（proxy.mjs:230、
  `src/upstream.mjs:96`）で、h2 で来た PUSH を h1 に落として上流へ流す。
  **実サーバー/実アプリが h1 chunked 全二重の `/PUSH/1/subs` を受理するか
  未検証**（README/DESIGN に実機確認待ちと明記）。フレーム層自体は
  h1/h2 どちらでも同じバイト列として成立するので、本設計は h1 前提で
  組み、h2 終端は範囲外とする（§7 決定点）。

### mock backend 側の現状

- `/PUSH` 未実装（README 明記）。mock サーバーは素の HTTP/1.1 で
  リクエストボディ全量読みのため、終わらない PUSH ストリームは成立しない。
  all-mock preset で PUSH を mock に寄せると現状は壊れる。
- mock の「push」はイベントログ追記のみ（`#pushOperation` が revision 採番、
  `#pushSquareEvent` が seq 採番）。配送は `/SYNC4` / `fetchMyEvents`
  ポーリング応答（即時応答、ロングポール保留なし）。inject 系 admin API も
  状態変異+ログ追記型で、接続への直接注入ではない。

## 2. 書き換え方式

### 2.1 フレーム変換器（両方向）

`#forwardResponse` に streaming 専用経路を追加し、pipe の間に
フレーム変換 Transform を挟む。リクエスト側も同様に変換器を通す
（sign-on request の観測が応答解釈に必要なため。書き換え自体は応答側が主）。

```
client ⇄ [C→S フレームパーサ] ⇄ upstream
client ⇄ [S→C フレームパーサ → type3再構成 → thrift decode → 書き換え
          → thrift encode → 再分割] ⇄ upstream
```

- パーサは u16 長 prefix で切り、不足分は次 chunk と連結、余りは次
  フレームとして処理（linejs `conn.ts:269-284` と同じ方式）。
- 制御フレーム（type 0/1、ack、未知 type）は無加工で即流す。
  ping の遅延は死活判定に効くので、書き換え処理で滞留させない。
- type=2（sign-on request）を観測して requestId → {serviceType, method,
  args（lastRevision 等）} の対応表を接続ごとに保持する。request 側の
  書き換え（lastRevision の巻き戻し等）も同じ変換器で可能にする。
- type=3 は isFin 再構成して thrift 全体を復元してから書き換え、
  送出時は payload 上限（thrift 断片最大 65533byte）に合わせて再分割する。
  分割位置は元の分割と一致しなくてよい（クライアントは連結するだけ）。
- type=4 は Square wakeup（subscriptionId）の書き換え/破棄を可能にする。
  ack はクライアントが返すので proxy は触らない。
- フレーム到着ごとに処理して流す（全バッファ禁止）。1 フレーム分の
  バッファ上限は再構成後の thrift サイズで、現行 REWRITE_LIMIT 8MiB を
  流用し、超過時はその応答を無加工で流す（§3）。

### 2.2 書き換えの書き方（API）

候補は3系統。推奨は **hook 拡張を本命**とし、宣言的ルールは後段。

(a) **hook 拡張（推奨）**: 既存 `proxy.hook`（config `proxy.hook` /
`--hook` ファイル）に PUSH 用コールバックを追加する。

```js
export async function onSync(ctx) {
  // ctx: { host, service: "talk"|"square", requestId,
  //        request: { lastRevision, count, ... },   // 名前キー（typed）
  //        result: { operationResponse: { operations: [...] } },
  //        raw: <fid形式>, frameType: 3 }
  for (const op of ctx.result.operationResponse.operations) {
    if (op.message?.text) op.message.text = op.message.text.replace(...);
  }
  // 戻り値: undefined=そのまま / ctx.result 差し替え / null=この応答を破棄
}
export async function onPushFrame(ctx) { /* type4 wakeup 等、生フレーム */ }
```

- typed 変換（v0.7.0）を再利用し、`sync_result` /
  `SquareService_fetchMyEvents_result` の名前キーで渡す。スキーマは
  `src/thrift-schema.mjs` に同梱済み（`sync.sync` 対応表あり）。
  未知 fid は数字キー併記で保持される既存仕様に従う。
- op の drop は operations 配列から除去、注入は配列へ追加で表現できる。
  ただし revision の整合は利用者責任とし、ドキュメントに明記する
  （§1 の含意）。注入 op の revision を既存最大値に合わせる等の
  ヘルパーは置かない。
- 例外時はその応答を無加工で流す（fail-open、§3）か切断するかは決定点。

(b) **宣言的 rewrite ルール拡張**: 既存 `rewrite.response` の thriftSet は
fid path 指定だが list 要素内を指定できない（`operations[0].message.text`
不可）ため、path 形式の拡張（`[0]` 添字、`*` ワイルドカード）が要る。
単純な置換には便利だが、条件分岐・drop・注入は表現できない。
hook 実装後に需要を見て追加するのが順序として妥当。

(c) **config.js `mock.on` 拡張**: 現行 mock.on は mock backend に到達した
単発 RPC 専用で、proxy 素通し flow には効かない。PUSH は単発 RPC でない
ため、mock.on のキー体系（service.method）に載せるには
`push.sync` のような疑似キーの新設と、proxy 側から config の setup へ
ハンドラを渡す配線が要る。書き味は (a) とほぼ同じになるため、
二重の入口を作らず (a) に寄せる。ただし config.js 利用者からは
`proxy.hook` が config 内に書ける現行仕様で足りる。

### 2.3 Talk 応答の TMoreCompact 問題

Talk type=3 応答は TMC の可能性が高い。選択肢:

1. **TMC デコーダを移植し、書き換え後は TCompact で再送出**（推奨）。
   linejs は TMC 失敗時に TCompact へフォールバックするので linejs
   クライアントは読める。実アプリが TCompact 応答を受理するかは未検証。
   デコーダは linejs `base/thrift/readwrite/tmc.ts` が参照実装。
   ランタイム依存ゼロ方針のためコード移植（自前実装）になる。
2. TMC エンコーダまで移植し、元形式のまま再送出。実アプリ互換は
   最も高いが、Huffman 符号化+文字列テーブルの実装量が大きい。
3. Talk は素通し、Square（TCompact）のみ書き換え。第1段階として
   小さく出せるが、「sync 書き換え」の主目的（Talk Operation）に届かない。
4. 書き換えが無い応答は元のバイト列のまま流し、書き換えた応答だけ
   TCompact 化する（1 の運用形）。無変更フレームの無損失性が保たれる
   ため、実装はこの形を前提にする。codec tree 直接操作 vs typed 変換
   経由の無損失性の差（重複 fid・map 集約・field 順序）も同じ理由で、
   「変更が無ければ元バイト列」が安全側。

なお `/SYNC4` 単発応答も同じ struct で、現行 rewrite は codec tree
（TCompact 前提）で処理している。`/SYNC4` 応答が実は TMC なら現行
rewrite は無言 no-op になっているはずで、PUSH と合わせて実測が要る。

### 2.4 書き換え対象の例

- メッセージ本文（operations[].message.text）、送信者（message.from）、
  param1-3、イベント種別（type）
- op の drop（取消イベントを消す等）、注入（偽メッセージ）
- revision / lastRevision の改変（gap 誤検出の再現等。副作用明記）
- Square: events の drop/注入、syncToken 改変、type4 wakeup の破棄
  （再取得を止める）
- sign-on request 側: lastRevision 巻き戻し（再配送の強制）、count 変更

E2EE chunks を含む message は本文が暗号文のため、書き換え可能なのは
メタデータ部分のみ。chunks 自体は無加工で保持する。

## 3. 適用条件・失敗時の扱い

- 有効化条件: `hook.onSync` / `onPushFrame` が存在する場合のみ変換器を
  挟む。無ければ現行 pipe 素通しのまま（遅延・互換性に影響なし）。
  preset（observe/hybrid）とは独立で、passthrough flow に対して効く。
  all-mock で PUSH が mock に寄る場合は対象外（mock 側 PUSH 未実装、
  §7 決定点）。
- あわせて現行バグを塞ぐ: bufferable 判定に streaming 除外を入れ、
  無関係な `hook.onResponse` / response rewrite が PUSH・SYNC4・P4 を
  全バッファしないようにする。streaming path の応答書き換えは
  本設計の変換器経由のみとする。
- パース失敗・未知フレーム: そのフレームは無加工で流す（fail-open）。
  フレーム境界が壊れた（長さ prefix が明らかに不正で再同期できない）
  場合は、以降その接続を生 pipe に降格して素通しを続ける。切断は
  しない（再接続+sync 補完で回復はするが、観測用途では接続維持が優先）。
- thrift decode 失敗（TMC でも TCompact でも読めない）: その応答は
  元バイト列のまま流す。hook は呼ばない。
- hook 例外: 既定は無加工で流してログに残す。切断したい利用者向けに
  例外を投げ直す設定は置かない（必要なら hook 内で接続を閉じる手段を
  ctx に渡すかは決定点）。
- バッファ上限: 再構成後 thrift が 8MiB（REWRITE_LIMIT）超なら無加工。
  フレーム単位処理なので通常の遅延はフレーム到着+書き換え処理分のみ。
  ping は書き換え処理を待たず即流す（順序はフレーム列の順序を保つ範囲で、
  type=3 処理中に来た ping を追い越させるかは決定点。単純化のため
  初版は順序保持=追い越しなしを推奨。処理は同期的な decode/encode が
  主で、滞留は小さい）。
- backpressure: Transform stream として pipe し、Node の drain 制御に
  任せる。あわせて現行の欠落を直す: クライアント切断を upstream へ
  伝播（res close で upstream destroy）、upstream error 時にヘッダ
  送信済みならエラー文字列をストリーム末尾に混入させない。

## 4. ログ・flowLog・capture

- `--log`: PUSH 接続開始時に1行、以降は sync 応答フレームごとに
  即時1行（service、operations 件数、revision 範囲、書き換え有無）。
  現行の「完了後1行」は長寿命ストリームでは実質出ないため置き換える。
- flowLog: 接続単位の flow エントリを開始時に記録し、フレーム単位の
  記録は別エントリ（`method: "PUSH-FRAME"` 等）として追加する案と、
  接続エントリに集約カウンタ（frames/bytes/rewritten）を持たせる案。
  admin `/__proxy__/flows` の保持上限 1000 件をフレームで埋めないため、
  **集約+書き換え発生フレームのみ個別記録**を推奨。
- capture（NDJSON）: 同上。body 記録は captureBodies 時のみ、token
  マスクは現行方針通り。書き換え前後の両方を残すかは決定点
  （推奨: 書き換え後を正とし、changed に op 種別を記録）。

## 5. 実装計画

作業分割（並列可）:

1. フレームパーサ/シリアライザ（`src/push-frame.mjs` 新規）:
   u16 長 prefix の逐次パース、type3 再構成・再分割、対応表管理。
   単体テストで分割・結合・境界ケースを網羅。
2. TMC デコーダ移植（`src/codec-tmc.mjs` 新規）: linejs tmc.ts を参照に
   自前実装。decode のみ。テストベクタは linejs 側の形式から生成。
3. 変換器配線（`src/proxy.mjs`）: streaming 専用経路、bufferable 判定の
   streaming 除外、切断伝播、--log 即時出力、flowLog 集約。
4. hook 統合+typed 変換接続: `onSync` / `onPushFrame` の ctx 組み立て
   （codec tree → NestedArray → typed 名前キー、戻りは逆変換。
   無変更時は元バイト列を流す判定）、型定義（`types/index.d.ts`）。
5. テスト: upstream 役に素の http サーバを置き（mock は PUSH を流せない）、
   `upstreamMap` 経由でフレームを時間差送出、クライアント側も逐次読み
   して書き換え結果・ping 素通し・drop/注入・パース失敗降格を検証。
   linejs クライアントでの受信確認は自己完結範囲で（mock upstream の
   PUSH ストリームを linejs push パーサに食わせる）。

検証できない範囲: 実サーバーの h1 PUSH 受理、実アプリの TCompact 応答
受理、実 TMC 応答の実物での decode。いずれも実機/実アカウント確認待ち
として明記する。

## 6. 範囲外

- HTTP/2 終端（両側）の実装。h1 降格で通らない場合は別途設計。
- mock backend への PUSH 実装（sign-on 保留+inject 起床）。all-mock の
  PUSH 成立には必要だが、本設計（proxy 書き換え）とは独立。§7 決定点。
- 宣言的 rewrite ルールの list path 拡張（§2.2(b)、後段）。
- `/SYNC4`・`/P4` 等 long-poll 単発応答の TMC 対応は、実測で TMC と
  判明した場合に本変換器の decode 部を共有する形で追随。

## 7. 未確定点（選択肢+推奨）

1. 書き換え API: hook 拡張 `onSync`/`onPushFrame`（推奨）/
   mock.on 疑似キー / 宣言的ルール先行
2. Talk TMC: decode 移植+TCompact 再送出（推奨）/ encode まで移植 /
   Square のみ第1段階
3. hook 例外時: 無加工 fail-open+ログ（推奨）/ 接続切断
4. ping の追い越し: 順序保持（推奨）/ type3 処理中も即流す
5. flowLog: 集約+書き換えフレームのみ個別（推奨）/ 全フレーム個別 /
   接続単位のみ
6. capture の書き換え前後: 後を正+changed 記録（推奨）/ 両方記録
7. mock backend PUSH 実装を同梱するか: 別作業（推奨）/ 同時にやる
8. ctx に接続切断手段を渡すか: 渡さない（推奨）/ `ctx.close()` 提供
