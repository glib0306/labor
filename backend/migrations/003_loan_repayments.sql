-- ILWMS migration 003: loan repayment ledger (FR-PAY-009/010).
-- Rows are written when a payroll run is finalized.

CREATE TABLE loan_repayments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  loan_id INT UNSIGNED NOT NULL,
  run_id INT UNSIGNED NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  outstanding_after DECIMAL(15,2) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_loan_run (loan_id, run_id),
  CONSTRAINT fk_lr_loan FOREIGN KEY (loan_id) REFERENCES employee_loans(id),
  CONSTRAINT fk_lr_run FOREIGN KEY (run_id) REFERENCES payroll_runs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
