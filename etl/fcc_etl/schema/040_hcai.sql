-- The state money reports (HCAI) nursing homes file, as submitted. Join on hcai_id and period_end.
-- A home that changed owners can file two reports for one year. NULL: not reported, or not usable.

-- From the "selected" file. Some filings are plainly wrong (a listed charge of $60,775 a day), so check
-- that a value is plausible before showing it, and compare with medians.
CREATE TABLE hcai_reports (
  hcai_id TEXT NOT NULL, -- facility_ids.hcai_oshpd
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  year INTEGER NOT NULL,
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  name TEXT NOT NULL,
  county TEXT,
  license_category TEXT, -- SNF, SNF/RES, CLHF, ICF, ...
  comparable TEXT, -- compare only 'Comparable' homes with each other
  audit_status TEXT, -- 'In Process' (not audited) or 'Audited'
  beds INTEGER,
  occupancy REAL, -- 0 to 1
  nursing_cost_per_day REAL, -- skilled nursing expense / skilled nursing days
  registry_share REAL, -- 0 to 1: temp hours / (payroll + temp hours), for RNs, LVNs and aides
  temp_staff_paid INTEGER,
  turnover_pct REAL,
  listed_charge_per_day REAL, -- self-pay charges / self-pay days. Not a price.
  operating_margin_pct REAL,
  net_income INTEGER,
  care_revenue INTEGER,
  related_facilities INTEGER, -- 0/1: says it is related to other health facilities
  owed_to_related INTEGER,
  owed_by_related INTEGER,
  -- Patient days by who pays
  days_total INTEGER,
  days_medicare INTEGER,
  days_medi_cal INTEGER,
  days_self_pay INTEGER,
  days_other INTEGER, -- continuing care contracts and other payers
  PRIMARY KEY (hcai_id, period_end)
);
CREATE INDEX hcai_reports_year ON hcai_reports (year);

-- From page 10.4 of the "complete" file: payments to companies and people tied to the owners.
-- Some filings mix in amounts below 0. Never show a total for those.
CREATE TABLE hcai_related_payments (
  hcai_id TEXT NOT NULL,
  period_end TEXT NOT NULL,
  line INTEGER NOT NULL, -- of page 10.4, 30 to 99
  year INTEGER NOT NULL,
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  party TEXT, -- NULL: no name given
  description TEXT,
  amount INTEGER NOT NULL,
  PRIMARY KEY (hcai_id, period_end, line)
);
CREATE INDEX hcai_related_payments_year ON hcai_related_payments (year);

-- Assisted living homes in the Medi-Cal Assisted Living Waiver (DHCS). Holds only the latest list.
CREATE TABLE dhcs_alw_homes (
  id INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  provider_number TEXT NOT NULL, -- not the CDSS license number: match by address
  legal_name TEXT,
  business_name TEXT,
  capacity INTEGER,
  street TEXT NOT NULL,
  city TEXT NOT NULL,
  county TEXT,
  zip TEXT NOT NULL, -- 5 digits
  phone TEXT -- 10 digits
);
CREATE INDEX dhcs_alw_homes_zip ON dhcs_alw_homes (zip);
