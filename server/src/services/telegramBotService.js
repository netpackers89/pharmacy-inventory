const zlib = require('zlib');
const db = require('../config/db');
const telegram = require('./telegramService');
const { readEnv, readRaw } = require('../config/env');
const { emitDataUpdated } = require('../socket');

const OWNER_ID = readEnv('TELEGRAM_OWNER_ID');
const SEARCH_WAITING = new Set();
const PAGE_SIZE = 8;
let started = false;
let updateOffset = 0;

const MAIN_MENU = {
  inline_keyboard: [
    [{ text: "Today's Summary", callback_data: 'menu:summary' }, { text: 'Cash vs Credit', callback_data: 'menu:cash' }],
    [{ text: 'Credit & Due Dates', callback_data: 'menu:due' }, { text: 'Low Stock & Expiry', callback_data: 'menu:low' }],
    [{ text: 'Medicines & Stock', callback_data: 'meds:0' }, { text: 'Search Medication', callback_data: 'menu:search' }],
    [{ text: 'Workers Performance', callback_data: 'menu:workers' }, { text: 'Growth Chart', callback_data: 'menu:chart' }],
  ],
};

const menuButton = { inline_keyboard: [[{ text: 'Main Menu', callback_data: 'menu:home' }]] };
const safe = (value) => telegram.escapeHtml(value || '—');
const money = (value) => `ETB ${Number(value || 0).toFixed(2)}`;

function ownerIsAuthorized(userId, chat) {
  return Boolean(OWNER_ID) &&
    String(userId || '') === OWNER_ID &&
    String(chat?.id || '') === OWNER_ID &&
    chat?.type === 'private';
}

async function sendOwnerMessage(text, extra = {}) {
  if (!OWNER_ID) return { ok: false, error: 'TELEGRAM_OWNER_ID is not configured.' };
  return telegram.callTelegram('sendMessage', {
    chat_id: OWNER_ID,
    text: String(text).slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra,
  });
}

async function answerCallback(callbackId, text = '') {
  return telegram.callTelegram('answerCallbackQuery', {
    callback_query_id: callbackId,
    ...(text ? { text: String(text).slice(0, 180) } : {}),
  });
}

async function sendMenu(chatId, text = 'NET-PHARMA Owner Menu') {
  return telegram.callTelegram('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: MAIN_MENU,
    disable_web_page_preview: true,
  });
}

async function todaySummary(chatId) {
  const [sales, collections, creditIssued, profit] = await Promise.all([
    db.query(`
      SELECT COALESCE(SUM(total_amount), 0)::numeric(14,2) AS total,
             COUNT(*)::int AS receipts,
             COALESCE(SUM(CASE WHEN payment_method = 'CASH' THEN total_amount ELSE 0 END), 0)::numeric(14,2) AS cash_sales
        FROM sales
       WHERE sale_date::date = CURRENT_DATE AND status = 'COMPLETED'
    `),
    db.query(`
      SELECT COALESCE(SUM(cp.amount), 0)::numeric(14,2) AS amount
        FROM credit_payments cp
        JOIN credit_accounts ca ON ca.credit_account_id = cp.credit_account_id
       WHERE cp.payment_date::date = CURRENT_DATE AND ca.transaction_type = 'SALE'
    `),
    db.query(`
      SELECT COALESCE(SUM(c.total_amount - COALESCE((
        SELECT SUM(cp.amount)
          FROM credit_payments cp
         WHERE cp.credit_account_id = c.credit_account_id
           AND cp.notes IN ('Payment at sale checkout', 'Initial payment at credit sale checkout')
      ), 0)), 0)::numeric(14,2) AS amount
        FROM credit_accounts c
        JOIN sales s ON s.sale_id = c.sale_id
       WHERE c.transaction_type = 'SALE' AND s.sale_date::date = CURRENT_DATE
    `),
    db.query(`
      SELECT COALESCE(SUM(si.quantity * (si.sell_price - b.buy_price)), 0)::numeric(14,2) AS profit
        FROM sale_items si
        JOIN sales s ON s.sale_id = si.sale_id
        JOIN batches b ON b.batch_id = si.batch_id
       WHERE s.sale_date::date = CURRENT_DATE AND s.status = 'COMPLETED'
    `),
  ]);
  const row = sales.rows[0];
  const msg = [
    "<b>Today's Summary</b>",
    `Sales: ${money(row.total)}`,
    `Profit: ${money(profit.rows[0].profit)}`,
    `Cash collected: ${money(collections.rows[0].amount)}`,
    `Credit issued: ${money(creditIssued.rows[0].amount)}`,
    `Receipts: ${row.receipts}`,
  ].join('\n');
  return sendOwnerMessage(msg, { reply_markup: menuButton });
}

