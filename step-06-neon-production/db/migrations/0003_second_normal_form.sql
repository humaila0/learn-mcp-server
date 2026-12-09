-- Step 05, migration 3: second normal form.
--
-- Rule (2NF): 1NF plus every non-key column depends on the *whole* key.
-- staging.flat_sales_1nf has the composite key (order_no, product_name),
-- and it breaks the rule in two directions:
--   order_no  ->  sale_date, customer_name, customer_email, customer_city
--                (they say everything about the order and nothing about
--                 which product is on the line — a partial dependency)
--   product_name -> product_category, unit_price
--                (same thing from the other side: they describe the
--                 product, not the order line)
--   quantity depends on the whole key: the quantity of Cola *in this
--   order*. It is the only non-key column that stays.
--
-- Fix: one table per side of the dependency. staging.order_items_2nf keeps
-- only what genuinely depends on the whole key, and points at the order
-- table and the product table with foreign keys instead of repeating them.
--
-- These stage tables are deliberately org-less: they are teaching
-- artifacts showing *which* columns moved, and org_id arrives with the
-- final tenant-scoped tables in 0004.

CREATE TABLE staging.orders_2nf (
  order_no       TEXT PRIMARY KEY,
  sale_date      DATE NOT NULL,
  customer_name  TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city  TEXT NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_name    TEXT PRIMARY KEY,
  product_category TEXT NOT NULL,
  unit_price      NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0)
);

CREATE TABLE staging.order_items_2nf (
  order_no     TEXT NOT NULL REFERENCES staging.orders_2nf (order_no),
  product_name TEXT NOT NULL REFERENCES staging.products_2nf (product_name),
  -- The one column that survives: it depends on the whole composite key.
  quantity     INTEGER NOT NULL CHECK (quantity > 0),
  -- No unit_price here on purpose — strict 2NF leaves it behind because it
  -- depended on product_name alone. The final design (0004) puts a copy on
  -- the line anyway, as a deliberate, documented deviation.
  PRIMARY KEY (order_no, product_name)
);

-- Order side: one row per order. GROUP BY order_no with min() is safe
-- because every column functionally depends on order_no — if two rows
-- disagreed about a customer, min() would hide it, so assert that first:
-- a raise, not a silent pick.
DO $$
BEGIN
  IF EXISTS (
    SELECT order_no
    FROM staging.flat_sales_1nf
    GROUP BY order_no
    HAVING count(DISTINCT sale_date) > 1
        OR count(DISTINCT customer_name) > 1
        OR count(DISTINCT customer_email) > 1
        OR count(DISTINCT customer_city) > 1
  ) THEN
    RAISE EXCEPTION 'flat_sales_1nf disagrees with itself about an order';
  END IF;
END $$;

INSERT INTO staging.orders_2nf (order_no, sale_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (order_no)
  order_no, sale_date, customer_name, customer_email, customer_city
FROM staging.flat_sales_1nf
ORDER BY order_no;

-- Product side: one row per product, same assertion for the same reason.
DO $$
BEGIN
  IF EXISTS (
    SELECT product_name
    FROM staging.flat_sales_1nf
    GROUP BY product_name
    HAVING count(DISTINCT product_category) > 1
        OR count(DISTINCT unit_price) > 1
  ) THEN
    RAISE EXCEPTION 'flat_sales_1nf disagrees with itself about a product';
  END IF;
END $$;

INSERT INTO staging.products_2nf (product_name, product_category, unit_price)
SELECT DISTINCT ON (product_name)
  product_name, product_category, unit_price
FROM staging.flat_sales_1nf
ORDER BY product_name;

-- Line side: only what depends on the whole key, pointing at both parents.
INSERT INTO staging.order_items_2nf (order_no, product_name, quantity)
SELECT order_no, product_name, quantity
FROM staging.flat_sales_1nf;
