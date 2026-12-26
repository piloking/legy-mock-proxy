# legy-mock-proxy 再設計: MITM proxy（通過 / 書き換え / 全mock）

作成: 2026-12-19（ユーザー指示「設計を間違えました」による再設計）

## 0. 前提の訂正

legy-mock-proxy は「全mock専用サーバー」ではない。次の3モードを
**フロー単位（host / path / method / thrift method）で混在**できる
proxy サーバーとして設計する。

| モード | 動作 |
| --- | --- |
| 通過 (passthrough) | TLS終端して中身を見た上で実サーバーへ素通し。ログ・キャプチャのみ |
| 書き換え (rewrite) | request / response を改変して転送、または改変した応答を返す |
| 全mock (mock) | 実サーバーへ行かず、ローカル mock backend が応答する |

補助モードとして **tunnel**（TLS終端せず盲目転送）を持つ。
pinning 等で終端できない host の fallback と、CDN 等の無関心 host 用。

対象クライアントは2種:

1. **root化 Android + 独自root証明書を system trust store に導入済み**の
   LINE アプリ（実アカウント通信の一部通過・書き換え）
2. linejs-app / linejs クライアント（全mock、従来通り plain HTTP でも可）

## 1. 全体構成

```text
 Android (rooted, 独自CA導入済み)
   LINE app ──TLS──┐
                   │  CONNECT / hosts上書き / transparent
                   ▼
        ┌──────────────────────────────┐
        │ legy-mock-proxy proxy              │
        │  ingress: CONNECT :8918      │
        │           TLS直接 :8943      │
        │           plain HTTP :8917   │ ← linejs-app 全mock用（従来互換）
        │  CA: ローカルroot CA          │
        │      SNI別証明書を都度発行     │
        │  TLS終端 → HTTP/1.1 解析      │
        │  codec: thrift汎用 / JSON /   │
        │         LEGY外側 / binary     │
        │  rule engine (first match)   │
        └───┬──────────────┬───────────┘
            │ mock         │ passthrough / rewrite
            ▼              ▼
     mock backend     upstream forwarder ──TLS──▶ 実 legy / gf / obs / CDN
     (既存 server.mjs)  (DoH等で実IP解決、SNI=元host)
```

既存の mock 実装（`src/server.mjs`、seed、thrift、LEGY mock鍵ペア、
OBS/スタンプ mock、エラーページ再現、管理API）は破棄せず
**mock backend** としてそのまま使う。全mockプリセットでは
従来の `http://127.0.0.1:8917` 動作と完全互換にする。

## 2. Android からの入口（ingress）3方式

優先順位は hosts上書き > transparent > explicit CONNECT。
3方式とも同じ TLS終端コアに合流する。

### 2.1 hosts上書き（推奨、対象hostが既知のため）

rooted端末の `/etc/hosts` で対象hostを proxy のIPへ向ける。

```text
192.168.x.x  legy-jp.line-apps.com legy.line-apps.com legy-backup.line-apps.com
192.168.x.x  gf.line.naver.jp obs.line-apps.com
```

アプリは 443 へ接続するので、proxy 側は 443 で受けるか、
proxy ホスト側で `iptables REDIRECT 443 -> 8943` する。
SNI と Host ヘッダで元のhostを判別する。
注意: Android の Private DNS（DoT）は hosts を迂回しないが、
アプリ内 DoH があると迂回される。Private DNS は無効化して検証する。

### 2.2 transparent（iptables REDIRECT + SNI）

端末側 `iptables -t nat OUTPUT -p tcp --dport 443 -j REDIRECT --to-ports <proxy>`
等で全TLSを proxy へ寄せ、ClientHello の SNI で host を判別する。
対象hostを事前に列挙しなくてよい反面、無関係アプリの通信も来るため
allowlist 外は即 tunnel にする。

### 2.3 explicit CONNECT（Wi-Fi proxy設定）

`CONNECT host:443` を受けてから TLS終端する通常の forward proxy。
アプリが system proxy を尊重するかは未検証（OkHttp は通常尊重する）。
一番手軽だが確実性は最も低い。

### 共通の注意

- **QUIC / HTTP3 (UDP 443)** は proxy できない。端末側で UDP 443 を
  DROP して TCP/TLS へ fallback させる。通話の PLANET UDP は対象外。
- **ALPN は下流で http/1.1 のみ提示**して HTTP/2 を避ける（初期版）。
  上流は http/1.1 で十分か、必要なら h2 対応を後段で足す。
- **SSL pinning**: 独自root導入だけでは pinning には勝てない。
  pinning 有無は未検証。証明書提示直後の alert / 切断を検出したら
  その host を tunnel へ自動 fallback し、ログに明記する。
  pinning 回避そのものは本プロジェクトの範囲外。

