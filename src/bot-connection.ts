/** Temporary connection failure before a bot can finish startup. */
export class BotConnectionError extends Error {}

export function temporaryHttpStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 429 || status >= 500);
}

export function temporaryNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError') return true;
  const cause = error.cause as NodeJS.ErrnoException | undefined;
  return cause?.code !== undefined && /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(cause.code);
}
