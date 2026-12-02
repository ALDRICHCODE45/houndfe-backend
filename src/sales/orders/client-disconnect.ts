/**
 * pos-orders-shipping / T2 (S3b) — abort signal for a client that went away.
 *
 * The response (socket) `close` event with the response not yet finished
 * means the client disconnected. Never `req.destroyed`: it is already true
 * once the body was parsed (incident 053429df, bulk statements).
 */
export interface ClosableResponse {
  readonly writableEnded: boolean;
  on(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
}

export function clientDisconnectSignal(res: ClosableResponse): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    dispose: () => res.off('close', onClose),
  };
}