## 3. CA と証明書

- `legy-mock-proxy ca init` でローカル root CA を生成（秘密鍵は 0600、
  プロジェクト外のデータディレクトリに保存、git管理外）。
- SNI host ごとに leaf 証明書（SAN=host、ECDSA P-256、有効期限短め）を
  都度発行しキャッシュする。
- `legy-mock-proxy ca export` で Android 導入用ファイル名
  （`subject_hash_old` 形式 `<hash>.0`）と証明書を出力する。
  導入は system trust store（`/system/etc/security/cacerts/`、
  Android 14 以降は APEX conscrypt store への bind mount / Magisk
  モジュール方式）を README に手順として書く。user store だけでは
  アプリが信頼しない場合があるため system store 前提。
- 上流 TLS は実証明書を通常検証する（`--upstream-insecure` は明示時のみ）。

## 4. HTTP 層とストリーミング

- TLS終端後は HTTP/1.1。keep-alive、chunked、content-length 両対応。
- **ストリーミング必須**のものは全バッファ禁止:
  - push / long-poll（`/P4`, `/SYNC4`, `/PUSH/1/subs` 等、上流は
    最大140秒級の待ち）。proxy の idle timeout はそれより長く取る。
    rewrite する場合は thrift フレーム単位、無理なら passthrough。
    `/PUSH/` は v0.9.0 でフレーム単位書き換えを実装済み
    （`PUSH-REWRITE-DESIGN.md`、hook `onSync` / `onPushFrame`。
    passthrough flow のみ、mock寄せは対象外）。
  - OBS の大容量 upload/download（公式は最大1GB級）。
    rewrite 対象はサイズ上限（既定 8 MiB）以下のみバッファし、
    超えたら自動で passthrough に落としてログに残す。
- WebSocket upgrade は tunnel 的に素通しする。

## 5. codec と「見える範囲」の正直な線引き

| 対象 | 通過 | 書き換え | 備考 |
| --- | --- | --- | --- |
| Thrift RPC（`/S4` 等、平文） | ○ | ○ | 汎用 TCompact ツリーで lossless に再encode。linejs の型定義を schema overlay して method名・field名を表示 |
| JSON API（timeline、chrome_gw 等） | ○ | ○ | JSON path 指定の set/delete |
| `/enc`（LEGY暗号化）実アプリ分 | ○（body不透明） | × | AES鍵が LINE 公開鍵で RSA-OAEP wrap されており秘密鍵が無いため内側は復号不可。外側ヘッダ（x-le 等）のみ見える |
| `/enc` mockクライアント分 | ○ | ○ | mock鍵ペアを使う linejs-app / linejs 設定時のみ復号可 |
| E2EE chunk（Letter Sealing） | ○（不透明） | × | 鍵はアプリ内。平文メッセージのみ書き換え可 |
| OBS binary | ○ | △ | ヘッダとメタデータのみ。本文は素通し（E2EEメディアは暗号文） |
| スタンプ / profile CDN | ○ | ○ | 既定は tunnel か passthrough で十分 |

thrift 書き換えは「知らない field を落とさない」ことを必須要件とする。
decode は field-id ツリーまでとし、schema は表示と名前指定の
解決にだけ使う。

## 6. ルールエンジン

設定ファイル（JSON）+ 実行時 admin API。first match wins、
どこにも当たらなければ `defaultAction`。

```jsonc
{
  "defaultAction": "passthrough",
  "rules": [
    { "match": { "host": "*.line-scdn.net" }, "action": "tunnel" },
    { "match": { "host": "legy-jp.line-apps.com", "path": "/S4",
                 "thriftMethod": "getProfile" },
      "action": "mock" },
    { "match": { "path": "/SYNC4" }, "action": "passthrough" },
    { "match": { "thriftMethod": "sendMessage" },
      "action": "rewrite",
      "rewrite": { "request": [
        { "op": "thriftSet", "field": "message.text", "value": "[rewritten]" }
      ] } },
    { "match": { "host": "obs.line-apps.com" }, "action": "passthrough" }
  ]
}
```

- match: `host`（glob）、`path`（prefix / 正規表現）、`method`、
  `header`、`thriftMethod`（decodeできた場合）。
- action: `mock` / `passthrough` / `tunnel` / `rewrite` /
  `block`（即時エラー応答）/ `delay`（遅延注入、passthrough併用）。
- rewrite op: header set/delete、status 上書き、body 正規表現置換、
  JSON path set/delete、thrift field set/delete/注入。
- 複雑な変換は **JS hook**（設定ファイルから読み込むモジュール）:
  `onRequest(ctx)` / `onResponse(ctx)` が ctx（host, path, headers,
  decoded thrift / json, raw body）を書き換えて返す。
