import { NextRequest, NextResponse } from "next/server";
import { execSync } from "child_process";
import { resolve } from "path";
import { existsSync, readFileSync } from "fs";
import { randomBytes } from "crypto";
import { readEnv, writeEnvValues } from "@/lib/env";
import { deployMonitoringStacks, EMAIL_PATTERN } from "@/lib/cdk-ops";
import {
  startPhase,
  completePhase,
  addPhaseError,
  clearPhaseErrors,
  updatePhaseComment,
} from "@/lib/setup-state";
import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  UpdateUserPoolClientCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { WAFV2Client, ListWebACLsCommand } from "@aws-sdk/client-wafv2";
import {
  LambdaClient,
  GetFunctionConfigurationCommand,
  UpdateFunctionConfigurationCommand,
} from "@aws-sdk/client-lambda";
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";

/**
 * setup1b: InfraStack デプロイ
 *
 * 処理の流れ:
 *   1. HomepageWafStack をデプロイ (us-east-1)
 *   2. cdk-outputs.json から WAF ACL ARN を取得
 *   3. HomepageDynamoDbStack をデプロイ (InfraStack, ap-northeast-1)
 *   4. cdk-outputs.json からリソース情報を取得 → .env に書き込み
 *   5. Cognito コールバック URL に CloudFront ドメインを追加
 *   6. setup-state.json を更新
 *
 * リクエストボディ:
 *   { wafMode: 'ip' | 'captcha', allowedIPs: string[] }
 *
 * 注意: Docker ビルドを含むため 30〜60 分かかる場合があります。
 */
