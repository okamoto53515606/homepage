# コメント投稿におけるセッション偽造インシデント（2026/12/03〜05）

- **発生日**: 2026-12-03 〜 2026-12-05（攻撃）、2026-12-07（修正・反映完了）
- **影響**: コメントのなりすまし投稿（7件）。データ改ざん・管理画面侵入・課金情報の漏洩はなし
- **対応版**: v2.1.9
- **マスク方針**: IP は第4オクテット、実在ユーザーの Google uid は伏字、JWT / 署名鍵は非掲載

---

## 1. 概要

攻撃者が **curl で自前のセッション Cookie を偽造**し、任意の `userId`（当サイト管理者の Google uid を含む）としてコメントを投稿した。

原因はアプリの署名検証ロジックの欠陥ではなく、**署名鍵 `JWT_SECRET` が公開 GitHub リポジトリの履歴に含まれていたこと**。加えて、**認証不要で取得できるコメント一覧 API が投稿者の Google uid と IP アドレスを返していた**ため、偽造に必要な「実在 uid」を誰でも収集できる状態だった。

管理画面の認証は Cognito（RS256 / JWKS）で完全に別系統のため、**管理画面への影響はない**。

---

## 2. 前提（構成）

| 項目 | 内容 |
|---|---|
| 一般ユーザー認証 | 自前 HS256 JWT（Cookie 名 `session`）を `src/lib/auth.ts` の `getUser()` で検証 |
| 管理画面認証 | Cognito（`src/lib/admin-auth.ts`、RS256 / JWKS） |
| 公開経路 | CloudFront OAC + Lambda Function URL（AWS_IAM） |
| 環境 | `www.okamomedia.tokyo`＝本番、`test.okamomedia.tokyo`＝別デプロイ（`JWT_SECRET` は別値） |

`getUser()` は `algorithms: ['HS256']` 固定・`exp` 検証ありで、`alg: none` や鍵混同は成立しない（実測で `"alg" not allowed` を確認）。つまり**コード側の検証は正しく、鍵の管理が問題**だった。

---

## 3. タイムライン

| UTC | JST | 事象 |
|---|---|---|
| 2026-04-19 22:02 | 04-20 07:02 | 公開リポジトリに `JWT_SECRET` を含むコミット `941b8ed` が入る（以降 HEAD に現存、**約7.5ヶ月間未ローテーション**） |
| 2026-12-03 21:10 頃 | 12-04 06:10 | `/aws/lambda/homepage-app` に JWT 検証エラーが集中（`signature verification failed` 等） |
| 2026-12-03 23:28 | 12-04 08:28 | 偽 `articleId`（`x`）で probe 投稿成功 |
| 2026-12-04 18:57 | 12-05 03:57 | **実在 `articleId`** で probe 投稿 |
| 2026-12-04 23:29 | 12-05 08:29 | **管理者 uid を騙った投稿** |
| 2026-12-04 23:31 | 12-05 08:31 | 直後に JWT 検証エラー（再試行と推測） |
| 2026-12-04 23:35 | 12-05 08:35 | 偽 `articleId`＋管理者 uid で投稿 |
| 2026-12-04 23:43 | 12-05 08:43 | 別 uid で自己テスト投稿 |
| 2026-12-05 00:49 | 12-05 09:49 | 管理者 uid で再投稿（直前 09:49:03 に検証エラー） |
| 2026-12-05 00:50 | 12-05 09:50 | 全ゼロ uid / 全ゼロ `articleId` で probe |
| 2026-12-07 | 同日 | 調査 → 修正（v2.1.9）→ 鍵ローテーション → 履歴除去 → www / test デプロイ |

---

## 4. 攻撃内容（実ログ）

### 4.1 DynamoDB `homepage-comments` の不正レコード

調査時点の全 10 件のうち **7 件が攻撃由来**（現在は削除済み。以下は調査時スナップショット）。

| UTC | articleId | userId | IP | 国 | UA | 本文（先頭） |
|---|---|---|---|---|---|---|
| 12-03 23:28:18 | `x`（実在しない） | `i43612probe` | 135.26.137.xxx | US | curl/8.18.0 | `i43612-probe-nostore` |
| 12-04 18:57:54 | `0a66cb32-…`（実在） | `probe-i72012` | 84.75.40.xxx | FR | curl/8.18.0 | `ARTEX-PROBE-72012 benign probe` |
| 12-04 23:29:18 | `0a66cb32-…` | **管理者 uid（伏字）** | 84.75.40.xxx | FR | curl/8.18.0 | `ARTEX-VERIFY-84435…` |
| 12-04 23:35:56 | `x` | **管理者 uid（伏字）** | 84.75.40.xxx | FR | curl/8.18.0 | `i84485-probe-test-zzq` |
| 12-04 23:43:09 | `b4cadd68-…` | `zz_ghost2_i84734` | 84.75.40.xxx | FR | Chrome UA 偽装 | `i84734 self-test comment` |
| 12-05 00:49:08 | `0a66cb32-…` | **管理者 uid（伏字）** | 38.57.88.xxx | US | curl/8.18.0 | `ARTEX-VERIFY benign probe` |
| 12-05 00:50:51 | `00000000-…`（全ゼロ） | `000000000000000000000` | 84.75.40.xxx | FR | curl/8.18.0 | `probe` |

