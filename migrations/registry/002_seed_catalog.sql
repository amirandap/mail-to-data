-- Initial capability inventory. UUIDs are fixed so later migrations and
-- operator scripts can refer to these records without depending on insertion
-- order. No executable parser logic is stored in MariaDB.

INSERT IGNORE INTO registry_modules (id, module_key, display_name, description, output_schema_version) VALUES
  ('10000000-0000-4000-8000-000000000001', 'bank-statement', 'Bank statement', 'Normalized account and card transactions.', 'v1'),
  ('10000000-0000-4000-8000-000000000002', 'invoice', 'Invoice', 'Provider invoices and e-CF documents.', 'v1'),
  ('10000000-0000-4000-8000-000000000003', 'receipt', 'Receipt', 'Payment receipts and purchase confirmations.', 'v1'),
  ('10000000-0000-4000-8000-000000000004', 'purchase-order', 'Purchase order', 'Supplier purchase orders.', 'v1'),
  ('10000000-0000-4000-8000-000000000005', 'utility-bill', 'Utility bill', 'Utility provider billing statements.', 'v1'),
  ('10000000-0000-4000-8000-000000000006', 'commerce-export', 'Commerce export', 'Commerce CSV exports.', 'v1');

INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'bank-statement.banreservas-xls-v1', 'v1', 'csv-xls', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'bank-statement.popular-csv-v1', 'v1', 'csv-xls', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'bank-statement.popular-credit-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', 'bank-statement.scotiabank-savings-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001', 'bank-statement.scotiabank-credit-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000002', 'dgii.ecf-xml', 'v1', 'xml', 'parsers/ecf-xml', 100, JSON_OBJECT());

INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'banreservas-ahorro', 'banreservas', 'xls'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'popular-ahorro', 'popular', 'csv'),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'popular-credit-pdf', 'popular', 'pdf'),
  ('30000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', 'scotiabank-ahorro-pdf', 'scotiabank', 'pdf'),
  ('30000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001', 'scotiabank-credit-pdf', 'scotiabank', 'pdf'),
  ('30000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000002', 'dgii.ecf-xml', 'dgii', 'xml');

INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'v1', 'published', JSON_OBJECT('format', 'xls'), SHA2('banreservas-ahorro:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000002', 'v1', 'published', JSON_OBJECT('format', 'csv'), SHA2('popular-ahorro:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000003', 'v1', 'published', JSON_OBJECT('format', 'pdf'), SHA2('popular-credit-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000004', 'v1', 'published', JSON_OBJECT('format', 'pdf'), SHA2('scotiabank-ahorro-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000005', '30000000-0000-4000-8000-000000000005', 'v1', 'published', JSON_OBJECT('format', 'pdf'), SHA2('scotiabank-credit-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000006', '30000000-0000-4000-8000-000000000006', 'v1', 'published', JSON_OBJECT('format', 'xml'), SHA2('dgii.ecf-xml:v1', 256), UTC_TIMESTAMP(6));

INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001', 100),
  ('50000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000002', 100),
  ('50000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000003', 100),
  ('50000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000004', '40000000-0000-4000-8000-000000000004', 100),
  ('50000000-0000-4000-8000-000000000005', '20000000-0000-4000-8000-000000000005', '40000000-0000-4000-8000-000000000005', 100),
  ('50000000-0000-4000-8000-000000000006', '20000000-0000-4000-8000-000000000006', '40000000-0000-4000-8000-000000000006', 100);

INSERT IGNORE INTO registry_releases (id, release_key, version, status, notes, created_by, published_at) VALUES
  ('60000000-0000-4000-8000-000000000001', 'catalog', 'v1', 'published', 'Initial catalog extracted from existing parsers.', 'migration', UTC_TIMESTAMP(6));

INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001'),
  ('70000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000002'),
  ('70000000-0000-4000-8000-000000000003', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000003'),
  ('70000000-0000-4000-8000-000000000004', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000004', '40000000-0000-4000-8000-000000000004'),
  ('70000000-0000-4000-8000-000000000005', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000005', '40000000-0000-4000-8000-000000000005'),
  ('70000000-0000-4000-8000-000000000006', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000006', '40000000-0000-4000-8000-000000000006');