async function cashVsCredit(chatId) {
  const result = await db.query(`
    SELECT
      COALESCE(SUM(c.total_amount) FILTER (WHERE c.payment_type = 'FULL_CASH'), 0)::numeric(14,2) AS cash_total,
      COALESCE(SUM(c.balance_due) FILTER (WHERE c.transaction_type = 'SALE' AND c.balance_due > 0), 0)::numeric(14,2) AS credit_due,
      COUNT(*) FILTER (WHERE c.transaction_type = 'SALE' AND c.balance_due > 0)::int AS open_accounts
    FROM credit_accounts c
    WHERE c.transaction_type = 'SALE'
  `);
  const row = result.rows[0];
  return sendOwnerMessage(
    `<b>Cash vs Credit</b>\nCash sales: ${money(row.cash_total)}\nUnpaid/partial credit: ${money(row.credit_due)}\nOpen customer accounts: ${row.open_accounts}`,
    { reply_markup: menuButton }
  );
}

async function dueCredits(chatId) {
  const result = await db.query(`
    SELECT credit_account_id, transaction_type, party_name, phone_number, total_amount,
           paid_amount, balance_due, due_date, (due_date - CURRENT_DATE)::int AS days_left
      FROM credit_accounts
     WHERE balance_due > 0
     ORDER BY due_date ASC NULLS LAST, credit_account_id ASC
     LIMIT 20
  `);
  if (!result.rows.length) {
    return sendOwnerMessage('<b>Credit &amp; Due Dates</b>\nNo outstanding balances.', { reply_markup: menuButton });
  }
  for (const account of result.rows) {
    const days = account.days_left === null ? 'No due date' :
      account.days_left < 0 ? `${Math.abs(account.days_left)} days overdue` :
        account.days_left === 0 ? 'Due today' : `${account.days_left} days left`;
    const due = account.due_date ? String(account.due_date).slice(0, 10) : 'not set';
    await sendOwnerMessage([
      `<b>${account.transaction_type === 'SALE' ? 'Customer credit' : 'Supplier credit'} #${account.credit_account_id}</b>`,
      `Party: ${safe(account.party_name)}`,
      `Phone: ${safe(account.phone_number)}`,
      `Total: ${money(account.total_amount)} · Paid: ${money(account.paid_amount)}`,
      `Left to pay: <b>${money(account.balance_due)}</b>`,
      `Due: ${due} · ${days}`,
    ].join('\n'), {
      reply_markup: { inline_keyboard: [[{ text: 'Mark Paid', callback_data: `pay:${account.credit_account_id}` }]] },
    });
  }
  return { ok: true };
}

async function lowStockAndExpiry(chatId) {
  const [low, expiring] = await Promise.all([
    db.query(`
      SELECT m.generic_name, m.brand_name, m.strength, m.base_unit,
             COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS stock,
             COALESCE(m.reorder_level, 0)::int AS minimum_stock
        FROM medicines m
        LEFT JOIN batches b ON b.medicine_id = m.medicine_id
       WHERE m.status = 'ACTIVE'
       GROUP BY m.medicine_id
      HAVING COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE'), 0) <= COALESCE(m.reorder_level, 0)
       ORDER BY stock ASC
       LIMIT 20
    `),
    db.query(`
      SELECT m.generic_name, m.brand_name, b.batch_number, b.expiry_date,
             (b.expiry_date - CURRENT_DATE)::int AS days_left, b.stock_quantity
        FROM batches b
        JOIN medicines m ON m.medicine_id = b.medicine_id
       WHERE b.status = 'ACTIVE' AND b.stock_quantity > 0
         AND b.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '60 days'
       ORDER BY b.expiry_date ASC
       LIMIT 20
    `),
  ]);
  const lowText = low.rows.length ? low.rows.map((r) =>
    `• ${safe(r.generic_name)} ${safe(r.strength)} — ${r.stock}/${r.minimum_stock} ${safe(r.base_unit)}`
  ).join('\n') : 'None';
  const expiryText = expiring.rows.length ? expiring.rows.map((r) =>
    `• ${safe(r.generic_name)} · ${safe(r.batch_number)} · ${String(r.expiry_date).slice(0, 10)} (${r.days_left} days)`
  ).join('\n') : 'None';
  return sendOwnerMessage(
    `<b>Low Stock &amp; Expiry</b>\n\n<b>Below minimum stock</b>\n${lowText}\n\n<b>Expiring within 60 days</b>\n${expiryText}`,
    { reply_markup: menuButton }
  );
}

