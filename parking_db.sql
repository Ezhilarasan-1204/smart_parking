DROP DATABASE IF EXISTS parking_db;
CREATE DATABASE parking_db;
USE parking_db;

CREATE TABLE vehicles (
  vehicle_id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_no VARCHAR(20) NOT NULL UNIQUE,
  owner_name VARCHAR(100) NOT NULL,
  vehicle_type ENUM('Bike','Car','Cycle') NOT NULL
);

CREATE TABLE parking_slots (
  slot_id INT AUTO_INCREMENT PRIMARY KEY,
  slot_name VARCHAR(10) NOT NULL UNIQUE,
  slot_type ENUM('Bike','Car','Cycle') NOT NULL,
  is_occupied BOOLEAN DEFAULT FALSE
);

CREATE TABLE parking_records (
  record_id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT NOT NULL,
  slot_id INT NOT NULL,
  entry_time DATETIME DEFAULT CURRENT_TIMESTAMP,
  exit_time DATETIME NULL,
  FOREIGN KEY (vehicle_id) REFERENCES vehicles(vehicle_id),
  FOREIGN KEY (slot_id) REFERENCES parking_slots(slot_id)
);

-- Sample data
INSERT INTO parking_slots (slot_name, slot_type) VALUES
('B1','Bike'),('B2','Bike'),('B3','Bike'),
('C1','Car'),('C2','Car'),
('S1','Cycle'),('S2','Cycle');

INSERT INTO vehicles (vehicle_no, owner_name, vehicle_type) VALUES
('TN01AB1234','Arun Kumar','Bike'),
('TN02CD5678','Priya S','Car');

-- =====================================================================
-- Smart Parking Management System - MIGRATION (upgrade, no data loss)
-- Run this ONCE (it is safe to run again) on your existing parking_db.
-- Your existing vehicles and parking records are kept.
-- =====================================================================
USE parking_db;

-- ---------------------------------------------------------------------
-- 1. Normalise old vehicle numbers (upper case, no spaces or hyphens).
--    UPDATE IGNORE skips a row if it would create a duplicate.
-- ---------------------------------------------------------------------
UPDATE IGNORE vehicles
SET vehicle_no = UPPER(REPLACE(REPLACE(vehicle_no, ' ', ''), '-', ''));

-- ---------------------------------------------------------------------
-- 2. New table: configurable parking rates (one row per vehicle type)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS parking_rates (
  vehicle_type ENUM('Bike','Car','Cycle') NOT NULL PRIMARY KEY,
  first_hour_rate      DECIMAL(8,2) NOT NULL,
  additional_hour_rate DECIMAL(8,2) NOT NULL,
  daily_rate           DECIMAL(8,2) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT chk_rates_valid CHECK (
    first_hour_rate >= 0 AND additional_hour_rate >= 0 AND daily_rate >= first_hour_rate)
);

INSERT IGNORE INTO parking_rates (vehicle_type, first_hour_rate, additional_hour_rate, daily_rate) VALUES
('Bike',  10.00,  5.00,  50.00),
('Car',   20.00, 10.00, 150.00),
('Cycle',  5.00,  2.00,  20.00);

-- ---------------------------------------------------------------------
-- 3. parking_slots: add zone / row / column (position on the map)
--    Only runs if the column 'zone' does not exist yet.
-- ---------------------------------------------------------------------
SET @needs := (SELECT COUNT(*) = 0 FROM information_schema.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'parking_slots' AND COLUMN_NAME = 'zone');
SET @ddl := IF(@needs,
  'ALTER TABLE parking_slots
     ADD COLUMN zone   VARCHAR(10) NOT NULL DEFAULT ''A'',
     ADD COLUMN row_no INT NOT NULL DEFAULT 1,
     ADD COLUMN col_no INT NOT NULL DEFAULT 1,
     ADD INDEX idx_slots_free (slot_type, is_occupied)',
  'SELECT ''parking_slots already upgraded'' AS info');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Give existing slots a position: Bike -> zone A, Car -> zone B, Cycle -> zone C.
