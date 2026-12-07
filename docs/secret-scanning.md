# 秘密情報スキャン（gitleaks）

## なぜ GitHub の push protection だけでは足りないか

- GitHub の secret scanning / push protection は **プロバイダ形式**（`ghp_` / `AKIA` / `sk_live_` / `whsec_` など）を検出する。
- 本プロジェクトの `JWT_SECRET` のような **独自のランダム文字列は標準パターンに該当しない**。実際、2026/12 のコメント偽造インシデントは push protection が有効な状態でも防げなかった（`prompt_history/` に貼られた値が素通り）。
- push protection は **GitHub への push しか止めない**。ローカルの `git commit` は素通りする。

そのため、リポジトリ固有の秘密名を検出するルールを `.gitleaks.toml` に定義し、CI とローカルの両方で使う。

## 検出ルール（`.gitleaks.toml`）

| ルール | 対象 |
|---|---|
| `custom-env-secret` | `JWT_SECRET` / `DAILY_HASH_SALT` / `AWS_SECRET_ACCESS_KEY` / `GOOGLE_CLIENT_SECRET` / `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `GEMINI_API_KEY` などに **20文字以上**の値が入っている行 |
| （既定ルール） | `ghp_…` / `AKIA…` / `sk_live_…` / `whsec_…` などの標準パターン（`[extend] useDefault = true` で維持） |

> `[extend] useDefault = true` を消すと既定ルールが無効になるため消さないこと。

## ローカルで実行

```bash
docker run --rm -v "$PWD:/repo" -w /repo ghcr.io/gitleaks/gitleaks:latest \
  detect --source=. --config=.gitleaks.toml --redact -v
```

- `--redact` を付けると検出値がマスクされる（ログ共有時に必須）
- `detect` は **Git 履歴全体**を走査する。作業ツリーだけを見るなら `--no-git`

## pre-commit でローカルコミットを止める（任意・推奨）

`gitleaks` バイナリが入っている場合、`.git/hooks/pre-commit` に以下を置くと push 前に止められる。

```bash
#!/bin/sh
# why: push protection はローカル commit を止めないため、コミット時点で検出する
gitleaks protect --staged --config .gitleaks.toml --redact
```

```bash
chmod +x .git/hooks/pre-commit
```

チームで共有する場合は `.githooks/pre-commit` に置き、各開発者が `git config core.hooksPath .githooks` を実行する。

## CI

`.github/workflows/security.yml` の `gitleaks` ジョブが **リポジトリ直下の `.gitleaks.toml` を自動で読む**（追加設定は不要）。

## 誤検知が出たとき

- **実値は絶対に allowlist に書かない**
- `.gitleaks.toml` の `[allowlist]` に `paths` / `regexes` / `commits` で追加し、**なぜ除外してよいか**をコメントで残す

## 既知の履歴検出（allowlist 済み）

2026/12 の調査で全履歴（743 コミット）を走査したところ 24 件検出された。いずれも `prompt_history/` の 2025/11〜2026/04 の記録で、現行の有効な秘密は含まれていない。

| 内容 | 判定 |
|---|---|
| `STRIPE_SECRET_KEY=xxx_STRIPE_SECRET_KEY` / `whsec_test_cli_xxxxxxxx` | **プレースホルダの誤検知**（実キーではない） |
| S3 presigned URL の `X-Amz-Credential`（キーID） | 期限切れ |
| Firebase ID トークン | 期限切れ（1時間） |
| `[getUser] Checking access for user: <21桁uid>` | API キーの誤検知 |

**実在の Stripe キー（`sk_test_` / `pk_test_`）は履歴に含まれていない**ことを確認済み（全履歴を grep）。Stripe 側の失効対応は不要。プレースホルダ表記は `[allowlist].regexes` で除外し、それ以外（uid 誤検知・期限切れトークン等）は該当コミットを `commits` allowlist に理由付きで登録している。履歴からの完全除去（`git filter-repo`）は別タスク。