async function medicinesPage(chatId, page) {
  const safePage = Math.max(0, Math.floor(Number(page) || 0));
  const result = await db.query(`
    SELECT m.medicine_id, m.generic_name, m.brand_name, m.strength, m.base_unit,
           COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS stock
      FROM medicines m
      LEFT JOIN batches b ON b.medicine_id = m.medicine_id
     WHERE m.status = 'ACTIVE'
     GROUP BY m.medicine_id
     ORDER BY m.generic_name ASC, m.medicine_id ASC
     LIMIT $1 OFFSET $2
  `, [PAGE_SIZE, safePage * PAGE_SIZE]);
  const count = await db.query(`SELECT COUNT(*)::int AS total FROM medicines WHERE status = 'ACTIVE'`);
  const totalPages = Math.max(1, Math.ceil(count.rows[0].total / PAGE_SIZE));
  const text = result.rows.length
    ? result.rows.map((r) => `${safe(r.generic_name)} ${safe(r.brand_name)} ${safe(r.strength)} — <b>${r.stock}</b> ${safe(r.base_unit)}`).join('\n')
    : 'No medicines found.';
  const buttons = [];
  if (safePage > 0) buttons.push({ text: 'Previous', callback_data: `meds:${safePage - 1}` });
  if (safePage + 1 < totalPages) buttons.push({ text: 'Next', callback_data: `meds:${safePage + 1}` });
  buttons.push({ text: 'Main Menu', callback_data: 'menu:home' });
  return telegram.callTelegram('sendMessage', {
    chat_id: chatId,
    text: `<b>Medicines &amp; Stock</b> · Page ${safePage + 1}/${totalPages}\n\n${text}`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [buttons] },
  });
}

async function searchMedicines(chatId, term) {
  const query = `%${String(term || '').trim().slice(0, 100)}%`;
  const result = await db.query(`
    SELECT m.generic_name, m.brand_name, m.strength, m.description, m.indications, m.base_unit,
           COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS stock,
           (SELECT b2.sell_price * GREATEST(b2.units_per_package, 1)
              FROM batches b2 WHERE b2.medicine_id = m.medicine_id
                AND b2.stock_quantity > 0 AND b2.status = 'ACTIVE'
              ORDER BY b2.expiry_date ASC LIMIT 1) AS package_price,
           (SELECT GREATEST(b3.units_per_package, 1)
              FROM batches b3 WHERE b3.medicine_id = m.medicine_id
                AND b3.stock_quantity > 0 AND b3.status = 'ACTIVE'
              ORDER BY b3.expiry_date ASC LIMIT 1) AS package_size
      FROM medicines m
      LEFT JOIN batches b ON b.medicine_id = m.medicine_id
     WHERE m.status = 'ACTIVE'
       AND (m.generic_name ILIKE $1 OR m.brand_name ILIKE $1 OR m.description ILIKE $1 OR m.indications ILIKE $1)
     GROUP BY m.medicine_id
     ORDER BY m.generic_name ASC
     LIMIT 10
  `, [query]);
  if (!result.rows.length) {
    return sendOwnerMessage(`No medicines matched “${safe(term)}”.`, { reply_markup: menuButton });
  }
  for (const medicine of result.rows) {
    const price = Number(medicine.package_price || 0) /
      Math.max(1, Number(medicine.package_size || 1));
    await sendOwnerMessage([
      `<b>${safe(medicine.generic_name)} ${safe(medicine.brand_name)}</b> ${safe(medicine.strength)}`,
      `Stock: ${medicine.stock} ${safe(medicine.base_unit)}`,
      `Price: ${money(price)} / ${safe(medicine.base_unit)}`,
      `Description: ${safe(medicine.description)}`,
      `Indication: ${safe(medicine.indications)}`,
    ].join('\n'));
  }
  return sendOwnerMessage('Search complete.', { reply_markup: menuButton });
}

