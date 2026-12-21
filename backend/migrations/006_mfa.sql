-- ILWMS 006: optional local multi-factor sign-in (SRS 3.2), time-based one-time codes (RFC 6238).
-- MySQL 5.6.3 compatible: no JSON columns, no DATETIME defaults, indexed VARCHAR <= 191.

-- The shared secret is stored encrypted with the data key, like other sensitive fields.
ALTER TABLE users
  ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER must_change_password,
  ADD COLUMN mfa_secret_enc VARCHAR(255) NULL AFTER mfa_enabled,
  ADD COLUMN mfa_pending_secret_enc VARCHAR(255) NULL AFTER mfa_secret_enc,
  ADD COLUMN mfa_pending_at DATETIME NULL AFTER mfa_pending_secret_enc,
  ADD COLUMN mfa_enabled_at DATETIME NULL AFTER mfa_pending_at,
  -- The last accepted 30-second time step: a code is never accepted twice.
  ADD COLUMN mfa_last_step BIGINT NULL AFTER mfa_enabled_at;

-- One-time recovery codes, for a lost or reset phone. Only their hashes are kept.
CREATE TABLE mfa_recovery_codes (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NOT NULL,
  code_hash CHAR(64) NOT NULL,
  created_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY ix_mfa_rc_user (user_id),
  CONSTRAINT fk_mfa_rc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A sign-in that passed the password step and waits for the second factor.
CREATE TABLE mfa_challenges (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mfa_challenge_token (token_hash),
  KEY ix_mfa_challenge_user (user_id),
  CONSTRAINT fk_mfa_challenge_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
