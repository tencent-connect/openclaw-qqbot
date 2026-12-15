/** 一次发送的结果：成功时带 messageId，失败时带 error 和平台返回的说明。 */
export interface SendResult {
  messageId?: string;
  error?: string;
  errorCode?: string;
  qqBizCode?: number;
  /** 平台返回的 HTTP 状态码 */
  httpStatus?: number;
  /** 平台返回的错误说明 */
  bizMessage?: string;
}

/** 把发送时抛出的错误整理成带 HTTP 状态码和平台说明的结构。 */
export function describeSendError(err: unknown): SendResult {
  if (err instanceof Error) {
    const result: SendResult = { error: err.message };
    if ('code' in err) result.errorCode = String((err as any).code);
    if ('qqBizCode' in err) result.qqBizCode = (err as any).qqBizCode;
    if ('bizCode' in err) result.qqBizCode ??= (err as any).bizCode;
    if ('httpStatus' in err) result.httpStatus = Number((err as any).httpStatus);
    if ('bizMessage' in err) result.bizMessage = String((err as any).bizMessage);
    return result;
  }
  return { error: String(err) };
}
