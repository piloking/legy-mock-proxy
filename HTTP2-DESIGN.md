# HTTP/2対応 設計書

legy-mock-proxy v0.7.0（`d65b641`）の次段階。MITM proxy の下流（実アプリ側）
と上流（実legy側）で HTTP/2 を終端・中継できるようにする設計。
関連: `PUSH-REWRITE-DESIGN.md`（/PUSH/ sync書き換え、v0.9.0で実装。
上流h2化＝本書第2段階より先行し、上流h1の120秒idle切断は未解消）。

**状態（2026-12-27）: 第1段階（下流h2終端・上流h1翻訳）は v0.8.0 で
実装済み。** 第2段階（`/PUSH/` + streaming経路の上流h2化）は未実装。
本書は設計と第1段階の実装記録を兼ねる。未確定点は末尾に選択肢+推奨
（決定済みのものはその旨明記）。

## 0. 結論（推奨）

- **下流h2終端 + 上流h2（対象経路限定）の2段階**で入れる。
  - 第1段階（**v0.8.0実装済み**）: 下流 ALPN `h2, http/1.1` 両対応
    （既定ON）で終端し、既存の `#handleHttp`（互換APIの req/res）へ
    流す。上流・mock は現行 h1 のまま翻訳する。これで実アプリが h2 で
    来ても MITM 観測・rewrite・mock振り分けが成立する。
    終端方式は **ALPN分岐 + 復号pipe→loopback h2c core** に決定
    （暗号化pipe→`createSecureServer` 案も実測で動作したが、h1経路を
    無改変で残せることと pinning fallback 判定を現行のまま維持できる
    ことを優先して不採用。§2）。
  - 第2段階（未実装）: 上流 https へ `node:http2` セッションで接続する
    経路を追加し、少なくとも `/PUSH/`（+ streaming 経路）は上流も h2 で
    中継する。通常RPCは現行 h1 上流を既定のままにする（§3）。
    §4の実測（上流120秒idle切断）の解消はこの段階による。
- 理由: h2必須と資産上明記されているのは `/PUSH/` のみで、通常RPC・OBSは
  linejs 実装上も h1 で成立している（§4）。全面h2化はセッション管理・
  GOAWAY・再接続の自前実装範囲が広く、観測用途の利益に対して過大。
- **PUSH-REWRITE との順序は HTTP/2 が先**（§6）。フレーム変換器自体は
  transport 非依存だが、実アプリ/実サーバーとの間で PUSH 接続が
  成立しなければ書き換え以前の問題になる。

## 1. 現行実装の h1 前提箇所

本節は v0.7.0 時点の分析（行番号も当時のもの）。第1段階で解消した
箇所（下流終端・`:authority` host導出・ヘッダ正規化・cancel伝播・
flow `httpVersion`・streaming全バッファ回避）を含む。

h1前提は「TLS終端→httpCore注入」「上流クライアント」「mock転送」に
集中し、判定・書き換え・ログ・CAはほぼ protocol 非依存。

### 下流終端・入口（src/proxy.mjs）

- `proxy.mjs:230` `#terminateTls` の `ALPNProtocols: ["http/1.1"]` 固定。
  h2のみ提示するクライアントとは ALPN 不一致で TLS が失敗し、
  pinning fallback（`proxy.mjs:243-262`、10分 tunnel 化）に誤判定されうる。
- `proxy.mjs:87-94` `httpCore = http.createServer(...)` + h1用 timeout 群。
  `proxy.mjs:265` 終端済み `TLSSocket` を `httpCore.emit("connection", ...)`
  で注入する方式が中核。
- `proxy.mjs:101-111` CONNECT入口も `http.createServer`
  （CONNECT/平文 absolute-form/admin 共用）。応答は文字列直書き
  （`proxy.mjs:157,175-176`）。proxy プロトコル自体なので h2 終端導入後も
  h1 のまま残せる。
- `proxy.mjs:180-214` TLS-direct入口: `parseSni` は SNI のみ解析し
  ALPN 拡張を見ていない。tunnel 判定は ALPN を知らずに行われる。
  peek→`ReplayDuplex` replay は protocol 非依存で流用可。
