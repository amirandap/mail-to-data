-- Generic, reusable purchase-order capability. Client-specific prompts and
-- schemas are versioned template data, while the OpenAI executor stays in Git.
INSERT IGNORE INTO registry_parsers (id, module_id, parser_key, parser_version, engine_key, handler_key, priority, config_json) VALUES
  ('20000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000004', 'purchase-order.openai-responses-v1', 'v1', 'openai-responses', 'modules/purchase-order', 100, JSON_OBJECT());
INSERT IGNORE INTO registry_templates (id, module_id, template_key, issuer_key, document_format) VALUES
  ('30000000-0000-4000-8000-000000000010', '10000000-0000-4000-8000-000000000004', 'purchase-order.generic-v1', 'generic', 'pdf');
INSERT IGNORE INTO registry_template_versions (id, template_id, version, status, definition_json, checksum, published_at) VALUES
  ('40000000-0000-4000-8000-000000000010', '30000000-0000-4000-8000-000000000010', 'v1', 'published', JSON_OBJECT('model', 'gpt-5-mini', 'reasoningEffort', 'medium', 'promptCacheKey', 'file-parsing-purchase-order-v1', 'systemPrompt', 'Extract the purchase order. Return null for unknown values and do not invent product identifiers.'), SHA2('purchase-order.generic-v1:v1', 256), UTC_TIMESTAMP(6));
INSERT IGNORE INTO registry_parser_template_bindings (id, parser_id, template_version_id, priority) VALUES
  ('50000000-0000-4000-8000-000000000010', '20000000-0000-4000-8000-000000000009', '40000000-0000-4000-8000-000000000010', 100);
INSERT IGNORE INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id) VALUES
  ('70000000-0000-4000-8000-000000000010', '60000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000004', '20000000-0000-4000-8000-000000000009', '40000000-0000-4000-8000-000000000010');
