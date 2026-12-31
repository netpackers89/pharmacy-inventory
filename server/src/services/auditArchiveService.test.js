const assert = require('node:assert/strict');
const test = require('node:test');
const { archiveWindow, TECHNICAL_MODULES } = require('./auditArchiveService');

test('audit retention cutoff is the start of the current UTC calendar month', () => {
  const { periodEnd, periodKey } = archiveWindow(new Date('2027-01-01T12:00:00.000Z'));
  assert.equal(periodEnd.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(periodKey, 'technical_before_2027-01');
});

test('automatic retention scope excludes operational and security audit modules', () => {
  assert.deepEqual(TECHNICAL_MODULES, ['AUTH', 'SYSTEM', 'TECHNICAL']);
  assert.equal(TECHNICAL_MODULES.includes('SALES'), false);
  assert.equal(TECHNICAL_MODULES.includes('FINANCE'), false);
  assert.equal(TECHNICAL_MODULES.includes('INVENTORY'), false);
  assert.equal(TECHNICAL_MODULES.includes('SECURITY'), false);
});