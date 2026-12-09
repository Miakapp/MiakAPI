import type { Frame } from '../protocol/codec.js';

export interface SocketHandlers {
  message(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
  error(error: Error): void;
}

export interface ManagedSocket {
  readonly bufferedBytes: number;
  write(bytes: Uint8Array): Promise<void>;
  close(code?: number, reason?: string): void;
  terminate(): void;
  detach(): void;
}

export interface SocketFactory {
  /** Transfers a created transport to its owner before asynchronous readiness work begins. */
  connect(
    url: string,
    handlers: SocketHandlers,
    signal: AbortSignal,
    onSocket?: (socket: ManagedSocket) => void,
  ): Promise<ManagedSocket>;
}

export interface RuntimeTimer {
  cancel(): void;
}

export interface CoordinatorRuntime {
  readonly socketFactory: SocketFactory;
  now(): number;
  random(): number;
  setTimer(callback: () => void, delayMs: number): RuntimeTimer;
}

export type BrowserRuntime = CoordinatorRuntime;

export interface SessionTransport {
  readonly generation: number;
  readonly epoch: Uint8Array;
  send(frame: Frame): Promise<void>;
}

export function delay(runtime: CoordinatorRuntime, delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = runtime.setTimer(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    const abort = () => {
      timer.cancel();
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * Settles with `work`, or rejects with `failure()` once `delayMs` elapse,
 * aborting `controller` so the work can let go of its sockets. A result that
 * arrives after the deadline is handed to `late` so it can be released.
 * A network call that never answers must not hold a coordinator forever.
 */
export function withDeadline<T>(
  runtime: CoordinatorRuntime,
  delayMs: number,
  failure: () => Error,
  work: Promise<T>,
  options: { controller?: AbortController; late?: (value: T) => void } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = runtime.setTimer(() => {
      expired = true;
      const error = failure();
      options.controller?.abort(error);
      reject(error);
    }, delayMs);
    work.then((value) => {
      if (expired) {
        options.late?.(value);
        return;
      }
      timer.cancel();
      resolve(value);
    }, (error: unknown) => {
      if (expired) return;
      timer.cancel();
      reject(error);
    });
  });
}
