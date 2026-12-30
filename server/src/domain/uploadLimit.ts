/** The largest document anyone can upload. Keep in step with client/src/utils/uploads.ts. */
export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

/** Files travel as base64, a third larger than the original. The web server (nginx) must allow this size too. */
export const UPLOAD_BODY_LIMIT = '68mb';

/** Only the document upload addresses accept a request that large. */
export const UPLOAD_PATHS = /^\/api\/(crm\/kyc|client-smart\/scoring|credit\/(applications|assets)\/[^/]+)\/documents\/?$/i;
