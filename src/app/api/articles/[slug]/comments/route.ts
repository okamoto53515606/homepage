/**
 * コメント API
 * 
 * GET  /api/articles/[slug]/comments - 記事のコメント一覧を取得
 * POST /api/articles/[slug]/comments - 記事にコメントを投稿（ログイン必要）
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth';
import { getArticleBySlug, getCommentsForArticle } from '@/lib/data';
import { getRequestInfo, getRequiredSecret, logger } from '@/lib/env';
import { createHash } from 'crypto';
import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { getDocClient, Tables } from '@/lib/dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

/**
 * GET /api/articles/[slug]/comments
 * 記事のコメント一覧を取得
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;

  const article = await getArticleBySlug(slug);
  if (!article) {
    return NextResponse.json(
      { error: '記事が見つかりません。' },
      { status: 404 }
    );
  }

  const comments = await getCommentsForArticle(article.id, 100);

  // why:
  //   この GET は未認証で叩ける。DynamoDB の item をそのまま返すと
  //   userId（Google の不変ID）・ipAddress・userAgent・gsi1pk まで公開され、
  //   コメント一覧を1回取得するだけで「実在ユーザーの uid」を収集できてしまう。
  //   漏洩した署名鍵と組み合わせると成りすましの材料になるため、
  //   画面表示に必要な項目だけを allowlist で射影する（PII・内部識別子の露出防止）。
  const publicComments = comments.map((comment) => ({
    id: comment.id,
    content: comment.content,
    countryCode: comment.countryCode,
    region: comment.region,
    dailyHashId: comment.dailyHashId,
    createdAt: comment.createdAt,
  }));

  return NextResponse.json(publicComments);
}

/**
 * IPアドレスと日付から日替わりハッシュIDを生成する
 */
function generateDailyHash(ip: string): string {
  const date = new Date().toISOString().split('T')[0];
  // why: ソルト未設定時の 'default-salt' フォールバックは廃止した。
  //   dailyHashId はコメント欄に公開 ID として表示されるため、推測可能な
  //   既定値で運用すると「IP → 公開 ID」の突合ができてしまう。
  //   秘密の既定値は持たず、未設定なら投稿自体を失敗させる。
  const salt = getRequiredSecret('DAILY_HASH_SALT');
  return createHash('sha256').update(ip + date + salt).digest('hex').substring(0, 8);
}

/**
 * CloudFront ヘッダーからGeo情報を取得する
 */
function getGeoInfoFromHeaders(request: NextRequest): { countryCode: string; regionName: string } {
  const countryCode = request.headers.get('CloudFront-Viewer-Country') || 'N/A';
  const regionName = request.headers.get('CloudFront-Viewer-Country-Region-Name') || 'N/A';
  return { countryCode, regionName };
}

const CommentSchema = z.object({
  content: z.string().min(1, 'コメントは1文字以上で入力してください。').max(1000, 'コメントは1000文字以内で入力してください。'),
  // why: クライアントは今も articleId を送ってくるが、保存する記事IDは
  //      URL の slug から解決した値を正とする。互換のため任意項目として受ける。
  articleId: z.string().optional(),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const user = await getUser();

  if (!user.isLoggedIn || !user.uid || !user.name) {
    return NextResponse.json(
      { status: 'error', message: 'コメントするにはログインが必要です。' },
      { status: 401 }
    );
  }

  const { slug } = await params;
  const article = await getArticleBySlug(slug);
  if (!article) {
    return NextResponse.json(
      { status: 'error', message: '記事が見つかりません。' },
      { status: 404 }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { status: 'error', message: 'リクエストボディが不正です。' },
      { status: 400 }
    );
  }

  const validatedFields = CommentSchema.safeParse(body);

  if (!validatedFields.success) {
    return NextResponse.json(
      { status: 'error', message: validatedFields.error.issues[0].message },
      { status: 400 }
    );
  }

  const { content, articleId } = validatedFields.data;
  const { ip, userAgent } = await getRequestInfo();
  const geoInfo = getGeoInfoFromHeaders(request);

  // why:
  //   以前は body の articleId を無検証で保存していたため、実在しない記事ID
  //   （"x" や 00000000-0000-0000-0000-000000000000）にコメントを作成できた。
  //   URL の slug から解決した article.id を正とし、body が食い違う場合は 400 にする。
  if (articleId && articleId !== article.id) {
    return NextResponse.json(
      { status: 'error', message: '記事IDが一致しません。' },
      { status: 400 }
    );
  }

  try {
    const commentId = randomUUID();

    await getDocClient().send(new PutCommand({
      TableName: Tables.comments,
      Item: {
        commentId,
        articleId: article.id,
        content,
        userId: user.uid,
        countryCode: geoInfo.countryCode,
        region: geoInfo.regionName,
        dailyHashId: generateDailyHash(ip),
        ipAddress: ip,
        userAgent,
        createdAt: new Date().toISOString(),
        // why: 管理画面のコメント一覧は GSI `comments-by-createdAt` (PK=gsi1pk, SK=createdAt) を
        //      新着順にスキャンして取得する。全件を 1 つのパーティションに集約するため
        //      固定値 'ALL' を入れる。欠落すると GSI に載らず管理画面に出ない。
        gsi1pk: 'ALL',
      },
    }));

    revalidatePath(`/articles/${slug}`);

    return NextResponse.json({ status: 'success', message: 'コメントを投稿しました。' });
  } catch (error) {
    logger.error('[API] コメントの投稿に失敗:', error);
    return NextResponse.json(
      { status: 'error', message: 'コメントの投稿中にサーバーエラーが発生しました。' },
      { status: 500 }
    );
  }
}