- `proxy.mjs:268-283` `#upgrade`: h1 upgrade 前提でリクエストライン+
  ヘッダを文字列再構成し生TCPへ blind tunnel。h2 に upgrade は無く、
  extended CONNECT（RFC 8441）は未対応。

### リクエスト処理（src/proxy.mjs）

- `proxy.mjs:286-443` `#handleHttp(req,res)`: h1 の
  `IncomingMessage/ServerResponse` 前提。host 導出が
  `socket.__legyHost`→absolute-form→`req.headers.host` で、h2 の
  `:authority`（互換APIでは `headers[":authority"]` に入り `host` は
  undefined）を見ない。疑似ヘッダ混入前提の処理が無い。
- `proxy.mjs:16,312` ストリーミング判定は path 正規表現のみで
  protocol 非依存。ただし streaming 時は rewrite/hook が黙って無効。
- `proxy.mjs:394-400` 送信ヘッダ正規化は
  `transfer-encoding/proxy-connection/connection/keep-alive` 削除のみ。
  `te/trailer/upgrade`・疑似ヘッダ除去が無く、h2 側では connection 系
  ヘッダは接続エラー級（`ERR_HTTP2_INVALID_CONNECTION_HEADERS` を throw）。
- `proxy.mjs:402-423` 振り分け先は mock=`http.request`、
  upstream=`Upstream.request`。stream cancel→上流 destroy の伝播が無く、
  h2 多重化では cancel リークになる。
- `proxy.mjs:446-527` `#forwardResponse`: `res.writeHead` 前提。
  streaming 時は hop-by-hop 削除するが buffered 時は
  `transfer-encoding` のみ、上限超過分岐はヘッダ素通し。
  trailer は全経路で未処理。
- `proxy.mjs:289` `__legySawRequest` は接続単位フラグ。h2 では
  1接続多stream のため pinning 疑い判定の粒度が変わる。
- admin/replay（`proxy.mjs:536-617`）も h1。admin は CONNECT 側
  listener 上の h1 で問題なし。

### 上流（2系統とも h1）

- `src/upstream.mjs:80-99` `Upstream.request`: `http/https.request` +
  keepAlive Agent pool、`ALPNProtocols: ["http/1.1"]` 固定（:96）。
  戻り値 `ClientRequest` の `response/error` イベント契約に
  `#handleHttp` と `#replay` が依存。`connectRaw`（tunnel用生TCP）と
  `resolve`/DoH は protocol 非依存。
- `src/handlers.mjs:216-296` `forwardToUpstream`（mock内 `ctx.legy()` 用の
  第二の上流）: `http/https.request`、ALPN指定なし（Node既定でh1）、
  本文 buffered・`{status, body}` 契約。hop-by-hop 除去表
  （`handlers.mjs:193-205`）は正規化の参考になる。

### mock backend（h1）と設定

- `src/server.mjs` は `node:http`、本文全 buffer→`writeHead+end` 一括、
  streaming 書込みなし。h2 多重化は mock 側では stream 毎の個別 h1
  リクエストになる。client の stream cancel を伝播しないと mock 側
  waiter が残る。server push・trailer・優先度は再現不可（現状も無し）。
- 設定・型に h2 の概念なし（bin フラグ表、config-loader proxy節、
  `types/index.d.ts` proxy節、`ProxyOptions` typedef）。
  ランタイム依存ゼロ方針（engines node>=22.18）。

### 流用できる部分

- CA/leaf証明書（`src/ca.mjs` `leafFor`、SAN/EKU、`SNICallback`）は
  ALPN 非依存で無改変。
- rules（`decide/decideHost/applyRewriteOps`）は平文 ctx+Buffer 操作で
  protocol 非依存。rewrite/hook が不正ヘッダを書いた場合の検証を
  edge（proxy）側で弾くことだけ追加が要る。
- flowLog は平文 entry+NDJSON で schema 固定なし。`httpVersion` 等の
  追加は後方互換。
- mock振り分け、thrift書き換え、buffer要否判定、parseSni/ReplayDuplex/
  tunnel・pinning fallback の骨格。

