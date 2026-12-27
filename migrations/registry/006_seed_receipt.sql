-- Publish the shared receipt PDF parser used by HTTP consumers.
INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000003', 'receipt.pdf-v1', 'v1', 'native-text', 'modules/receipt', 100, JSON_OBJECT());
INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000003', 'receipt-pdf', 'generic', 'pdf');
INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000012', '30000000-0000-4000-8000-000000000012', 'v1', 'published', JSON_OBJECT('format', 'pdf'), SHA2('receipt-pdf:v1', 256), UTC_TIMESTAMP(6));
INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000012', '20000000-0000-4000-8000-000000000012', '40000000-0000-4000-8000-000000000012', 100);
INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000012', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000012', '40000000-0000-4000-8000-000000000012');
