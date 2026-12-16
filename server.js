require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();

// ============================================================================
// Configuration & Startup Validation
// ============================================================================
const PORT = Number(process.env.PORT) || 3000;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const OPTIMA_BASE_URL = (process.env.OPTIMA_BASE_URL || 'https://optimapaybridge.co.ke/api/v1').replace(/\/+$/, '');
const OPTIMA_API_KEY = process.env.OPTIMA_API_KEY || '';
const DEFAULT_PAYMENT_ACCOUNT_ID = Number(process.env.OPTIMA_PAYMENT_ACCOUNT_ID);
const OPTIMA_TIMEOUT_MS = Number(process.env.OPTIMA_TIMEOUT_MS) || 45000;

if (!OPTIMA_API_KEY || OPTIMA_API_KEY === 'your_actual_api_key_here') {
  console.warn('[WARN] OPTIMA_API_KEY is missing or still set to placeholder.');
}

// ============================================================================
// Optional In-Memory Cache (Backup metadata; live truth comes from OptimaPayBridge)
// ============================================================================
const transactions = new Map();

// ============================================================================
// Middleware
// ============================================================================
app.use(
  cors({
    origin: CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN.split(',').map((o) => o.trim()),
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);
app.use(express.json({ limit: '100kb' }));

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Validates Kenyan phone numbers accepted by OptimaPayBridge:
 * e.g., 0718119601, 0110123456, 254718119601, or +254718119601 (max 20 chars)
 */
function validateAndNormalizePhone(rawPhone) {
  if (typeof rawPhone !== 'string' && typeof rawPhone !== 'number') {
    return { valid: false, error: 'Phone number is required and must be a string.' };
  }

  const cleaned = String(rawPhone).trim().replace(/[\s-]/g, '');

  if (!cleaned || cleaned.length > 20) {
    return { valid: false, error: 'Phone number must be between 1 and 20 characters.' };
  }

  const kenyanPhoneRegex = /^(?:\+?254|0)(?:7|1)\d{8}$/;
  if (!kenyanPhoneRegex.test(cleaned)) {
    return {
      valid: false,
      error: 'Invalid Kenyan mobile number. Use format 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.'
    };
  }

  const normalized = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  return { valid: true, phone: normalized };
}

/**
 * Validates whole KES amount between 1 and 1,000,000
 */
function validateAmount(rawAmount) {
  const num = Number(rawAmount);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { valid: false, error: 'Amount must be a whole integer value in KES.' };
  }
  if (num < 1 || num > 1000000) {
    return { valid: false, error: 'Amount must be between KES 1 and KES 1,000,000.' };
  }
  return { valid: true, amount: num };
}

/**
 * Calls OptimaPayBridge API with timeout and JSON error protection
 */
async function callOptimaApi(path, options = {}) {
  if (!OPTIMA_API_KEY || OPTIMA_API_KEY === 'your_actual_api_key_here') {
    const err = new Error('Server payment configuration is incomplete (missing API key).');
    err.statusCode = 500;
    err.code = 'SERVER_MISCONFIGURED';
    throw err;
  }

  const url = `${OPTIMA_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;

  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${OPTIMA_API_KEY}`,
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {})
      },
      signal: AbortSignal.timeout(OPTIMA_TIMEOUT_MS)
    });
  } catch (networkErr) {
    const isTimeout = networkErr.name === 'TimeoutError' || networkErr.name === 'AbortError';
    const err = new Error(
      isTimeout
        ? 'Payment gateway timed out while processing the request.'
        : 'Unable to reach OptimaPayBridge payment gateway.'
    );
    err.statusCode = isTimeout ? 504 : 502;
    err.code = isTimeout ? 'GATEWAY_TIMEOUT' : 'GATEWAY_UNREACHABLE';
    throw err;
  }

  const rawText = await response.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    const err = new Error('Received an invalid non-JSON response from payment gateway.');
    err.statusCode = 502;
    err.code = 'INVALID_GATEWAY_RESPONSE';
    throw err;
  }

  return { httpStatus: response.status, data };
}

// ============================================================================
// Routes
// ============================================================================

/**
 * Health check endpoint
 */
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    service: 'OptimaPayBridge Backend',
    endpoints: {
      initiatePayment: 'POST /pay',
      checkStatus: 'GET /status/:reference'
    }
  });
});

/**
 * 1. Initiate M-PESA STK Push
 * Body: { "phone": "0718119601", "amount": 100, "order_id": "ORD-101" }
 */
