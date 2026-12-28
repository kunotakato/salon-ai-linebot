export type ReadBodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "body_too_large" | "body_read_failed" };

/**
 * リクエスト・レスポンスの本文をストリームで読み、上限（maxBytes）を超えた時点で読み取りを中断する。
 *
 * - 返すバイト列は変換しない（署名検証にそのまま使う）。
 * - 上限超過時は cancel() を呼ぶが、その完了は待たない（cancel の失敗・長時間待機で応答を遅らせない）。
 * - getReader() / read() の失敗は body_read_failed として返す（例外オブジェクトは返さない）。
 * - 終了時はリーダーのロックを解放する。
 * - signal（任意）が中断されたら、読み取りを中断して body_read_failed を返す（応答本文が止まった場合の打ち切り用）。
 *
 * 注意：保持するのは上限までのチャンクだが、1チャンクの大きさは実行環境に依存するため、
 * メモリ使用量が厳密に maxBytes 以下になるとは限らない。
 */
export async function readBodyWithLimit(
  source: { readonly body: ReadableStream<Uint8Array> | null },
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ReadBodyResult> {
  const body = source.body;
  if (!body) return { ok: true, bytes: new Uint8Array(0) };

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return { ok: false, reason: "body_read_failed" };
  }

  // 中断されたら cancel する（read() の待機が解け、下の catch に進む）
  const onAbort = () => cancelWithoutWaiting(reader);
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        cancelWithoutWaiting(reader);
        return { ok: false, reason: "body_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    cancelWithoutWaiting(reader);
    return { ok: false, reason: "body_read_failed" };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // 解放に失敗しても結果は変えない
    }
  }

  // cancel 後の read() は done を返すため、中断された場合は途中までの本文を成功として返さない
  if (signal?.aborted) return { ok: false, reason: "body_read_failed" };

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/** cancel の同期例外・非同期の失敗を握りつぶし、完了は待たない */
function cancelWithoutWaiting(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => undefined);
  } catch {
    // 何もしない
  }
}
