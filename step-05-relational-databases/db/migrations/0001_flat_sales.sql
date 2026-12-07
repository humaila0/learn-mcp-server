-- Step 05, migration 1: the raw sales spreadsheet.
--
-- Stockroom's customer history arrives as one flat spreadsheet: one row per
-- order line, with the customer's details and the product's details repeated
-- on every row. It is deliberately badly designed — the anomalies this shape
-- causes are the point of this step — and staging.flat_sales stays in the
-- database afterwards so compare_designs can show them side by side with the
-- normalized design.
--
-- No constraints beyond the row id: this is a raw import. Keys, NOT NULL,
-- CHECK and UNIQUE constraints arrive with the normalized tables.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- The spreadsheet's own line number, kept so a demo can target exactly one
  -- row even when every other column is duplicated across the table.
  row_id          BIGSERIAL PRIMARY KEY,
  order_no        TEXT,       -- "SO-1001": repeats on each line of one order
  sale_date       DATE,
  -- The customer repeats on every line they appear on: move house once and
  -- half the rows disagree about where they live.
  customer_name   TEXT,
  customer_email  TEXT,
  customer_city   TEXT,
  -- So does the product, including its price "as of export day".
  product_name    TEXT,
  product_category TEXT,
  unit_price      NUMERIC(10, 2),
  quantity        INTEGER
);

-- A year of order lines: 2025-12-01 to 2026-11-30. The dictionaries below
-- are seed data only — every selected column lands flat in the row, so once
-- this statement runs the table knows nothing about "customers" or
-- "products" as things, only as text that repeats.
--
-- Indexes are deliberately uneven ((i * 3) % 10, (i * 7) % 9) so every
-- customer and every product is picked, and the date stride ((i * 17) % 364)
-- walks the whole year instead of clumping.
WITH dict AS (
  SELECT
    ARRAY['Karachi Foods', 'Lahore Grocers', 'Islamabad Mart', 'Peshawar Traders',
          'Faisalabad Bazaar', 'Multan Superstore', 'Quetta Wholesale', 'Rawalpindi Depot',
          'Sialkot Corner', 'Gujranwala Cash & Carry'] AS names,
    ARRAY['orders@karachifoods.pk', 'buy@lahoregrocers.pk', 'sales@islamabadmart.pk',
          'contact@peshawartraders.pk', 'info@faisalabadbazaar.pk', 'hello@multansuper.pk',
          'team@quettawholesale.pk', 'orders@rwpdepot.pk', 'shop@sialkotcorner.pk',
          'info@gujranwalacc.pk'] AS emails,
    ARRAY['Karachi', 'Lahore', 'Islamabad', 'Peshawar', 'Faisalabad',
          'Multan', 'Quetta', 'Rawalpindi', 'Sialkot', 'Gujranwala'] AS cities,
    ARRAY['Mango Juice 1L', 'Cola 1.5L', 'Mineral Water 500ml',
          'Potato Chips 150g', 'Salted Biscuits 250g',
          'Dish Soap 500ml', 'Laundry Powder 1kg',
          'Hand Soap 250ml', 'Shampoo 400ml'] AS products,
    ARRAY['Beverages', 'Beverages', 'Beverages', 'Snacks', 'Snacks',
          'Household', 'Household', 'Personal Care', 'Personal Care'] AS categories,
    ARRAY[240.00, 180.00, 60.00, 150.00, 160.00, 275.00, 640.00, 210.00, 450.00] AS prices
)
INSERT INTO staging.flat_sales (
  order_no, sale_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
)
SELECT
  'SO-' || (1000 + i)::text,
  DATE '2025-12-01' + ((i * 17) % 364),
  dict.names[1 + (i * 3) % 10],
  dict.emails[1 + (i * 3) % 10],
  dict.cities[1 + (i * 3) % 10],
  dict.products[1 + (i * 7) % 9],
  dict.categories[1 + (i * 7) % 9],
  dict.prices[1 + (i * 7) % 9],
  1 + (i % 4)
FROM dict, generate_series(1, 132) AS i;

-- Five bundle rows: several products crammed into one cell, exactly the
-- first-normal-form violation the walkthrough pulls apart. The price is the
-- sum of the parts — or maybe not; nobody can tell without parsing the cell.
INSERT INTO staging.flat_sales (
  order_no, sale_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
) VALUES
  ('SO-2001', '2026-01-15', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'Potato Chips 150g, Mango Juice 1L', 'Snacks, Beverages', 390.00, 1),
  ('SO-2002', '2026-03-02', 'Islamabad Mart', 'sales@islamabadmart.pk', 'Islamabad',
   'Dish Soap 500ml, Hand Soap 250ml', 'Household, Personal Care', 485.00, 2),
  ('SO-2003', '2026-05-21', 'Multan Superstore', 'hello@multansuper.pk', 'Multan',
   'Cola 1.5L, Mineral Water 500ml', 'Beverages', 240.00, 3),
  ('SO-2004', '2026-07-08', 'Quetta Wholesale', 'team@quettawholesale.pk', 'Quetta',
   'Salted Biscuits 250g, Cola 1.5L', 'Snacks, Beverages', 340.00, 2),
  ('SO-2005', '2026-09-30', 'Rawalpindi Depot', 'orders@rwpdepot.pk', 'Rawalpindi',
   'Laundry Powder 1kg, Shampoo 400ml', 'Household, Personal Care', 1090.00, 1);

-- Two orders with two lines each. The flat export has no problem with these —
-- the order number simply repeats — but nothing else marks which rows belong
-- together except that repetition.
INSERT INTO staging.flat_sales (
  order_no, sale_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
) VALUES
  ('SO-2101', '2026-02-10', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Mango Juice 1L', 'Beverages', 240.00, 6),
  ('SO-2101', '2026-02-10', 'Lahore Grocers', 'buy@lahoregrocers.pk', 'Lahore',
   'Potato Chips 150g', 'Snacks', 150.00, 6),
  ('SO-2102', '2026-08-19', 'Sialkot Corner', 'shop@sialkotcorner.pk', 'Sialkot',
   'Hand Soap 250ml', 'Personal Care', 210.00, 4),
  ('SO-2102', '2026-08-19', 'Sialkot Corner', 'shop@sialkotcorner.pk', 'Sialkot',
   'Shampoo 400ml', 'Personal Care', 450.00, 2);

-- One customer with exactly one order line: deleting it erases the only
-- record that this customer ever existed — the delete anomaly's exhibit A.
INSERT INTO staging.flat_sales (
  order_no, sale_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
) VALUES
  ('SO-2103', '2026-06-15', 'Gilgit Traders', 'orders@gilgiltraders.pk', 'Gilgit',
   'Laundry Powder 1kg', 'Household', 640.00, 2);
