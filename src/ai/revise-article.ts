/**
 * 記事修正（@google/genai 直利用）
 *
 * why: genkit を廃止し直接 Gemini API を呼ぶ（docs/genkit-vs-direct-gemini.md 参照）。
 * genkit の definePrompt / defineFlow / Handlebars テンプレートを、プレーンな
 * テンプレートリテラル + Zod バリデーションに置き換え。
 */

import type { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { logger } from '@/lib/env';
import { GEMINI_MODEL, fetchImageAsPart, logRawModelResponse } from './client';
import { parseAiJson } from './json-output';

// ---------------------------------------------------------------------------
// スキーマ定義
// ---------------------------------------------------------------------------

export const ReviseArticleInputSchema = z.object({
  currentTitle: z.string(),
  currentContent: z.string(),
  revisionRequest: z.string(),
  imageUrls: z.array(z.string().url()).optional(),
  existingTags: z.array(z.string()).optional(),
});
export type ReviseArticleInput = z.infer<typeof ReviseArticleInputSchema>;

export const ReviseArticleOutputSchema = z.object({
  revisedTitle: z.string(),
  revisedContent: z.string(),
  revisedExcerpt: z.string(),
  revisedTags: z.array(z.string()),
});
export type ReviseArticleOutput = z.infer<typeof ReviseArticleOutputSchema>;

// ---------------------------------------------------------------------------
// プロンプト構築
// ---------------------------------------------------------------------------

function buildPrompt(input: ReviseArticleInput): string {
  const parts: string[] = [
    `あなたはプロの編集者です。
与えられた既存の記事（現在のタイトルと本文）を、ユーザーからの「修正依頼」に沿って修正してください。
出力は指定されたスキーマ（revisedTitle, revisedContentなど）に厳密に従ってください。

# 既存の記事

## 現在のタイトル:
${input.currentTitle}

## 現在の本文 (Markdown):
${input.currentContent}


# ユーザーからの修正依頼
${input.revisionRequest}`,
  ];

  if (input.imageUrls && input.imageUrls.length > 0) {
    parts.push(`
# 利用可能な画像
以下の画像のみを、記事の文脈に合わせて使用または再配置してください。このリストにないURLは絶対に使用しないでください。

【最重要】Markdown内の画像URLは、下記の「正確なURL」欄に記載されたものを一字一句そのままコピーして使用してください。URLを変換したり、別の形式にしたり、推測したりすることは絶対に禁止です。

${input.imageUrls.map((url, i) => `### 画像${i + 1}
- 正確なURL: ${url}`).join('\n\n')}`);
  }

  if (input.existingTags && input.existingTags.length > 0) {
    parts.push(`
## 参考タグリスト:
タグを修正・生成する際は、以下の既存タグリストを参考にしてください。表記揺れ（大文字小文字の違いなど）を防ぐため、可能な限りこのリスト内の表記に合わせてください。リストにない新しいタグを生成しても構いません。
- ${input.existingTags.join(', ')}`);
  }

  parts.push(`

# 出力形式
- revisedTitle: 修正後の、読者の興味を引き、SEOにも配慮した魅力的なタイトル。
- revisedContent: 修正後の、構造化された読みやすいMarkdown形式の本文。画像を埋め込む際は、必ず「利用可能な画像URLリスト」内のURLを使用してください。
- revisedExcerpt: 修正後の、記事全体を1文で要約した短い文章。
- revisedTags: 修正後の、記事に関連する5〜7個のキーワードの配列。`);

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// メイン関数
// ---------------------------------------------------------------------------

/**
 * JSON パース失敗時の再試行回数（初回 + 1 回）。
 * why: 記事修正は既存本文をそのまま返すため出力が長く、制御文字混入で崩れやすい。
 *      生成側（generate-article.ts）と同じ方針で 1 回だけ引き直す。
 */
const MAX_JSON_ATTEMPTS = 2;

/** リトライを諦めるまでの経過時間（Lambda timeout 300 秒に対する安全弁） */
const RETRY_BUDGET_MS = 150_000;

/** 再試行時に添える指示（出力崩れの主因である制御文字のエスケープを明示する） */
const RETRY_HINT = `【再試行】前回の応答は JSON として解釈できませんでした。
文字列リテラル内の改行・タブ・その他の制御文字は必ず \\n \\t のようにエスケープし、
有効な JSON オブジェクトだけを出力してください（コードフェンスや前置きの文章は不要）。`;

/**
 * AI で記事を修正する。
 *
 * @param ai - createGemini() で生成した GoogleGenAI インスタンス
 * @param input - 修正パラメータ
 * @returns 修正後の記事
 */
export async function reviseArticleDraft(
  ai: GoogleGenAI,
  input: ReviseArticleInput,
): Promise<ReviseArticleOutput> {
  const prompt = buildPrompt(input);

  logger.info('[AI] 記事修正を開始...');

  const imageParts = await Promise.all((input.imageUrls ?? []).map(fetchImageAsPart));

  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_JSON_ATTEMPTS; attempt += 1) {
    const result = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            ...imageParts,
            ...(attempt > 1 ? [{ text: RETRY_HINT }] : []),
          ],
        },
      ],
      config: {
        maxOutputTokens: 65536,
        responseMimeType: 'application/json',
      },
    });

    const text = result.text ?? '';
    const finishReason = result.candidates?.[0]?.finishReason;

    try {
      // why: 制御文字の混入を自動修復してからスキーマ検証する（json-output.ts 参照）。
      return parseAiJson(text, ReviseArticleOutputSchema);
    } catch (error) {
      lastError = error;
      logger.error(
        `[AI] Gemini 出力のパースに失敗 (attempt ${attempt}/${MAX_JSON_ATTEMPTS}, finishReason=${String(finishReason)}, chars=${text.length}):`,
        error,
      );
      // why: 壊れた箇所を後から検証できるよう、切り詰めずに全文を残す。
      logRawModelResponse('[AI] Gemini 生レスポンス全文 (revise)', text);
    }

    if (Date.now() - startedAt > RETRY_BUDGET_MS) {
      logger.error('[AI] リトライの時間予算を超えたため再試行しません (revise)');
      break;
    }
  }

  logger.error('[AI] Gemini 出力のパースに最終的に失敗しました (revise):', lastError);
  throw new Error('AI が不正な形式の JSON を返しました。再試行してください。');
}
