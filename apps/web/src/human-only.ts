/**
 * Shown when the Runtime refuses a decision only the user may make (error code HUMAN_ONLY, docs/product-spec.md section 6.2) because the page carried
 * no web-only credential. The dev server adds the credential from a file (apps/web/web-human-token.ts); a restart of the web service re-reads it.
 */
export const HUMAN_ONLY_MESSAGE = "页面凭证未生效：请重启网页服务";
