const db = require('../config/db');
const { emitDataUpdated } = require('../socket');
const COUNTRIES = require('../data/countries.json');
const COUNTRY_CODES = new Set(COUNTRIES.map(({ code }) => code));
const validateOptionalField = (value, label, maxLength) => {
  if (value !== null && value !== undefined && String(value).length > maxLength) {
    throw Object.assign(new Error(`${label} must be ${maxLength} characters or fewer.`), { status: 400 });
  }
};

const cleanOptional = (value) => {
  if (value === undefined) return undefined;
  return String(value || '').trim() || null;
};

const normalizeCountryCode = (value) => {
  const code = String(value || '').trim().toUpperCase();
  if (!code) return null;
  if (!COUNTRY_CODES.has(code)) {
    throw Object.assign(new Error('Country must use a valid two-letter ISO code.'), { status: 400 });
  }
  return code;
};

async function audit(req, action, recordId, oldValues, newValues) {
  if (typeof req.auditLog !== 'function') return;
  try {
    await req.auditLog(null, action, 'MANUFACTURERS', {
      recordId,
      tableName: 'manufacturers',
      entityType: 'manufacturer',
      entityId: recordId,
      description: action === 'CREATE_MANUFACTURER' ? 'Manufacturer record created' : 'Manufacturer record updated',
      oldValues,
      newValues,
    });
  } catch (error) {
    console.error('[MANUFACTURERS] Audit record failed:', error.message);
  }
}

exports.getAllManufacturers = async (req, res) => {
  try {
    const search = String(req.query.search || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const result = await db.query(`
      WITH manufacturer_source AS (
        SELECT name, country_code, NULL::text AS country
        FROM manufacturers
        UNION ALL
        SELECT manufacturer AS name, country_code, country
        FROM medicines
        WHERE NULLIF(TRIM(manufacturer), '') IS NOT NULL
      ),
      normalized AS (
        SELECT
          TRIM(name) AS name,
          country_code,
          country,
          LOWER(REGEXP_REPLACE(TRIM(name), '\\s+', ' ', 'g')) AS normalized_name,
          LOWER(REGEXP_REPLACE(TRIM(COALESCE(country_code, country, '')), '\\s+', ' ', 'g')) AS normalized_country
        FROM manufacturer_source
        WHERE NULLIF(TRIM(name), '') IS NOT NULL
      )
      SELECT MIN(name) AS name, MAX(country_code) AS country_code, MAX(country) AS country
      FROM normalized
      WHERE $1 = '' OR normalized_name LIKE '%' || $1 || '%'
      GROUP BY normalized_name, COALESCE(country_code, ''), normalized_country
      ORDER BY MIN(name) ASC
      ${search ? 'LIMIT 100' : ''}
    `, [search]);
    res.json(result.rows);
  } catch (error) {
    console.error('[MANUFACTURERS] Could not load manufacturers:', error.message);
    res.status(500).json({ error: 'Could not load manufacturers.' });
  }
};

exports.createManufacturer = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 150) {
      return res.status(400).json({ error: 'Manufacturer name must be 2–150 characters.' });
    }
    const countryCode = normalizeCountryCode(req.body?.country_code);
    const contactInfo = cleanOptional(req.body?.contact_info);
    const website = cleanOptional(req.body?.website);
    const notes = cleanOptional(req.body?.notes);
    validateOptionalField(contactInfo, 'Contact information', 250);
    validateOptionalField(website, 'Website', 250);
    const result = await db.query(`
      INSERT INTO manufacturers (name, country_code, contact_info, website, notes)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING manufacturer_id, name, country_code, contact_info, website, notes, created_at, updated_at
    `, [name, countryCode, contactInfo, website, notes]);
    const manufacturer = result.rows[0];
    await audit(req, 'CREATE_MANUFACTURER', manufacturer.manufacturer_id, null, manufacturer);
    emitDataUpdated('manufacturers');
    res.status(201).json(manufacturer);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A manufacturer with this name is already saved.' });
    }
    if (error.status === 400) return res.status(400).json({ error: error.message });
    console.error('[MANUFACTURERS] Could not create manufacturer:', error.message);
    res.status(500).json({ error: 'Could not save manufacturer.' });
  }
};

exports.updateManufacturer = async (req, res) => {
  const client = await db.getClient();
  let transactionOpen = false;
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid manufacturer ID.' });
    }
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 150) {
      return res.status(400).json({ error: 'Manufacturer name must be 2–150 characters.' });
    }
    const countryCode = normalizeCountryCode(req.body?.country_code);
    const contactInfo = cleanOptional(req.body?.contact_info);
    const website = cleanOptional(req.body?.website);
    const notes = cleanOptional(req.body?.notes);
    validateOptionalField(contactInfo, 'Contact information', 250);
    validateOptionalField(website, 'Website', 250);
    await client.query('BEGIN');
    transactionOpen = true;
    const oldResult = await client.query('SELECT * FROM manufacturers WHERE manufacturer_id = $1 FOR UPDATE', [id]);
    if (!oldResult.rows.length) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ error: 'Manufacturer not found.' });
    }

    const result = await client.query(`
      UPDATE manufacturers
      SET name = $1, country_code = $2, contact_info = $3, website = $4, notes = $5,
          updated_at = CURRENT_TIMESTAMP
      WHERE manufacturer_id = $6
      RETURNING manufacturer_id, name, country_code, contact_info, website, notes, created_at, updated_at
    `, [name, countryCode, contactInfo, website, notes, id]);
    const manufacturer = result.rows[0];
    await client.query(
      `UPDATE medicines
       SET manufacturer = $1, updated_at = CURRENT_TIMESTAMP
       WHERE manufacturer_id = $2`,
      [manufacturer.name, id]
    );
    await client.query('COMMIT');
    transactionOpen = false;
    await audit(req, 'UPDATE_MANUFACTURER', id, oldResult.rows[0], manufacturer);
    emitDataUpdated('manufacturers');
    emitDataUpdated('medicines');
    res.json(manufacturer);
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Another manufacturer already uses this name.' });
    }
    if (error.status === 400) return res.status(400).json({ error: error.message });
    console.error('[MANUFACTURERS] Could not update manufacturer:', error.message);
    res.status(500).json({ error: 'Could not update manufacturer.' });
  } finally {
    client.release();
  }
};
