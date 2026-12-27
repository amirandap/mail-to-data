-- The registry stores inventory and release configuration. Parser code and test
-- fixtures remain in Git; JSON below is declarative configuration only.

CREATE TABLE registry_modules (
  id CHAR(36) NOT NULL,
  module_key VARCHAR(100) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  description TEXT NULL,
  output_schema_version VARCHAR(32) NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_modules_key (module_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_parsers (
  id CHAR(36) NOT NULL,
  module_id CHAR(36) NOT NULL,
  parser_key VARCHAR(180) NOT NULL,
  parser_version VARCHAR(64) NOT NULL,
  engine_key VARCHAR(100) NOT NULL,
  handler_key VARCHAR(255) NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  config_json JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_parsers_key_version (parser_key, parser_version),
  KEY idx_registry_parsers_module_enabled (module_id, enabled, priority),
  CONSTRAINT fk_registry_parsers_module FOREIGN KEY (module_id) REFERENCES registry_modules(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_templates (
  id CHAR(36) NOT NULL,
  module_id CHAR(36) NOT NULL,
  template_key VARCHAR(180) NOT NULL,
  issuer_key VARCHAR(100) NULL,
  document_format VARCHAR(80) NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_templates_key (template_key),
  KEY idx_registry_templates_module_enabled (module_id, enabled),
  CONSTRAINT fk_registry_templates_module FOREIGN KEY (module_id) REFERENCES registry_modules(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_template_versions (
  id CHAR(36) NOT NULL,
  template_id CHAR(36) NOT NULL,
  version VARCHAR(64) NOT NULL,
  status ENUM('draft', 'published', 'retired') NOT NULL DEFAULT 'draft',
  definition_json JSON NOT NULL,
  checksum CHAR(64) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  published_at DATETIME(6) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_template_versions (template_id, version),
  KEY idx_registry_template_versions_status (template_id, status),
  CONSTRAINT fk_registry_template_versions_template FOREIGN KEY (template_id) REFERENCES registry_templates(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_parser_template_bindings (
  id CHAR(36) NOT NULL,
  parser_id CHAR(36) NOT NULL,
  template_version_id CHAR(36) NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_parser_template_binding (parser_id, template_version_id),
  KEY idx_registry_bindings_parser_enabled (parser_id, enabled, priority),
  CONSTRAINT fk_registry_bindings_parser FOREIGN KEY (parser_id) REFERENCES registry_parsers(id),
  CONSTRAINT fk_registry_bindings_template_version FOREIGN KEY (template_version_id) REFERENCES registry_template_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_releases (
  id CHAR(36) NOT NULL,
  release_key VARCHAR(180) NOT NULL,
  version VARCHAR(64) NOT NULL,
  status ENUM('draft', 'published', 'retired') NOT NULL DEFAULT 'draft',
  notes TEXT NULL,
  created_by VARCHAR(160) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  published_at DATETIME(6) NULL,
  retired_at DATETIME(6) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_releases_key_version (release_key, version),
  KEY idx_registry_releases_status (status, published_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_release_items (
  id CHAR(36) NOT NULL,
  release_id CHAR(36) NOT NULL,
  module_id CHAR(36) NOT NULL,
  parser_id CHAR(36) NOT NULL,
  template_version_id CHAR(36) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_release_item (release_id, parser_id, template_version_id),
  KEY idx_registry_release_items_release (release_id),
  CONSTRAINT fk_registry_release_items_release FOREIGN KEY (release_id) REFERENCES registry_releases(id) ON DELETE CASCADE,
  CONSTRAINT fk_registry_release_items_module FOREIGN KEY (module_id) REFERENCES registry_modules(id),
  CONSTRAINT fk_registry_release_items_parser FOREIGN KEY (parser_id) REFERENCES registry_parsers(id),
  CONSTRAINT fk_registry_release_items_template_version FOREIGN KEY (template_version_id) REFERENCES registry_template_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_detection_rules (
  id CHAR(36) NOT NULL,
  release_id CHAR(36) NOT NULL,
  module_id CHAR(36) NULL,
  parser_id CHAR(36) NULL,
  template_version_id CHAR(36) NULL,
  rule_key VARCHAR(180) NOT NULL,
  priority INT NOT NULL DEFAULT 0,
  weight DECIMAL(8,4) NOT NULL DEFAULT 1.0000,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  match_json JSON NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registry_detection_rule_release_key (release_id, rule_key),
  KEY idx_registry_detection_rules_release_enabled (release_id, enabled, priority),
  CONSTRAINT fk_registry_detection_rules_release FOREIGN KEY (release_id) REFERENCES registry_releases(id) ON DELETE CASCADE,
  CONSTRAINT fk_registry_detection_rules_module FOREIGN KEY (module_id) REFERENCES registry_modules(id),
  CONSTRAINT fk_registry_detection_rules_parser FOREIGN KEY (parser_id) REFERENCES registry_parsers(id),
  CONSTRAINT fk_registry_detection_rules_template_version FOREIGN KEY (template_version_id) REFERENCES registry_template_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_parse_runs (
  id CHAR(36) NOT NULL,
  request_id CHAR(36) NULL,
  file_sha256 CHAR(64) NOT NULL,
  source_name VARCHAR(512) NULL,
  module_key VARCHAR(100) NULL,
  parser_key VARCHAR(180) NULL,
  parser_version VARCHAR(64) NULL,
  template_key VARCHAR(180) NULL,
  template_version VARCHAR(64) NULL,
  release_id CHAR(36) NULL,
  status ENUM('received', 'parsed', 'needs_review', 'failed') NOT NULL,
  confidence DECIMAL(5,4) NULL,
  warning_count INT UNSIGNED NOT NULL DEFAULT 0,
  duration_ms INT UNSIGNED NULL,
  error_code VARCHAR(100) NULL,
  error_detail VARCHAR(1000) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_registry_parse_runs_sha_created (file_sha256, created_at),
  KEY idx_registry_parse_runs_created (created_at),
  KEY idx_registry_parse_runs_release (release_id),
  CONSTRAINT fk_registry_parse_runs_release FOREIGN KEY (release_id) REFERENCES registry_releases(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_template_feedback (
  id CHAR(36) NOT NULL,
  parse_run_id CHAR(36) NOT NULL,
  template_version_id CHAR(36) NULL,
  outcome ENUM('correct', 'incorrect', 'partial') NOT NULL,
  corrections_json JSON NULL,
  note TEXT NULL,
  created_by VARCHAR(160) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_registry_template_feedback_template (template_version_id, created_at),
  CONSTRAINT fk_registry_template_feedback_run FOREIGN KEY (parse_run_id) REFERENCES registry_parse_runs(id) ON DELETE CASCADE,
  CONSTRAINT fk_registry_template_feedback_template FOREIGN KEY (template_version_id) REFERENCES registry_template_versions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE registry_audit_events (
  id CHAR(36) NOT NULL,
  actor VARCHAR(160) NOT NULL,
  event_type VARCHAR(120) NOT NULL,
  entity_type VARCHAR(80) NOT NULL,
  entity_id CHAR(36) NOT NULL,
  payload_json JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_registry_audit_events_entity (entity_type, entity_id, created_at),
  KEY idx_registry_audit_events_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
