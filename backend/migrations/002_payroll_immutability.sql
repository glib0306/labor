-- ILWMS migration 002: finalized payroll cannot be changed by ordinary UPDATE/DELETE
-- (SRS BR-009, FR-PAY-022). Corrections go through payroll_adjustments (BR-010).
-- SIGNAL is available from MySQL 5.5, so these triggers run on the 5.6.3 target.

CREATE TRIGGER trg_payroll_runs_bu BEFORE UPDATE ON payroll_runs FOR EACH ROW
BEGIN
  IF OLD.status = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll run is immutable';
  END IF;
END;

CREATE TRIGGER trg_payroll_runs_bd BEFORE DELETE ON payroll_runs FOR EACH ROW
BEGIN
  IF OLD.status = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll run is immutable';
  END IF;
END;

CREATE TRIGGER trg_payroll_details_bu BEFORE UPDATE ON payroll_details FOR EACH ROW
BEGIN
  IF (SELECT status FROM payroll_runs WHERE id = OLD.run_id) = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll detail is immutable';
  END IF;
END;

CREATE TRIGGER trg_payroll_details_bd BEFORE DELETE ON payroll_details FOR EACH ROW
BEGIN
  IF (SELECT status FROM payroll_runs WHERE id = OLD.run_id) = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll detail is immutable';
  END IF;
END;

CREATE TRIGGER trg_payroll_items_bu BEFORE UPDATE ON payroll_items FOR EACH ROW
BEGIN
  IF (SELECT r.status FROM payroll_runs r JOIN payroll_details d ON d.run_id = r.id WHERE d.id = OLD.detail_id) = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll item is immutable';
  END IF;
END;

CREATE TRIGGER trg_payroll_items_bd BEFORE DELETE ON payroll_items FOR EACH ROW
BEGIN
  IF (SELECT r.status FROM payroll_runs r JOIN payroll_details d ON d.run_id = r.id WHERE d.id = OLD.detail_id) = 'FINALIZED' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finalized payroll item is immutable';
  END IF;
END;

CREATE TRIGGER trg_payslips_bu BEFORE UPDATE ON payslips FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payslips are immutable';
END;

CREATE TRIGGER trg_payslips_bd BEFORE DELETE ON payslips FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payslips are immutable';
END;