## 2. Node標準 http2 で可能な範囲

Node公式ドキュメント v22.14.0 で確認、一部 Node v24.22.1 で実測。

### サーバー側

- `http2.createSecureServer({key, cert, allowHTTP1: true})` で同一ポート・
  同一TLSで h2/http1.1 両対応。両プロトコルとも互換APIの
  `'request'` イベントに来て、`req.httpVersion`（`'2.0'`/`'1.1'`）で判別。
- 落とし穴: ALPN を送るが `h2`（allowHTTP1時は `http/1.1` も）を
  含まないクライアントは **TLSハンドシェイク自体が失敗**する。
  `unknownProtocol` で拾えるのは ALPN 拡張自体を送らない場合のみ。
- 平文 `createServer()` は h2c（prior-knowledge）のみ。非TLS h1 からの
  upgrade は非対応。
- **現行の注入トリックは http2 に効かない（実測）**:
  `http2.createServer({allowHTTP1:true}).emit("connection", tlsSocket)` は
  即時 emit でも `secure` 後 emit でも `createSecureServer` への emit でも
  無応答でハングする。代替として実測で動作したのは
  「TLS終端→復号済みバイト列を loopback の h2c core へ pipe」で、
  互換APIで `httpVersion="2.0"`・`:authority` が取れる。ただし h2c core の
  `allowHTTP1` は効かないため **ALPN で分岐**（h2→h2 core /
  http1.1→現行 httpCore）が必須で、h1 経路は無改変で残せる。
  pipe 方式では `req.socket` が loopback 接続になるため、
  `__legyHost/__legyPort/__legySawRequest` は localPort をキーにした
  side map へ移す必要がある（実測でポート一致確認）。
- もう1案: 暗号化バイト列のまま loopback の
  `createSecureServer({allowHTTP1:true})` へ pipe し、TLS終端と ALPN 交渉を
  そちらに任せる。**こちらも実測で動作した**が、h1/h2 統一の代わりに
  pinning fallback 判定（request 到達前切断の検出）の移し替えと
  接続メタデータの対応付けが要る。**決定: 復号pipe案を採用**
  （h1経路が無改変で残り、pinning判定も現行のまま維持できるため）。
  暗号化pipe案は不採用。

### 互換APIの制約

- `req.headers` は小文字化され、擬似ヘッダ（`:method` `:path`
  `:authority` `:scheme`）もそのまま含まれる。重複ヘッダは原則 `', '`
  結合、`set-cookie` は配列、`cookie` は `'; '` 結合、一部は破棄。
- 接続固有ヘッダ（`connection` `transfer-encoding` `keep-alive`
  `upgrade` `te` 等）を h2 で送ると throw する。サーバー互換APIでは
  `writeHead()` 時に throw してプロセスを落とし得るため、
  **h1↔h2 変換時の除去・変換は必須で、例外で落とさない防御も要る**。
- chunked 符号化は無く DATA フレーム。`content-length` 無しで
  `res.write()` を繰り返す形が長寿命ストリームになる。write 境界＝
  DATA フレーム境界は保証されない。
- 全二重可: リクエストボディ受信中に `writeHead()`/`write()` できる
  （実測）。`req` は Readable、`res.write()` は boolean+`'drain'` で
  `pipe()` 可。フロー制御ウィンドウ既定 65535 byte。
- trailers は互換APIでも双方向可。受信は `'end'` 時のみ確定するため
  終わらないストリームでは使えない。
- upgrade イベントは h2 側に無く 101 不可。extended CONNECT は
  settings `enableConnectProtocol`（既定 false）有効化時のみ。
- `statusMessage` 無視、`Date` 自動付与、`req.socket` は Proxy で
  ソケット直操作は throw。
- Core API（`'stream'` イベント）は互換APIの `'request'` と**両方発火**
  するので二重処理に注意。互換API経由でも `req.stream`/`res.stream`
  から降りられる。`http2stream.priority()` は v22.17.0 で deprecated
  （>=22.18 前提では使わない）。
