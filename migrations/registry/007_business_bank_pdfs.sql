-- Bank-statement templates the legacy pipeline already parsed but /v1/parse never
-- exposed: Scotiabank business accounts and cards, BanReservas cards, BLH savings.
-- Without these rows the registry returned no candidates and auto-detection ended
-- in NO_PARSER_MATCHED. INSERT IGNORE keeps this safe to re-run.

INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000013', '10000000-0000-4000-8000-000000000001', 'bank-statement.scotiabank-business-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000014', '10000000-0000-4000-8000-000000000001', 'bank-statement.scotiabank-business-card-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000015', '10000000-0000-4000-8000-000000000001', 'bank-statement.banreservas-card-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT()),
  ('20000000-0000-4000-8000-000000000016', '10000000-0000-4000-8000-000000000001', 'bank-statement.blh-savings-pdf-v1', 'v1', 'native-text', 'modules/bank-statement', 100, JSON_OBJECT());

INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000013', '10000000-0000-4000-8000-000000000001', 'scotiabank-empresarial-pdf', 'scotiabank', 'pdf'),
  ('30000000-0000-4000-8000-000000000014', '10000000-0000-4000-8000-000000000001', 'scotiabank-tc-empresarial-pdf', 'scotiabank', 'pdf'),
  ('30000000-0000-4000-8000-000000000015', '10000000-0000-4000-8000-000000000001', 'banreservas-tc-pdf', 'banreservas', 'pdf'),
  ('30000000-0000-4000-8000-000000000016', '10000000-0000-4000-8000-000000000001', 'blh-ahorro-pdf', 'blh', 'pdf');

INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000013', '30000000-0000-4000-8000-000000000013', 'v1', 'published', JSON_OBJECT('engine', 'scotiabank-empresarial-pdf'), SHA2('scotiabank-empresarial-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000014', '30000000-0000-4000-8000-000000000014', 'v1', 'published', JSON_OBJECT('engine', 'scotiabank-tc-empresarial-pdf'), SHA2('scotiabank-tc-empresarial-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000015', '30000000-0000-4000-8000-000000000015', 'v1', 'published', JSON_OBJECT('engine', 'banreservas-tc-pdf'), SHA2('banreservas-tc-pdf:v1', 256), UTC_TIMESTAMP(6)),
  ('40000000-0000-4000-8000-000000000016', '30000000-0000-4000-8000-000000000016', 'v1', 'published', JSON_OBJECT('engine', 'blh-ahorro-pdf'), SHA2('blh-ahorro-pdf:v1', 256), UTC_TIMESTAMP(6));

INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000013', '20000000-0000-4000-8000-000000000013', '40000000-0000-4000-8000-000000000013', 100),
  ('50000000-0000-4000-8000-000000000014', '20000000-0000-4000-8000-000000000014', '40000000-0000-4000-8000-000000000014', 100),
  ('50000000-0000-4000-8000-000000000015', '20000000-0000-4000-8000-000000000015', '40000000-0000-4000-8000-000000000015', 100),
  ('50000000-0000-4000-8000-000000000016', '20000000-0000-4000-8000-000000000016', '40000000-0000-4000-8000-000000000016', 100);

INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000013', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000013', '40000000-0000-4000-8000-000000000013'),
  ('70000000-0000-4000-8000-000000000014', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000014', '40000000-0000-4000-8000-000000000014'),
  ('70000000-0000-4000-8000-000000000015', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000015', '40000000-0000-4000-8000-000000000015'),
  ('70000000-0000-4000-8000-000000000016', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000016', '40000000-0000-4000-8000-000000000016');
