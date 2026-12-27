-- Banesco account statements (ahorros / corriente), PDF.
INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000018', '10000000-0000-4000-8000-000000000001', 'bank-statement.banesco-account-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT());
INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000018', '10000000-0000-4000-8000-000000000001', 'banesco-cuenta-pdf', 'banesco', 'pdf');
INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000018', '30000000-0000-4000-8000-000000000018', 'v1', 'published', JSON_OBJECT('engine', 'banesco-cuenta-pdf'), SHA2('banesco-cuenta-pdf:v1', 256), UTC_TIMESTAMP(6));
INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000018', '20000000-0000-4000-8000-000000000018', '40000000-0000-4000-8000-000000000018', 100);
INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000018', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000018', '40000000-0000-4000-8000-000000000018');
