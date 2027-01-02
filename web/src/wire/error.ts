/** Bytes that are not the protocol. `code` is the name the test vectors use. */
export class ProtocolError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
