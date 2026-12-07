# Step 05 — Notes

**Live `/mcp` URL:** https://learn-mcp-step-05.humailafarooq77.workers.dev/mcp

**Defence video:** _(recorded at the step 8 milestone — see `SUBMITTING.md` section 10)_

## Resources

| What | Where |
| --- | --- |
| Migrations (one per normal form) | `db/migrations/0001_flat_sales.sql`, `0002_first_normal_form.sql`, `0003_second_normal_form.sql`, `0004_third_normal_form.sql` |
| Migration runner | `npm run db:migrate` (idempotent; records runs in `schema_migrations`) |
| Anomaly demos | `npm run db:anomalies` (every demo rolled back) |
| Counts + constraint proofs | `npm run db:verify` |
| Copy demo data into my company | `npm run db:seed -- <my-org-id>` |
| Connection check | `npm run db:ping` |
| Neon branch | `step-05-dev` (reached only through `DATABASE_URL`, never committed) |
| Stage tables (teaching artifacts) | `staging.flat_sales`, `staging.flat_sales_1nf`, `staging.orders_2nf`, `staging.products_2nf`, `staging.order_items_2nf` |
| Final tables | `customers`, `categories`, `products`, `orders`, `order_items` (all in `public`) |

## Stage 3: the anomalies, as actually demonstrated

`npm run db:anomalies` on `step-05-dev`, every demo inside a transaction that was
rolled back — `flat_sales` held 142 rows before and 142 rows after.

**1. Update anomaly — one customer, two cities.** Someone "fixes" Lahore Grocers'
city on the year's second half only:

```sql
UPDATE staging.flat_sales
SET customer_city = 'Sheikhupura'
WHERE customer_name = 'Lahore Grocers' AND sale_date >= '2026-06-01';
-- (UPDATE 7 row(s))
```

The same customer now answers to two different cities, and nothing says which is right:

| customer_city | rows |
| --- | --- |
| Lahore | 8 |
| Sheikhupura | 7 |

**2. Insert anomaly — a customer with no order has no home.** The only way to record
a customer who has not bought yet is a row of blanks:

```sql
INSERT INTO staging.flat_sales (order_no, customer_name, customer_email, customer_city)
VALUES ('SO-9001', 'New Town Retail', 'hello@newtown.pk', 'Gujrat');
```

One row with `sale_date`, `product_name`, `product_category`, `unit_price` and
`quantity` all **NULL** — or, with a fake order, a sale that never happened.

**3. Delete anomaly — one delete erases a customer.** Gilgit Traders has exactly one
order line. `DELETE` it and `remaining_rows = 0`: their name, email and city exist
nowhere in the database.

## The normalization walkthrough

One migration per form, applied in order by `npm run db:migrate` (each in its own
transaction, recorded in `schema_migrations`):

```
staging.flat_sales (142)          the raw spreadsheet, kept untouched
        │ 0002  1NF
staging.flat_sales_1nf (147)      every cell atomic, one product per row
        │ 0003  2NF
staging.orders_2nf (140)          ┐
staging.products_2nf (9)          ├ one dependency per table
staging.order_items_2nf (147)     ┘ (only whole-key facts on the line)
        │ 0004  3NF + tenant keys
customers (11) · categories (4) · products (9) · orders (140) · order_items (147)
                                    all under org_id = 'demo-org'
```

### 1NF — each cell holds one value (`0002_first_normal_form.sql`)

- **Rule:** atomic values, no repeating groups.
- **Columns that broke it:** `product_name` and `product_category` (five bundle rows
  hold two products in one cell, e.g. `'Potato Chips 150g, Mango Juice 1L'`), and
  `unit_price` (one price covering two products, unrecoverable without parsing).
- **What moved:** the five bundle rows split into ten — 142 → **147** rows — each line
  carrying one product. Every line takes its category and price from rows where that
  product appears alone.
- **A real data finding:** SO-2003 lists two products under **one** category cell
  (`'Beverages'`), so pairing the two cells position by position would pad a line
  with NULL. Splitting only the name array and looking the category up per product
  handles it; the `CHECK (position(',' IN …) = 0)` rules on the new table refuse
  anything ambiguous. The quantity is copied to both split lines — the spreadsheet
  cannot say how a bundle's quantity divides, and that ambiguity is the anomaly.

### 2NF — every non-key column depends on the whole key (`0003_second_normal_form.sql`)

- **Rule:** 1NF plus no partial dependency on part of a composite key. The key here
  is `(order_no, product_name)`.
- **Columns that broke it:** `sale_date`, `customer_*` depend on `order_no` alone;
  `product_category`, `unit_price` depend on `product_name` alone. Only `quantity`
  (the quantity *of this product in this order*) depends on the whole key.
- **What moved:** one table per side of the dependency — `orders_2nf` (140) and
  `products_2nf` (9) hold the partials; `order_items_2nf` (147) keeps only
  `quantity` and points at both parents by foreign key. **No `unit_price` on the
  line** — strict 2NF leaves it behind, and 0004 deliberately brings it back (below).
- **Guard:** before trusting `GROUP BY` picks, 0003 asserts that no order disagrees
  with itself about its date or customer, and no product about its category or
  price — otherwise it raises instead of silently picking one row.

### 3NF — no non-key column depends on another (`0004_third_normal_form.sql`)

- **Rule:** 2NF plus no transitive dependency (key → column → column).
- **Chains that broke it:** `order_no → customer_name → customer_city` (the city is
  a fact about the customer) and `product_name → product_category` (a fact about the
  product). Book lesson 19.5 shows the same pattern with a company name copied onto
  every row, and one rename producing two names.