- プリセット: `all-mock`（全て mock、linejs-app 用）、
  `observe`（全て passthrough + ログ）、`hybrid`（上記例）。
- admin API（localhost のみ）で実行時にプリセット切替・ルール差し替え・
  flow 一覧取得ができる。設定ファイル変更の hot reload も可。

## 7. upstream 転送とループ回避

- hosts上書き時は proxy 自身の名前解決も汚染されうるため、
  上流解決は **DoH（既定 1.1.1.1）か固定 upstream IP map** で行い、
  SNI と Host は元のhostのまま送る。
- host ごとの既定: legy系・gf・obs は passthrough 候補、
  CDN（stickershop / profile / shop）は tunnel 既定。
- 接続プールと keep-alive を上流側でも維持する。
- 上流エラー（DNS、TLS、timeout）は flow ログに残し、
  クライアントへは 502 相当を返す（mock へ勝手に fallback しない。
  fallback したい場合はルールで明示する）。

## 8. flow ログ / キャプチャ / リプレイ

- 1フロー1レコード: 時刻、host、path、method、適用action、
  status、サイズ、所要時間、thrift method名、書き換え有無。
- **token類（x-line-access 等）は既定でマスク**。平文で残すのは
  明示フラグ時のみ。キャプチャファイルも同様。
- キャプチャ（NDJSON）を mock backend や upstream へ
  リプレイして回帰確認に使える形にする。linejs 開発の
  実通信サンプル採取が主用途。

## 9. 安全ガード

- bind は LAN / localhost のみ。インターネットへ公開しない。
  クライアントIP allowlist（端末IP）を持てる。
- proxy は token と平文（E2EE・/enc内側を除く）を見る立場になる。
  CA 秘密鍵とキャプチャの保管場所を README で明示する。
- mock token は従来通り mock と分かる形式を維持し、実tokenと混同しない。
- admin API は localhost + トークン必須。

## 10. モジュール構成（追加分）

```text
src/
  server.mjs      既存 mock backend（温存）
  ca.mjs          CA生成・leaf発行・キャッシュ
  ingress.mjs     CONNECT / TLS直接 / plain HTTP listener
  tls.mjs         SNI判定・ALPN・pinning失敗検出・tunnel fallback
  http-core.mjs   HTTP/1.1 解析・ストリーミング転送
  codec-thrift.mjs 汎用TCompactツリー + schema overlay
  rules.mjs       match / action / rewrite op / JS hook
  upstream.mjs    DoH解決・接続プール・転送
  flowlog.mjs     ログ・キャプチャ・マスク・リプレイ
  admin.mjs       実行時切替API
bin/legy-mock-proxy.mjs CLI（ca / start / preset）
```

依存は最小限（Node標準のみを基本とし、証明書発行に必要な
最小限の追加のみ許容。追加する場合は理由を README に書く）。

## 11. Android 側手順（README に詳細）

1. `legy-mock-proxy ca init && legy-mock-proxy ca export` で CA を用意。
2. root で system trust store へ導入（Magisk モジュール or bind mount）。
   再起動後、ブラウザで proxy 経由 HTTPS が警告なしで開くことを確認。
3. 入口方式を選択: hosts上書き / iptables transparent / Wi-Fi proxy。
4. Private DNS 無効化、UDP 443 DROP（QUIC fallback）。
5. LINE アプリを再起動して `observe` プリセットで flow が見えるか確認。
   見えずに切断が続く host は pinning 疑いとして tunnel に落ちる。
6. 目的に応じて hybrid ルールへ切り替える。

## 12. 実装フェーズとテスト

1. CA + CONNECT MITM + passthrough + flow ログ（observe が動く）
2. ルールエンジン + mock backend への振り分け（hybrid、all-mock互換）
3. rewrite op（header / JSON / thrift）+ JS hook
4. TLS直接 listener（hosts上書き / transparent）、push・OBS ストリーミング
5. キャプチャ / リプレイ / admin 切替

テストは実サーバー・実アカウントに接続しない自己完結構成にする。
upstream 役に別インスタンスの mock を立て、curl `--cacert` と
linejs クライアントを proxy 経由で通して、passthrough・部分mock・
thrift field 書き換え・tunnel・pinning fallback（証明書を拒否する
テストクライアント）を検証する。

## 13. 未検証・限界

- LINE アプリの pinning 有無、system proxy 尊重の有無（実機確認待ち）。
- ALPN http/1.1 強制でアプリが正常動作するか。
- 実アプリ `/enc` の内側と E2EE chunk は復号不可（設計上の前提）。
- 通話（PLANET UDP）と QUIC は対象外。
- 上流 TLS フィンガープリントは実アプリと異なる。
- Android バージョン差による CA 導入手順の差異（APEX store）。