app.post('/pay', async (req, res, next) => {
  try {
    const { phone, amount, payment_account_id, order_id } = req.body || {};

    const phoneCheck = validateAndNormalizePhone(phone);
    if (!phoneCheck.valid) {
      return res.status(422).json({
        success: false,
        error: 'VALIDATION_ERROR',
        message: phoneCheck.error
      });
    }

    const amountCheck = validateAmount(amount);
    if (!amountCheck.valid) {
      return res.status(422).json({
        success: false,
        error: 'VALIDATION_ERROR',
        message: amountCheck.error
      });
    }

    const accountId = payment_account_id !== undefined
      ? Number(payment_account_id)
      : DEFAULT_PAYMENT_ACCOUNT_ID;

    if (!Number.isInteger(accountId) || accountId <= 0) {
      return res.status(422).json({
        success: false,
        error: 'VALIDATION_ERROR',
        message: 'A valid integer payment_account_id is required (in request body or .env).'
      });
    }

    const { httpStatus, data } = await callOptimaApi('/payments', {
      method: 'POST',
      body: JSON.stringify({
        payment_account_id: accountId,
        phone: phoneCheck.phone,
        amount: amountCheck.amount
      })
    });

    if (httpStatus !== 202 || !data.success) {
      if (data.reference) {
        transactions.set(data.reference, {
          reference: data.reference,
          order_id: order_id || null,
          status: 'failed',
          amount: amountCheck.amount,
          currency: 'KES',
          phone: phoneCheck.phone,
          payment_account_id: accountId,
          failure_reason: data.error || data.message || 'STK initiation failed',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });
      }

      const clientStatus = httpStatus === 401 ? 502 : (httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502);

      return res.status(clientStatus).json({
        success: false,
        error: httpStatus === 401 ? 'GATEWAY_AUTH_ERROR' : (data.error || 'PAYMENT_INITIATION_FAILED'),
        message: httpStatus === 401
          ? 'Payment gateway authentication failed. Please contact support.'
          : (data.message || 'Unable to initiate M-PESA payment.'),
        ...(data.reference ? { reference: data.reference } : {})
      });
    }

    // HTTP 202 Accepted: STK Push sent, status is "pending" (do NOT mark paid yet)
    const txData = data.data || {};
    const record = {
      reference: txData.reference,
      order_id: order_id || null,
      status: txData.status || 'pending',
      amount: txData.amount ?? amountCheck.amount,
      currency: txData.currency || 'KES',
      phone: txData.phone || phoneCheck.phone,
      payment_account_id: txData.payment_account_id ?? accountId,
      mpesa_receipt: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    if (record.reference) {
      transactions.set(record.reference, record);
    }

    return res.status(202).json({
      success: true,
      message: data.message || 'Payment request sent. Await the M-PESA prompt.',
      data: record
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 2. Check Live Payment Status on OptimaPayBridge
 * Uses GET /api/v1/payments/{reference} (works with API-... reference OR ws_CO_... checkout_request_id)
 * Supports GET /status/:reference and GET /status?reference=API-...
 */
async function handleStatusCheck(req, res, next) {
  try {
    const reference = (req.params.reference || req.query.reference || '').trim();

    if (!reference) {
      return res.status(400).json({
        success: false,
        error: 'MISSING_REFERENCE',
        message: 'Transaction reference is required (e.g., GET /status/API-CE2R1ZQOTCYOFPA7).'
      });
    }

    if (reference.length > 100 || !/^[A-Za-z0-9_-]+$/.test(reference)) {
      return res.status(422).json({
        success: false,
        error: 'INVALID_REFERENCE',
        message: 'Invalid transaction reference format.'
      });
    }

    const cached = transactions.get(reference) || {};

    // Query OptimaPayBridge live status endpoint: GET /api/v1/payments/{reference}
    const { httpStatus, data } = await callOptimaApi(
      `/payments/${encodeURIComponent(reference)}`,
      { method: 'GET' }
    );

    if (httpStatus === 200 && data && data.success && data.data) {
      const remote = data.data;
      const status = String(remote.status || 'pending').toLowerCase();

      const record = {
        ...cached,
        id: remote.id ?? cached.id ?? null,
        reference: remote.reference || reference,
        order_id: cached.order_id || null,
        status,
        amount: remote.amount ?? cached.amount ?? null,
        fee: remote.fee ?? null,
        currency: remote.currency || cached.currency || 'KES',
        phone: remote.phone || cached.phone || null,
        payment_account_id: remote.payment_account_id ?? cached.payment_account_id ?? null,
        checkout_request_id: remote.checkout_request_id || null,
        merchant_request_id: remote.merchant_request_id || null,
        mpesa_receipt: remote.mpesa_receipt || null,
        result_code: remote.result_code ?? null,
        result_desc: remote.result_desc || null,
        failure_reason: status === 'failed' ? (remote.result_desc || 'Payment failed or was cancelled.') : null,
        completed_at: remote.completed_at || null,
        created_at: remote.created_at || cached.created_at || null,
        updated_at: remote.updated_at || new Date().toISOString()
      };

      transactions.set(record.reference, record);

      return res.status(200).json({
        success: true,
        paid: status === 'completed',
        message:
          status === 'completed'
            ? 'Payment completed.'
            : status === 'failed'
              ? (remote.result_desc || 'Payment failed or was cancelled.')
              : 'Payment is still pending confirmation.',
        data: record
      });
    }

    if (httpStatus === 404) {
      return res.status(404).json({
        success: false,
        error: 'TRANSACTION_NOT_FOUND',
        message: data.message || `No transaction found for reference ${reference}.`
      });
    }

    const clientStatus = httpStatus === 401 ? 502 : (httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502);
    return res.status(clientStatus).json({
      success: false,
      error: httpStatus === 401 ? 'GATEWAY_AUTH_ERROR' : (data.error || 'STATUS_CHECK_FAILED'),
      message: httpStatus === 401
        ? 'Payment gateway authentication failed.'
        : (data.message || 'Unable to retrieve transaction status from payment gateway.')
    });
  } catch (err) {
    next(err);
  }
}

app.get('/status', handleStatusCheck);
app.get('/status/:reference', handleStatusCheck);

// ============================================================================
// 404 & Global Error Handlers
// ============================================================================
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'NOT_FOUND',
    message: `Route ${req.method} ${req.originalUrl} does not exist.`
  });
});

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      error: 'INVALID_JSON',
      message: 'Malformed JSON in request body.'
    });
  }

  console.error('[SERVER ERROR]', err);

  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    success: false,
    error: err.code || 'INTERNAL_SERVER_ERROR',
    message: statusCode === 500
      ? 'An unexpected internal server error occurred.'
      : err.message
  });
});

// ============================================================================
// Start Server
// ============================================================================
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