- 既定リミット: `maxHeaderListPairs` 128、`maxSessionMemory` 10MB、
  `peerMaxConcurrentStreams` 100。ヘッダの多い相手では 128 が先に
  当たる可能性がある。
- timeout 系プロパティ（`headersTimeout` 60000 / `requestTimeout`
  300000 / `keepAliveTimeout` 5000）が h1 経路・h2 ストリームの
  どちらに効くかドキュメント上曖昧で要実測。長寿命ストリーム
  （PUSH等）では明示的に無効化して検証する。

### クライアント側（上流）

- `http2.connect(authority)` は 1 authority = 1セッション。
  セッション再利用・多重化は同一セッションへの `session.request()`
  複数回で自前管理。プーリング・自動再接続・自動リトライ・h1 自動降格は
  一切無い。
- 擬似ヘッダ: `:method` 既定 GET、`:path` 既定 `/`、
  `:authority`/`:scheme` は接続先URLから自動付与。`host` 併用も可だが
  `:authority` と不整合にしない。
- 全二重ストリーム可: `session.request()` の Duplex へ `write()` しながら
  `'response'`/`'data'` 受信できる（実測）。`endStream`、
  `waitForTrailers`、AbortSignal オプションあり。
- TLS オプションは `tls.connect()` のものが渡せる（`ca`、`servername`、
  `ALPNProtocols`）。`createConnection` で任意 Duplex 差し込み可。
- エラー/GOAWAY: セッション・ストリーム両方に `'error'` リスナ必須
  （無いと throw）。GOAWAY 受信で自動シャットダウン、`lastStreamID`
  より後のストリームは未処理の可能性があり再送は自前（冪等なものだけ）。
  閉じたセッションへの `request()` は throw。
  `session.close()` は graceful、`destroy()` は即断。
  `server.close()` は既存セッション上の新規ストリームを止めないため
  graceful shutdown には全セッションの `close()` が要る。
  `session.ref()/unref()` を管理しないとプロセス終了を妨げる。

### CONNECT / TLS-direct 経由の h2 終端

- CONNECT 入口自体は h1 のままでよい（CONNECT 後の中身が h2）。
  CONNECT 応答後に現行 `#terminateTls` へ渡す構造はそのまま使え、
  ALPN 分岐を終端側に入れる。
- TLS-direct も同様。ただし tunnel 判定が ALPN を知らないため、
  「h2 提示だが tunnel 対象ホスト」は現行どおり素通しで問題ない。
  ALPN を見て判定を変える必要が出たら `parseSni` に ALPN 拡張
  （type 16）解析を追加する。
- 証明書/CA は現行流用可（§1）。

## 3. 方式比較

| 方式 | PUSH全二重 | 通常RPC/OBS | 実装範囲 | 備考 |
|---|---|---|---|---|
| (a) 下流h2終端+上流h1変換 | 下流は成立。上流 h1 chunked 全二重は実サーバーが受理する（§4実測。ただし上流120秒idle切断あり） | 成立（翻訳） | proxy.mjs 中心 | 実アプリ観測は可能になる。**第1段階として v0.8.0実装済み** |
| (b) 下流h2+上流h2 | 両側成立 | 成立。ただしセッション管理が全面に及ぶ | proxy+upstream | GOAWAY/再接続/多重化の自前管理 |
| (c) h2はtunnelのみ（現行） | 中身は見えない | h1提示に降格できれば観測可 | なし | ALPN不一致は pinning fallback 誤判定の恐れ |

推奨は **(a) を第1段階、(b) を対象経路限定で第2段階**。

- 第1段階 (a)（**v0.8.0実装済み**）: 下流 ALPN `h2, http/1.1`
  （既定ON）、ALPN分岐+復号pipe→loopback h2c core、互換APIで既存
  `#handleHttp` 共用、上流・mock は h1 翻訳。実装済み範囲:
  終端分岐、`:authority` host導出、ヘッダ正規化層（疑似/connection系
  除去、set-cookie配列保持）、stream cancel→上流/mock req伝播、
  flow への `httpVersion`（下流 `"2.0"`/`"1.1"`）記録、
  streaming経路は `onResponse` があっても全バッファしない、
  `--log` はstreaming開始時にも `(streaming)` 付きで1行+
  完了時に現行形式で1行。未実装（第2段階以降）: 上流h2、
  mock backend自体のh2化、extended CONNECT、trailer転送、
  `ctx.legy()` 上流のh2化。