-- The column number comes from the slot name (B1 -> 1, C2 -> 2 ...).
-- Only slots still at the default position are touched, so your own edits are kept.
UPDATE parking_slots
SET zone   = CASE slot_type WHEN 'Bike' THEN 'A' WHEN 'Car' THEN 'B' ELSE 'C' END,
    row_no = 1,
    col_no = GREATEST(CAST(SUBSTRING(slot_name, 2) AS UNSIGNED), 1)
WHERE zone = 'A' AND row_no = 1 AND col_no = 1;

-- Extra slots so the map has several rows and zones (skipped if they already exist)
INSERT IGNORE INTO parking_slots (slot_name, slot_type, zone, row_no, col_no) VALUES
('B4','Bike','A',1,4),
('B5','Bike','A',2,1),('B6','Bike','A',2,2),('B7','Bike','A',2,3),('B8','Bike','A',2,4),
('C3','Car','B',1,3),('C4','Car','B',1,4),
('C5','Car','B',2,1),('C6','Car','B',2,2),
('S3','Cycle','C',1,3),('S4','Cycle','C',1,4);

-- ---------------------------------------------------------------------
-- 4. parking_records: record number, duration, fee, rate snapshot,
--    payment details, and two "guard" columns that make it impossible
--    for the database to hold two active records for the same vehicle
--    or the same slot.
-- ---------------------------------------------------------------------
SET @needs := (SELECT COUNT(*) = 0 FROM information_schema.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'parking_records' AND COLUMN_NAME = 'record_no');
SET @ddl := IF(@needs,
  'ALTER TABLE parking_records
     ADD COLUMN record_no               VARCHAR(20)  NULL,
     ADD COLUMN duration_minutes        INT          NULL,
     ADD COLUMN fee                     DECIMAL(10,2) NULL,
     ADD COLUMN applied_first_hour      DECIMAL(8,2) NULL,
     ADD COLUMN applied_additional_hour DECIMAL(8,2) NULL,
     ADD COLUMN applied_daily           DECIMAL(8,2) NULL,
     ADD COLUMN payment_status ENUM(''Pending'',''Paid'') NOT NULL DEFAULT ''Pending'',
     ADD COLUMN payment_method          VARCHAR(30)  NULL,
     ADD COLUMN payment_reference       VARCHAR(60)  NULL,
     ADD COLUMN paid_at                 DATETIME     NULL,
     ADD COLUMN active_vehicle_id INT GENERATED ALWAYS AS (IF(exit_time IS NULL, vehicle_id, NULL)) STORED,
     ADD COLUMN active_slot_id    INT GENERATED ALWAYS AS (IF(exit_time IS NULL, slot_id, NULL)) STORED,
     ADD UNIQUE KEY uq_record_no (record_no),
     ADD UNIQUE KEY uq_one_active_per_vehicle (active_vehicle_id),
     ADD UNIQUE KEY uq_one_active_per_slot (active_slot_id),
     ADD INDEX idx_records_entry (entry_time),
     ADD INDEX idx_records_exit (exit_time)',
  'SELECT ''parking_records already upgraded'' AS info');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Back-fill old records: give them a record number and a duration.
-- (Their fee stays empty: they were parked before billing existed.)
UPDATE parking_records
SET record_no = CONCAT('PR-', LPAD(record_id, 6, '0'))
WHERE record_no IS NULL;

UPDATE parking_records
SET duration_minutes = TIMESTAMPDIFF(MINUTE, entry_time, exit_time)
WHERE exit_time IS NOT NULL AND duration_minutes IS NULL;

-- ---------------------------------------------------------------------
-- 5. Quick check
-- ---------------------------------------------------------------------
SELECT 'Migration finished' AS status;
SELECT * FROM parking_rates;
SELECT slot_name, slot_type, zone, row_no, col_no, is_occupied FROM parking_slots ORDER BY zone, row_no, col_no;