- **What moved:** each fact gets its own table — `customers`, `categories`,
  `products` — and the others name it by key. An order stores `customer_email`, a
  product stores `category_id`; nothing stores a city or category name twice.
- **The deliberate copy:** `order_items.unit_price` looks exactly like a transitive
  dependency (`order_items → product_id → unit_price`), and strict 2NF/3NF would
  delete it. It stays **on purpose**: it is a fact about *this line* — what this
  product actually charged on this order — and a later catalog change must not
  rewrite history. Lesson 19.5's rule applies: a copy kept on purpose needs a rule
  in the database that keeps it true. Here the rule is the CHECK (`>= 0`) plus the
  `db:verify` drift check that reports any line disagreeing with today's catalog
  (0 lines in the seed).
- **The company in every key** (book lesson 19.4): every table has `org_id`, every
  primary key leads with it — `(org_id, customer_id)`, `(org_id, order_id, product_id)`
  — and every foreign key repeats it, so a row physically cannot point at another
  company's row. `UNIQUE (org_id, …)` makes each natural key company-scoped too.
  This is also what lets `db:seed` copy demo rows under a new `org_id` while reusing
  the same UUIDs.

### Constraints added (all proven by `npm run db:verify`)

| Constraint | Example refusal |
| --- | --- |
| `NOT NULL` | `null value in column "sale_date" … violates not-null constraint` |
| `CHECK quantity > 0` | `violates check constraint "order_items_quantity_check"` |
| `CHECK` email contains `@` | `violates check constraint "customers_customer_email_check1"` |
| `CHECK org_id <> ''` | `violates check constraint "categories_org_id_check"` |
| `UNIQUE (org_id, product_name)` | `duplicate key value violates unique constraint "products_org_id_product_name_key"` |
| composite FK `(org_id, product_id)` | `violates foreign key constraint "order_items_org_id_product_id_fkey"` — a demo-org line pointing at another company's product |

Every proof ran inside a transaction that was rolled back; the counts after the run
still matched the table below.

### Row counts after migration (`npm run db:verify`)

| Table | Rows | Expected |
| --- | --- | --- |
| `staging.flat_sales` | 142 | 142 |
| `staging.flat_sales_1nf` | 147 | 147 (142 + 5 bundle splits) |
| `staging.orders_2nf` | 140 | 140 |
| `staging.products_2nf` | 9 | 9 |
| `staging.order_items_2nf` | 147 | 147 |
| `customers` (demo-org) | 11 | 11 (10 dictionary + Gilgit Traders) |
| `categories` (demo-org) | 4 | 4 |
| `products` (demo-org) | 9 | 9 |
| `orders` (demo-org) | 140 | 140 |
| `order_items` (demo-org) | 147 | 147 |

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : "org_id + customer_email"
    categories ||--o{ products : "org_id + category_id"
    orders ||--o{ order_items : "org_id + order_id"
    products ||--o{ order_items : "org_id + product_id"

    customers {
        text org_id PK "company id; demo-org in the seed"
        uuid customer_id PK
        text customer_name "NOT NULL"
        text customer_email UK "UNIQUE(org_id, email); must contain @"
        text customer_city "NOT NULL"
    }
    categories {
        text org_id PK "company id"
        uuid category_id PK
        text category_name UK "UNIQUE(org_id, name); NOT NULL"
    }
    products {
        text org_id PK "company id"
        uuid product_id PK
        text product_name UK "UNIQUE(org_id, name)"
        uuid category_id FK "org_id repeats in the FK"
        numeric unit_price "catalog price; CHECK >= 0"
    }
    orders {
        text org_id PK "company id"
        uuid order_id PK
        text order_no UK "UNIQUE(org_id, order_no)"
        date sale_date "NOT NULL"
        text customer_email FK "points at (org_id, customer_email)"
    }
    order_items {
        text org_id PK "company id; leads every key"
        uuid order_id FK "PK + FK; UNIQUE per (org_id, order_id, product_id)"
        uuid product_id FK "PK + FK; org_id repeats in both FKs"
        integer quantity "CHECK > 0"
        numeric unit_price "charged price, copied on purpose"
    }
```

## Seeding my own company

The migration loads everything under the constant org id `demo-org`. To copy it
under a real company (so a signed-in account sees its own rows):

```bash
# find your org id (D1 holds auth data; run after signing in once)
npx wrangler d1 execute learn-mcp-step-05-auth --command "SELECT id, name FROM organization"

# copy demo rows into that company (safe to re-run: ON CONFLICT DO NOTHING)
npm run db:seed -- <your-org-id>
```

Tested with a throwaway org: 4 / 11 / 9 / 140 / 147 rows copied, a second run
duplicated nothing, and the throwaway rows were then deleted — `demo-org` is the
only company on `step-05-dev`.

## Reflection

- **What I learned:** I learned database normalization (1NF, 2NF and 3NF), how to prevent data anomalies, and how to connect a Neon PostgreSQL database with a Cloudflare MCP server using organization-based data isolation.

- **What was hard and how I got past it:** I faced issues with database connectivity, migrations, OAuth integration and displaying query results properly in Claude and ChatGPT. I debugged them step by step, checked logs, updated the implementation and verified fixes through automated tests.

- **What I will learn next:** I want to explore Cloudflare Hyperdrive, PostgreSQL query optimization and more advanced MCP server features.