async function workersPerformance(chatId) {
  const result = await db.query(`
    SELECT u.full_name, u.username, COUNT(s.sale_id)::int AS sales_count,
           COALESCE(SUM(s.total_amount), 0)::numeric(14,2) AS revenue
      FROM users u
      LEFT JOIN sales s ON s.user_id = u.user_id AND s.status = 'COMPLETED'
     WHERE u.status = 'ACTIVE'
     GROUP BY u.user_id, u.full_name, u.username
     ORDER BY revenue DESC, u.full_name ASC
  `);
  const text = result.rows.length
    ? result.rows.map((r) => `${safe(r.full_name || r.username)} — ${r.sales_count} sales · ${money(r.revenue)}`).join('\n')
    : 'No worker sales found.';
  return sendOwnerMessage(`<b>Workers Performance</b>\n${text}`, { reply_markup: menuButton });
}

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function growthPng(rows) {
  const width = 900;
  const height = 420;
  const pixels = Buffer.alloc(width * height * 4, 255);
  const setPixel = (x, y, color) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 4;
    pixels[i] = color[0]; pixels[i + 1] = color[1]; pixels[i + 2] = color[2]; pixels[i + 3] = 255;
  };
  const line = (x1, y1, x2, y2, color) => {
    const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
    const dy = -Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
    let error = dx + dy;
    while (true) {
      setPixel(x1, y1, color);
      if (x1 === x2 && y1 === y2) break;
      const twice = 2 * error;
      if (twice >= dy) { error += dy; x1 += sx; }
      if (twice <= dx) { error += dx; y1 += sy; }
    }
  };
  const plot = { left: 55, right: 875, top: 28, bottom: 370 };
  const salesMax = Math.max(1, ...rows.map((r) => Number(r.sales) || 0));
  const profitMax = Math.max(1, ...rows.map((r) => Number(r.profit) || 0));
  for (let grid = 0; grid <= 4; grid++) {
    const y = plot.top + Math.floor((plot.bottom - plot.top) * grid / 4);
    line(plot.left, y, plot.right, y, [226, 232, 240]);
  }
  line(plot.left, plot.top, plot.left, plot.bottom, [100, 116, 139]);
  line(plot.left, plot.bottom, plot.right, plot.bottom, [100, 116, 139]);
  const barSpace = (plot.right - plot.left) / Math.max(1, rows.length);
  rows.forEach((row, i) => {
    const x = Math.floor(plot.left + i * barSpace + barSpace * 0.18);
    const barWidth = Math.max(3, Math.floor(barSpace * 0.3));
    const salesHeight = Math.round((Number(row.sales) || 0) / salesMax * (plot.bottom - plot.top));
    const profitHeight = Math.round((Number(row.profit) || 0) / profitMax * (plot.bottom - plot.top));
    for (let bx = x; bx < x + barWidth; bx++) {
      for (let y = plot.bottom - salesHeight; y < plot.bottom; y++) setPixel(bx, y, [37, 99, 235]);
      for (let y = plot.bottom - profitHeight; y < plot.bottom; y++) setPixel(bx + barWidth + 2, y, [16, 185, 129]);
    }
  });
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    pixels.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function sendGrowthChart(chatId, days) {
  const result = await db.query(`
    SELECT s.sale_date::date AS day,
           COALESCE(SUM(s.total_amount), 0)::numeric(14,2) AS sales,
           COALESCE(SUM(si.quantity * (si.sell_price - b.buy_price)), 0)::numeric(14,2) AS profit
      FROM sales s
      LEFT JOIN sale_items si ON si.sale_id = s.sale_id
      LEFT JOIN batches b ON b.batch_id = si.batch_id
     WHERE s.status = 'COMPLETED'
       AND s.sale_date >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day'
     GROUP BY s.sale_date::date
     ORDER BY day ASC
  `, [days]);
  const byDay = new Map(result.rows.map((r) => [String(r.day).slice(0, 10), r]));
  const rows = [];
  for (let index = days - 1; index >= 0; index--) {
    const date = new Date();
    date.setDate(date.getDate() - index);
    const key = date.toISOString().slice(0, 10);
    rows.push(byDay.get(key) || { day: key, sales: 0, profit: 0 });
  }
  const buffer = growthPng(rows);
  return telegram.sendTelegramPhoto(buffer, `growth-${days}-days.png`, {
    chatId,
    caption: `Sales and profit · last ${days} days · Blue = sales · Green = profit`,
  });
}

