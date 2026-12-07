interface Env {
  BETTER_AUTH_SECRET: string;
  /** Neon connection string for the business database (sales data). D1 stays on auth. */
  DATABASE_URL: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    DATABASE_URL: string;
  }
}

declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
