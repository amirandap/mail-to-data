-- Complete the first release with every bank template in the Git manifest and
-- the v1 invoice adapter. INSERT IGNORE makes this safe for fresh and already
-- seeded development databases.

INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000001', 'bank-statement.banreservas-movimientos-csv-v1', 'v1', 'native-text', 'modules/bank-statement', 95, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000002', 'invoice.utility-pdf-v1', 'v1', 'native-text', 'modules/invoice', 100, JSON_OBJECT());

INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000001', 'popular-movimientos', 'popular', 'csv'),
  ('30000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000001', 'banreservas-movimientos', 'banreservas', 'csv'),
  ('30000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000002', 'utility-pdf', 'utility', 'pdf');

INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000007', '30000000-0000-4000-8000-000000000007', 'v1', 'published', JSON_OBJECT('format', 'csv'), SHA2('popular-movimientos:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000008', '30000000-0000-4000-8000-000000000008', 'v1', 'published', JSON_OBJECT('format', 'csv'), SHA2('banreservas-movimientos:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000009', '30000000-0000-4000-8000-000000000009', 'v1', 'published', JSON_OBJECT('format', 'pdf'), SHA2('utility-pdf:v1', 256), UTC_TIMESTAMP(6));

INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000007', '20000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000007', 100),
  ('50000000-0000-4000-8000-000000000008', '20000000-0000-4000-8000-000000000007', '40000000-0000-4000-8000-000000000008', 95),
  ('50000000-0000-4000-8000-000000000009', '20000000-0000-4000-8000-000000000008', '40000000-0000-4000-8000-000000000009', 100);

INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000007', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000007'),
  ('70000000-0000-4000-8000-000000000008', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000007', '40000000-0000-4000-8000-000000000008'),
  ('70000000-0000-4000-8000-000000000009', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000008', '40000000-0000-4000-8000-000000000009');