- 第2段階 (b) 限定（未実装）: `src/upstream.mjs` に h2 セッション pool
  （host単位、GOAWAY/再接続処理）を追加し、`/PUSH/` と streaming 経路
  （`/P4` `/SYNC4` 等）の passthrough flow だけ上流 h2 で中継する。
  通常RPC・OBS・mock振り分け・rewrite対象 flow は h1 上流のまま。
  `response` イベントの形（`:status` 含むヘッダ一括）が変わるため
  `#handleHttp`/`#replay` の消費側追随が要る。
  `handlers.mjs` の `ctx.legy()` 上流は独立判断（buffered 契約のまま
  h2 client 化は可能だが必須ではない）。
- 全面 (b) にしない理由: 通常RPCは h1 で成立する証拠があり
  （linejs は通常用 dispatcher `allowH2:false`）、全面化は
  セッション管理・エラー処理・ヘッダ正規化の検証範囲が全 flow に
  広がる。必要になった経路から広げる。

### rewrite / hook / flowLog / capture との統合

- rules・applyRewriteOps・flowLog は protocol 非依存でそのまま使える。
  前提は edge でのヘッダ正規化（疑似ヘッダを flow の headers に
  混ぜない、connection 系を両方向で除去、set-cookie 配列保持）。
- hook（onRequest/onResponse）の ctx 形は変えない。streaming 経路で
  hook/rewrite が黙って無効な現行挙動は PUSH-REWRITE 側の課題で、
  本設計では bufferable 判定の streaming 除外（全バッファ事故防止）
  だけ先に入れる。**第1段階で実装済み**: streaming経路は
  `onResponse` があっても全バッファせず逐次中継する。
  （その後 v0.9.0 で PUSH-REWRITE を実装し、`/PUSH/` のみ
  `onSync` / `onPushFrame` hook のフレーム変換器経由で書き換え可能に
  なった。`onRequest` / `onResponse` / rewrite rule が streaming
  経路に効かない点は変わらない。）
- flowLog/capture に `httpVersion` を追加記録する
  （**第1段階で下流分を実装済み**。上流分は第2段階）。
  既存 NDJSON 消費者には後方互換。
- mock backend への振り分けは h1 翻訳のまま。stream cancel を
  上流/mock req へ伝播させる（§1 の waiter 残留対策。
  **第1段階で実装済み**）。
- `--log` はstreaming開始時にも `(streaming)` 付きで1行出し、
  完了時に現行形式で1行出す（**第1段階で実装済み**。長寿命
  ストリームが完了まで無言にならないため）。

## 4. 実アプリ/実サーバー側の前提

資産（linejs browser-standard、APK census、既存設計書）からの確認範囲。
実測記録が無い点は未確認と明記する。

- LINEアプリが ALPN で提示するリスト・順序（h2/http1.1/h3 の有無）は
  **未確認**。間接記述（「HTTP/2前提のpush等」）のみ。
  HTTPクライアント実装も OkHttp 系と推定される記述止まりで、
  Cronet/QUIC 採用の証拠は資産内に無い。
- **h2必須と明記されているのは `/PUSH/` のみ**。linejs は Node で
  PUSH 専用に `allowH2:true`（「Node PUSH requires HTTP/2」）、
  通常RPCは `allowH2:false` の別 dispatcher、OBS も通常 fetch 経由。
  `/P4` `/SYNC4` 等 long-poll は streaming 分類だが h2必須の記述は無い。
