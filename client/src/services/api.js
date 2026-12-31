import axios from 'axios';

let configuredApiUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000';
configuredApiUrl = configuredApiUrl.trim().replace(/^\[+|\]+$/g, '');
if (!/^https?:\/\//i.test(configuredApiUrl)) configuredApiUrl = `https://${configuredApiUrl}`;
const API_BASE = `${configuredApiUrl.replace(/\/$/, '')}/api`;

const api = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' }
});

/* Attach the current session token to EVERY request at send-time. */
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('pharm_token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

/*
 * Global 401 handling (root-cause fix for repeated "GET /api/medicines 401"):
 * an expired/invalidated session must end immediately — clear stale storage
 * and return the user to the login screen instead of letting every page fire
 * doomed requests. The auth pages never fetch protected data, so redirecting
 * is safe and prevents the blank-list-instead-of-login state.
 */
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    if (status === 401) {
      localStorage.removeItem('pharm_token');
      localStorage.removeItem('pharm_user');
      // Avoid reload loops while already on the login view.
      if (!window.location.pathname.endsWith('/')) window.location.href = '/';
      else window.location.reload();
    }
    return Promise.reject(error);
  }
);

export const authAPI = {
  login: (data) => api.post('/auth/login', data),
  guest: (name) => api.post('/auth/guest', { name }),
  logout: () => api.post('/auth/logout', {}),
  mySessions: () => api.get('/auth/sessions/mine')
};

export const medicinesAPI = {
  getAll: (params) => api.get('/medicines', { params }),
  getById: (id) => api.get(`/medicines/${id}`),
  create: (data) => api.post('/medicines', data),
  update: (id, data) => api.put(`/medicines/${id}`, data),
  // Activate / deactivate (keeps the record; never deletes it). ADMIN-only server-side.
  changeStatus: (id, status) => api.patch(`/medicines/${id}/status`, { status }),
  // PERMANENT delete — admin only. Backend runs a safe SQL transaction and
  // blocks medicines that carry historical pharmacy records.
  delete: (id) => api.delete(`/medicines/${id}`),
  import: (medicines) => api.post('/medicines/import', { medicines }),
  previewImport: (rows, mode = 'batch') => api.post('/medicines/import/preview', { rows, mode }),
  confirmImport: (rows, mode = 'batch') => api.post('/medicines/import/confirm', { rows, mode }),
  importTemplate: (params) => api.get('/medicines/import/template', { params }),
  setupTemplate: () => api.get('/medicines/setup-template', { responseType: 'blob' }),
  previewSetupImport: (file) => api.post('/medicines/setup-import/preview', file, {
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  }),
  confirmSetupImport: (file) => api.post('/medicines/setup-import/confirm', file, {
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  })
};

export const inventoryAPI = {
  getStock: (params) => api.get('/inventory/stock', { params }),
  addStock: (data) => api.post('/inventory/stock', data),
  getBinCard: () => api.get('/inventory/bincard'),
  getBinCardIndex: (params) => api.get('/inventory/bincard-index', { params }),
  getBinCardDetail: (medicine_id, params) => api.get(`/inventory/bincard/${medicine_id}`, { params }),
  getWhatToBuy: (params) => api.get('/inventory/what-to-buy', { params }),
  getDataQuality: () => api.get('/inventory/data-quality'),
  updateBatchMetadata: (batchId, data) => api.patch(`/inventory/batches/${batchId}`, data),
  updateBatch: (batchId, data) => api.patch(`/inventory/batches/${batchId}`, data),
  updateResupply: (batchId, data) => api.patch(`/inventory/batches/${batchId}/resupply`, data),
  adjustSingleBatch: (data) => api.post(`/inventory/batches/${data.batch_id}/adjust`, data),
  getMovements: (params) => api.get('/inventory/movements', { params }),
  getAlerts: () => api.get('/inventory/alerts')
};

export const salesAPI = {
  getAll: () => api.get('/sales'),
  getById: (id) => api.get(`/sales/${id}`),
  create: (data) => api.post('/sales', data),
  getDashboardStats: () => api.get('/sales/stats/dashboard')
};

export const creditsAPI = {
  getAll: () => api.get('/credits'),
  getPayments: (id) => api.get(`/credits/${id}/payments`),
  addPayment: (id, data) => api.post(`/credits/${id}/payments`, data)
};

export const suppliersAPI = {
  getAll: (params) => api.get('/suppliers', { params }),
  getById: (id) => api.get(`/suppliers/${id}`),
  create: (data) => api.post('/suppliers', data),
  update: (id, data) => api.put(`/suppliers/${id}`, data),
  changeStatus: (id, status) => api.put(`/suppliers/${id}/status`, { status })
};

