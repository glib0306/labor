-- ILWMS migration 001: foundation schema.
-- Written for the MySQL 5.6.3 target: no JSON type, no DEFAULT CURRENT_TIMESTAMP on
-- DATETIME, no fractional seconds, indexed VARCHAR columns <= 191 chars for utf8mb4.
-- Timestamps are written by the application in UTC.

-- ---------------------------------------------------------------- organization
CREATE TABLE organizations (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  legal_name VARCHAR(255) NULL,
  industry VARCHAR(64) NULL,
  timezone VARCHAR(64) NOT NULL,
  currency CHAR(3) NOT NULL,
  employee_no_prefix VARCHAR(16) NOT NULL,
  next_employee_no INT UNSIGNED NOT NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_org_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE companies (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  registration_no VARCHAR(64) NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_company (organization_id, code),
  CONSTRAINT fk_company_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE branches (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  company_id INT UNSIGNED NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  address VARCHAR(255) NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_branch (organization_id, code),
  CONSTRAINT fk_branch_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_branch_company FOREIGN KEY (company_id) REFERENCES companies(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE cost_centers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cost_center (organization_id, code),
  CONSTRAINT fk_cc_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE departments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  branch_id INT UNSIGNED NULL,
  parent_id INT UNSIGNED NULL,
  cost_center_id INT UNSIGNED NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  annual_budget DECIMAL(15,2) NULL,
  min_daily_staff INT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_dept (organization_id, code),
  KEY ix_dept_parent (parent_id),
  CONSTRAINT fk_dept_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_dept_branch FOREIGN KEY (branch_id) REFERENCES branches(id),
  CONSTRAINT fk_dept_parent FOREIGN KEY (parent_id) REFERENCES departments(id),
  CONSTRAINT fk_dept_cc FOREIGN KEY (cost_center_id) REFERENCES cost_centers(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE job_grades (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  min_salary DECIMAL(15,2) NULL,
  max_salary DECIMAL(15,2) NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_grade (organization_id, code),
  CONSTRAINT fk_grade_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE positions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NULL,
  job_grade_id INT UNSIGNED NULL,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(191) NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_position (organization_id, code),
  CONSTRAINT fk_pos_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_pos_dept FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_pos_grade FOREIGN KEY (job_grade_id) REFERENCES job_grades(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE holidays (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  holiday_date DATE NOT NULL,
  name VARCHAR(191) NOT NULL,
  paid TINYINT(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uq_holiday (organization_id, holiday_date),
  CONSTRAINT fk_hol_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- security
CREATE TABLE roles (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  description VARCHAR(255) NULL,
  is_system TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_role_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE permissions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(96) NOT NULL,
  description VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_perm_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE role_permissions (
  role_id INT UNSIGNED NOT NULL,
  permission_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  CONSTRAINT fk_rp_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  CONSTRAINT fk_rp_perm FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(64) NOT NULL,
  display_name VARCHAR(191) NOT NULL,
  email VARCHAR(191) NULL,
  password_hash VARCHAR(255) NOT NULL,
  employee_id INT UNSIGNED NULL,
  status ENUM('ACTIVE','DISABLED') NOT NULL,
  failed_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  password_changed_at DATETIME NULL,
  last_login_at DATETIME NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_username (username),
  KEY ix_user_employee (employee_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE user_roles (
  user_id INT UNSIGNED NOT NULL,
  role_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, role_id),
  CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_ur_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A user may act in an organization (optionally narrowed to one department).
-- organization_id NULL is reserved for system administrators (all organizations).
CREATE TABLE user_scope_assignments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NOT NULL,
  organization_id INT UNSIGNED NULL,
  department_id INT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY ix_scope_user (user_id),
  CONSTRAINT fk_scope_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_scope_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_scope_dept FOREIGN KEY (department_id) REFERENCES departments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE user_sessions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  ip VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_session_token (token_hash),
  KEY ix_session_user (user_id),
  CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE login_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NULL,
  username VARCHAR(64) NOT NULL,
  success TINYINT(1) NOT NULL,
  reason VARCHAR(64) NULL,
  ip VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_login_user (user_id, created_at),
  KEY ix_login_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NULL,
  user_id INT UNSIGNED NULL,
  action VARCHAR(64) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(64) NULL,
  before_data MEDIUMTEXT NULL,
  after_data MEDIUMTEXT NULL,
  ip VARCHAR(64) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_audit_entity (entity_type, entity_id),
  KEY ix_audit_org_time (organization_id, created_at),
  KEY ix_audit_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE system_settings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NULL,
  setting_key VARCHAR(96) NOT NULL,
  setting_value TEXT NOT NULL,
  updated_by INT UNSIGNED NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_setting (organization_id, setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE notifications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NULL,
  user_id INT UNSIGNED NOT NULL,
  category VARCHAR(32) NOT NULL,
  title VARCHAR(191) NOT NULL,
  body TEXT NULL,
  link VARCHAR(255) NULL,
  read_at DATETIME NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_notif_user (user_id, read_at),
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every approval decision (SRS 4.15, BR-013).
CREATE TABLE workflow_actions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id INT UNSIGNED NOT NULL,
  requester_id INT UNSIGNED NULL,
  approver_id INT UNSIGNED NOT NULL,
  decision ENUM('APPROVED','REJECTED','RETURNED','FINALIZED') NOT NULL,
  comments VARCHAR(1000) NULL,
  record_version INT UNSIGNED NOT NULL,
  workflow_status VARCHAR(32) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_wf_entity (entity_type, entity_id),
  KEY ix_wf_org (organization_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE backup_logs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  operation ENUM('BACKUP','RESTORE','VERIFY') NOT NULL,
  backup_type VARCHAR(32) NOT NULL,
  file_name VARCHAR(255) NULL,
  sha256 CHAR(64) NULL,
  size_bytes BIGINT UNSIGNED NULL,
  status ENUM('SUCCESS','FAILED') NOT NULL,
  message VARCHAR(1000) NULL,
  performed_by VARCHAR(64) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- employees
CREATE TABLE employees (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_no VARCHAR(32) NOT NULL,
  first_name VARCHAR(96) NOT NULL,
  last_name VARCHAR(96) NOT NULL,
  gender VARCHAR(16) NULL,
  date_of_birth DATE NULL,
  national_id_enc VARCHAR(512) NULL,
  email VARCHAR(191) NULL,
  phone VARCHAR(48) NULL,
  address VARCHAR(255) NULL,
  branch_id INT UNSIGNED NULL,
  department_id INT UNSIGNED NULL,
  position_id INT UNSIGNED NULL,
  supervisor_id INT UNSIGNED NULL,
  employment_category ENUM('PERMANENT','TEMPORARY','CONTRACT','SEASONAL','PART_TIME','FULL_TIME','CASUAL','DAILY_WAGE','FREELANCE','INTERNSHIP','TRAINEE') NOT NULL,
  hire_date DATE NOT NULL,
  termination_date DATE NULL,
  termination_reason VARCHAR(255) NULL,
  status ENUM('ACTIVE','ON_LEAVE','SUSPENDED','TERMINATED','RETIRED') NOT NULL,
  photo_path VARCHAR(255) NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_employee_no (organization_id, employee_no),
  KEY ix_emp_dept (organization_id, department_id),
  KEY ix_emp_status (organization_id, status),
  KEY ix_emp_name (organization_id, last_name, first_name),
  CONSTRAINT fk_emp_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_emp_branch FOREIGN KEY (branch_id) REFERENCES branches(id),
  CONSTRAINT fk_emp_dept FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_emp_pos FOREIGN KEY (position_id) REFERENCES positions(id),
  CONSTRAINT fk_emp_sup FOREIGN KEY (supervisor_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE users ADD CONSTRAINT fk_user_employee FOREIGN KEY (employee_id) REFERENCES employees(id);

CREATE TABLE employee_contacts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  contact_type ENUM('EMERGENCY','PERSONAL','WORK') NOT NULL,
  name VARCHAR(191) NOT NULL,
  relationship VARCHAR(64) NULL,
  phone VARCHAR(48) NULL,
  email VARCHAR(191) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_contact_emp (employee_id),
  CONSTRAINT fk_contact_emp FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_contracts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  contract_no VARCHAR(64) NULL,
  employment_category VARCHAR(32) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NULL,
  pay_basis ENUM('MONTHLY','DAILY','HOURLY') NOT NULL,
  base_rate DECIMAL(15,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  hours_per_week DECIMAL(5,2) NOT NULL,
  status ENUM('ACTIVE','EXPIRED','TERMINATED') NOT NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_contract_emp (employee_id, start_date),
  KEY ix_contract_end (end_date),
  CONSTRAINT fk_contract_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_assignments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  branch_id INT UNSIGNED NULL,
  department_id INT UNSIGNED NULL,
  position_id INT UNSIGNED NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  reason ENUM('HIRE','TRANSFER','PROMOTION','REORGANIZATION') NOT NULL,
  notes VARCHAR(500) NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_assign_emp (employee_id, effective_from),
  CONSTRAINT fk_assign_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_status_history (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  old_status VARCHAR(32) NULL,
  new_status VARCHAR(32) NOT NULL,
  effective_date DATE NOT NULL,
  reason VARCHAR(255) NULL,
  changed_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_status_emp (employee_id),
  CONSTRAINT fk_status_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_skills (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  skill_code VARCHAR(64) NOT NULL,
  level TINYINT UNSIGNED NOT NULL,
  certified_until DATE NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_emp_skill (employee_id, skill_code),
  CONSTRAINT fk_skill_emp FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- scheduling
CREATE TABLE shift_templates (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  shift_type ENUM('DAY','NIGHT','ROTATING','FLEXIBLE') NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  break_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  grace_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  required_skill VARCHAR(64) NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_shift_code (organization_id, code),
  CONSTRAINT fk_shift_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE shift_assignments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  shift_template_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  status ENUM('PLANNED','APPROVED','CANCELLED') NOT NULL,
  source ENUM('MANUAL','AUTO','AI') NOT NULL,
  created_by INT UNSIGNED NULL,
  approved_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_shift_emp_day (employee_id, work_date),
  KEY ix_shift_org_day (organization_id, work_date),
  CONSTRAINT fk_sa_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_sa_tpl FOREIGN KEY (shift_template_id) REFERENCES shift_templates(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE overtime_requests (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  planned_minutes SMALLINT UNSIGNED NOT NULL,
  reason VARCHAR(500) NULL,
  status ENUM('PENDING','APPROVED','REJECTED') NOT NULL,
  requested_by INT UNSIGNED NOT NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_ot_emp (employee_id, work_date),
  CONSTRAINT fk_ot_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- attendance
CREATE TABLE attendance_devices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  device_code VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  device_type ENUM('RFID','QR','FINGERPRINT','FACE','WEB','MOBILE','OTHER') NOT NULL,
  protocol ENUM('HTTP','TCP','USB_SERIAL','SDK') NOT NULL,
  location VARCHAR(191) NULL,
  branch_id INT UNSIGNED NULL,
  secret_hash CHAR(64) NOT NULL,
  status ENUM('ACTIVE','REVOKED') NOT NULL,
  last_seen_at DATETIME NULL,
  last_sequence BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_device_code (device_code),
  CONSTRAINT fk_dev_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE attendance_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  event_type ENUM('IN','OUT','BREAK_START','BREAK_END') NOT NULL,
  event_time DATETIME NOT NULL,
  source ENUM('MANUAL','RFID','QR','FINGERPRINT','FACE','WEB','MOBILE','IMPORT','CORRECTION') NOT NULL,
  device_id INT UNSIGNED NULL,
  device_sequence BIGINT UNSIGNED NULL,
  dedupe_key CHAR(64) NOT NULL,
  latitude DECIMAL(9,6) NULL,
  longitude DECIMAL(9,6) NULL,
  recorded_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_event_dedupe (dedupe_key),
  UNIQUE KEY uq_device_seq (device_id, device_sequence),
  KEY ix_event_emp_time (employee_id, event_time),
  KEY ix_event_org_time (organization_id, event_time),
  CONSTRAINT fk_evt_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_evt_dev FOREIGN KEY (device_id) REFERENCES attendance_devices(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE attendance_records (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  shift_assignment_id INT UNSIGNED NULL,
  first_in DATETIME NULL,
  last_out DATETIME NULL,
  scheduled_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  worked_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  break_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  late_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  early_leave_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  overtime_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('PRESENT','ABSENT','INCOMPLETE','ON_LEAVE','HOLIDAY','OFF') NOT NULL,
  flags VARCHAR(255) NULL,
  computed_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_att_emp_day (employee_id, work_date),
  KEY ix_att_org_day (organization_id, work_date, status),
  CONSTRAINT fk_att_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE attendance_corrections (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  work_date DATE NOT NULL,
  event_type ENUM('IN','OUT','BREAK_START','BREAK_END') NOT NULL,
  event_time DATETIME NOT NULL,
  reason VARCHAR(500) NOT NULL,
  status ENUM('PENDING','APPROVED','REJECTED') NOT NULL,
  requested_by INT UNSIGNED NOT NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  decision_comment VARCHAR(500) NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_corr_org_status (organization_id, status),
  CONSTRAINT fk_corr_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- leave
CREATE TABLE leave_types (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  category ENUM('ANNUAL','SICK','CASUAL','EMERGENCY','MATERNITY','PARENTAL','UNPAID','OTHER') NOT NULL,
  paid TINYINT(1) NOT NULL,
  annual_entitlement DECIMAL(6,2) NOT NULL,
  requires_approval TINYINT(1) NOT NULL DEFAULT 1,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_leave_type (organization_id, code),
  CONSTRAINT fk_lt_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE leave_balances (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  leave_type_id INT UNSIGNED NOT NULL,
  year SMALLINT UNSIGNED NOT NULL,
  entitled DECIMAL(6,2) NOT NULL,
  carried_over DECIMAL(6,2) NOT NULL DEFAULT 0,
  used DECIMAL(6,2) NOT NULL DEFAULT 0,
  pending DECIMAL(6,2) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_balance (employee_id, leave_type_id, year),
  CONSTRAINT fk_lb_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_lb_type FOREIGN KEY (leave_type_id) REFERENCES leave_types(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE leave_requests (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  leave_type_id INT UNSIGNED NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days DECIMAL(6,2) NOT NULL,
  reason VARCHAR(500) NULL,
  status ENUM('PENDING','APPROVED','REJECTED','CANCELLED') NOT NULL,
  requested_by INT UNSIGNED NOT NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  decision_comment VARCHAR(500) NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_lr_emp (employee_id, start_date),
  KEY ix_lr_org_status (organization_id, status),
  CONSTRAINT fk_lr_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_lr_type FOREIGN KEY (leave_type_id) REFERENCES leave_types(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- payroll
CREATE TABLE salary_components (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  kind ENUM('ALLOWANCE','DEDUCTION') NOT NULL,
  calc_method ENUM('FIXED','PERCENT_OF_BASIC') NOT NULL,
  default_value DECIMAL(15,4) NOT NULL,
  taxable TINYINT(1) NOT NULL DEFAULT 1,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_component (organization_id, code),
  CONSTRAINT fk_sc_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_salary_assignments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  component_id INT UNSIGNED NOT NULL,
  value_override DECIMAL(15,4) NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_esa_emp (employee_id),
  CONSTRAINT fk_esa_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_esa_comp FOREIGN KEY (component_id) REFERENCES salary_components(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Progressive monthly brackets: income in (lower_bound, upper_bound] taxed at rate.
CREATE TABLE tax_rules (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  name VARCHAR(191) NOT NULL,
  lower_bound DECIMAL(15,2) NOT NULL,
  upper_bound DECIMAL(15,2) NULL,
  rate DECIMAL(7,4) NOT NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  PRIMARY KEY (id),
  KEY ix_tax_org (organization_id, effective_from),
  CONSTRAINT fk_tax_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE employee_loans (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id INT UNSIGNED NOT NULL,
  principal DECIMAL(15,2) NOT NULL,
  monthly_installment DECIMAL(15,2) NOT NULL,
  outstanding DECIMAL(15,2) NOT NULL,
  start_date DATE NOT NULL,
  status ENUM('ACTIVE','PAID','CANCELLED') NOT NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_loan_emp (employee_id, status),
  CONSTRAINT fk_loan_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payroll_periods (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  pay_date DATE NOT NULL,
  status ENUM('OPEN','CLOSED') NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_period (organization_id, code),
  CONSTRAINT fk_pp_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payroll_runs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  period_id INT UNSIGNED NOT NULL,
  run_no SMALLINT UNSIGNED NOT NULL,
  run_type ENUM('REGULAR','OFF_CYCLE') NOT NULL,
  status ENUM('DRAFT','CALCULATED','APPROVED','FINALIZED','CANCELLED') NOT NULL,
  employee_count INT UNSIGNED NOT NULL DEFAULT 0,
  total_gross DECIMAL(17,2) NOT NULL DEFAULT 0,
  total_tax DECIMAL(17,2) NOT NULL DEFAULT 0,
  total_deductions DECIMAL(17,2) NOT NULL DEFAULT 0,
  total_net DECIMAL(17,2) NOT NULL DEFAULT 0,
  created_by INT UNSIGNED NOT NULL,
  calculated_by INT UNSIGNED NULL,
  calculated_at DATETIME NULL,
  approved_by INT UNSIGNED NULL,
  approved_at DATETIME NULL,
  finalized_by INT UNSIGNED NULL,
  finalized_at DATETIME NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_run (period_id, run_no),
  CONSTRAINT fk_run_period FOREIGN KEY (period_id) REFERENCES payroll_periods(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payroll_details (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  run_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NULL,
  pay_basis VARCHAR(16) NOT NULL,
  base_rate DECIMAL(15,2) NOT NULL,
  basic_pay DECIMAL(15,2) NOT NULL,
  worked_days DECIMAL(6,2) NOT NULL,
  absent_days DECIMAL(6,2) NOT NULL,
  unpaid_leave_days DECIMAL(6,2) NOT NULL,
  overtime_hours DECIMAL(7,2) NOT NULL,
  overtime_pay DECIMAL(15,2) NOT NULL,
  allowances DECIMAL(15,2) NOT NULL,
  gross_pay DECIMAL(15,2) NOT NULL,
  taxable_income DECIMAL(15,2) NOT NULL,
  tax DECIMAL(15,2) NOT NULL,
  deductions DECIMAL(15,2) NOT NULL,
  net_pay DECIMAL(15,2) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_detail (run_id, employee_id),
  CONSTRAINT fk_detail_run FOREIGN KEY (run_id) REFERENCES payroll_runs(id),
  CONSTRAINT fk_detail_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payroll_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  detail_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  kind ENUM('EARNING','DEDUCTION','TAX','INFO') NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  PRIMARY KEY (id),
  KEY ix_item_detail (detail_id),
  CONSTRAINT fk_item_detail FOREIGN KEY (detail_id) REFERENCES payroll_details(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Bonuses, incentives, one-off deductions and post-finalization corrections (BR-010).
CREATE TABLE payroll_adjustments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  period_id INT UNSIGNED NOT NULL,
  kind ENUM('EARNING','DEDUCTION') NOT NULL,
  code VARCHAR(32) NOT NULL,
  description VARCHAR(255) NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  taxable TINYINT(1) NOT NULL DEFAULT 1,
  corrects_run_id INT UNSIGNED NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_adj_period (period_id, employee_id),
  CONSTRAINT fk_adj_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_adj_period FOREIGN KEY (period_id) REFERENCES payroll_periods(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payslips (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  detail_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  run_id INT UNSIGNED NOT NULL,
  payslip_no VARCHAR(64) NOT NULL,
  snapshot MEDIUMTEXT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payslip_no (payslip_no),
  UNIQUE KEY uq_payslip_detail (detail_id),
  KEY ix_payslip_emp (employee_id),
  CONSTRAINT fk_ps_detail FOREIGN KEY (detail_id) REFERENCES payroll_details(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- AI
CREATE TABLE ai_models (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  purpose VARCHAR(255) NOT NULL,
  method VARCHAR(191) NOT NULL,
  current_version VARCHAR(32) NULL,
  status ENUM('ACTIVE','DISABLED') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ai_model (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE ai_predictions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  model_code VARCHAR(64) NOT NULL,
  model_version VARCHAR(32) NOT NULL,
  request_params TEXT NOT NULL,
  result MEDIUMTEXT NOT NULL,
  review_status ENUM('PENDING_REVIEW','ACCEPTED','REJECTED') NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_pred_org (organization_id, created_at),
  KEY ix_pred_model (model_code, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE ai_feedback (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  prediction_id BIGINT UNSIGNED NOT NULL,
  reviewer_id INT UNSIGNED NOT NULL,
  decision ENUM('ACCEPTED','REJECTED') NOT NULL,
  comments VARCHAR(1000) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_fb_pred (prediction_id),
  CONSTRAINT fk_fb_pred FOREIGN KEY (prediction_id) REFERENCES ai_predictions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