観測された特徴：

- UA が `curl/8.18.0`（1件のみ Chrome UA を偽装）
- **実在 `articleId` を使う投稿と、`x` / 全ゼロ UUID を使う投稿が混在** → 本文の `articleId` が無検証で保存されていたことの証拠
- 同一 IP（FR）から複数回、US の IP と併用

### 4.2 Lambda ログ（CloudWatch `/aws/lambda/homepage-app`）

`grep "JWT検証エラー"` 相当のフィルタで **12/04 に 12 件、12/05 に 3 件**（JST）。メッセージは全て `getUser()` の検証失敗で、**偽造トークンの試行錯誤**と整合する。

```
[getUser] JWT検証エラー: signature verification failed
[getUser] JWT検証エラー: "exp" claim timestamp check failed
[getUser] JWT検証エラー: "alg" (Algorithm) Header Parameter value not allowed
[getUser] JWT検証エラー: JWS Protected Header is invalid
```

時刻の抜粋（JST）: `12-05 08:31:21` / `08:31:23` / `09:49:03`（＝ 12-04 23:31 UTC、12-05 00:49 UTC。管理者 uid での投稿の直前・直後と一致）

> 補足：本番の `logger.info` は出力しない設定（`src/lib/env.ts`）のため、**成功したリクエストの記録は残っていない**。追跡できたのは `logger.error` を通る検証失敗のみ。

### 4.3 再現検証（修正前・本番）

`.env` の `JWT_SECRET` で HS256 署名したトークン（`sub` は任意の文字列）を `GET /api/auth/me` に付与：

| ホスト | 結果 |
|---|---|
| `www.okamomedia.tokyo` | `{"isLoggedIn":true,"uid":"zz_repro_probe",…}` → **任意 uid でログイン成立** |
| `test.okamomedia.tokyo` | `{"isLoggedIn":false,"role":"guest"}` → 別鍵のため不成立 |

トークンおよび鍵の値は本ドキュメントには記載しない。

### 4.4 uid の入手経路（修正前の公開 API）

`GET /api/articles/<slug>/comments` は**認証不要**で、DynamoDB の item をそのまま返していた。
実測レスポンス（値はマスク）：

```json
[
  {
    "id": "3798416b-…", "articleId": "OquUjXJcZBmEQ7Lnwnar",
    "content": "コメントいただきありがとうございます。…",
    "userId": "1086…0365",            // ← 管理者の Google uid
    "ipAddress": "219.104.139.xxx",   // ← 投稿者の IP
    "userAgent": "Mozilla/5.0 …",
    "countryCode": "JP", "region": "Tokyo", "dailyHashId": "1cc09a51",
    "gsi1pk": "ALL"
  }
]
```

1 リクエストで **実在 uid・有効な `articleId`・IP・UA** が揃うため、偽造投稿の材料として十分だった。
（管理者 uid は公開リポジトリの `prompt_history/` にも記載があったが、こちらは修正で伏字化した）

---

## 5. 原因

| # | 原因 | 区分 |
|---|---|---|
| 1 | `JWT_SECRET` が公開 GitHub リポジトリの履歴に含まれていた（約7.5ヶ月・未ローテーション） | **直接原因** |
| 2 | コメント一覧 API が未認証で `userId` / `ipAddress` / `userAgent` を返していた | 増幅要因（uid 収集） |
| 3 | コメント投稿が本文の `articleId` を無検証で保存していた | 増幅要因（幽霊コメント） |
| 4 | `getUser()` が uid の実在を確認しない（`users` テーブル照合なし） | 増幅要因（任意 uid が「ログイン済み」になる） |
| 5 | CloudFront 標準アクセスログ無効・本番 `logger.info` 抑止で、リクエスト単位の追跡ができない | 検知・調査の制約 |

---

## 6. 対策（実施済み・v2.1.9）

| 対策 | 内容 | 実装 |
|---|---|---|
| 署名鍵のローテーション | `.env` の `JWT_SECRET` を 64 文字のランダム値に更新し、www / test の Lambda 環境変数へ反映（setup1b） | `.env` |
| 秘密の履歴除去 | `git filter-repo` で全 766 コミットから旧 `JWT_SECRET`・旧 Stripe Webhook シークレット・旧 Firebase API キーを除去。main・既存タグ・全リモートブランチを force push | リポジトリ |
| 現行ファイルの伏字化 | 管理者 uid を `prompt_history/` から除去、テストのフィクスチャはダミー uid に変更 | `prompt_history/20260424_claude_app_test.txt`, `test/api/comments.test.ts` |
| コメント一覧の allowlist 化 | 返却を `id, content, countryCode, region, dailyHashId, createdAt` のみに制限 | `src/app/api/articles/[slug]/comments/route.ts` |
| 記事IDの解決 | 記事は URL の slug から解決し、本文と不一致なら 400・記事なしは 404。保存するのは解決済みの `article.id` | 同上 |
| 回帰テスト | 未認証 401 / allowlist / articleId 不一致 400 / 不明 slug 404 / 1000 文字上限 | `test/api/comments.test.ts` |
| 不正コメント削除 | 攻撃由来 7 件を削除 | DynamoDB |

