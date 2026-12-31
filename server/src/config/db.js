const { Pool } = require('pg');
// Loads server/.env AND the repo-root .env, whatever the working directory is,
// and normalizes quoted/space-padded values. Must run before DATABASE_URL is read.
require('./env');

const connectionString = process.env.DATABASE_URL;
const localConfig = {
  host: process.env.PG_HOST || process.env.DB_HOST || 'localhost',
  user: process.env.PG_USER || process.env.DB_USER || 'postgres',
  password: process.env.PG_PASSWORD || process.env.DB_PASSWORD || 'postgres',
  database: process.env.PG_DATABASE || process.env.DB_NAME || 'pharmacy_db',
  port: Number(process.env.PG_PORT || 5432),
};

const pgPool = new Pool({
  ...(connectionString ? { connectionString } : localConfig),
  ...(connectionString && process.env.PGSSLMODE !== 'disable'
    ? { ssl: { rejectUnauthorized: false } }
    : {}),
  max: 10,
});

const initializeDB = async () => {
  let client;
  try {
    client = await pgPool.connect();

    /*
     * Additive migrations for existing databases.
     * Packaging unit system: batches record WHICH packaging unit was
     * received (SINGLE_DOSE / STRIP / INNER_BOX / OUTER_BOX), how many
     * single doses one of those units contains, and the prices PER THAT UNIT.
     * stock_quantity continues to be tracked in SINGLE DOSES so all existing
     * FEFO sale/deduction logic remains correct.
     */
    const safeColumns = [
      `ALTER TABLE batches ADD COLUMN IF NOT EXISTS packaging_unit VARCHAR(20) NOT NULL DEFAULT 'SINGLE_DOSE'`,
      `ALTER TABLE batches ADD COLUMN IF NOT EXISTS units_per_package INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE batches ADD COLUMN IF NOT EXISTS single_doses_received INTEGER`,
      // Sale metadata used by POS dispensing records
      `ALTER TABLE sales ADD COLUMN IF NOT EXISTS override_reason VARCHAR(255)`,
      `ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_received NUMERIC(14, 2)`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS dose_per_admin INTEGER`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS frequency_code VARCHAR(10)`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS duration_days INTEGER`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS route_of_admin VARCHAR(20)`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS prescription_date DATE`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS required_qty INTEGER`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS dispensing_unit VARCHAR(50)`,
      `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS counseling_note TEXT`,
      // Users may authenticate with an email-style username; keep a dedicated column optional
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(150)`,
    // Idempotent POS checkout: the same operation_id can never create a
    // second sale (network retries are safe).
    `ALTER TABLE sales ADD COLUMN IF NOT EXISTS operation_id VARCHAR(100)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS sales_operation_id_unique ON sales (operation_id) WHERE operation_id IS NOT NULL`,
    // Master-data management: audit-friendly timestamps + optional descriptions
    `ALTER TABLE categories ADD COLUMN IF NOT EXISTS description TEXT`,
    `ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE sub_categories ADD COLUMN IF NOT EXISTS description TEXT`,
    `ALTER TABLE sub_categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
        `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS image_url TEXT`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS bottle_size_ml NUMERIC(10, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS tube_capacity_g NUMERIC(10, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS packaging_verified BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS bottle_size_ml NUMERIC(10, 2)`,
    `ALTER TABLE batches ADD COLUMN IF NOT EXISTS packaging_verified BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS mass NUMERIC(12, 3)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS mass_unit VARCHAR(10)`,
    // Optional pronunciation guides for the browser Text-to-Speech feature.
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS pronunciation_english TEXT`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS pronunciation_amharic TEXT`,
    /*
     * PACKAGING HIERARCHY (medicine master data).
     * Stock is ALWAYS counted in one BASE UNIT (single dose). A medicine may
     * define an exact, configurable conversion chain:
     *   1 base unit → 1 strip (units_per_strip)
     *   1 strip → 1 inner box (strips_per_inner_box)
     *   1 inner box → 1 outer box (inner_boxes_per_outer_box)
     * Levels that are not configured for a medicine stay NULL and are simply
     * not offered as a selling/dispensing unit. Factors are exact integers —
     * ranges such as "500~1000" are never valid input.
     */
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS base_unit VARCHAR(20) NOT NULL DEFAULT 'UNIT'`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS units_per_strip INTEGER`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS strips_per_inner_box INTEGER`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS inner_boxes_per_outer_box INTEGER`,
    // May the pharmacy open a strip/box and sell individual single doses?
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS allow_open_package BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE medicines ALTER COLUMN allow_open_package SET DEFAULT FALSE`,
    // Commercial price per dispensing unit (NULL = derive from the batch price).
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sell_price_unit NUMERIC(12, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sell_price_strip NUMERIC(12, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sell_price_inner_box NUMERIC(12, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sell_price_outer_box NUMERIC(12, 2)`,
    /*
     * DISPENSING TEMPLATE (medicine-specific defaults — SUGGESTIONS ONLY).
     * Pre-fills the POS regimen panel; the pharmacist can always override
     * dose, frequency, duration, route and the final quantity. Prescription
     * type never implies a dose.
     */
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dispense_dose NUMERIC(6, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dispense_frequency VARCHAR(10)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dispense_frequency_interval NUMERIC(6, 2)`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dispense_duration_days INTEGER`,
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dispense_route VARCHAR(20)`,
    // Auditable dispensing on each sold line: WHICH unit and HOW MANY of it.
    `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS package_qty INTEGER`,
    `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS frequency_interval NUMERIC(6, 2)`,
    `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS is_manual_override BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS bottle_size_ml NUMERIC(10, 2)`,
    // Inhaler/device capacity for device-based dispensing calculations
    `ALTER TABLE medicines ADD COLUMN IF NOT EXISTS puff_capacity INTEGER`,
  ];
  // System-level security events (failed logins of unknown accounts,
  // lockouts) have NO user row — audit columns must be nullable.
  for (const ddl of [
    `ALTER TABLE audit_logs ALTER COLUMN user_id DROP NOT NULL`,
    `ALTER TABLE audit_logs ALTER COLUMN table_name DROP NOT NULL`,
    `ALTER TABLE audit_logs ALTER COLUMN record_id DROP NOT NULL`,
  ]) {
    try { await client.query(ddl); } catch (_) { /* already nullable */ }
  }
    for (const ddl of safeColumns) {
      try { await client.query(ddl); }
      catch (e) { console.warn('Migration skipped:', e.message); }
    }

    // Create Tables with strict schema
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
          user_id bigserial PRIMARY KEY,
          role VARCHAR(255) CHECK (role IN('ADMIN', 'PHARMACY')) NOT NULL,
          full_name VARCHAR(150) NOT NULL,
          username VARCHAR(100) UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS categories (
          category_id bigserial PRIMARY KEY,
          name VARCHAR(100) UNIQUE NOT NULL,
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sub_categories (
          sub_category_id bigserial PRIMARY KEY,
          category_id BIGINT NOT NULL REFERENCES categories(category_id),
          name VARCHAR(100) NOT NULL,
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(category_id, name)
      );

      CREATE TABLE IF NOT EXISTS manufacturers (
          manufacturer_id bigserial PRIMARY KEY,
          name VARCHAR(200) NOT NULL,
          country_code CHAR(2),
          contact_info VARCHAR(250),
          website VARCHAR(250),
          notes TEXT,
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS medicines (
          medicine_id bigserial PRIMARY KEY,
          category_id BIGINT REFERENCES categories(category_id),
          sub_category_id BIGINT REFERENCES sub_categories(sub_category_id),
          manufacturer_id BIGINT REFERENCES manufacturers(manufacturer_id) ON DELETE SET NULL,
          generic_name VARCHAR(150) NOT NULL,
          brand_name VARCHAR(150),
          strength VARCHAR(100) NOT NULL,
          dosage_form VARCHAR(100) NOT NULL,
          drug_class VARCHAR(150),
          mass NUMERIC(12, 3),
          mass_unit VARCHAR(10),
          manufacturer VARCHAR(150),
          country VARCHAR(100),
          country_code CHAR(2),
          route VARCHAR(100),
          prescription_type VARCHAR(255) CHECK (prescription_type IN('OTC', 'PRESCRIPTION', 'CONTROLLED')),
          description TEXT,
          indications TEXT,
          contraindications TEXT,
          side_effects TEXT,
          warnings TEXT,
          storage_conditions TEXT,
          reorder_level INTEGER DEFAULT 50,
          max_level INTEGER DEFAULT 500,
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          image_url TEXT,
          bottle_size_ml NUMERIC(10, 2),
          tube_capacity_g NUMERIC(10, 2),
          packaging_verified BOOLEAN NOT NULL DEFAULT FALSE,
          pronunciation_english TEXT,
          pronunciation_amharic TEXT,
          -- Packaging hierarchy + dispensing template (see safeColumns above)
          base_unit VARCHAR(20) NOT NULL DEFAULT 'UNIT',
          units_per_strip INTEGER,
          strips_per_inner_box INTEGER,
          inner_boxes_per_outer_box INTEGER,
          allow_open_package BOOLEAN NOT NULL DEFAULT FALSE,
          sell_price_unit NUMERIC(12, 2),
          sell_price_strip NUMERIC(12, 2),
          sell_price_inner_box NUMERIC(12, 2),
          sell_price_outer_box NUMERIC(12, 2),
          dispense_dose NUMERIC(6, 2),
          dispense_frequency VARCHAR(10),
          dispense_frequency_interval NUMERIC(6, 2),
          dispense_duration_days INTEGER,
          dispense_route VARCHAR(20),
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS suppliers (
          supplier_id bigserial PRIMARY KEY,
          name VARCHAR(150) UNIQUE NOT NULL,
          contact_person VARCHAR(150),
          phone VARCHAR(50),
          email VARCHAR(150),
          address TEXT,
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS batches (
          batch_id bigserial PRIMARY KEY,
          medicine_id BIGINT NOT NULL REFERENCES medicines(medicine_id),
          supplier_id BIGINT NOT NULL REFERENCES suppliers(supplier_id),
          batch_number VARCHAR(100) NOT NULL,
          manufacture_date DATE,
          expiry_date DATE NOT NULL,
          buy_price DECIMAL(12, 2) NOT NULL,
          sell_price DECIMAL(12, 2) NOT NULL,
          stock_quantity INTEGER NOT NULL,
          minimum_stock INTEGER DEFAULT 0,
          maximum_stock INTEGER,
          barcode VARCHAR(100),
          qr_code TEXT,
          bottle_size_ml NUMERIC(10, 2),
          packaging_verified BOOLEAN NOT NULL DEFAULT FALSE,
          abc_category VARCHAR(10) CHECK (abc_category IN('A', 'B', 'C')),
          ven_category VARCHAR(10) CHECK (ven_category IN('V', 'E', 'N')),
          status VARCHAR(255) CHECK (status IN('ACTIVE', 'EXPIRED', 'DEPLETED', 'INACTIVE')) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(medicine_id, batch_number)
      );

      CREATE TABLE IF NOT EXISTS resupplies (
          resupply_id bigserial PRIMARY KEY,
          supplier_id BIGINT NOT NULL REFERENCES suppliers(supplier_id),
          user_id BIGINT NOT NULL REFERENCES users(user_id),
          invoice_number VARCHAR(100),
          resupply_date DATE NOT NULL DEFAULT CURRENT_DATE,
          total_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
          discount DECIMAL(14, 2) NOT NULL DEFAULT 0,
          tax DECIMAL(14, 2) NOT NULL DEFAULT 0,
          status VARCHAR(255) CHECK (status IN('DRAFT', 'COMPLETED', 'CANCELLED')) NOT NULL DEFAULT 'COMPLETED',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS resupply_items (
          resupply_item_id bigserial PRIMARY KEY,
          resupply_id BIGINT NOT NULL REFERENCES resupplies(resupply_id),
          batch_id BIGINT NOT NULL REFERENCES batches(batch_id),
          quantity INTEGER NOT NULL,
          free_quantity INTEGER NOT NULL DEFAULT 0,
          buy_price DECIMAL(12, 2) NOT NULL,
          total_price DECIMAL(14, 2) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sales (
          sale_id bigserial PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(user_id),
          invoice_number VARCHAR(100),
          sale_date TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          subtotal DECIMAL(14, 2) NOT NULL DEFAULT 0,
          discount DECIMAL(14, 2) NOT NULL DEFAULT 0,
          tax DECIMAL(14, 2) NOT NULL DEFAULT 0,
          cash_received NUMERIC(14, 2),
          total_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
          paid_amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
          payment_method VARCHAR(255) CHECK (payment_method IN('CASH', 'CARD', 'TRANSFER', 'OTHER')),
          status VARCHAR(255) CHECK (status IN('DRAFT', 'COMPLETED', 'CANCELLED', 'REFUNDED')) NOT NULL DEFAULT 'COMPLETED',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sale_items (
          sale_item_id bigserial PRIMARY KEY,
          sale_id BIGINT NOT NULL REFERENCES sales(sale_id),
          batch_id BIGINT NOT NULL REFERENCES batches(batch_id),
          quantity INTEGER NOT NULL,
          sell_price DECIMAL(12, 2) NOT NULL,
          discount DECIMAL(12, 2) NOT NULL DEFAULT 0,
          total_price DECIMAL(14, 2) NOT NULL,
          -- Auditable dispensing: which unit was sold and how many of it
          package_qty INTEGER,
          dose_per_admin NUMERIC(6, 2),
          frequency_code VARCHAR(10),
          frequency_interval NUMERIC(6, 2),
          duration_days INTEGER,
          route_of_admin VARCHAR(20),
          prescription_date DATE,
          required_qty INTEGER,
          dispensing_unit VARCHAR(50),
          counseling_note TEXT,
          is_manual_override BOOLEAN NOT NULL DEFAULT FALSE,
          bottle_size_ml NUMERIC(10, 2)
      );

      CREATE TABLE IF NOT EXISTS stock_movements (
          movement_id bigserial PRIMARY KEY,
          medicine_id BIGINT REFERENCES medicines(medicine_id),
          batch_id BIGINT NOT NULL REFERENCES batches(batch_id),
          user_id BIGINT NOT NULL REFERENCES users(user_id),
          movement_type VARCHAR(50) CHECK (movement_type IN(
            'RESUPPLY','SALE','RETURN','DAMAGE','EXPIRY','ADJUSTMENT',
            'TRANSFER_IN','TRANSFER_OUT','OPENING_BALANCE'
          )) NOT NULL,
          quantity INTEGER NOT NULL,
          previous_stock INTEGER NOT NULL,
          new_stock INTEGER NOT NULL,
          reference_type VARCHAR(50),
          reference_id BIGINT,
          reason VARCHAR(100),
          notes TEXT,
          movement_date TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
          audit_id bigserial PRIMARY KEY,
          user_id BIGINT REFERENCES users(user_id),
          action VARCHAR(50) NOT NULL,
          module VARCHAR(50),
          table_name VARCHAR(100),
          record_id BIGINT,
          entity_type VARCHAR(50),
          entity_id BIGINT,
          description TEXT,
          old_values jsonb,
          new_values jsonb,
          metadata jsonb,
          ip_address VARCHAR(50),
          user_agent TEXT,
          session_id BIGINT,
          status VARCHAR(10) DEFAULT 'SUCCESS',
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      -- Metadata only: archive files are deliberately kept outside PostgreSQL.
      CREATE TABLE IF NOT EXISTS audit_archive_jobs (
          archive_job_id bigserial PRIMARY KEY,
          period_key VARCHAR(32) NOT NULL UNIQUE,
          period_start TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL,
          period_end TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL,
          record_count INTEGER NOT NULL DEFAULT 0,
          file_name VARCHAR(255),
          file_hash VARCHAR(128),
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          verified_at TIMESTAMP(0) WITHOUT TIME ZONE,
          deleted_at TIMESTAMP(0) WITHOUT TIME ZONE,
          status VARCHAR(16) NOT NULL DEFAULT 'GENERATING'
            CHECK (status IN ('GENERATING', 'GENERATED', 'VERIFIED', 'DELETED', 'FAILED')),
          created_by VARCHAR(50) NOT NULL DEFAULT 'SYSTEM',
          notification_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
          failure_reason TEXT
      );

      -- A historical-data cleanup is never automatic.  The archive remains
      -- outside the database and two distinct active administrators must
      -- acknowledge it before an explicit cleanup request can delete logs.
      CREATE TABLE IF NOT EXISTS audit_archive_approvals (
          archive_job_id BIGINT NOT NULL REFERENCES audit_archive_jobs(archive_job_id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES users(user_id),
          acknowledged_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (archive_job_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS user_sessions (
          session_id bigserial PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(user_id),
          login_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          logout_at TIMESTAMP(0) WITHOUT TIME ZONE,
          last_activity_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          ip_address VARCHAR(50),
          user_agent TEXT,
          logout_reason VARCHAR(50)
      );

      CREATE TABLE IF NOT EXISTS settings (
          setting_key VARCHAR(100) PRIMARY KEY,
          setting_value TEXT NOT NULL,
          description TEXT,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Add compatibility columns for older databases and new app fields
    await client.query(`
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS manufacturer VARCHAR(150);
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS country VARCHAR(100);
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS manufacturer_id BIGINT REFERENCES manufacturers(manufacturer_id) ON DELETE SET NULL;
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS country_code CHAR(2);
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS drug_class VARCHAR(150);
      CREATE UNIQUE INDEX IF NOT EXISTS manufacturers_normalized_name_uidx ON manufacturers (LOWER(TRIM(name)));
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS reorder_level INTEGER DEFAULT 50;
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS max_level INTEGER DEFAULT 500;
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS mass DECIMAL(12,4);
      ALTER TABLE medicines ADD COLUMN IF NOT EXISTS mass_unit VARCHAR(20) CHECK (mass_unit IN('mg','g','kg','mcg','μg','ug')) DEFAULT 'mg';

      ALTER TABLE batches ADD COLUMN IF NOT EXISTS minimum_stock INTEGER DEFAULT 0;
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS maximum_stock INTEGER;
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS shelf_location VARCHAR(100);
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS barcode VARCHAR(100);
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS qr_code TEXT;
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS abc_category CHAR(1);
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS ven_category CHAR(1);

      ALTER TABLE sales ADD COLUMN IF NOT EXISTS override_reason TEXT;

      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS dose_per_admin DECIMAL(6,2);
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS frequency_code VARCHAR(20);
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS duration_days INTEGER;
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS route_of_admin VARCHAR(20);
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS required_qty INTEGER;
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS dispensing_unit VARCHAR(50);
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS counseling_note TEXT;

      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS module VARCHAR(50);
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity_type VARCHAR(50);
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity_id BIGINT;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS description TEXT;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata jsonb;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip_address VARCHAR(50);
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS user_agent TEXT;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS session_id BIGINT;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS status VARCHAR(10) DEFAULT 'SUCCESS';
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS archive_job_id BIGINT REFERENCES audit_archive_jobs(archive_job_id);
      ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS medicine_id BIGINT REFERENCES medicines(medicine_id);
      ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50);
      ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS reason VARCHAR(100);
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS customer_name VARCHAR(150);
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50);
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS due_date DATE;
      ALTER TABLE resupplies ADD COLUMN IF NOT EXISTS due_date DATE;
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS packaging_unit VARCHAR(20) NOT NULL DEFAULT 'SINGLE_DOSE';
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS units_per_package INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS single_doses_received INTEGER;
      DO $batch_receipt_migration$
      DECLARE existing_constraint RECORD;
      BEGIN
        FOR existing_constraint IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'batches'::regclass
            AND contype = 'u'
            AND REPLACE(pg_get_constraintdef(oid), ' ', '') = 'UNIQUE(medicine_id,batch_number)'
        LOOP
          EXECUTE format('ALTER TABLE batches DROP CONSTRAINT %I', existing_constraint.conname);
        END LOOP;
      END;
      $batch_receipt_migration$;
      CREATE INDEX IF NOT EXISTS batches_medicine_batch_lookup_idx ON batches (medicine_id, batch_number);
      /* ── SUPPLIER INVOICES (FS Number based shared financial record) ── */
      CREATE TABLE IF NOT EXISTS supplier_invoices (
          invoice_id bigserial PRIMARY KEY,
          supplier_id BIGINT NOT NULL REFERENCES suppliers(supplier_id),
          fs_number VARCHAR(100) NOT NULL,
          total_amount DECIMAL(14, 2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
          paid_amount DECIMAL(14, 2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
          balance_due DECIMAL(14, 2) NOT NULL DEFAULT 0 CHECK (balance_due >= 0),
          payment_status VARCHAR(20) NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PARTIAL', 'PAID')),
          due_date DATE,
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(supplier_id, fs_number)
      );
      ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS due_date DATE;
      CREATE INDEX IF NOT EXISTS supplier_invoices_supplier_idx ON supplier_invoices(supplier_id);
      CREATE INDEX IF NOT EXISTS supplier_invoices_fs_idx ON supplier_invoices(fs_number);
      CREATE INDEX IF NOT EXISTS supplier_invoices_status_idx ON supplier_invoices(payment_status) WHERE balance_due > 0;

      /* Link stock batches to supplier invoices (one invoice = many stock receipts) */
      ALTER TABLE batches ADD COLUMN IF NOT EXISTS invoice_id BIGINT REFERENCES supplier_invoices(invoice_id);
      CREATE INDEX IF NOT EXISTS batches_invoice_id_idx ON batches(invoice_id);

      CREATE TABLE IF NOT EXISTS credit_accounts (
        credit_account_id BIGSERIAL PRIMARY KEY,
        transaction_type VARCHAR(20) NOT NULL CHECK (transaction_type IN ('SALE', 'PURCHASE')),
        sale_id BIGINT REFERENCES sales(sale_id),
        resupply_id BIGINT REFERENCES resupplies(resupply_id),
        total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
        paid_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
        balance_due NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (balance_due >= 0),
        payment_status VARCHAR(10) NOT NULL CHECK (payment_status IN ('UNPAID', 'PARTIAL', 'PAID')),
        payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('FULL_CASH', 'CREDIT')),
        party_name VARCHAR(150),
        phone_number VARCHAR(50),
        due_date DATE,
        created_by BIGINT REFERENCES users(user_id),
        created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK ((transaction_type = 'SALE' AND sale_id IS NOT NULL AND resupply_id IS NULL)
            OR (transaction_type = 'PURCHASE' AND resupply_id IS NOT NULL AND sale_id IS NULL)),
        CHECK (paid_amount + balance_due = total_amount)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS credit_accounts_sale_unique
        ON credit_accounts (sale_id) WHERE sale_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS credit_accounts_resupply_unique
        ON credit_accounts (resupply_id) WHERE resupply_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS credit_accounts_due_idx
        ON credit_accounts (due_date) WHERE balance_due > 0;
      CREATE TABLE IF NOT EXISTS credit_payments (
        credit_payment_id BIGSERIAL PRIMARY KEY,
        credit_account_id BIGINT NOT NULL REFERENCES credit_accounts(credit_account_id),
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        payment_date TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        payment_method VARCHAR(30) NOT NULL DEFAULT 'CASH',
        recorded_by BIGINT REFERENCES users(user_id),
        notes TEXT,
        created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS supplier_invoice_payments (
        payment_id BIGSERIAL PRIMARY KEY,
        invoice_id BIGINT NOT NULL REFERENCES supplier_invoices(invoice_id),
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
        payment_method VARCHAR(30) NOT NULL DEFAULT 'CASH',
        notes TEXT,
        recorded_by BIGINT REFERENCES users(user_id),
        receipt_batch_id BIGINT REFERENCES batches(batch_id),
        credit_payment_id BIGINT UNIQUE REFERENCES credit_payments(credit_payment_id),
        audit_log_id BIGINT UNIQUE REFERENCES audit_logs(audit_id),
        created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS supplier_invoice_payments_invoice_idx
        ON supplier_invoice_payments(invoice_id, payment_date DESC, payment_id DESC);
      ALTER TABLE credit_payments ADD COLUMN IF NOT EXISTS
        supplier_invoice_payment_id BIGINT REFERENCES supplier_invoice_payments(payment_id);
      INSERT INTO supplier_invoice_payments
        (invoice_id, amount, payment_date, payment_method, notes, recorded_by,
         receipt_batch_id, credit_payment_id)
      SELECT si.invoice_id, cp.amount, cp.payment_date::date, cp.payment_method,
             cp.notes, cp.recorded_by, receipt.batch_id, cp.credit_payment_id
      FROM credit_payments cp
      JOIN credit_accounts ca ON ca.credit_account_id = cp.credit_account_id
      JOIN resupplies r ON r.resupply_id = ca.resupply_id
      JOIN supplier_invoices si
        ON si.supplier_id = r.supplier_id AND si.fs_number = UPPER(TRIM(r.invoice_number))
      LEFT JOIN LATERAL (
        SELECT b.batch_id
        FROM resupply_items ri
        JOIN batches b ON b.batch_id = ri.batch_id
        WHERE ri.resupply_id = r.resupply_id AND b.invoice_id = si.invoice_id
        ORDER BY b.batch_id
        LIMIT 1
      ) receipt ON TRUE
      WHERE ca.transaction_type = 'PURCHASE'
        AND cp.supplier_invoice_payment_id IS NULL
      ON CONFLICT (credit_payment_id) DO NOTHING;
      INSERT INTO supplier_invoice_payments
        (invoice_id, amount, payment_date, payment_method, notes, recorded_by, audit_log_id)
      SELECT si.invoice_id,
             (al.new_values->>'amount')::numeric,
             COALESCE(NULLIF(al.new_values->>'payment_date', '')::date, al.created_at::date),
             COALESCE(NULLIF(al.new_values->>'payment_method', ''), 'CASH'),
             al.description, al.user_id, al.audit_id
      FROM audit_logs al
      JOIN supplier_invoices si ON si.invoice_id = al.record_id
      WHERE al.action = 'SUPPLIER_INVOICE_PAYMENT'
        AND al.new_values ? 'amount'
        AND (al.new_values->>'amount') ~ '^[0-9]+([.][0-9]+)?$'
      ON CONFLICT (audit_log_id) DO NOTHING;
      CREATE TABLE IF NOT EXISTS credit_reminder_log (
        credit_account_id BIGINT NOT NULL REFERENCES credit_accounts(credit_account_id) ON DELETE CASCADE,
        reminder_date DATE NOT NULL,
        sent_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (credit_account_id, reminder_date)
      );
      -- Categories / subcategories timestamp columns used by the controllers
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;
      ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;
      ALTER TABLE sub_categories ADD COLUMN IF NOT EXISTS created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;
      ALTER TABLE sub_categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;
    `);

    await client.query(`
      WITH legacy_manufacturers AS (
        SELECT DISTINCT ON (LOWER(TRIM(m.manufacturer))) TRIM(m.manufacturer) AS name
        FROM medicines m
        WHERE NULLIF(TRIM(m.manufacturer), '') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM manufacturers saved
            WHERE LOWER(TRIM(saved.name)) = LOWER(TRIM(m.manufacturer))
          )
        ORDER BY LOWER(TRIM(m.manufacturer)), TRIM(m.manufacturer)
      )
      INSERT INTO manufacturers (name)
      SELECT name FROM legacy_manufacturers
      ON CONFLICT DO NOTHING
    `);
    await client.query(`
      UPDATE medicines m
      SET manufacturer_id = saved.manufacturer_id
      FROM manufacturers saved
      WHERE m.manufacturer_id IS NULL
        AND NULLIF(TRIM(m.manufacturer), '') IS NOT NULL
        AND LOWER(TRIM(saved.name)) = LOWER(TRIM(m.manufacturer))
    `);

    const { normalizeMedicineStrength } = require('../utils/medicineStrength');
    const existingStrengths = await client.query(
      'SELECT medicine_id, strength FROM medicines WHERE strength IS NOT NULL AND BTRIM(strength) <> \'\''
    );
    for (const medicine of existingStrengths.rows) {
      try {
        const strength = normalizeMedicineStrength(medicine.strength);
        if (strength !== medicine.strength) {
          await client.query('UPDATE medicines SET strength = $1 WHERE medicine_id = $2', [strength, medicine.medicine_id]);
        }
      } catch (error) {
        console.warn(`Strength normalization skipped for medicine ${medicine.medicine_id}: ${error.message}`);
      }
    }
    await client.query(`
      WITH iso_countries AS (
        SELECT code, name
        FROM jsonb_to_recordset($1::jsonb) AS country(code text, name text)
      )
      UPDATE medicines medicine
      SET country_code = country.code
      FROM iso_countries country
      WHERE medicine.country_code IS NULL
        AND LOWER(TRIM(medicine.country)) = LOWER(country.name)
    `, [JSON.stringify(require('../data/countries.json'))]);

    /*
     * OUTBOUND NOTIFICATION LEDGER (Telegram / future channels).
     *
     * One row = "this alert was already sent in this state". The UNIQUE
     * fingerprint is what makes duplicate-alert prevention work: a low-stock
     * alert for the same medicine is stored once and only re-sent when the
     * alert state actually changes (or after the configured reminder window).
     * Rows are deleted when the situation clears, so the next occurrence
     * notifies again.
     *
     * The pharmacy database stays the source of truth — this table only
     * records delivery, never inventory.
     */
    await client.query(`
      CREATE TABLE IF NOT EXISTS notification_log (
          notification_id bigserial PRIMARY KEY,
          medicine_id BIGINT REFERENCES medicines(medicine_id) ON DELETE CASCADE,
          batch_id BIGINT REFERENCES batches(batch_id) ON DELETE CASCADE,
          alert_type VARCHAR(32) NOT NULL,
          state VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
          channel VARCHAR(16) NOT NULL DEFAULT 'TELEGRAM',
          fingerprint VARCHAR(120) NOT NULL,
          message TEXT,
          delivery_status VARCHAR(16) NOT NULL DEFAULT 'SENT',
          failure_reason TEXT,
          last_sent_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS notification_log_fingerprint_unique ON notification_log (fingerprint);
      CREATE INDEX IF NOT EXISTS notification_log_medicine_id_index ON notification_log (medicine_id);
    `);

    /*
     * SCHEDULED REPORT DELIVERY LEDGER (weekly / monthly Excel reports).
     *
     * One row = one report for one period and one scope. The UNIQUE period_key
     * is what makes scheduled reporting idempotent: a server restart, a second
     * Render instance or an overlapping cron tick can never send the same week
     * or month twice. Failed deliveries are kept (delivery_status='FAILED') so
     * they can be retried without generating a duplicate report.
     *
     * This is delivery metadata only — inventory data always lives in
     * stock_movements / batches / audit_logs.
     */
    await client.query(`
      CREATE TABLE IF NOT EXISTS report_deliveries (
          report_id bigserial PRIMARY KEY,
          report_type VARCHAR(16) NOT NULL CHECK (report_type IN ('WEEKLY', 'MONTHLY', 'INTERVAL')),
          scope VARCHAR(16) NOT NULL DEFAULT 'INVENTORY' CHECK (scope IN ('INVENTORY', 'AUDIT')),
          period_start DATE NOT NULL,
          period_end DATE NOT NULL,
          period_key VARCHAR(80) NOT NULL UNIQUE,
          file_name VARCHAR(255),
          row_count INTEGER NOT NULL DEFAULT 0,
          byte_size INTEGER NOT NULL DEFAULT 0,
          generated_by BIGINT REFERENCES users(user_id) ON DELETE SET NULL,
          trigger_source VARCHAR(16) NOT NULL DEFAULT 'SCHEDULED' CHECK (trigger_source IN ('SCHEDULED', 'MANUAL', 'RETRY', 'PREVIEW')),
          delivery_status VARCHAR(16) NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
          delivery_attempts INTEGER NOT NULL DEFAULT 0,
          last_attempt_at TIMESTAMP(0) WITHOUT TIME ZONE,
          telegram_message_id BIGINT,
          failure_reason TEXT,
          created_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP(0) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE report_deliveries ADD COLUMN IF NOT EXISTS report_format VARCHAR(10) NOT NULL DEFAULT 'EXCEL';
      ALTER TABLE report_deliveries DROP CONSTRAINT IF EXISTS report_deliveries_report_type_check;
      ALTER TABLE report_deliveries ADD CONSTRAINT report_deliveries_report_type_check
        CHECK (report_type IN ('WEEKLY', 'MONTHLY', 'INTERVAL'));
      CREATE INDEX IF NOT EXISTS report_deliveries_type_period_index ON report_deliveries (report_type, period_start DESC);
      CREATE INDEX IF NOT EXISTS report_deliveries_status_index ON report_deliveries (delivery_status);
    `);

    // Add indexes for performance
    await client.query(`
      CREATE INDEX IF NOT EXISTS medicines_generic_name_index ON medicines(generic_name);
      CREATE INDEX IF NOT EXISTS medicines_brand_name_index ON medicines(brand_name);
      CREATE INDEX IF NOT EXISTS batches_medicine_id_index ON batches(medicine_id);
      CREATE INDEX IF NOT EXISTS batches_supplier_id_index ON batches(supplier_id);
      CREATE INDEX IF NOT EXISTS batches_expiry_date_index ON batches(expiry_date);
      CREATE INDEX IF NOT EXISTS resupplies_supplier_id_index ON resupplies(supplier_id);
      CREATE INDEX IF NOT EXISTS resupply_items_resupply_id_index ON resupply_items(resupply_id);
      CREATE INDEX IF NOT EXISTS resupply_items_batch_id_index ON resupply_items(batch_id);
      CREATE INDEX IF NOT EXISTS sales_sale_date_index ON sales(sale_date);
      CREATE INDEX IF NOT EXISTS sale_items_sale_id_index ON sale_items(sale_id);
      CREATE INDEX IF NOT EXISTS sale_items_batch_id_index ON sale_items(batch_id);
      CREATE INDEX IF NOT EXISTS stock_movements_batch_id_index ON stock_movements(batch_id);
      CREATE INDEX IF NOT EXISTS stock_movements_medicine_id_index ON stock_movements(medicine_id);
      CREATE INDEX IF NOT EXISTS stock_movements_movement_date_index ON stock_movements(movement_date);
      CREATE INDEX IF NOT EXISTS audit_logs_user_id_index ON audit_logs(user_id);
      CREATE INDEX IF NOT EXISTS audit_logs_module_index ON audit_logs(module);
      CREATE INDEX IF NOT EXISTS audit_logs_created_at_index ON audit_logs(created_at);
      CREATE INDEX IF NOT EXISTS audit_logs_technical_retention_index ON audit_logs(created_at, module)
        WHERE module IN ('AUTH', 'SYSTEM', 'TECHNICAL');
      CREATE INDEX IF NOT EXISTS audit_logs_archive_job_id_index ON audit_logs(archive_job_id) WHERE archive_job_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS audit_archive_approvals_job_id_index ON audit_archive_approvals(archive_job_id);
      CREATE INDEX IF NOT EXISTS user_sessions_user_id_index ON user_sessions(user_id);
    `);

    // Alter tables for any schema additions
    try {
        await client.query(`
            ALTER TABLE batches 
            ADD COLUMN IF NOT EXISTS barcode VARCHAR(100),
            ADD COLUMN IF NOT EXISTS qr_code TEXT,
            ADD COLUMN IF NOT EXISTS abc_category VARCHAR(10) CHECK (abc_category IN('A', 'B', 'C')),
            ADD COLUMN IF NOT EXISTS ven_category VARCHAR(10) CHECK (ven_category IN('V', 'E', 'N'));
        `);
    } catch (alterErr) {
        console.warn('Alter table skipped or failed:', alterErr.message);
    }

    /*
     * MEDICINE → BATCH → INVENTORY cascading.
     *
     * A genuinely deleted medicine must remove its batches and the stock
     * derived from those batches together (no orphan inventory). Historical
     * business records — completed sales, sale_items, resupply history,
     * stock movements and audit logs — are DELIBERATELY left
     * WITHOUT a cascade: any reference to a batch of this medicine blocks the
     * DELETE at the database level, so the application-layer dependency check
     * in medicineController.hardDeleteMedicine can detect it and refuse
     * destruction of a medicine with pharmacy history.
     */
    try {
        const cascadeSql = `
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'batches_medicine_id_fkey'
                      AND conrelid = 'batches'::regclass
                ) THEN
                    ALTER TABLE batches DROP CONSTRAINT batches_medicine_id_fkey;
                END IF;
                IF EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'batches_medicine_id_fkey1'
                      AND conrelid = 'batches'::regclass
                ) THEN
                    ALTER TABLE batches DROP CONSTRAINT batches_medicine_id_fkey1;
                END IF;
                ALTER TABLE batches
                    ADD CONSTRAINT batches_medicine_id_fkey
                    FOREIGN KEY (medicine_id) REFERENCES medicines(medicine_id) ON DELETE CASCADE;
            END $$;
        `;
        await client.query(cascadeSql);
    } catch (fkErr) {
        // Best-effort migration: drops/recreates can fail if the constraint was
        // already replaced, on read-only replicas, or is in use. The application
        // layer performs the same safe cascade inside its own transaction.
        console.warn('FK cascade migration skipped:', fkErr.message);
    }

    // Existing imports or restored databases can leave serial sequences
    // behind the highest stored ID, causing otherwise valid inserts to fail.
    // Keep all generated primary keys aligned, especially batches during resupply.
    for (const [table, column] of [
      ['medicines', 'medicine_id'],
      ['batches', 'batch_id'],
      ['stock_movements', 'movement_id'],
      ['suppliers', 'supplier_id'],
      ['categories', 'category_id'],
      ['sub_categories', 'sub_category_id'],
      ['audit_logs', 'audit_id'],
    ]) {
      await client.query(`
        SELECT setval(
          pg_get_serial_sequence('${table}', '${column}'),
          COALESCE((SELECT MAX(${column}) FROM ${table}), 0) + 1,
          false
        )
      `);
    }

    // Seed Defaults
    await client.query(`
      INSERT INTO settings (setting_key, setting_value, description)
      VALUES 
        ('default_profit_margin', '25', 'Default profit margin % applied to buy price'),
        ('currency', 'ETB', 'Default currency used in the system')
      ON CONFLICT (setting_key) DO NOTHING;
    `);

    // NOTE: the initial ADMIN account is seeded by src/seed.js with a REAL
    // bcrypt hash. Never insert a placeholder hash here — it would block
    // the seeder and create an account nobody can sign into.

    const catCheck = await client.query(`SELECT category_id FROM categories LIMIT 1`);
    if (catCheck.rows.length === 0) {
        const catRes = await client.query(`INSERT INTO categories (name) VALUES ('General') RETURNING category_id`);
        await client.query(`INSERT INTO sub_categories (category_id, name) VALUES ($1, 'Uncategorized')`, [catRes.rows[0].category_id]);
    }

    console.log('PostgreSQL database initialized successfully with strictly normalized schema.');
  } catch (err) {
    console.error('Error initializing PostgreSQL database:', err.message);
    throw err;
  } finally {
    client?.release();
  }
};

const query = async (text, params = []) => {
  return new Promise((resolve, reject) => {
    pgPool.query(text, params, (err, res) => {
      if (err) return reject(err);
      resolve(res);
    });
  });
};

const getClient = async () => {
    return await pgPool.connect();
};

module.exports = {
  query,
  initializeDB,
  getClient,
  getPgPool: () => pgPool
};