- 実サーバーの h1 受理は `/PUSH/1/subs` で実測済み
  （2026-12-27、ユーザー実機 flows.json、h1降格時）:
  - h1でも即拒否はされず、約236秒維持されて上流 `socket hang up` で
    切断された1件があった。
  - 別に17件全てが502 `socket hang up` で、`durationMs` が全て
    120〜121秒に一致した（legy-us.aws 11件・legy-backup 6件、
    開始は約1.5秒間隔で並行）。proxy側timeoutは無効化済みのため、
    上流の120秒idleタイムアウトとみられる。h2のPINGに相当する
    keepaliveが上流h1へ伝わらないため、アプリ側pingが来ず
    切られる可能性がある。236秒の1件は途中のsync活動でidleが
    延びた形と整合する。
  - 含意: **第1段階（下流h2終端・上流h1翻訳）ではこの上流側
    idle切断は解消しない**。下流がh2になっても上流がh1のままでは
    PINGを上流へ送れないためで、解消は第2段階（上流h2化）による。
    それまでは `/PUSH/` が約120秒周期で切断・再接続を繰り返す
    可能性がある。
  - 他経路の h1 受理、実アプリのALPN提示・h2終端受理、証明書
    pinning の有無は引き続き実機確認待ち（上記実測はh1降格時のもの）。
- QUIC/HTTP3: 設計上の扱いのみ（端末側で UDP 443 を DROP して
  TCP/TLS へ fallback、通話 PLANET UDP と QUIC は対象外）。
  LINEアプリが実際に QUIC を使うか・対象ホストは未確認。
  **本設計でも QUIC/HTTP3 は範囲外**とし、fallback 前提を維持する。
- linejs の PUSH 購読は `node:http2` 直接ではなく fetch+undici の h2
  依存。ブラウザ等では交渉任せで ALPN 結果を検査しない。

## 5. 実装計画

段階導入（各段階で単独リリース可能）:

1. **下流h2終端**（`src/proxy.mjs`、**v0.8.0実装済み**）: ALPN 分岐
   方式は両案実測のうえ復号 pipe→h2c core 案に決定（§2）。
   h2 core 生成・close 組込み、session/stream 上限・timeout 設定、
   side map による接続メタデータ対応付け、pinning fallback 判定の
   粒度調整（stream 到達を「request 到達」とみなす）。
2. **ヘッダ正規化層+cancel伝播**（**v0.8.0実装済み**）: 送受両方向の
   疑似/connection 系ヘッダ除去・変換、`:authority` host導出、
   set-cookie 配列、stream cancel→上流/mock req destroy、
   bufferable 判定の streaming 除外（`onResponse` 時も全バッファ
   しない）、flow への httpVersion 記録、`--log` streaming開始行。
   下流h2は既定ON（opt-in設定は入れていない）。
3. **上流h2（対象経路限定）**（`src/upstream.mjs`、未実装）: host単位
   セッション pool、GOAWAY/エラー時の再接続（冪等でない flow は
   再送しない）、`/PUSH/`+streaming 経路の passthrough のみ適用、
   `#handleHttp`/`#replay` の応答消費追随。§4の上流120秒idle切断の
   解消はこの段階による。
4. **テスト・docs**: 下記検証、README/本書更新（第1段階分は実施済み）。

検証方法:

- 自己完結: 既存 `test/proxy.test.mjs` の setup（upstream役 mock +
  mock backend + proxy、ephemeral port、upstreamMap）を母体に
  `test/http2.test.mjs` を追加済み。クライアント側は CONNECT 後
  socket を `http2.connect` の `createConnection` に渡す helper。
  検証範囲: thrift passthrough（flow `httpVersion="2.0"`）・
  rewrite・mock振り分け・`/PUSH/` 全二重のh1上流中継（時間差
  フレーム送受信）・h1回帰（`httpVersion="1.1"`）・ヘッダ正規化
  （connection系除去、`:authority` host導出、set-cookie配列）・
  cancel伝播・`onResponse` 設定時もstreaming応答が逐次届くこと・
  `--log` streaming開始行。
- curl `--http2`（CONNECT経由、CA指定）で実クライアント検証済み
  （http_version=2、上流h1.1中継、flow `httpVersion="2.0"`）。
- 上流h2 fixture は現状なし。第2段階でテスト内に
  `http2.createSecureServer` の upstream 役を新設し、全二重
  ストリーム（PUSH 形式フレームの時間差送出）・GOAWAY・cancel を
  検証する。