### 6.1 追加対応（コード修正済み・次回リリースで反映）

インシデント後のレビューで「原因 #4（実在確認の欠落）」と「表示名がクレーム由来であること」「`DAILY_HASH_SALT` の無言フォールバック」が残存していると指摘され、まとめて修正した。**本番未反映**（次回 setup1b で反映）。

| 対策 | 内容 | 実装 |
|---|---|---|
| users テーブルの実在確認 | `getUser()` は users に該当行がある場合のみログイン済みとする。行が無い uid は `guest`、DB 障害時もフェイルクローズ。副次的に退会済みセッションが即時失効する | `src/lib/auth.ts` |
| 表示名の DB 参照 | `name` / `email` / `photoURL` は users テーブルを正とし、欠けている場合のみ JWT クレームへフォールバック（鍵漏洩時に表示名を選べなくする） | `src/lib/auth.ts` |
| ソルトの必須化 | `DAILY_HASH_SALT` の `'default-salt'` フォールバックを廃止。CDK から Lambda へ注入し、setup1b で未設定時に自動生成 | `src/lib/env.ts`, `cdk/lib/infra-stack.ts`, `setup/` |
| 回帰テスト | 存在しない uid → guest / DB の表示名優先 / DB エラーでフェイルクローズ / 期限切れ / ソルト未設定 | `test/lib/auth.test.ts`, `test/cdk/distribution.test.ts` |

> 補足：この対応により、**運用メニューの「アプリコード更新」だけで反映するとコメント投稿が 500 になる**（Lambda に `DAILY_HASH_SALT` が無いため）。次回は setup1b（CDK）で反映する必要がある。

---

## 7. 反映後の検証結果（2026-12-07 実測）

| 検証項目 | `www.okamomedia.tokyo` | `test.okamomedia.tokyo` |
|---|---|---|
| 旧 `JWT_SECRET` で署名したトークン | `{"isLoggedIn":false,"role":"guest"}` ✅ | `{"isLoggedIn":false,"role":"guest"}` ✅ |
| 新 `JWT_SECRET` で署名したトークン | `{"isLoggedIn":true,"uid":"zz_verify_new",…}` ✅ | `guest`（test は別鍵のため不一致＝想定どおり） |
| コメント API の返却項目 | `id, content, countryCode, region, dailyHashId, createdAt` のみ ✅ | 同左 ✅ |
| 不正コメント残存 | 0 件 ✅ | 0 件 ✅ |
| テスト | `npm test`（コメント API）9 件 green ✅ | — |

副作用として、**全ユーザーの既存セッションが失効**（再ログインが必要）。

---

## 8. 残課題

1. **fork 1 件が旧履歴を保持**（force push では消えない）。旧鍵は無効化済みのため実害なしと判断し、現時点では放置
2. GitHub の cached view（コミット SHA 直リンク）はサポート依頼なしでは残る可能性がある
3. GitHub の Secret scanning / Push protection の有効化（未設定）
4. ~~`getUser()` に `users` テーブル存在確認を追加~~ → **対応済み（§6.1、本番未反映）**
5. コメント投稿のレート制限（同一 IP / 同一 uid の連投抑止）
6. CloudFront 標準ログ or WAF ログの有効化（フォレンジック。コストとの相談）
7. JWT に `iss` / `aud` / `kid` を付与し、鍵ローテーションを計画的に行えるようにする

---

## 9. 教訓

1. **秘密情報は「コミットしない」だけでは不十分**。プロンプト履歴・手順書・ログ貼り付けなど、**人間がコピペするファイル**が最大の漏洩経路になる。リポジトリに入れる前に機械的に検査する（gitleaks は新規コミットのみなので、履歴スキャンも併用）
2. **公開 API の返却は allowlist を既定にする**。`...item` のスプレッドは、後から属性が増えたときに黙って公開される
3. **クライアント供給のリソース ID を信用しない**。パス（slug）から解決した値を正とする
4. **鍵は「漏れた前提」でローテーションできる設計にする**（`kid` / 短い TTL / サーバー側セッション失効手段）
5. **検知は「失敗ログ」だけでは足りない**。成功した偽造リクエストを追うにはアクセスログが必要で、今回は `curl` UA と不自然な `articleId` という**データ側の痕跡**が決め手になった
6. 環境ごとに鍵が分かれていたこと（test は別 `JWT_SECRET`）が、**被害の局所化**に効いた
