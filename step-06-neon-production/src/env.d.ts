interface Env {
  BETTER_AUTH_SECRET: string;
  /**
   * Direct connector URL for the dev branch. The Worker never reads it: it
   * is the source for the HYPERDRIVE binding's local connection string in
   * `wrangler dev` and the tests (see .dev.vars.example).
   */
  CONNECTOR_DATABASE_URL: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** Local-only source for the Hyperdrive binding's connection string. */
    CONNECTOR_DATABASE_URL: string;
  }
}

declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}

declare module "*.ts?raw" {
  const source: string;
  export default source;
}
