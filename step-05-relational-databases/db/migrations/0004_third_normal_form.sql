-- Step 05, migration 4: third normal form, and the five tables Stockroom
-- will actually use.
--
-- Rule (3NF): 2NF plus no non-key column depends on another non-key column
-- (no transitive dependencies). staging.order_items_2nf already moved the
-- partials out; what remains in the joined view are the chains:
--   order_no      -> customer_name -> customer_city
--                   (the city is a fact about the customer, not about the
--                    order line or even the order)
--   product_name  -> product_category
--                   (a fact about the product)
-- The fix is the same move as 2NF's, one level deeper: each fact gets its
-- own table and the others name it by key — customers, categories, products.
--
-- Every final table carries org_id and every primary key and foreign key
-- includes it (book lesson 19.4): this server serves many companies from
-- shared tables, so a row's identity is always (org_id, id) and a child row
-- must match its parent's company, not just its id. Without the company in
-- the composite key, one company's seed copy could collide with another's.
--
-- The demo company's data lives under the constant org id 'demo-org'.
-- scripts/seed-my-org.mjs copies it into a real organization afterwards;
-- nothing here ever reads an org id from tool input.

CREATE TABLE customers (
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  customer_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  customer_name  TEXT NOT NULL CHECK (customer_name <> ''),
  customer_email TEXT NOT NULL CHECK (customer_email <> ''),
  customer_city  TEXT NOT NULL CHECK (customer_city <> ''),
  PRIMARY KEY (org_id, customer_id),
  -- One row per customer per company: the email is what orders point at.
  UNIQUE (org_id, customer_email),
  CHECK (position('@' IN customer_email) > 0)
);

CREATE TABLE categories (
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  category_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  category_name  TEXT NOT NULL CHECK (category_name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE products (
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  product_id     UUID NOT NULL DEFAULT gen_random_uuid(),
  product_name   TEXT NOT NULL CHECK (product_name <> ''),
  -- 3NF: the category is named by key, not repeated as text. The category
  -- id is only meaningful inside its own company, hence the composite.
  category_id    UUID NOT NULL,
  -- The catalog price: a fact about the product, stored once here.
  unit_price     NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  order_id       UUID NOT NULL DEFAULT gen_random_uuid(),
  order_no       TEXT NOT NULL CHECK (order_no <> ''),
  sale_date      DATE NOT NULL,
  -- 3NF again: the customer's name, email and city live in customers.
  -- The order names its customer by (org_id, customer_email).
  customer_email TEXT NOT NULL CHECK (customer_email <> ''),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_email)
    REFERENCES customers (org_id, customer_email)
);

CREATE TABLE order_items (
  org_id      TEXT NOT NULL CHECK (org_id <> ''),
  order_id    UUID NOT NULL,
  product_id  UUID NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  -- A deliberate copy (book lesson 19.5): unit_price is a fact about the
  -- product *and* a fact about this line — what this product actually sold
  -- for on this order, which the catalog price may later disagree with.
  -- Strict 2NF/3NF would delete it because it transitively depends on
  -- product_id; the business rule keeps it, so it gets a comment instead
  -- of a pretense of normalization. The catalog price stays in products.
  unit_price  NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  -- One row per product per order; org_id leads every key.
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- ---------------------------------------------------------------------------
-- Demo-company seed data, loaded from the 2NF stage tables so the numbers
-- trace straight back to the flat spreadsheet. The assertions in 0003
-- guarantee each group agrees with itself, so these picks are exact.
-- ---------------------------------------------------------------------------

-- Categories: one row per distinct category name, named by (org, name).
INSERT INTO categories (org_id, category_name)
SELECT DISTINCT 'demo-org', product_category
FROM staging.products_2nf;

-- Customers: one row per distinct customer, keyed by (org, email).
-- The Gilgit Traders row proves a customer survives with exactly one order.
INSERT INTO customers (org_id, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (customer_email)
  'demo-org', customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY customer_email;

-- Products: the category resolved by name to its id inside the same org.
INSERT INTO products (org_id, product_name, category_id, unit_price)
SELECT 'demo-org',
       p.product_name,
       c.category_id,
       p.unit_price
FROM staging.products_2nf AS p
JOIN categories AS c
  ON c.org_id = 'demo-org'
 AND c.category_name = p.product_category;

-- Orders: the customer resolved by email to its row in the same org.
INSERT INTO orders (org_id, order_no, sale_date, customer_email)
SELECT 'demo-org', o.order_no, o.sale_date, o.customer_email
FROM staging.orders_2nf AS o;

-- Order lines: product and order resolved by their ids, and unit_price
-- copied from the catalog *on purpose* (see the comment above the column).
-- The seed values are equal today; a later catalog change must not rewrite
-- what a past order charged.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT 'demo-org',
       o.order_id,
       pr.product_id,
       i.quantity,
       pr.unit_price
FROM staging.order_items_2nf AS i
JOIN orders AS o
  ON o.org_id = 'demo-org'
 AND o.order_no = i.order_no
JOIN products AS pr
  ON pr.org_id = 'demo-org'
 AND pr.product_name = i.product_name;
