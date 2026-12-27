-- Banco Santa Cruz credit-card statement capability shared by all consumers.
INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000001', 'bank-statement.bsc-credit-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT());
INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000001', 'bsc-credit-pdf', 'santacruz', 'pdf');
INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000011', '30000000-0000-4000-8000-000000000011', 'v1', 'published', JSON_OBJECT('engine', 'bsc-credit-pdf'), SHA2('bsc-credit-pdf:v1', 256), UTC_TIMESTAMP(6));
INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000011', '20000000-0000-4000-8000-000000000011', '40000000-0000-4000-8000-000000000011', 100);
INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000011', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011', '40000000-0000-4000-8000-000000000011');
