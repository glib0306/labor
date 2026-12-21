-- ILWMS 004: Recruitment (SRS 4.3), Training and Qualification (4.10), Occupational Safety (4.11).
-- MySQL 5.6.3 compatible: no JSON columns, no DATETIME defaults, indexed VARCHAR <= 191.

-- ---------------------------------------------------------------- recruitment
CREATE TABLE recruitment_requests (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NOT NULL,
  position_id INT UNSIGNED NULL,
  title VARCHAR(191) NOT NULL,
  headcount SMALLINT UNSIGNED NOT NULL,
  employment_category VARCHAR(32) NOT NULL,
  justification VARCHAR(2000) NULL,
  needed_by DATE NULL,
  status ENUM('PENDING','APPROVED','REJECTED','CANCELLED','FILLED') NOT NULL,
  requested_by INT UNSIGNED NOT NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  decision_comment VARCHAR(500) NULL,
  version INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_rreq_org_status (organization_id, status),
  CONSTRAINT fk_rreq_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_rreq_dept FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_rreq_pos FOREIGN KEY (position_id) REFERENCES positions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE vacancies (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  request_id INT UNSIGNED NULL,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(191) NOT NULL,
  department_id INT UNSIGNED NOT NULL,
  position_id INT UNSIGNED NULL,
  employment_category VARCHAR(32) NOT NULL,
  openings SMALLINT UNSIGNED NOT NULL,
  description TEXT NULL,
  requirements TEXT NULL,
  closing_date DATE NULL,
  status ENUM('OPEN','CLOSED','FILLED','CANCELLED') NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_vacancy_code (organization_id, code),
  KEY ix_vacancy_status (organization_id, status),
  CONSTRAINT fk_vac_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_vac_req FOREIGN KEY (request_id) REFERENCES recruitment_requests(id),
  CONSTRAINT fk_vac_dept FOREIGN KEY (department_id) REFERENCES departments(id),
  CONSTRAINT fk_vac_pos FOREIGN KEY (position_id) REFERENCES positions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE applicants (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  first_name VARCHAR(96) NOT NULL,
  last_name VARCHAR(96) NOT NULL,
  email VARCHAR(191) NULL,
  phone VARCHAR(48) NULL,
  national_id_enc VARCHAR(255) NULL,
  date_of_birth DATE NULL,
  gender VARCHAR(16) NULL,
  address VARCHAR(255) NULL,
  source VARCHAR(64) NULL,
  notes VARCHAR(2000) NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_applicant_email (organization_id, email),
  KEY ix_applicant_name (organization_id, last_name, first_name),
  CONSTRAINT fk_appl_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Files are stored encrypted under the storage directory; only metadata lives here.
CREATE TABLE applicant_documents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  applicant_id INT UNSIGNED NOT NULL,
  doc_type VARCHAR(32) NOT NULL,
  file_name VARCHAR(191) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_path VARCHAR(255) NOT NULL,
  uploaded_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_adoc_applicant (applicant_id),
  CONSTRAINT fk_adoc_applicant FOREIGN KEY (applicant_id) REFERENCES applicants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE applications (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  vacancy_id INT UNSIGNED NOT NULL,
  applicant_id INT UNSIGNED NOT NULL,
  stage ENUM('APPLIED','SCREENING','INTERVIEW','EXAMINATION','SELECTED','OFFERED','HIRED','REJECTED','WITHDRAWN') NOT NULL,
  exam_date DATE NULL,
  exam_score DECIMAL(5,2) NULL,
  exam_notes VARCHAR(1000) NULL,
  selection_note VARCHAR(1000) NULL,
  selected_by INT UNSIGNED NULL,
  selected_at DATETIME NULL,
  rejection_reason VARCHAR(500) NULL,
  employee_id INT UNSIGNED NULL,
  version INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_application (vacancy_id, applicant_id),
  KEY ix_application_stage (organization_id, stage),
  CONSTRAINT fk_app_vac FOREIGN KEY (vacancy_id) REFERENCES vacancies(id),
  CONSTRAINT fk_app_applicant FOREIGN KEY (applicant_id) REFERENCES applicants(id),
  CONSTRAINT fk_app_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Recruitment history (FR-REC-014): every stage change of an application.
CREATE TABLE application_events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  application_id INT UNSIGNED NOT NULL,
  from_stage VARCHAR(16) NULL,
  to_stage VARCHAR(16) NOT NULL,
  note VARCHAR(1000) NULL,
  user_id INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_aevent_app (application_id),
  CONSTRAINT fk_aevent_app FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE interviews (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  application_id INT UNSIGNED NOT NULL,
  scheduled_at DATETIME NOT NULL,
  duration_minutes SMALLINT UNSIGNED NOT NULL,
  mode ENUM('IN_PERSON','PHONE','VIDEO') NOT NULL,
  location VARCHAR(191) NULL,
  panel VARCHAR(500) NULL,
  status ENUM('SCHEDULED','COMPLETED','CANCELLED','NO_SHOW') NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_interview_app (application_id),
  KEY ix_interview_time (scheduled_at),
  CONSTRAINT fk_int_app FOREIGN KEY (application_id) REFERENCES applications(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE interview_evaluations (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  interview_id INT UNSIGNED NOT NULL,
  evaluator_id INT UNSIGNED NOT NULL,
  score TINYINT UNSIGNED NOT NULL,
  recommendation ENUM('HIRE','MAYBE','NO_HIRE') NOT NULL,
  strengths VARCHAR(1000) NULL,
  concerns VARCHAR(1000) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_eval (interview_id, evaluator_id),
  CONSTRAINT fk_eval_int FOREIGN KEY (interview_id) REFERENCES interviews(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE job_offers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  application_id INT UNSIGNED NOT NULL,
  offer_no VARCHAR(32) NOT NULL,
  position_id INT UNSIGNED NULL,
  department_id INT UNSIGNED NOT NULL,
  employment_category VARCHAR(32) NOT NULL,
  start_date DATE NOT NULL,
  pay_basis ENUM('MONTHLY','DAILY','HOURLY') NOT NULL,
  base_rate DECIMAL(14,2) NOT NULL,
  currency CHAR(3) NOT NULL,
  hours_per_week DECIMAL(5,2) NOT NULL,
  contract_end_date DATE NULL,
  expires_on DATE NOT NULL,
  terms VARCHAR(2000) NULL,
  status ENUM('ISSUED','ACCEPTED','DECLINED','WITHDRAWN') NOT NULL,
  issued_by INT UNSIGNED NOT NULL,
  responded_at DATETIME NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_offer_no (organization_id, offer_no),
  KEY ix_offer_app (application_id),
  CONSTRAINT fk_offer_app FOREIGN KEY (application_id) REFERENCES applications(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE onboarding_records (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  application_id INT UNSIGNED NULL,
  task VARCHAR(191) NOT NULL,
  due_date DATE NULL,
  status ENUM('PENDING','DONE','WAIVED') NOT NULL,
  completed_by INT UNSIGNED NULL,
  completed_at DATETIME NULL,
  note VARCHAR(500) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_onboard_emp (employee_id),
  KEY ix_onboard_org_status (organization_id, status),
  CONSTRAINT fk_onboard_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- training
CREATE TABLE training_courses (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(191) NOT NULL,
  category ENUM('INDUCTION','TECHNICAL','SAFETY','COMPLIANCE','SOFT_SKILLS','OTHER') NOT NULL,
  description VARCHAR(2000) NULL,
  duration_hours DECIMAL(6,2) NOT NULL,
  pass_score DECIMAL(5,2) NULL,
  grants_skill VARCHAR(64) NULL,
  skill_level TINYINT UNSIGNED NULL,
  validity_months SMALLINT UNSIGNED NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_course_code (organization_id, code),
  CONSTRAINT fk_course_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE training_sessions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  course_id INT UNSIGNED NOT NULL,
  start_at DATETIME NOT NULL,
  end_at DATETIME NOT NULL,
  location VARCHAR(191) NULL,
  trainer VARCHAR(191) NULL,
  capacity SMALLINT UNSIGNED NOT NULL,
  status ENUM('SCHEDULED','COMPLETED','CANCELLED') NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_session_org_time (organization_id, start_at),
  CONSTRAINT fk_session_course FOREIGN KEY (course_id) REFERENCES training_courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- REQUESTED rows are training requests waiting for approval (SRS 4.15).
CREATE TABLE training_enrollments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  session_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  status ENUM('REQUESTED','ENROLLED','ATTENDED','ABSENT','CANCELLED','REJECTED') NOT NULL,
  requested_by INT UNSIGNED NOT NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  attendance_marked_by INT UNSIGNED NULL,
  attendance_marked_at DATETIME NULL,
  version INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_enrollment (session_id, employee_id),
  KEY ix_enroll_emp (employee_id),
  CONSTRAINT fk_enroll_session FOREIGN KEY (session_id) REFERENCES training_sessions(id),
  CONSTRAINT fk_enroll_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE training_results (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  enrollment_id INT UNSIGNED NOT NULL,
  exam_date DATE NOT NULL,
  score DECIMAL(5,2) NULL,
  passed TINYINT(1) NOT NULL,
  notes VARCHAR(500) NULL,
  recorded_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_result_enrollment (enrollment_id),
  CONSTRAINT fk_result_enroll FOREIGN KEY (enrollment_id) REFERENCES training_enrollments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE certifications (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  course_id INT UNSIGNED NULL,
  enrollment_id INT UNSIGNED NULL,
  certificate_no VARCHAR(48) NOT NULL,
  title VARCHAR(191) NOT NULL,
  issuer VARCHAR(191) NULL,
  issued_on DATE NOT NULL,
  expires_on DATE NULL,
  skill_code VARCHAR(64) NULL,
  status ENUM('VALID','REVOKED') NOT NULL,
  revoked_reason VARCHAR(500) NULL,
  issued_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cert_no (organization_id, certificate_no),
  KEY ix_cert_emp (employee_id),
  KEY ix_cert_expiry (organization_id, expires_on),
  CONSTRAINT fk_cert_emp FOREIGN KEY (employee_id) REFERENCES employees(id),
  CONSTRAINT fk_cert_course FOREIGN KEY (course_id) REFERENCES training_courses(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- safety
CREATE TABLE safety_hazards (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NULL,
  location VARCHAR(191) NOT NULL,
  title VARCHAR(191) NOT NULL,
  description VARCHAR(2000) NULL,
  hazard_type ENUM('PHYSICAL','CHEMICAL','BIOLOGICAL','ERGONOMIC','ELECTRICAL','FIRE','MECHANICAL','PSYCHOSOCIAL','OTHER') NOT NULL,
  likelihood TINYINT UNSIGNED NOT NULL,
  severity TINYINT UNSIGNED NOT NULL,
  risk_score TINYINT UNSIGNED NOT NULL,
  controls VARCHAR(2000) NULL,
  status ENUM('OPEN','CONTROLLED','CLOSED') NOT NULL,
  reported_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_hazard_org (organization_id, status),
  CONSTRAINT fk_hazard_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_hazard_dept FOREIGN KEY (department_id) REFERENCES departments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Risk assessments (FR-SAF-009): history of scored reviews per hazard, before and after controls.
CREATE TABLE safety_risk_assessments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  hazard_id INT UNSIGNED NOT NULL,
  assessed_on DATE NOT NULL,
  likelihood TINYINT UNSIGNED NOT NULL,
  severity TINYINT UNSIGNED NOT NULL,
  risk_score TINYINT UNSIGNED NOT NULL,
  existing_controls VARCHAR(2000) NULL,
  additional_controls VARCHAR(2000) NULL,
  residual_likelihood TINYINT UNSIGNED NOT NULL,
  residual_severity TINYINT UNSIGNED NOT NULL,
  residual_score TINYINT UNSIGNED NOT NULL,
  next_review_on DATE NULL,
  assessed_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_ra_hazard (hazard_id),
  CONSTRAINT fk_ra_hazard FOREIGN KEY (hazard_id) REFERENCES safety_hazards(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE safety_inspections (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  department_id INT UNSIGNED NULL,
  location VARCHAR(191) NOT NULL,
  inspection_type VARCHAR(64) NOT NULL,
  scheduled_on DATE NOT NULL,
  inspector_id INT UNSIGNED NULL,
  status ENUM('SCHEDULED','COMPLETED','CANCELLED') NOT NULL,
  result ENUM('PASS','PASS_WITH_FINDINGS','FAIL') NULL,
  findings VARCHAR(4000) NULL,
  completed_at DATETIME NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_insp_org (organization_id, scheduled_on),
  CONSTRAINT fk_insp_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE safety_incidents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  incident_no VARCHAR(32) NOT NULL,
  incident_type ENUM('ACCIDENT','NEAR_MISS','DANGEROUS_OCCURRENCE','OCCUPATIONAL_ILLNESS','PROPERTY_DAMAGE') NOT NULL,
  occurred_at DATETIME NOT NULL,
  department_id INT UNSIGNED NULL,
  location VARCHAR(191) NOT NULL,
  description VARCHAR(4000) NOT NULL,
  severity ENUM('MINOR','MODERATE','MAJOR','FATAL') NOT NULL,
  injured_employee_id INT UNSIGNED NULL,
  injury_type VARCHAR(128) NULL,
  lost_days SMALLINT UNSIGNED NOT NULL,
  hazard_id INT UNSIGNED NULL,
  status ENUM('REPORTED','UNDER_INVESTIGATION','ACTION_REQUIRED','CLOSED') NOT NULL,
  reported_by INT UNSIGNED NOT NULL,
  investigator_id INT UNSIGNED NULL,
  root_cause VARCHAR(2000) NULL,
  investigation_findings VARCHAR(4000) NULL,
  investigated_at DATETIME NULL,
  closed_by INT UNSIGNED NULL,
  closed_at DATETIME NULL,
  version INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_incident_no (organization_id, incident_no),
  KEY ix_incident_org_time (organization_id, occurred_at),
  CONSTRAINT fk_inc_org FOREIGN KEY (organization_id) REFERENCES organizations(id),
  CONSTRAINT fk_inc_emp FOREIGN KEY (injured_employee_id) REFERENCES employees(id),
  CONSTRAINT fk_inc_hazard FOREIGN KEY (hazard_id) REFERENCES safety_hazards(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE corrective_actions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  source_type ENUM('INCIDENT','INSPECTION','HAZARD') NOT NULL,
  source_id INT UNSIGNED NOT NULL,
  description VARCHAR(2000) NOT NULL,
  owner_user_id INT UNSIGNED NULL,
  due_date DATE NOT NULL,
  status ENUM('OPEN','DONE','VERIFIED','CANCELLED') NOT NULL,
  completion_note VARCHAR(1000) NULL,
  completed_by INT UNSIGNED NULL,
  completed_at DATETIME NULL,
  verified_by INT UNSIGNED NULL,
  verified_at DATETIME NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_ca_source (source_type, source_id),
  KEY ix_ca_org_status (organization_id, status, due_date),
  CONSTRAINT fk_ca_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE protective_equipment (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(191) NOT NULL,
  category VARCHAR(64) NULL,
  replacement_months SMALLINT UNSIGNED NULL,
  stock_quantity INT UNSIGNED NOT NULL,
  status ENUM('ACTIVE','INACTIVE') NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ppe_code (organization_id, code),
  CONSTRAINT fk_ppe_org FOREIGN KEY (organization_id) REFERENCES organizations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE protective_equipment_issues (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  organization_id INT UNSIGNED NOT NULL,
  equipment_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  quantity SMALLINT UNSIGNED NOT NULL,
  size VARCHAR(16) NULL,
  issued_on DATE NOT NULL,
  replace_by DATE NULL,
  returned_on DATE NULL,
  issued_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY ix_ppei_emp (employee_id),
  KEY ix_ppei_org (organization_id, replace_by),
  CONSTRAINT fk_ppei_eq FOREIGN KEY (equipment_id) REFERENCES protective_equipment(id),
  CONSTRAINT fk_ppei_emp FOREIGN KEY (employee_id) REFERENCES employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
