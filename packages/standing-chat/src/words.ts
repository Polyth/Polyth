/** A message's id in the stream. The server's page and the browser's live
 *  answer give the same one, so an answer that settles is not drawn anew. */
export const wordId = (sessionId: string, messageId: string): string => `${sessionId}:${messageId}`;
