/**
 * コメント API の認証 + 入力検証テスト
 *
 * why:
 *   コメント機能は未認証ユーザーでも GET でき、POST はログイン必須。
 *   - 未ログイン → 401
 *   - 不正な JSON → 400
 *   - 1000 文字超 → 400 (サーバー側 Zod 検証)
 *   - 空文字 → 400
 *   - <script> や javascript: URL を含む payload は **サーバーは保存するだけ**。
 *     表示時の rehype-sanitize がエスケープする責務（GET 結果に raw HTML が
 *     ブラウザで実行されないことは別途 e2e で確認）。
 *     ここでは「過大入力 / 無効 JSON / 認証欠落」のサーバーゲート箇所だけ守る。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth', () => ({
  getUser: vi.fn(async () => ({ isLoggedIn: false, role: 'guest' })),
}));

vi.mock('@/lib/data', () => ({
  getArticleBySlug: vi.fn(async () => ({ id: 'art-1', slug: 'test' })),
  getCommentsForArticle: vi.fn(async () => []),
}));

vi.mock('@/lib/env', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  getRequestInfo: vi.fn(async () => ({ ip: '203.0.113.1', userAgent: 'vitest' })),
  // why: ソルトは既定値フォールバックを廃止したため、テストでも明示的に返す
  getRequiredSecret: (name: string) => process.env[name] ?? 'test-secret',
}));

// why: POST が「どの articleId で保存したか」を検証するため、DynamoDB の send を
//      モジュールレベルで捕捉できるようにする（getDocClient が呼ばれる度に
//      新しい send を生成すると検証できない）。
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn(async () => ({})) }));

vi.mock('@/lib/dynamodb', () => ({
  getDocClient: vi.fn(() => ({ send: sendMock })),
  Tables: { comments: 'comments' },
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const params = Promise.resolve({ slug: 'test' });

beforeEach(() => {
  vi.clearAllMocks();
  sendMock.mockClear();
});

describe('GET /api/articles/[slug]/comments — 公開項目の allowlist', () => {
  it('userId / ipAddress / userAgent を返さない', async () => {
    // why: 未認証で叩ける GET が DynamoDB item を丸ごと返すと、
    //      実在ユーザーの uid と IP アドレスが誰でも収集できてしまう。
    const data = await import('@/lib/data');
    vi.mocked(data.getCommentsForArticle).mockResolvedValueOnce([
      {
        id: 'c1',
        articleId: 'art-1',
        // why: 実在ユーザーの uid をフィクスチャに使わない（テストコードも公開される）
        userId: '100000000000000000001',
        content: 'hi',
        countryCode: 'JP',
        region: 'Tokyo',
        dailyHashId: '1cc09a51',
        createdAt: '2026-07-31T14:12:38.350Z',
        ipAddress: '203.0.113.9',
        userAgent: 'curl/8.18.0',
      } as never,
    ]);
    const { GET } = await import('@/app/api/articles/[slug]/comments/route');
    const req = new NextRequest('https://example.com/api/articles/test/comments');
    const res = await GET(req, { params });
    const body = (await res.json()) as Array<Record<string, unknown>>;

    expect(res.status).toBe(200);
    expect(body).toHaveLength(1);
    expect(Object.keys(body[0]).sort()).toEqual(
      ['content', 'countryCode', 'createdAt', 'dailyHashId', 'id', 'region'].sort(),
    );
    expect(body[0]).not.toHaveProperty('userId');
    expect(body[0]).not.toHaveProperty('ipAddress');
    expect(body[0]).not.toHaveProperty('userAgent');
  });
});

describe('POST /api/articles/[slug]/comments — 攻撃観点', () => {
  it('未ログインで POST → 401', async () => {
    const { POST } = await import('@/app/api/articles/[slug]/comments/route');
    const req = new NextRequest('https://example.com/api/articles/test/comments', {
      method: 'POST',
      body: JSON.stringify({ content: 'hi', articleId: 'art-1' }),
    });
    const res = await POST(req, { params });
    expect(res.status).toBe(401);
  });

  describe('ログイン済み', () => {
    beforeEach(async () => {
      const auth = await import('@/lib/auth');
      vi.mocked(auth.getUser).mockResolvedValue({
        isLoggedIn: true,
        uid: 'u1',
        name: 'Tester',
        email: 't@example.com',
        role: 'free_member',
      });
    });

    it('不正な JSON → 400', async () => {
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: '{not-json',
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(400);
    });

    it('1001 文字（上限超え） → 400', async () => {
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: JSON.stringify({ content: 'a'.repeat(1001), articleId: 'art-1' }),
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(400);
    });

    it('空文字 → 400', async () => {
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: JSON.stringify({ content: '', articleId: 'art-1' }),
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(400);
    });

    it('articleId を省略しても slug から解決した ID で保存する → 200', async () => {
      // why: クライアント供給の articleId を信用しない設計の確認。
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: JSON.stringify({ content: 'hi' }),
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(200);
      const input = sendMock.mock.calls[0][0].input as { Item: { articleId: string } };
      expect(input.Item.articleId).toBe('art-1');
    });

    it('body の articleId が slug の記事と不一致 → 400', async () => {
      // why: 実在しない記事ID（"x" 等）への幽霊コメント作成を防ぐ回帰テスト。
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: JSON.stringify({ content: 'hi', articleId: 'x' }),
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(400);
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('存在しない slug → 404', async () => {
      const data = await import('@/lib/data');
      vi.mocked(data.getArticleBySlug).mockResolvedValueOnce(undefined as never);
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/nope/comments', {
        method: 'POST',
        body: JSON.stringify({ content: 'hi' }),
      });
      const res = await POST(req, { params: Promise.resolve({ slug: 'nope' }) });
      expect(res.status).toBe(404);
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('XSS payload は受理される（サーバー保存）が、サニタイズは描画側責務', async () => {
      // why: ここでは「サーバーが 500 落ちしない」「Zod が機械的に許可する範囲を変えない」
      //      ことだけを担保する。HTML サニタイズの実機検証は e2e/視覚テストの担当。
      const { POST } = await import('@/app/api/articles/[slug]/comments/route');
      const req = new NextRequest('https://example.com/api/articles/test/comments', {
        method: 'POST',
        body: JSON.stringify({
          content: '<script>alert(1)</script>[click](javascript:alert(2))',
          articleId: 'art-1',
        }),
      });
      const res = await POST(req, { params });
      expect(res.status).toBe(200);
    });
  });
});