export async function POST(req: NextRequest) {
  const env = readEnv();

  if (!env.get("AWS_ACCESS_KEY_ID") || !env.get("AWS_SECRET_ACCESS_KEY")) {
    return NextResponse.json(
      { error: "AWS キーが設定されていません。Step 0 を完了してください" },
      { status: 400 },
    );
  }

  const cognitoUserPoolId = env.get("COGNITO_USER_POOL_ID") ?? "";
  const cognitoClientId = env.get("COGNITO_CLIENT_ID") ?? "";
  const cognitoDomain = env.get("COGNITO_DOMAIN") ?? "";
  let jwtSecret = env.get("JWT_SECRET") ?? "";

  if (!cognitoUserPoolId || !cognitoClientId) {
    return NextResponse.json(
      { error: "Cognito 情報が見つかりません。Step 1a を完了してください" },
      { status: 400 },
    );
  }

  if (!jwtSecret) {
    jwtSecret = randomBytes(48).toString("hex");
    writeEnvValues({ JWT_SECRET: jwtSecret });
  }

  // why: コメント投稿者の IP を日替わりで匿名化するソルト。アプリは既定値を持たない
  //   （未設定なら投稿を 500 にする）ため、未設定ならここで生成して .env に保存する。
  let dailyHashSalt = env.get("DAILY_HASH_SALT") ?? "";
  if (!dailyHashSalt) {
    dailyHashSalt = randomBytes(32).toString("hex");
    writeEnvValues({ DAILY_HASH_SALT: dailyHashSalt });
  }

  const body = await req.json().catch(() => ({}));
  const wafMode: string = body.wafMode ?? "none";
  const allowedIPs: string[] = Array.isArray(body.allowedIPs)
    ? body.allowedIPs
        // why: CloudFront を IPv4 限定運用に変更したため、入力された IPv6 (`:` を含む)
        //      は WAF IPSet に登録しても無効。誤登録防止のためここで弾く。
        .filter((ip: string) => ip.trim() && !ip.includes(":"))
    : [];

  // why: アラート通知先。
  //   - 未指定（undefined）なら .env の現状を維持
  //   - 空文字なら「通知しない」（購読を作らない）
  //   - 形式が不正なら何もせず 400（入力ミスで購読が消える事故を防ぐ）
  const alarmEmailRaw: unknown = body.alarmEmail;
  const alarmEmail =
    typeof alarmEmailRaw === "string"
      ? alarmEmailRaw.trim()
      : env.get("ALARM_EMAIL") ?? "";
  if (alarmEmail && !EMAIL_PATTERN.test(alarmEmail)) {
    return NextResponse.json(
      { error: "アラート通知先メールアドレスの形式が不正です" },
      { status: 400 },
    );
  }

  if (wafMode === "ip" && allowedIPs.length === 0) {
    return NextResponse.json(
      { error: "IP 制限モードでは許可 IPv4 アドレスを 1 つ以上入力してください" },
      { status: 400 },
    );
  }

  const projectRoot = resolve(process.cwd(), "..");
  const awsEnv = {
    ...process.env,
    AWS_ACCESS_KEY_ID: env.get("AWS_ACCESS_KEY_ID")!,
    AWS_SECRET_ACCESS_KEY: env.get("AWS_SECRET_ACCESS_KEY")!,
    AWS_REGION: env.get("AWS_REGION") ?? "ap-northeast-1",
  };
  const execOpts = {
    cwd: projectRoot,
    env: awsEnv,
    stdio: "pipe" as const,
  };
  const wafExecOpts = {
    ...execOpts,
    env: { ...awsEnv, AWS_REGION: "us-east-1" },
  };

  startPhase("setup1b", "WAF スタックのデプロイ開始");
  clearPhaseErrors("setup1b");

  try {
    if (!env.get("JWT_SECRET")) {
      updatePhaseComment("setup1b", "JWT_SECRET を自動生成して .env に保存しました");
    }

    // =========================================================
    // Step 0: CDK Bootstrap (us-east-1 + ap-northeast-1)
    // =========================================================
    updatePhaseComment("setup1b", "CDK bootstrap を実行中 (us-east-1)...");
    execSync(
      `npx cdk bootstrap --region us-east-1`,
      { ...wafExecOpts, timeout: 300_000 },
    );

    const awsRegion = awsEnv.AWS_REGION ?? "ap-northeast-1";
    if (awsRegion !== "us-east-1") {
      updatePhaseComment("setup1b", `CDK bootstrap を実行中 (${awsRegion})...`);
      execSync(
        `npx cdk bootstrap --region ${awsRegion}`,
        { ...execOpts, timeout: 300_000 },
      );
    }

    // =========================================================
    // Step 1: HomepageWafStack デプロイ (us-east-1)
    //
    // why: wafMode='none' の場合は WAF を関連付けないため、WafStack のデプロイ自体
    //      をスキップする。空文字 ARN を InfraStack に渡せば webAclId は undefined
    //      に解釈される（infra-stack.ts 側で実装済み）。
    // =========================================================
    let wafAclArn = "";

    if (wafMode !== "none") {
      updatePhaseComment("setup1b", "HomepageWafStack をデプロイ中...");

      const wafContextArgs = [
        `--context wafMode=${wafMode}`,
        wafMode === "ip" ? `--context allowedIPs=${allowedIPs.join(",")}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      execSync(
        `npx cdk deploy HomepageWafStack --require-approval never --outputs-file cdk-outputs.json ${wafContextArgs}`,
        { ...wafExecOpts, timeout: 300_000 }, // 5分
      );

      // WAF ACL ARN 取得（outputs-file -> WAF API の順でフォールバック）
      wafAclArn = await resolveWafAclArn(projectRoot, wafExecOpts, {
        accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
        secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
      });

      if (!wafAclArn) {
        throw new Error(
          "WAF ACL ARN が cdk-outputs.json から取得できませんでした",
        );
      }
    } else {
      updatePhaseComment(
        "setup1b",
        "WAF なしモードのため HomepageWafStack のデプロイをスキップします",
      );
    }

    // =========================================================
    // Step 2: HomepageDynamoDbStack (InfraStack) デプロイ
    //
    // Docker ビルドを含むため 30〜60 分かかる場合があります。
    // =========================================================
    updatePhaseComment(
      "setup1b",
      "InfraStack をデプロイ中（Docker ビルドを含むため時間がかかります）...",
    );

    const infraContextArgs = [
      `--context wafAclArn=${wafAclArn}`,
      `--context cognitoUserPoolId=${cognitoUserPoolId}`,
      `--context cognitoClientId=${cognitoClientId}`,
      `--context cognitoDomain=${cognitoDomain}`,
      `--context jwtSecret=${jwtSecret}`,
      `--context dailyHashSalt=${dailyHashSalt}`,
      // why: 独自ドメインを setup2b で付けた後、setup1b を再実行しても
      //   CloudFront の Aliases / ViewerCertificate / Lambda env CLOUDFRONT_DOMAIN が
      //   default cf domain に巻き戻さないよう、.env の CUSTOM_DOMAIN /
      //   CUSTOM_DOMAIN_CERT_ARN を CDK context として渡す。
      //   両方揃っていなければ CDK 側で default 挨それ（予期された振る舞い）。
      `--context customDomain=${env.get("CUSTOM_DOMAIN") ?? ""}`,
      `--context customDomainCertArn=${env.get("CUSTOM_DOMAIN_CERT_ARN") ?? ""}`,
    ]
      .filter(Boolean)
      .join(" ");

    execSync(
      `npx cdk deploy HomepageDynamoDbStack --require-approval never --outputs-file cdk-outputs.json ${infraContextArgs}`,
      { ...execOpts, timeout: 3_600_000 }, // 60分（Docker ビルド込み）
    );

    // =========================================================
    // Step 3: .env にリソース情報を書き込む
    //
    // why: `cdk deploy ... --outputs-file` は同一ファイルを 2 回指定すると
    //      2 回目の内容で上書きされる仕様（過去バージョンとの互換で挙動も揺れる）。
    //      また CDK が差分なしと判定した際にファイルを書き換えないケースが観測されたため、
    //      cdk-outputs.json から値が取れなかった場合は CloudFormation DescribeStacks
    //      で直接取得する確実なフォールバックを入れる。
    // =========================================================
    let infraOutputs: Record<string, string> = {};
    try {
      const outputs2 = JSON.parse(
        readFileSync(resolve(projectRoot, "cdk-outputs.json"), "utf-8"),
      );
      infraOutputs = outputs2?.HomepageDynamoDbStack ?? {};
    } catch {
      infraOutputs = {};
    }

    if (!infraOutputs["AppDistributionDomain"]) {
      updatePhaseComment(
        "setup1b",
        "cdk-outputs.json から取得できなかったため CloudFormation から直接取得中...",
      );
      infraOutputs = await fetchInfraStackOutputs({
        region: awsEnv.AWS_REGION,
        accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
        secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
      });
    }

    const envUpdates: Record<string, string> = {};

    const keyMap: Record<string, string> = {
      MediaBucketName: "S3_BUCKET_NAME",
      AppDistributionId: "CLOUDFRONT_DISTRIBUTION_ID",
      AppDistributionDomain: "CLOUDFRONT_DOMAIN",
      StripeWebhookProxyUrl: "STRIPE_WEBHOOK_PROXY_URL",
    };

    for (const [cdkKey, envKey] of Object.entries(keyMap)) {
      if (infraOutputs[cdkKey]) {
        envUpdates[envKey] = infraOutputs[cdkKey];
      }
    }

    // why: 独自ドメイン適用済み（.env に CUSTOM_DOMAIN がある）なら、CDK output の
    //   default cf domain を CLOUDFRONT_DOMAIN に上書きしない。上書きすると以降の
    //   API/UI が default cf domain を見てしまい、独自ドメインが剥がれた以前の
    //   振る舞いに逆戻りする。default cf domain は CLOUDFRONT_DEFAULT_DOMAIN に保存して
    //   おく（ロールバック用）。
    const customDomainPersisted = env.get("CUSTOM_DOMAIN") ?? "";
    if (customDomainPersisted && infraOutputs["AppDistributionDomain"]) {
      envUpdates["CLOUDFRONT_DOMAIN"] = customDomainPersisted;
      envUpdates["CLOUDFRONT_DEFAULT_DOMAIN"] =
        env.get("CLOUDFRONT_DEFAULT_DOMAIN") ?? infraOutputs["AppDistributionDomain"];
    }

    // TABLE_PREFIX は固定値
    envUpdates["TABLE_PREFIX"] = "homepage-";
    // アラート通知先（空文字は「通知しない」）
    envUpdates["ALARM_EMAIL"] = alarmEmail;

    writeEnvValues(envUpdates);

    // =========================================================
    // Step 3.5: Lambda 環境変数に CLOUDFRONT_DOMAIN / CLOUDFRONT_DISTRIBUTION_ID を注入
    //
    // 理由:
    //   CDK 内で appLambda.addEnvironment(distribution.distributionDomainName) すると
    //   Lambda↔Distribution 間で CloudFormation の循環依存が発生するため、
    //   デプロイ完了後に SDK で後付けして循環を回避する。
    //   再デプロイ毎に CDK が env を巧き戻すが、この Step で必ず再設定されるので整合性は保てる。
    //
    //   CUSTOM_DOMAIN が .env にあれば独自ドメインを CLOUDFRONT_DOMAIN に入れる（サイト
    //   コードが CLOUDFRONT_DOMAIN を SOL として参照しているため）。setup2b 未完了なら
    //   default cf domain を入れる（現状互換）。
    const lambdaFunctionName = "homepage-app"; // cdk/lib/infra-stack.ts と同じ固定名
    const customDomain = env.get("CUSTOM_DOMAIN") ?? "";
    const cfDomain = customDomain || infraOutputs["AppDistributionDomain"];
    const cfDistId = infraOutputs["AppDistributionId"];
    if (cfDomain && cfDistId) {
      await upsertLambdaEnv({
        region: env.get("AWS_REGION") ?? "ap-northeast-1",
        accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
        secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
        functionName: lambdaFunctionName,
        upsert: {
          CLOUDFRONT_DOMAIN: cfDomain,
          CLOUDFRONT_DISTRIBUTION_ID: cfDistId,
        },
      });
    }

    // =========================================================
    // Step 4: Cognito コールバック URL に CloudFront ドメインを追加
    // =========================================================
    const cloudfrontDomain = infraOutputs["AppDistributionDomain"] ?? "";
    if (cloudfrontDomain) {
      await addCognitoCallbackUrl({
        region: env.get("AWS_REGION") ?? "ap-northeast-1",
        accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
        secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
        userPoolId: cognitoUserPoolId,
        clientId: cognitoClientId,
        cloudfrontDomain,
      });
    }

    // =========================================================
    // Step 5: wafMode='none' の場合は HomepageWafStack を破棄
    //
    // why:
    //   WAF v2 (CLOUDFRONT scope) は WebACL が存在するだけで月額約 $5 の固定費 +
    //   ルール単位課金が発生する。ユーザーが「WAF なし」を選んだのに過去デプロイで
    //   残置された Stack が料金を食うのを防ぐため、InfraStack の webAclId を切り離した
    //   直後にスタックごと削除する。
    //
    //   順序:
    //     1. InfraStack を webAclId=undefined で更新（上の Step 2 で完了済み）
    //        → CloudFront からの WebACL 関連付けが外れる
    //     2. `cdk destroy HomepageWafStack` で IPSet / WebACL を一括削除
    //
    //   スタックが未作成なら no-op（DescribeStacks でチェックしてから destroy）。
    // =========================================================
    let wafDestroyed = false;
    if (wafMode === "none") {
      try {
        const cfn = new CloudFormationClient({
          region: "us-east-1",
          credentials: {
            accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
            secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
          },
        });
        let stackExists = false;
        try {
          await cfn.send(
            new DescribeStacksCommand({ StackName: "HomepageWafStack" }),
          );
          stackExists = true;
        } catch {
          // ValidationError: Stack does not exist → 削除不要
          stackExists = false;
        }
        if (stackExists) {
          updatePhaseComment(
            "setup1b",
            "WAF なしモードのため HomepageWafStack を削除中（料金発生防止）...",
          );
          execSync(
            `npx cdk destroy HomepageWafStack --force`,
            { ...wafExecOpts, timeout: 600_000 }, // 10分
          );
          wafDestroyed = true;
        }
      } catch (destroyErr) {
        // why: 破棄失敗でもセットアップ全体は成功扱いにする（手動削除で回復可能）。
        //      ただしユーザーに気付いてもらうためエラーとして記録する。
        const msg =
          destroyErr instanceof Error ? destroyErr.message : String(destroyErr);
        addPhaseError(
          "setup1b",
          "waf-destroy",
          `HomepageWafStack の自動削除に失敗しました。AWS コンソールから手動削除してください: ${msg}`,
        );
      }
    }

    // =========================================================
    // Step 6: 監視スタック（アラート通知）のデプロイ
    //
    // why:
    //   - 監視はアプリ用スタックと独立しているため、ここで失敗してもサイト公開
    //     自体は成功させる（セットアップをブロックしない）。
    //   - 宛先が空なら「通知しない」設定として CDK 側が購読を作らない。
    //   - リソース作成は bootstrap の実行ロールが行うため、homepage-deployer に
    //     SNS / CloudWatch の権限追加は不要。
    // =========================================================
    let monitoringWarning = "";
    try {
      updatePhaseComment(
        "setup1b",
        "監視スタック（アラート通知）をデプロイ中...",
      );
      deployMonitoringStacks({
        creds: {
          accessKeyId: env.get("AWS_ACCESS_KEY_ID")!,
          secretAccessKey: env.get("AWS_SECRET_ACCESS_KEY")!,
          region: env.get("AWS_REGION") ?? "ap-northeast-1",
        },
        alarmEmail,
        distributionId: infraOutputs["AppDistributionId"],
      });
    } catch (monitoringErr) {
      const msg =
        monitoringErr instanceof Error
          ? monitoringErr.message
          : String(monitoringErr);
      monitoringWarning =
        "監視スタックのデプロイに失敗しました（サイトの公開自体は完了しています）。" +
        "setup 画面の「アラート設定を反映」または `npx cdk deploy HomepageMonitoringStack HomepageMonitoringEdgeStack` で再実行してください: " +
        msg;
      addPhaseError("setup1b", "monitoring", monitoringWarning);
    }

    const completeMessage = wafDestroyed
      ? `InfraStack デプロイ完了。CloudFront: ${cloudfrontDomain}（HomepageWafStack を削除しました）`
      : `InfraStack デプロイ完了。CloudFront: ${cloudfrontDomain}`;
    completePhase("setup1b", completeMessage);

    return NextResponse.json({
      success: true,
      message: wafDestroyed
        ? "setup1b のデプロイが完了しました（HomepageWafStack を削除しました）"
        : "setup1b のデプロイが完了しました",
      cloudfrontDomain,
      envUpdates,
      wafMode,
      wafAclArn,
      wafDestroyed,
      monitoringWarning: monitoringWarning || undefined,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "CDK デプロイに失敗しました";
    const stderr =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr: unknown }).stderr).slice(-3000)
        : "";
    addPhaseError("setup1b", "cdk-deploy-1b", `${message}\n${stderr}`.trim());
    return NextResponse.json(
      { error: message, details: stderr },
      { status: 500 },
    );
  }
}

async function resolveWafAclArn(projectRoot: string, execOpts: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: "pipe";
}, awsCredentials: {
  accessKeyId: string;
  secretAccessKey: string;
}) {
  const outputsPath = resolve(projectRoot, "cdk-outputs.json");

  if (existsSync(outputsPath)) {
    const outputs = JSON.parse(readFileSync(outputsPath, "utf-8"));
    const fromFile = findStackOutput(outputs, "HomepageWafStack", "WebAclArn");
    if (fromFile) return fromFile;
  }

  try {
    const waf = new WAFV2Client({
      region: "us-east-1",
      credentials: {
        accessKeyId: awsCredentials.accessKeyId,
        secretAccessKey: awsCredentials.secretAccessKey,
      },
    });
    const listed = await waf.send(
      new ListWebACLsCommand({
        Scope: "CLOUDFRONT",
        Limit: 100,
      }),
    );
    // WAF 名は cdk/lib/waf-stack.ts の固定値
    const matched = listed.WebACLs?.find((acl) => acl.Name === "homepage-app-waf");
    if (matched?.ARN) return matched.ARN;
  } catch {
    // no-op: 最終的に呼び出し元でエラーにする
  }

  return "";
}

/**
 * why: cdk-outputs.json が無い / 古い場合でも正しい値を返すため、
 *      CloudFormation API から InfraStack(HomepageDynamoDbStack) の Outputs を
 *      直接取得する。--outputs-file の挙動はスタックが差分なしのときや
 *      複数回呼び出しで不安定になることがあり、ここがサイト URL 空欄の根本原因。
 */
async function fetchInfraStackOutputs(opts: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): Promise<Record<string, string>> {
  const cfn = new CloudFormationClient({
    region: opts.region,
    credentials: {
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
    },
  });
  const res = await cfn.send(
    new DescribeStacksCommand({ StackName: "HomepageDynamoDbStack" }),
  );
  const stack = res.Stacks?.[0];
  const result: Record<string, string> = {};
  for (const o of stack?.Outputs ?? []) {
    if (o.OutputKey && o.OutputValue) result[o.OutputKey] = o.OutputValue;
  }
  return result;
}

function findStackOutput(
  outputs: Record<string, Record<string, string>>,
  stackName: string,
  key: string,
) {
  if (outputs?.[stackName]?.[key]) {
    return outputs[stackName][key];
  }

  for (const [name, values] of Object.entries(outputs ?? {})) {
    if (!name.includes(stackName)) continue;
    if (values?.[key]) return values[key];
  }

  return "";
}

/**
 * Cognito App Client のコールバック URL に CloudFront ドメインを追加する
 */
async function addCognitoCallbackUrl(opts: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  userPoolId: string;
  clientId: string;
  cloudfrontDomain: string;
}) {
  const client = new CognitoIdentityProviderClient({
    region: opts.region,
    credentials: {
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
    },
  });

  // 既存の設定を取得
  const described = await client.send(
    new DescribeUserPoolClientCommand({
      UserPoolId: opts.userPoolId,
      ClientId: opts.clientId,
    }),
  );

  const existingCallbacks = described.UserPoolClient?.CallbackURLs ?? [];
  const existingLogouts = described.UserPoolClient?.LogoutURLs ?? [];

  const newCallback = `https://${opts.cloudfrontDomain}/api/admin/auth/callback`;
  const newLogout = `https://${opts.cloudfrontDomain}/admin/login`;

  const updatedCallbacks = existingCallbacks.includes(newCallback)
    ? existingCallbacks
    : [...existingCallbacks, newCallback];

  const updatedLogouts = existingLogouts.includes(newLogout)
    ? existingLogouts
    : [...existingLogouts, newLogout];

  await client.send(
    new UpdateUserPoolClientCommand({
      UserPoolId: opts.userPoolId,
      ClientId: opts.clientId,
      CallbackURLs: updatedCallbacks,
      LogoutURLs: updatedLogouts,
      // 既存設定を維持
      SupportedIdentityProviders:
        described.UserPoolClient?.SupportedIdentityProviders,
      AllowedOAuthFlows: described.UserPoolClient?.AllowedOAuthFlows,
      AllowedOAuthScopes: described.UserPoolClient?.AllowedOAuthScopes,
      AllowedOAuthFlowsUserPoolClient:
        described.UserPoolClient?.AllowedOAuthFlowsUserPoolClient,
    }),
  );
}

/**
 * Lambda 関数の環境変数に指定キーを upsert する（既存 env は保持）。
 *
 * 目的:
 *   CDK スタック内で distribution.distributionDomainName を Lambda env に直接
 *   入れると CloudFormation 循環依存が発生するため、デプロイ完了後にここで注入する。
 *   既存の env を取得してマージ更新することで、CDK が設定した他の env を壊さない。
 */
async function upsertLambdaEnv(opts: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  functionName: string;
  upsert: Record<string, string>;
}) {
  const client = new LambdaClient({
    region: opts.region,
    credentials: {
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
    },
  });

  const current = await client.send(
    new GetFunctionConfigurationCommand({ FunctionName: opts.functionName }),
  );

  const merged = {
    ...(current.Environment?.Variables ?? {}),
    ...opts.upsert,
  };

  await client.send(
    new UpdateFunctionConfigurationCommand({
      FunctionName: opts.functionName,
      Environment: { Variables: merged },
    }),
  );
}
