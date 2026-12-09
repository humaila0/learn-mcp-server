-- Step 05, migration 2: first normal form.
--
-- Rule (1NF): each cell holds one value, and there are no repeating groups.
-- Which columns break it in staging.flat_sales:
--   product_name      five rows hold two products in one cell, for example
--                     'Potato Chips 150g, Mango Juice 1L'
--   product_category  the same five rows hold two categories, for example
--                     'Snacks, Beverages'
--   unit_price        a bundle's single price covers two products, so nobody
--                     can tell how it splits without parsing the cell
--
-- The new table keeps every column but makes each cell atomic: bundle rows
-- are unnested into one row per product. Each split line takes the price
-- that product charges on its own rows elsewhere in the spreadsheet — the
-- bundle's one price is unrecoverable, and that ambiguity is the anomaly.
-- The quantity is copied to both split lines, because the spreadsheet
-- cannot say how a bundle's quantity divides either.
--
-- staging.flat_sales itself is never modified: compare_designs (stage 5)
-- needs the original mess to show it side by side with the fixed design.

CREATE TABLE staging.flat_sales_1nf (
  row_id          BIGSERIAL PRIMARY KEY,
  order_no        TEXT NOT NULL,
  sale_date       DATE NOT NULL,
  customer_name   TEXT NOT NULL,
  customer_email  TEXT NOT NULL,
  customer_city   TEXT NOT NULL,
  -- The 1NF rule, enforced rather than promised: no cell may hold two products.
  product_name    TEXT NOT NULL CHECK (position(',' IN product_name) = 0),
  product_category TEXT NOT NULL CHECK (position(',' IN product_category) = 0),
  unit_price      NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  -- The composite key the 2NF rule will be about: one row per (order, product).
  UNIQUE (order_no, product_name)
);

-- Single-product rows pass through unchanged. Bundle rows split into one row
-- per product: unnest() walks the name array, and each split line takes the
-- category and price that product carries on its own rows elsewhere in the
-- spreadsheet. That lookup exists because the category cell cannot be split
-- blindly either: SO-2003 lists two products under ONE category cell
-- ('Beverages'), so pairing the two cells position by position would pad
-- the second line with NULL. The cell's category stays as the fallback for
-- a product that never appears alone, and the NOT NULL plus the no-comma
-- CHECK on the new table refuse anything ambiguous. The bundle's single
-- price is unrecoverable and the quantity cannot be divided — both are the
-- anomaly this migration documents rather than hides.
INSERT INTO staging.flat_sales_1nf (
  order_no, sale_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
)
SELECT
  f.order_no,
  f.sale_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  split.product_name,
  COALESCE(single.product_category, f.product_category),
  COALESCE(single.unit_price, f.unit_price),
  f.quantity -- a bundle's quantity applies to the bundle; it cannot be divided
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ', ')) AS split(product_name)
LEFT JOIN (
  -- Each product's own category and normal price, from rows where it
  -- appears by itself. min() is a safe pick because the spreadsheet is
  -- consistent per product — migration 0003 asserts that before trusting it.
  SELECT
    product_name,
    min(product_category) AS product_category,
    min(unit_price) AS unit_price
  FROM staging.flat_sales
  WHERE position(',' IN product_name) = 0
  GROUP BY product_name
) AS single ON single.product_name = split.product_name;
