/**
 * AI（Gemini）出力の JSON パース耐性テスト
 *
 * why:
 *   2026/12/05 の本番障害（Gemini が文字列リテラル内に生の制御文字を返し
 *   `Bad control character in string literal` で記事生成が失敗）の再発防止。
 *   「制御文字を自動修復してパースできること」「直せない場合は再試行し、
 *   生レスポンスを全文ログに残すこと」を回帰テストで固定する。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import { escapeControlCharsInJsonStrings, parseAiJson } from '@/ai/json-output';

vi.mock('@/lib/env', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/ai/client', () => ({
  GEMINI_MODEL: 'test-model',
  fetchImageAsPart: vi.fn(),
  logRawModelResponse: vi.fn(),
}));

const ArticleSchema = {
  parse: (value: unknown) => {
    const v = value as { title?: unknown };
    if (typeof v.title !== 'string') throw new Error('title is required');
    return v as { title: string };
  },
};

describe('escapeControlCharsInJsonStrings', () => {
  it('文字列リテラル内の生の改行・タブ・CR をエスケープする', () => {
    // "1行目<改行>2行目<タブ>3行目<CR>" を生の制御文字で含む JSON
    const broken = '{"title":"1行目\n2行目\t3行目\r"}';
    const fixed = escapeControlCharsInJsonStrings(broken);

    expect(fixed).toBe('{"title":"1行目\\n2行目\\t3行目\\r"}');
    expect(JSON.parse(fixed)).toEqual({ title: '1行目\n2行目\t3行目\r' });
  });

  it('すでにエスケープ済みの \\n は二重エスケープしない', () => {
    const alreadyEscaped = '{"title":"改行は\\nです"}';
    expect(escapeControlCharsInJsonStrings(alreadyEscaped)).toBe(alreadyEscaped);
    expect(JSON.parse(escapeControlCharsInJsonStrings(alreadyEscaped))).toEqual({
      title: '改行は\nです',
    });
  });

  it('エスケープされた引用符の直後の制御文字も正しく扱う', () => {
    const broken = '{"title":"say \\"hi\\"\nnext"}';
    const parsed = JSON.parse(escapeControlCharsInJsonStrings(broken));
    expect(parsed).toEqual({ title: 'say "hi"\nnext' });
  });

  it('文字列の外側にある構造上の空白は変更しない', () => {
    const pretty = '{\n  "title": "ok"\n}';
    expect(escapeControlCharsInJsonStrings(pretty)).toBe(pretty);
  });

  it('文字列の外側にある意味のない制御文字は取り除く', () => {
    const broken = '{\u0001"title":"ok"}';
    expect(JSON.parse(escapeControlCharsInJsonStrings(broken))).toEqual({ title: 'ok' });
  });
});

describe('parseAiJson', () => {
  it('正常な JSON はそのままパースする', () => {
    expect(parseAiJson('{"title":"ok"}', ArticleSchema)).toEqual({ title: 'ok' });
  });

  it('制御文字が混入した JSON を修復してパースする（本番障害の再現ケース）', () => {
    const broken = '{"title":"前半\n後半"}';
    expect(() => JSON.parse(broken)).toThrow();
    expect(parseAiJson(broken, ArticleSchema)).toEqual({ title: '前半\n後半' });
  });

  it('コードフェンス付きの JSON もパースする', () => {
    expect(parseAiJson('```json\n{"title":"ok"}\n```', ArticleSchema)).toEqual({ title: 'ok' });
  });

  it('修復しても壊れている場合は最後のエラーを投げる', () => {
    expect(() => parseAiJson('{"title":', ArticleSchema)).toThrow();
  });
});

describe('generateArticleDraft の再試行', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeAi(responses: string[]) {
    const generateContent = vi.fn(async () => {
      const text = responses.shift() ?? '';
      return { text, candidates: [{ finishReason: 'STOP' }] };
    });
    return { ai: { models: { generateContent } } as unknown as GoogleGenAI, generateContent };
  }

  const input = { contentGoal: 'テスト記事を書く', context: 'テスト用のコンテキストです' };

  it('1回目が制御文字入りでも修復して成功し、再試行しない', async () => {
    const { generateArticleDraft } = await import('@/ai/generate-article');
    const { ai, generateContent } = makeAi([
      '{"title":"T","slug":"s","markdownContent":"本文\n続き","excerpt":"e","tags":["a"]}',
    ]);

    const result = await generateArticleDraft(ai, input);

    expect(result.title).toBe('T');
    expect(result.markdownContent).toBe('本文\n続き');
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('JSON として壊れている場合は 1 回だけ再試行し、生レスポンスを全文ログに残す', async () => {
    const { generateArticleDraft } = await import('@/ai/generate-article');
    const { logRawModelResponse } = await import('@/ai/client');
    const { ai, generateContent } = makeAi([
      '{"title": 壊れている',
      '{"title":"T","slug":"s","markdownContent":"本文","excerpt":"e","tags":["a"]}',
    ]);

    const result = await generateArticleDraft(ai, input);

    expect(result.title).toBe('T');
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(logRawModelResponse).toHaveBeenCalledTimes(1);
    expect(logRawModelResponse).toHaveBeenCalledWith(
      expect.stringContaining('generate'),
      '{"title": 壊れている',
    );
  });

  it('2回とも壊れている場合は失敗する（無限リトライしない）', async () => {
    const { generateArticleDraft } = await import('@/ai/generate-article');
    const { ai, generateContent } = makeAi(['壊れた1', '壊れた2']);

    await expect(generateArticleDraft(ai, input)).rejects.toThrow('AI が不正な形式の JSON を返しました');
    expect(generateContent).toHaveBeenCalledTimes(2);
  });
});
