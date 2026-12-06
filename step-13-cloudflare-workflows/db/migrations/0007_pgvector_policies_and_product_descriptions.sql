-- 0007: search by meaning (step 08). pgvector, each company's sales policies cut into passages,
-- and a description (with its embedding) for every product.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate): the shared one
-- and each dedicated one, so the search works the same wherever a company lives.
--
-- The plain-words picture (book lesson 19.13):
--   * a PASSAGE is one numbered rule of a policy, stored with the document and LINE it came from,
--     so every answer can cite "Discount policy, line 3" and a person can check it;
--   * its EMBEDDING is 1,024 numbers from the bge-m3 model that describe what the rule MEANS;
--   * a search embeds the question the same way and returns the passages whose numbers point the
--     closest way (cosine distance, written <=> in pgvector).
-- Passages and embeddings sit in ordinary tables, beside the sales data, under the same forced
-- row-level security. No separate vector database, so no second place where tenancy can leak.

-- pgvector: the `vector` column type, the distance operators (<=> is cosine distance) and the
-- HNSW index. Neon has it ready to switch on.
CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0005 stopped PUBLIC from running new functions by default. pgvector's type and its
-- <=> operator ARE functions, so the connector needs EXECUTE on them, and on nothing else.
-- Each GRANT is tried on its own: where the extension's functions belong to another role (as on
-- Neon), PUBLIC can already run them and the GRANT isn't needed, so a refusal is skipped.
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc AS p
    JOIN pg_depend AS d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
    JOIN pg_extension AS e ON e.oid = d.refobjid
    WHERE e.extname = 'vector'
  LOOP
    BEGIN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app', f.signature);
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- Policy documents: one row per document per company ("discounts", "returns", ...).
-- Loading a document again REPLACES it: its old passages are deleted with it (ON DELETE CASCADE).
-- ---------------------------------------------------------------------------
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A short name such as "discounts", the same as its file name in policies/<company>/.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (title <> '' AND length(title) <= 120), -- "Discount policy"
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text        NOT NULL CHECK (updated_by <> ''), -- a user ID, or "npm run embed"
  PRIMARY KEY (org_id, document_id)
);

COMMENT ON TABLE policy_documents IS
  'Each company''s sales policy documents. Their rules are stored one per row in policy_passages.';

-- ---------------------------------------------------------------------------
-- Policy passages: one row per rule, with its line number and its embedding.
-- ---------------------------------------------------------------------------
CREATE TABLE policy_passages (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  document_id     text         NOT NULL,
  -- The line of the document the rule is on (1 = the first line). This is the citation.
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (content <> '' AND length(content) <= 1000),
  -- bge-m3 makes 1,024 numbers. The column's size must match the model, or inserts fail.
  embedding       vector(1024) NOT NULL,
  -- Which embedder made the numbers: '@cf/baai/bge-m3', or 'test-lexicon-v1' in tests. A search
  -- only compares numbers from the SAME embedder: two models' numbers mean nothing to each other.
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the foreign key too, so a passage can only belong to its own company's document.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE policy_passages IS
  'One row per policy rule: the document and line to cite, the text, and its 1,024-number embedding.';

-- ---------------------------------------------------------------------------
-- Products get a description, so find_products can search them by meaning
-- ("something for washing dishes" finds Dish Soap 500ml).
-- ---------------------------------------------------------------------------
ALTER TABLE products
  ADD COLUMN description           text CHECK (description <> '' AND length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text,
  -- An embedding always says which model made it.
  ADD CONSTRAINT products_embedding_has_model CHECK ((description_embedding IS NULL) = (description_model IS NULL));

COMMENT ON COLUMN products.description IS 'What the product is and what it is used for, in plain words.';
COMMENT ON COLUMN products.description_embedding IS 'The description''s embedding (made by npm run embed), for find_products.';

-- Descriptions for Stockroom's sample catalogue, in EVERY company that has these products (the
-- demo company and every company seeded from it). This runs as the owner, so row-level security
-- doesn't hide the other companies' rows from this one-off update.
UPDATE products AS p
SET description = d.description
FROM (VALUES
  ('Basmati Rice 5kg',            'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday steamed rice.'),
  ('Black Tea 450g',              'Strong loose black tea leaves, 450 g pack, for doodh patti and everyday milk tea.'),
  ('Cooking Oil 5L',              'Refined vegetable cooking oil in a 5 litre bottle, for frying and everyday cooking.'),
  ('Desi Ghee 1kg',               'Pure clarified butter (desi ghee) in a 1 kg tin, for parathas, sweets and traditional cooking.'),
  ('Dish Soap 500ml',             'Lemon dishwashing liquid, 500 ml bottle, cuts grease on plates, pots and pans.'),
  ('Green Tea 100g',              'Light green tea leaves, 100 g pack, a caffeine-light drink often taken after meals.'),
  ('Laundry Detergent 1kg',       'Washing powder for clothes, 1 kg box, for machine and hand washing, removes tough stains.'),
  ('Mango Juice 1L',              'Sweet mango fruit drink in a 1 litre carton, best served chilled.'),
  ('Mineral Water 1.5L (6 pack)', 'Bottled drinking water, six 1.5 litre bottles, for homes, offices and events.'),
  ('Red Chilli Powder 200g',      'Ground hot red chilli, 200 g pack, adds heat and colour to curries.'),
  ('Red Lentils 1kg',             'Split red lentils (masoor daal), 1 kg bag, cook quickly into daal and soups.'),
  ('Turmeric Powder 200g',        'Ground turmeric (haldi), 200 g pack, gives curries their yellow colour.'),
  ('Wheat Flour 10kg',            'Whole wheat flour (atta), 10 kg bag, for roti, chapati and naan.')
) AS d(name, description)
WHERE p.name = d.name AND p.description IS NULL;

-- ---------------------------------------------------------------------------
-- What the connector may do: read and replace its own company's policies (add_policy_document
-- deletes and re-inserts a document), and read products as before. No TRUNCATE for anyone.
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on every other business table (migration 0005): enabled AND
-- forced, the company checked on read (USING) and on write (WITH CHECK). With no company set,
-- the search sees no passages at all (fails closed). products already has its policy.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE  ROW LEVEL SECURITY;

CREATE POLICY policy_documents_tenant ON policy_documents FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY policy_passages_tenant ON policy_passages FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
