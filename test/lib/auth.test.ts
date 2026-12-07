/**
 * getUser() の実在確認テスト
 *
 * why:
 *   署名鍵が漏れた場合、攻撃者は任意の uid で JWT を偽造できる（2026/12 の
 *   コメント偽造インシデント）。署名が正しいだけでは「実在するユーザー」とは
 *   言えないため、users テーブルに該当行がある場合のみログイン済みとして扱う
 *   ことを固定する。併せて、表示名が JWT クレームではなく DB 由来であることを
 *   検証する（鍵漏洩時に表示名を選べないようにする）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SignJWT } from 'jose';

const TEST_SECRET = 'unit-test-jwt-secret';
process.env.JWT_SECRET = TEST_SECRET;

const state = vi.hoisted(() => ({ cookie: undefined as string | undefined }));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      state.cookie === undefined ? undefined : { name, value: state.cookie },
  }),
}));

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock('@/lib/dynamodb', () => ({
  getDocClient: () => ({ send: sendMock }),
  Tables: { users: 'users' },
}));

vi.mock('@/lib/env', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getRequiredSecret: (name: string) => String(process.env[name] ?? ''),
}));

/** 任意の鍵・sub で HS256 トークンを作る（鍵の取り違え検証用） */
async function mintWith(
  secret: string,
  sub: string,
  claims: Record<string, unknown> = {},
  expiration: number | string = '1h',
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiration)
    .sign(new TextEncoder().encode(secret));
}

const mint = (sub: string, claims: Record<string, unknown> = {}) =>
  mintWith(TEST_SECRET, sub, claims);

beforeEach(() => {
  state.cookie = undefined;
  sendMock.mockReset();
});

describe('getUser() — users テーブルの実在確認', () => {
  it('Cookie がない → guest', async () => {
    const { getUser } = await import('@/lib/auth');
    await expect(getUser()).resolves.toEqual({ isLoggedIn: false, role: 'guest' });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('署名が不正 → guest', async () => {
    state.cookie = await mintWith('wrong-secret', 'u1');
    sendMock.mockResolvedValue({ Item: { displayName: 'x' } });
    const { getUser } = await import('@/lib/auth');
    await expect(getUser()).resolves.toEqual({ isLoggedIn: false, role: 'guest' });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('users に存在しない uid → guest（鍵漏洩時の任意 uid を拒否）', async () => {
    state.cookie = await mint('ghost-uid', { name: '管理 太郎', email: 'ghost@example.com' });
    sendMock.mockResolvedValue({ Item: undefined });
    const { getUser } = await import('@/lib/auth');
    // why: クレームに name があっても返さない（存在しない uid は未ログイン）
    await expect(getUser()).resolves.toEqual({ isLoggedIn: false, role: 'guest' });
  });

  it('実在 + access_expiry が未来 → paid_member、表示名は DB 値', async () => {
    state.cookie = await mint('u1', {
      name: 'クレーム表示名',
      email: 'claim@example.com',
      picture: 'https://claim.example/p.png',
    });
    sendMock.mockResolvedValue({
      Item: {
        email: 'db@example.com',
        displayName: 'DB 表示名',
        photoURL: 'https://db.example/p.png',
        access_expiry: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    const { getUser } = await import('@/lib/auth');
    const user = await getUser();
    expect(user).toMatchObject({
      isLoggedIn: true,
      uid: 'u1',
      role: 'paid_member',
      name: 'DB 表示名',
      email: 'db@example.com',
      photoURL: 'https://db.example/p.png',
    });
  });

  it('DB の displayName が空の場合のみクレームへフォールバック', async () => {
    state.cookie = await mint('u2', { name: 'クレーム表示名' });
    sendMock.mockResolvedValue({
      Item: { email: null, displayName: null, photoURL: null, access_expiry: null },
    });
    const { getUser } = await import('@/lib/auth');
    const user = await getUser();
    expect(user.isLoggedIn).toBe(true);
    expect(user.role).toBe('free_member');
    expect(user.name).toBe('クレーム表示名');
  });

  it('DynamoDB 参照エラー → guest（フェイルクローズ）', async () => {
    state.cookie = await mint('u3');
    sendMock.mockRejectedValue(new Error('ProvisionedThroughputExceeded'));
    const { getUser } = await import('@/lib/auth');
    await expect(getUser()).resolves.toEqual({ isLoggedIn: false, role: 'guest' });
  });

  it('期限切れトークン → guest', async () => {
    state.cookie = await mintWith(
      TEST_SECRET,
      'u4',
      {},
      Math.floor(Date.now() / 1000) - 3600,
    );
    sendMock.mockResolvedValue({ Item: { displayName: 'x' } });
    const { getUser } = await import('@/lib/auth');
    await expect(getUser()).resolves.toEqual({ isLoggedIn: false, role: 'guest' });
  });
});