- linejs 経由: mock upstream の PUSH ストリームを linejs push パーサに
  食わせる自己完結確認（PUSH-REWRITE 側と共有）。
- 検証できない範囲: 実アプリの ALPN 提示と h2 終端受理、実サーバーの
  h2 PUSH 受理、pinning 有無。実機/実アカウント確認待ちとして明記。

リスク:

- Node http2 互換APIの制約: 禁止ヘッダ throw でプロセスを落とし得る
  （正規化層+例外防御必須）、`req.socket` 直操作不可、
  timeout 系の効き方が曖昧（要実測）、`maxHeaderListPairs` 128。
- ヘッダ正規化の漏れ: 疑似ヘッダ・connection 系・重複ヘッダ・
  set-cookie・trailer の各組み合わせで h1/h2 どちらかが不正になる。
- フロー制御/backpressure: ウィンドウ 65535 既定、pipe の drain 制御に
  任せるが、cancel 伝播漏れは多重化下でリークになる。
- エラー処理: セッション/ストリーム両方の `'error'` リスナ漏れは
  throw、GOAWAY 後の未処理ストリーム再送判断、graceful shutdown。
- 工数感: 第1+2段階（下流終端+正規化）は proxy.mjs 中心で中規模、
  第3段階（上流h2）はセッション管理とエラー系のテストが主で中規模。
  全面 (b) 化は大規模になるため段階を分ける。

## 6. PUSH-REWRITE-DESIGN との依存関係

- フレーム変換器（u16長 prefix パース、type3 再構成、TMC decode、
  onSync hook）は transport 非依存で、h1/h2 どちらでも同じバイト列に
  効く。設計・単体実装は並行可能。
- ただし実環境で PUSH 接続が成立する前提は本設計側にある:
  実アプリが下流 h2 を要求し、実サーバーが上流 h2 を要求するなら、
  現行 h1 強制のままでは PUSH-REWRITE を入れても接続自体が
  成立しない（または tunnel fallback に落ちて中身が見えない）。
- 共有する下地: bufferable 判定の streaming 除外、cancel/切断伝播、
  `--log` 即時出力、flowLog 集約。これらは本設計の第1段階で
  入り済みで、PUSH-REWRITE はその上にフレーム変換器を載せる。
  ただし上流120秒idle切断（§4）は第1段階では解消しないため、
  長寿命PUSH接続を前提にする検証は上流h2化後が本番になる。
- 推奨順序: **HTTP/2 第1段階（済）→ 上流h2（PUSH経路）→
  PUSH-REWRITE**。PUSH-REWRITE のフレームパーサ/TMC デコーダ単体は
  先行着手可。
  （実際は PUSH-REWRITE を v0.9.0 で先行実装した。フレーム変換器は
  transport 非依存のため上流h2化後もそのまま効くが、上流h1の
  120秒idle切断は未解消で、長寿命PUSH接続の本番検証は上流h2化後。）

## 7. 未確定点（選択肢+推奨）

1. 下流終端方式: **決定済み**。ALPN分岐+復号pipe→h2c coreを採用
   （両案とも実測動作。暗号化pipe→createSecureServer allowHTTP1 は
   h1無改変・pinning判定維持を優先して不採用。§2）
2. 上流h2の適用範囲: `/PUSH/`+streaming経路のみ（推奨）/
   passthrough 全 flow / 全 flow（mock以外）
3. 下流h2の既定: **決定済み**。既定ON（ALPN `h2, http/1.1`）
4. `ctx.legy()` 上流（handlers.mjs）の h2 化: しない（推奨）/ 同時にやる
5. extended CONNECT（WebSocket over h2）: 対応しない（推奨）/ 対応する
6. trailer 転送: 対応しない（推奨、現行も未処理）/ 対応する
7. mock backend 自体の h2 化: しない（推奨、h1翻訳で足りる）/
   h2c モード追加
8. PUSH-REWRITE との実施順: HTTP/2先行（推奨）/ 同時 / PUSH-REWRITE先行
