interface Env {
  BETTER_AUTH_SECRET: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}

declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