async function recordBotPayment(accountId) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM credit_accounts WHERE credit_account_id = $1 FOR UPDATE',
      [accountId]
    );
    if (!rows.length || Number(rows[0].balance_due) <= 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'No outstanding balance remains.' };
    }
    const account = rows[0];
    const remaining = Number(account.balance_due);
    const paid = Number((Number(account.paid_amount) + remaining).toFixed(2));
    await client.query(`
      INSERT INTO credit_payments (credit_account_id, amount, payment_method, notes)
      VALUES ($1, $2, 'CASH', 'Marked paid by the authorized Telegram owner')
    `, [accountId, remaining]);
    await client.query(`
      UPDATE credit_accounts
         SET paid_amount = $1, balance_due = 0, payment_status = 'PAID', updated_at = CURRENT_TIMESTAMP
       WHERE credit_account_id = $2
    `, [paid, accountId]);
    if (account.sale_id) await client.query('UPDATE sales SET paid_amount = $1 WHERE sale_id = $2', [paid, account.sale_id]);
    await client.query(`
      INSERT INTO audit_logs (action, module, table_name, record_id, entity_type, entity_id, description, new_values, status)
      VALUES ('CREDIT_MARKED_PAID', 'FINANCE', 'credit_accounts', $1, 'credit_account', $1, $2, $3::jsonb, 'SUCCESS')
    `, [accountId, `Telegram owner recorded final payment of ETB ${remaining.toFixed(2)}.`, JSON.stringify({ amount: remaining, payment_status: 'PAID' })]);
    await client.query('COMMIT');
    emitDataUpdated('credits');
    return { ok: true, party: account.party_name, paid: remaining };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

async function handleCallback(callback) {
  const chat = callback.message?.chat;
  if (!ownerIsAuthorized(callback.from?.id, chat)) {
    await answerCallback(callback.id, 'Not authorized.');
    return;
  }
  const data = String(callback.data || '');
  if (data === 'menu:home') {
    await answerCallback(callback.id);
    await sendMenu(chat.id);
  } else if (data === 'menu:summary') {
    await answerCallback(callback.id);
    await todaySummary(chat.id);
  } else if (data === 'menu:cash') {
    await answerCallback(callback.id);
    await cashVsCredit(chat.id);
  } else if (data === 'menu:due') {
    await answerCallback(callback.id);
    await dueCredits(chat.id);
  } else if (data === 'menu:low') {
    await answerCallback(callback.id);
    await lowStockAndExpiry(chat.id);
  } else if (data === 'menu:workers') {
    await answerCallback(callback.id);
    await workersPerformance(chat.id);
  } else if (data === 'menu:search') {
    SEARCH_WAITING.add(OWNER_ID);
    await answerCallback(callback.id);
    await sendOwnerMessage('Send a medicine name, description, or indication to search.', { reply_markup: menuButton });
  } else if (data === 'menu:chart') {
    await answerCallback(callback.id);
    await sendOwnerMessage('Choose the growth period.', {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '7 days', callback_data: 'chart:7' },
            { text: '30 days', callback_data: 'chart:30' },
          ],
          [{ text: 'Main Menu', callback_data: 'menu:home' }],
        ],
      },
    });
  } else if (data.startsWith('chart:')) {
    const days = Number(data.slice(6));
    if (![7, 30].includes(days)) return answerCallback(callback.id, 'Invalid chart period.');
    await answerCallback(callback.id, 'Generating chart…');
    const result = await sendGrowthChart(chat.id, days);
    if (!result.ok) await sendOwnerMessage(`Chart could not be sent: ${safe(result.error)}`, { reply_markup: menuButton });
  } else if (data.startsWith('meds:')) {
    await answerCallback(callback.id);
    await medicinesPage(chat.id, data.slice(5));
  } else if (data.startsWith('pay:')) {
    const id = Number(data.slice(4));
    if (!Number.isSafeInteger(id) || id <= 0) return answerCallback(callback.id, 'Invalid credit record.');
    await answerCallback(callback.id, 'Recording payment…');
    const result = await recordBotPayment(id);
    await sendOwnerMessage(result.ok
      ? `Payment recorded: ${money(result.paid)} received from ${safe(result.party)}.`
      : result.error, { reply_markup: menuButton });
  }
}

