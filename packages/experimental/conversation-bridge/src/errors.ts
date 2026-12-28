/** A request the caller got wrong, with the HTTP status that says how. */
export class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
