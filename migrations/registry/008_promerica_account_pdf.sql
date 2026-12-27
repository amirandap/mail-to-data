-- Banco Promerica account statements (corriente / ahorro), PDF.
INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000017', '10000000-0000-4000-8000-000000000001', 'bank-statement.promerica-account-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT());
INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000017', '10000000-0000-4000-8000-000000000001', 'promerica-cuenta-pdf', 'promerica', 'pdf');
INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000017', '30000000-0000-4000-8000-000000000017', 'v1', 'published', JSON_OBJECT('engine', 'promerica-cuenta-pdf'), SHA2('promerica-cuenta-pdf:v1', 256), UTC_TIMESTAMP(6));
INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000017', '20000000-0000-4000-8000-000000000017', '40000000-0000-4000-8000-000000000017', 100);
INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000017', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000017', '40000000-0000-4000-8000-000000000017');