async function handleMessage(message) {
  if (!ownerIsAuthorized(message.from?.id, message.chat)) return;
  const text = String(message.text || '').trim();
  if (/^\/(start|menu)(@\w+)?(?:\s|$)/i.test(text)) {
    SEARCH_WAITING.delete(OWNER_ID);
    await sendMenu(message.chat.id);
    return;
  }
  if (SEARCH_WAITING.has(OWNER_ID) && text && !text.startsWith('/')) {
    SEARCH_WAITING.delete(OWNER_ID);
    await searchMedicines(message.chat.id, text);
  }
}

async function processUpdate(update) {
  if (update.callback_query) return handleCallback(update.callback_query);
  if (update.message) return handleMessage(update.message);
}

async function pollUpdates() {
  while (started) {
    const result = await telegram.callTelegram('getUpdates', {
      offset: updateOffset,
      timeout: 20,
      allowed_updates: ['message', 'callback_query'],
    }, { timeoutMs: 30000 });
    if (!result.ok) {
      console.error('[TELEGRAM BOT] Poll failed:', result.error);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      continue;
    }
    for (const update of result.result || []) {
      updateOffset = Math.max(updateOffset, Number(update.update_id) + 1);
      try {
        await processUpdate(update);
      } catch (error) {
        console.error('[TELEGRAM BOT] Update failed:', error.message);
      }
    }
  }
}

async function runCreditReminders() {
  if (!OWNER_ID || !telegram.hasToken()) return;
  const result = await db.query(`
    SELECT c.credit_account_id, c.transaction_type, c.party_name, c.phone_number,
           c.total_amount, c.paid_amount, c.balance_due, c.due_date,
           (c.due_date - CURRENT_DATE)::int AS days_left
      FROM credit_accounts c
     WHERE c.balance_due > 0 AND c.due_date IS NOT NULL
       AND c.due_date <= CURRENT_DATE + INTERVAL '7 days'
     ORDER BY c.due_date ASC
  `);
  for (const account of result.rows) {
    const reserved = await db.query(`
      INSERT INTO credit_reminder_log (credit_account_id, reminder_date)
      VALUES ($1, CURRENT_DATE)
      ON CONFLICT DO NOTHING
      RETURNING credit_account_id
    `, [account.credit_account_id]);
    if (!reserved.rows.length) continue;
    const days = account.days_left < 0 ? `${Math.abs(account.days_left)} day(s) overdue` :
      account.days_left === 0 ? 'due today' : `due in ${account.days_left} day(s)`;
    const response = await sendOwnerMessage([
      account.days_left < 0 ? '<b>OVERDUE CREDIT REMINDER</b>' : '<b>CREDIT DUE REMINDER</b>',
      `Party: ${safe(account.party_name)}`,
      `Phone: ${safe(account.phone_number)}`,
      `Total: ${money(account.total_amount)} · Paid: ${money(account.paid_amount)}`,
      `Amount left: <b>${money(account.balance_due)}</b>`,
      `Due date: ${String(account.due_date).slice(0, 10)} (${days})`,
    ].join('\n'), {
      reply_markup: { inline_keyboard: [[{ text: 'Mark Paid', callback_data: `pay:${account.credit_account_id}` }]] },
    });
    if (!response.ok) {
      await db.query(
        'DELETE FROM credit_reminder_log WHERE credit_account_id = $1 AND reminder_date = CURRENT_DATE',
        [account.credit_account_id]
      );
      console.error('[TELEGRAM BOT] Credit reminder delivery failed:', response.error);
    }
  }
}

function startOwnerBot() {
  if (started) return;
  if (!OWNER_ID || !/^-?\d+$/.test(OWNER_ID) || !telegram.hasToken()) {
    console.warn('[TELEGRAM BOT] Owner menu disabled: configure TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID.');
    return;
  }
  started = true;
  const cron = require('node-cron');
  const timezone = readRaw('TELEGRAM_TIMEZONE') || 'Africa/Addis_Ababa';
  cron.schedule('0 8 * * *', () => {
    runCreditReminders().catch((error) => console.error('[TELEGRAM BOT] Daily credit reminders failed:', error.message));
  }, { timezone });
  pollUpdates().catch((error) => console.error('[TELEGRAM BOT] Polling stopped unexpectedly:', error.message));
  runCreditReminders().catch((error) => console.error('[TELEGRAM BOT] Startup credit reminders failed:', error.message));
  console.log('[TELEGRAM BOT] Owner-only pharmacy menu started.');
}

module.exports = {
  startOwnerBot,
  runCreditReminders,
  growthPng,
};
