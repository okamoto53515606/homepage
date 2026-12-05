/**
 * Gemini が返す JSON テキストの安全なパース
 *
 * why:
 *   responseMimeType: 'application/json' を指定していても、Gemini は本文文字列の
 *   中に生の制御文字（改行・タブ等）をエスケープせずに返すことがある。
 *   JSON.parse はこれを `Bad control character in string literal` で拒否するため、
 *   数十秒かけた記事生成が丸ごと失敗する（2026/12/05 本番で実際に発生）。
 *
 *   ここでは「JSON 文字列リテラル内の制御文字」だけを最小限エスケープして再パースする。
 *   モデル側の出力が壊れている場合に備え、呼び出し側が生レスポンスをログに残して
 *   再試行できるよう、パース処理だけを純粋関数として切り出す。
 */

/** スキーマは Zod に限らず「parse できるもの」を受け取る（テストで差し替えやすくするため） */
export interface JsonSchemaLike<T> {
  parse: (value: unknown) => T;
}

/**
 * JSON 文字列リテラル内の制御文字を、等価なエスケープシーケンスに置き換える。
 *
 * - 文字列の外側にある構造上の空白（\n \r \t）はそのまま残す
 * - 文字列の外側にあるその他の制御文字は取り除く（構造を壊さないため）
 * - すでにエスケープ済みの `\n` などは二重エスケープしない
 */
export function escapeControlCharsInJsonStrings(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (const ch of text) {
    const code = ch.charCodeAt(0);

    if (inString) {
      if (escaped) {
        // 直前がバックスラッシュ → エスケープ済みの 1 文字なので触らない
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (code < 0x20) {
        switch (ch) {
          case '\n':
            out += '\\n';
            break;
          case '\r':
            out += '\\r';
            break;
          case '\t':
            out += '\\t';
            break;
          case '\b':
            out += '\\b';
            break;
          case '\f':
            out += '\\f';
            break;
          default:
            out += `\\u${code.toString(16).padStart(4, '0')}`;
        }
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // 構造として意味のある空白は残し、それ以外の制御文字だけ捨てる
    if (code < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') continue;
    out += ch;
  }

  return out;
}

/** ```json ... ``` のようなコードフェンスを剥がす（JSON モードでも稀に付くことがある） */
function stripCodeFence(text: string): string {
  const matched = text.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  return matched ? matched[1] : text;
}

/**
 * モデル出力を JSON としてパースし、スキーマで検証する。
 *
 * まずそのまま、次に制御文字をエスケープして、最後にコードフェンスを剥がして再挑戦する。
 * どれも失敗した場合は最後のエラーを投げる（呼び出し側が生レスポンスをログに残す）。
 */
export function parseAiJson<T>(text: string, schema: JsonSchemaLike<T>): T {
  const fenced = stripCodeFence(text);
  const candidates = new Set<string>([text]);
  for (const base of [text, fenced]) {
    candidates.add(base);
    candidates.add(escapeControlCharsInJsonStrings(base));
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return schema.parse(JSON.parse(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
