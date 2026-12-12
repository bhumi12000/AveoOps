/**
 * The error type AveoOps uses for problems the person using the app should see.
 *
 * Resolvers turn a UserFacingError into `{ ok: false, error, details }`, so its
 * message reaches the browser unchanged. Anything else is treated as a bug: it
 * is logged and shown as a plain "Something went wrong" message with a time reference.
 *
 * Kept in its own pure module (no Forge imports) so every other pure module
 * (model.js, taskOps.js) can use it without importing each other.
 */
export class UserFacingError extends Error {
  /**
   * @param {string} message Plain-language explanation, safe to show.
   * @param {object} [details] Extra data for the UI, for example
   *   `{ code: 'OUT_OF_SEQUENCE', openBlockers: [...] }` or `{ fieldErrors: {...} }`.
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'UserFacingError';
    this.userFacing = true;
    this.details = details;
  }
}