export const supplierInvoicesAPI = {
  list: (params) => api.get('/suppliers/invoices', { params }),
  getById: (id) => api.get(`/suppliers/invoices/${id}`),
  createOrLink: (data) => api.post('/suppliers/invoices', data),
  addPayment: (id, data) => api.post(`/suppliers/invoices/${id}/payments`, data),
  getSupplierAccount: (supplierId) => api.get(`/suppliers/invoices/supplier/${supplierId}/account`),
};

export const manufacturersAPI = {
  getAll: (params) => api.get('/manufacturers', { params }),
  create: (data) => api.post('/manufacturers', data),
  update: (id, data) => api.put(`/manufacturers/${id}`, data)
};

export const usersAPI = {
  getAll: () => api.get('/users'),
  getCount: () => api.get('/users/count'),
  create: (data) => api.post('/users', data),
  update: (id, data) => api.put(`/users/${id}`, data),
  changeStatus: (id, status) => api.put(`/users/${id}/status`, { status }),
  resetPassword: (id, new_password) => api.put(`/users/${id}/reset-password`, { new_password })
};

export const categoriesAPI = {
  // Operational dropdown payload: ACTIVE categories with ACTIVE subcategories only.
  getActive: () => api.get('/categories/active'),
  // Management listing: supports { status: 'ACTIVE' | 'INACTIVE' } or all records.
  getAll: (params) => api.get('/categories', { params }),
  create: (data) => api.post('/categories', data),
  update: (id, data) => api.put(`/categories/${id}`, data),
  changeStatus: (id, status) => api.put(`/categories/${id}/status`, { status }),
  remove: (id) => api.delete(`/categories/${id}`),
  addSubcategory: (category_id, data) => api.post(`/categories/${category_id}/subcategories`, data),
  updateSubcategory: (id, data) => api.put(`/categories/subcategories/${id}`, data),
  changeSubcategoryStatus: (id, status) => api.put(`/categories/subcategories/${id}/status`, { status })
};

export const settingsAPI = {
  getAll: () => api.get('/settings'),
  update: (key, value) => api.put(`/settings/${key}`, { value }),
  updateBatch: (settings) => api.post('/settings/batch', { settings })
};

export const reportsAPI = {
  getOverview: () => api.get('/reports/overview'),
  getSales: (params) => api.get('/reports/sales', { params }),
  getSalesSeries: (range) => api.get('/reports/sales-series', { params: { range } }),
  getInventory: () => api.get('/reports/inventory'),
  getProfit: (params) => api.get('/reports/profit', { params }),
  getExpiry: (window) => api.get('/reports/expiry', { params: { window } }),
  getMovements: (params) => api.get('/reports/movements', { params }),
  getMoving: () => api.get('/reports/moving'),
  getUsers: () => api.get('/reports/users'),
  getAuditLogs: (params) => api.get('/audit-logs', { params }),
  // ADMIN-only CSV export — the backend applies the SAME filters as the table.
  exportAuditLogsUrl: (params) => {
    const qs = new URLSearchParams(
      Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')
    ).toString();
    return `${API_BASE}/audit-logs/export${qs ? `?${qs}` : ''}`;
  }
};

export const aiAPI = {
  autofill: (name, dosage_form) => api.post('/ai/autofill', { name, dosage_form })
};

export const ddiAPI = {
  check: (medicines) => api.post('/ddi/check', {
    medicines: medicines.map((m) =>
      typeof m === 'string' ? m : (m.generic_name || m.brand_name || '')
    ).filter(Boolean)
  })
};

export const dataAPI = {
  seed: () => api.post('/data/seed'),
  clear: () => api.post('/data/clear')
};

/*
 * SCHEDULED REPORTS & TELEGRAM DELIVERY (ADMIN-only server-side).
 * The .xlsx downloads are fetched as Blobs because the API is JWT-protected.
 */
export const reportDeliveryAPI = {
  weeklyExport: (params) => api.get('/reports/weekly/export', { params, responseType: 'blob' }),
  monthlyExport: (params) => api.get('/reports/monthly/export', { params, responseType: 'blob' }),
  auditExport: (type, params) => api.get('/reports/audit/export', { params: { ...params, type }, responseType: 'blob' }),
  binCardExport: (params) => api.get('/reports/bincard/export', { params, responseType: 'blob' }),
  schedule: () => api.get('/reports/schedule'),
  deliveries: (params) => api.get('/reports/deliveries', { params }),
  send: (payload) => api.post('/reports/send', payload),
  retry: (id) => api.post(`/reports/deliveries/${id}/retry`, {}),
  // Telegram configuration status + a safe connection test.
  telegramStatus: () => api.get('/notifications/status'),
  telegramTest: () => api.post('/notifications/telegram/test', {})
};

export default api;
