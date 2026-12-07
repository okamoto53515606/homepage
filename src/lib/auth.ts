/**
 * 認証ユーティリティ（サーバーサイド専用）
 *
 * HttpOnlyセッションクッキーを使用してユーザー認証状態を管理します。
 *
 * 【認証フロー】
 * 1. クライアントで /api/auth/google/start に遷移
 * 2. サーバー側で Authorization Code + PKCE を実行
 * 3. /api/auth/google/callback でカスタムJWT発行 → セッションクッキーとして設定
 * 4. 以降、getUser()でJWTを検証
 *
 * 【ロール判定の仕組み】
 * - guest: 未ログイン、または users テーブルに実在しない uid
 * - free_member: users テーブルに実在し、有料アクセス権なし
 * - paid_member: users テーブルに実在し、DynamoDBのaccess_expiryが有効
 *
 * 【実在確認と表示名の扱い】
 * - 署名が正しいだけでは「実在するユーザー」とは限らない。署名鍵が漏れると
 *   任意の uid を騙れる（2026/12 のコメント偽造インシデント）。そのため
 *   users テーブルに該当行がある場合のみログイン済みとして扱う。
 *   副次的に、退会済み（users 行が削除済み）のセッションも即時失効する。
 * - name / email / photoURL は **DB を正**とし、欠けている場合のみ JWT の
 *   クレームにフォールバックする。クレーム由来だと鍵の漏洩時に表示名まで
 *   自由に選べてしまう。
 */

import { cookies } from 'next/headers';
import { jwtVerify } from 'jose';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { getDocClient, Tables } from './dynamodb';
import { logger } from './env';

export type UserRole = 'guest' | 'free_member' | 'paid_member';

export interface User {
  isLoggedIn: boolean;
  uid?: string;
  name?: string | null;
  email?: string | null;
  photoURL?: string | null;
  role: UserRole;
  accessExpiry?: string | null;
}

export type UserInfo = User;

const SESSION_COOKIE_NAME = 'session';

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is not set');
  }
  return new TextEncoder().encode(secret);
}

/**
 * サーバーコンポーネント/アクションから呼び出す関数
 * セッションクッキー（JWT）を検証し、ユーザー情報とロールを返す
 */
export async function getUser(): Promise<User> {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get(SESSION_COOKIE_NAME)?.value;

  if (!sessionCookie) {
    return { isLoggedIn: false, role: 'guest' };
  }

  try {
    const { payload } = await jwtVerify(sessionCookie, getJwtSecret(), {
      algorithms: ['HS256'],
    });

    const uid = payload.sub as string;

    // why:
    //   署名検証だけでは「実在するユーザーか」は分からない。署名鍵が漏れた場合、
    //   攻撃者は任意の uid でトークンを偽造できるため、users テーブルに該当行が
    //   ある場合のみログイン済みとして扱う（存在確認）。
    const lookup = await fetchUserRecord(uid);
    if (!lookup.ok) {
      return { isLoggedIn: false, role: 'guest' };
    }
    if (!lookup.item) {
      logger.warn(`[getUser] users テーブルに存在しない uid のセッションを拒否: ${uid}`);
      return { isLoggedIn: false, role: 'guest' };
    }

    const accessExpiry = toValidDate(lookup.item.access_expiry);
    const role: UserRole =
      accessExpiry && accessExpiry > new Date() ? 'paid_member' : 'free_member';

    // why: 表示名・メール・画像は DB を正とする。JWT のクレームはログイン時点の
    //   コピーであり、鍵が漏れると攻撃者が自由に選べる値になるため。
    return {
      isLoggedIn: true,
      uid,
      email: asNonEmptyString(lookup.item.email) ?? asNonEmptyString(payload.email) ?? null,
      name: asNonEmptyString(lookup.item.displayName) ?? asNonEmptyString(payload.name) ?? null,
      photoURL: asNonEmptyString(lookup.item.photoURL) ?? asNonEmptyString(payload.picture) ?? null,
      role,
      accessExpiry: accessExpiry ? accessExpiry.toISOString() : null,
    };

  } catch (error: unknown) {
    const errorMessage = (error as { message?: string })?.message;
    if (errorMessage?.includes('expired')) {
      logger.info(`[getUser] JWT期限切れ`);
    } else {
      logger.error(`[getUser] JWT検証エラー: ${errorMessage}`);
    }
    return { isLoggedIn: false, role: 'guest' };
  }
}

/**
 * users テーブルから表示名・メール・画像・有料期限を取得する
 *
 * why:
 *   - 「DB 障害」と「行が存在しない」を呼び出し側で区別できるようにする。
 *     行が無い＝なりすまし（拒否）、DB 障害＝確認不能（フェイルクローズ）。
 *   - 取得項目を明示し、将来 users に増えた属性を無意識に公開しないようにする。
 */
async function fetchUserRecord(uid: string): Promise<{
  ok: boolean;
  item?: Record<string, unknown>;
}> {
  try {
    const result = await getDocClient().send(new GetCommand({
      TableName: Tables.users,
      // users テーブルの PK は docs/database-schema_v2.md の仕様に従い google_uid
      Key: { google_uid: uid },
      ProjectionExpression: 'email, displayName, photoURL, access_expiry',
    }));
    return { ok: true, item: (result.Item as Record<string, unknown> | undefined) ?? undefined };
  } catch (error) {
    // why: 確認できないときに「とりあえずログイン済み」へ倒すと、鍵漏洩時の
    //   任意 uid ログインが DB 障害中だけ復活する。フェイルクローズにする。
    logger.error('[getUser] users テーブルの参照に失敗:', error);
    return { ok: false };
  }
}

/** 文字列として有効な値だけを取り出す（空文字・非文字列は null） */
function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** ISO 8601 文字列を Date に変換する（不正値は null） */
function toValidDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}
