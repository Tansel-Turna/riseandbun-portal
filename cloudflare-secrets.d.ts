// `wrangler types` only sees vars from wrangler.jsonc and `.dev.vars`, and
// `.dev.vars` is gitignored — so on CI the secrets are missing from the
// generated CloudflareEnv. Declared here instead; this list is also the set
// of `wrangler secret` values the Worker needs to run.
interface CloudflareEnv {
  AUTH_SECRET: string;
  SQUARE_APPLICATION_ID: string;
  SQUARE_APPLICATION_SECRET: string;
  SQUARE_WEBHOOK_SIGNATURE_KEY: string;
  PORTAL_PASSWORD_MARGATE: string;
  PORTAL_PASSWORD_SOHO: string;
}
