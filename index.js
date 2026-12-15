require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');
const express = require('express');
const helmet = require('helmet');
const { DatabaseSync } = require('node:sqlite');
const { rateLimit } = require('express-rate-limit');
const { initializeApp, cert, getAuth, getFirestore, FieldValue, Timestamp } = require('./firebaseAdmin');

const statsDbPath = process.env.STATS_DB_PATH || path.join(__dirname, 'data', 'stats.db');
fs.mkdirSync(path.dirname(statsDbPath), { recursive: true });
const statsDb = new DatabaseSync(statsDbPath);
statsDb.exec(`
  CREATE TABLE IF NOT EXISTS api_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    success INTEGER NOT NULL,
    status_code INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )
`);
const recordStat = statsDb.prepare(
  'INSERT INTO api_stats (path, success, status_code, created_at) VALUES (?, ?, ?, ?)',
);
const countStats = statsDb.prepare(`
  SELECT
    SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS created,
    SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed
  FROM api_stats
  WHERE path = ? AND created_at >= ?
`);

const serviceAccount = process.env.FIREBASE_CREDENTIALS
  ? JSON.parse(process.env.FIREBASE_CREDENTIALS)
  : require('./serviceAccount.json');

initializeApp({
  credential: cert(serviceAccount),
});
const db = getFirestore();
const auth = getAuth();

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({ limit: '32kb' }));
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

app.use((req, res, next) => {
  const start = Date.now();
  const timestamp = new Date().toISOString();

  res.on('finish', () => {
    const ms = Date.now() - start;
    const status = res.locals.actualStatusCode || res.statusCode;
    const color = status < 400 ? '\x1b[32m' : '\x1b[31m';
    const reset = '\x1b[0m';
    const label = status < 400 ? 'SUCCESS' : 'FAILED';
    console.log(`[${timestamp}] ${req.method} ${req.path} → ${color}${status} ${label}${reset} (${ms}ms)`);

    if (req.path === '/create-student') {
      try {
        recordStat.run(req.path, status < 400 ? 1 : 0, status, new Date().toISOString());
      } catch (err) {
        console.error('Failed to record stat:', err.message);
      }
    }
  });

  next();
});

// If client (such as n8n) sends "axios: true", suppress 4xx/5xx HTTP status codes
// and respond with HTTP 200 so n8n's Axios library does not throw an AxiosError string.
app.use((req, res, next) => {
  const wantsStatus200 =
    req.headers['axios'] === 'true' || req.headers['x-axios'] === 'true' || req.query.suppressStatus === 'true';

  if (wantsStatus200) {
    const origStatus = res.status.bind(res);
    res.status = (code) => {
      res.locals.actualStatusCode = code;
      return res;
    };

    const origJson = res.json.bind(res);
    res.json = (data) => {
      origStatus(200);
      return origJson(data);
    };

    const origSend = res.send.bind(res);
    res.send = (body) => {
      origStatus(200);
      return origSend(body);
    };
  }

  next();
});

// Removed: the public admin-token endpoint is intentionally no longer supported.
app.post('/api/getToken', (_req, res) =>
  res.status(410).json({
    success: false,
    code: 'ENDPOINT_REMOVED',
    error: 'This endpoint has been removed. Use the configured n8n service credential.',
  }),
);

// Linear-time email check (no backtracking-prone regex) — avoids ReDoS on attacker-controlled input.
function isValidEmail(email) {
  if (/\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const domain = email.slice(at + 1);
  const dot = domain.indexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

// GET /health
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// GET /stats — /create-student created vs. failed counts, today and last 7 days
app.get('/stats', (req, res) => {
  try {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(startOfDay);
    startOfWeek.setDate(startOfWeek.getDate() - 6);

    const zeroIfNull = (row) => ({ created: row.created || 0, failed: row.failed || 0 });

    res.json({
      success: true,
      today: zeroIfNull(countStats.get('/create-student', startOfDay.toISOString())),
      last7Days: zeroIfNull(countStats.get('/create-student', startOfWeek.toISOString())),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: `Failed to fetch stats: ${err.message}` });
  }
});

function getTomorrowDateStr(timeZone = 'Asia/Kolkata', now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const todayStr = formatter.format(now);
  const [y, m, d] = todayStr.split('-').map(Number);
  const dObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dObj.setUTCDate(dObj.getUTCDate() + 1);
  return formatter.format(dObj);
}

function getDayBoundsInTimezone(dateStr, timeZone = 'Asia/Kolkata') {
  const [year, month, day] = dateStr.split('-').map(Number);
  const guess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });

  const parts = dtf.formatToParts(guess);
  const p = {};
  for (const part of parts) {
    p[part.type] = part.value;
  }
  const asUTC = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    p.hour === '24' ? 0 : Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  const offset = asUTC - guess.getTime();
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - offset;
  const start = new Date(startMs);
  const end = new Date(startMs + 24 * 60 * 60 * 1000 - 1);
  return { start, end };
}

function safeTokenEquals(provided, expected) {
  if (!provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function requireServiceToken(req, res, next) {
  const expectedToken = process.env.API_SERVICE_TOKEN;
  if (!expectedToken) {
    return res.status(503).json({
      success: false,
      code: 'AUTH_NOT_CONFIGURED',
      error: 'API service authentication is not configured.',
    });
  }

  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'A valid Bearer service token is required.',
    });
  }

  if (!safeTokenEquals(authorization.slice(7), expectedToken)) {
    return res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Invalid service token.',
    });
  }

  return next();
}

// GET /expiring-students
app.get('/expiring-students', requireServiceToken, async (req, res) => {
  const timeZone = process.env.APP_TIMEZONE || process.env.TZ || 'Asia/Kolkata';

  let targetDate;
  if (req.query.date) {
    if (
      typeof req.query.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ||
      isNaN(Date.parse(req.query.date))
    ) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: 'Invalid date format. Expected YYYY-MM-DD.',
      });
    }
    targetDate = req.query.date;
  } else {
    targetDate = getTomorrowDateStr(timeZone, new Date());
  }

  try {
    const bounds = getDayBoundsInTimezone(targetDate, timeZone);
    const startTimestamp = Timestamp.fromDate(bounds.start);
    const endTimestamp = Timestamp.fromDate(bounds.end);

    const subsSnapshot = await db
      .collection('subscriptions')
      .where('status', '==', 'active')
      .where('endDate', '>=', startTimestamp)
      .where('endDate', '<=', endTimestamp)
      .get();

    if (subsSnapshot.empty) {
      return res.status(200).json({
        success: true,
        targetDate,
        count: 0,
        students: [],
      });
    }

    // Deduplicate by userId, keeping the most recently updated/created subscription doc
    const subsByUser = new Map();
    for (const doc of subsSnapshot.docs) {
      const data = doc.data();
      const userId = data.userId;
      if (!userId) continue;

      const existing = subsByUser.get(userId);
      if (!existing) {
        subsByUser.set(userId, { doc, data });
      } else {
        const toMillis = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : new Date(t || 0).getTime());
        const existingTime = toMillis(existing.data.updatedAt) || toMillis(existing.data.createdAt) || 0;
        const currentTime = toMillis(data.updatedAt) || toMillis(data.createdAt) || 0;
        if (currentTime > existingTime) {
          subsByUser.set(userId, { doc, data });
        }
      }
    }

    const studentPromises = Array.from(subsByUser.entries()).map(async ([userId, { doc, data }]) => {
      // Check if user has another active subscription ending AFTER the target date
      const userSubsSnap = await db.collection('subscriptions').where('userId', '==', userId).get();

      const hasFutureActiveSub = userSubsSnap.docs.some((sDoc) => {
        if (sDoc.id === doc.id) return false;
        const sData = sDoc.data();
        if (sData.status !== 'active' || !sData.endDate) return false;
        const subEndMs =
          typeof sData.endDate.toMillis === 'function' ? sData.endDate.toMillis() : new Date(sData.endDate).getTime();
        return subEndMs > bounds.end.getTime();
      });

      if (hasFutureActiveSub) {
        return null;
      }

      let email = '';
      let displayName = '';
      const userDoc = await db.collection('users').doc(userId).get();
      if (userDoc.exists) {
        const uData = userDoc.data();
        email = uData.email || '';
        displayName = uData.displayName || '';
      }

      // Fallback to Firebase Auth if email is not found in Firestore
      if (!email) {
        try {
          const authUser = await auth.getUser(userId);
          email = email || authUser.email || '';
          displayName = displayName || authUser.displayName || '';
        } catch {
          // Non-fatal if auth lookup fails
        }
      }

      return {
        userId,
        email,
        displayName,
        planId: data.planId || '',
        planName: data.planName || '',
        subscriptionId: doc.id,
        startDate: toIsoString(data.startDate),
        endDate: toIsoString(data.endDate),
        status: data.status,
      };
    });

    const students = (await Promise.all(studentPromises)).filter(Boolean);

    return res.status(200).json({
      success: true,
      targetDate,
      count: students.length,
      students,
    });
  } catch (error) {
    if (process.env.NODE_ENV !== 'test') {
      console.error('Failed to fetch expiring students:', error);
    }
    return res.status(500).json({
      success: false,
      code: error.code || 'FIRESTORE_FAILED',
      error: error.message || 'Failed to fetch expiring students.',
    });
  }
});

function toIsoString(val) {
  if (!val) return null;
  const date = typeof val.toDate === 'function' ? val.toDate() : new Date(val);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Extracts who initiated student creation from the request body or headers.
 */
function resolveCreatedBy(req) {
  const candidates = [req.body?.createdBy, req.headers?.['x-created-by']];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().slice(0, 200);
    }
  }
  return 'api';
}

/**
 * Looks up an existing user's creator and creation timestamp from Auth and Firestore.
 */
async function getExistingUserInfo(email) {
  try {
    const existingAuthUser = await auth.getUserByEmail(email);
    const userId = existingAuthUser?.uid || null;
    const authCreatedAt = toIsoString(existingAuthUser?.metadata?.creationTime);
    let createdBy = null;
    let firestoreCreatedAt = null;

    if (userId) {
      const userDoc = await db.collection('users').doc(userId).get();
      if (userDoc.exists) {
        const userData = userDoc.data() || {};
        createdBy = userData.createdBy ?? userData.createdByEmail ?? userData.createdByName ?? null;
        firestoreCreatedAt = toIsoString(userData.createdAt);
      }
    }

    return {
      userId,
      displayName: existingAuthUser?.displayName || null,
      createdBy,
      createdAt: firestoreCreatedAt || authCreatedAt || null,
    };
  } catch {
    return { userId: null, displayName: null, createdBy: null, createdAt: null };
  }
}

function makeStudentResponse(overrides = {}) {
  return {
    success: false,
    userId: null,
    email: null,
    displayName: null,
    password: null,
    role: null,
    planName: null,

    planId: null,
    subscriptionId: null,
    assignedCourses: 0,
    endDate: null,
    createdBy: null,
    createdAt: null,
    code: null,
    error: null,
    ...overrides,
  };
}

function computeSubscriptionEndDate(startDate, planData, planInput) {
  const endDate = new Date(startDate);
  const explicitDays = Number(planData?.durationInDays ?? planData?.durationDays ?? planData?.days);
  if (Number.isFinite(explicitDays) && explicitDays > 0) {
    endDate.setDate(endDate.getDate() + Math.trunc(explicitDays));
    return endDate;
  }

  const explicitMonths = Number(planData?.durationMonths ?? planData?.months);
  if (Number.isFinite(explicitMonths) && explicitMonths > 0) {
    endDate.setMonth(endDate.getMonth() + Math.trunc(explicitMonths));
    return endDate;
  }

  const label = String(planData?.name || planInput || '').trim();
  if (/^\d+$/.test(label)) {
    const months = parseInt(label, 10);
    endDate.setMonth(endDate.getMonth() + (months > 0 ? months : 1));
    return endDate;
  }

  const dayMatch = label.match(/(\d+)\s*day/i);
  if (dayMatch) {
    endDate.setDate(endDate.getDate() + parseInt(dayMatch[1], 10));
    return endDate;
  }

  const monthMatch = label.match(/(\d+)\s*month/i);
  if (monthMatch) {
    endDate.setMonth(endDate.getMonth() + parseInt(monthMatch[1], 10));
    return endDate;
  }

  const yearMatch = label.match(/(\d+)\s*year/i);
  if (yearMatch) {
    endDate.setFullYear(endDate.getFullYear() + parseInt(yearMatch[1], 10));
    return endDate;
  }

  endDate.setMonth(endDate.getMonth() + 1);
  return endDate;
}

function computeSubscriptionEndDate(startDate, planData, planInput) {
  const endDate = new Date(startDate);
  const explicitDays = Number(planData?.durationInDays ?? planData?.durationDays ?? planData?.days);
  if (Number.isFinite(explicitDays) && explicitDays > 0) {
    endDate.setDate(endDate.getDate() + Math.trunc(explicitDays));
    return endDate;
  }

  const explicitMonths = Number(planData?.durationMonths ?? planData?.months);
  if (Number.isFinite(explicitMonths) && explicitMonths > 0) {
    endDate.setMonth(endDate.getMonth() + Math.trunc(explicitMonths));
    return endDate;
  }

  const label = String(planData?.name || planInput || '').trim();
  if (/^\d+$/.test(label)) {
    const months = parseInt(label, 10);
    endDate.setMonth(endDate.getMonth() + (months > 0 ? months : 1));
    return endDate;
  }

  const dayMatch = label.match(/(\d+)\s*day/i);
  if (dayMatch) {
    endDate.setDate(endDate.getDate() + parseInt(dayMatch[1], 10));
    return endDate;
  }

  const monthMatch = label.match(/(\d+)\s*month/i);
  if (monthMatch) {
    endDate.setMonth(endDate.getMonth() + parseInt(monthMatch[1], 10));
    return endDate;
  }

  const yearMatch = label.match(/(\d+)\s*year/i);
  if (yearMatch) {
    endDate.setFullYear(endDate.getFullYear() + parseInt(yearMatch[1], 10));
    return endDate;
  }

  endDate.setMonth(endDate.getMonth() + 1);
  return endDate;
}

// POST /create-student
app.post('/create-student', requireServiceToken, async (req, res) => {
  const { firstName, lastName, planmonths } = req.body;
  const role = 'student';
  const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';

  const toProper = (str) =>
    typeof str === 'string'
      ? str
          .trim()
          .toLowerCase()
          .replace(/\b\w/g, (c) => c.toUpperCase())
      : '';

  const displayName = firstName && lastName ? `${toProper(firstName)} ${toProper(lastName)}` : null;
  const password = crypto.randomBytes(18).toString('base64url');
  const createdBy = resolveCreatedBy(req);

  // Step 1 — Validate input
  if (
    typeof firstName !== 'string' ||
    typeof lastName !== 'string' ||
    typeof email !== 'string' ||
    typeof planmonths !== 'string' ||
    firstName.trim().length === 0 ||
    lastName.trim().length === 0 ||
    email.length === 0 ||
    planmonths.trim().length === 0
  ) {
    return res.status(400).json(
      makeStudentResponse({
        success: false,
        error: 'All fields are required: firstName, lastName, email, planmonths.',
        code: 'INVALID_INPUT',
        email: email || null,
        displayName,
        role: role || null,
      }),
    );
  }
  if (!isValidEmail(email)) {
    return res.status(400).json(
      makeStudentResponse({
        success: false,
        error: 'Invalid email address format.',
        code: 'INVALID_INPUT',
        email,
        displayName,
        role,
      }),
    );
  }

  const requestedPlan = planmonths.trim();
  if (requestedPlan.length > 100) {
    return res.status(400).json(
      makeStudentResponse({
        success: false,
        error: 'Invalid planmonths value.',
        code: 'INVALID_INPUT',
        email,
        displayName,
        role,
      }),
    );
  }

  // Step 2 — Resolve subscription plan from Firestore
  let planId, planName, price, planData;
  try {
    const plansSnap = await db
      .collection('subscriptionPlans')
      .where('name', '==', requestedPlan)
      .where('isActive', '==', true)
      .limit(1)
      .get();

    if (plansSnap.empty) {
      return res.status(400).json(
        makeStudentResponse({
          success: false,
          error: 'No active plan found for the requested subscription.',
          code: 'PLAN_NOT_FOUND',
          email,
          displayName,
          role,
        }),
      );
    }

    const planDoc = plansSnap.docs[0];
    planId = planDoc.id;
    planData = planDoc.data();
    ({ name: planName, price } = planData);
  } catch {
    return res.status(500).json(
      makeStudentResponse({
        success: false,
        error: 'Failed to fetch subscription plan.',
        code: 'FIRESTORE_FAILED',
        email,
        displayName,
        role,
      }),
    );
  }

  // Step 3 — Get active course IDs
  let assignedCourseIds;
  try {
    const coursesSnap = await db.collection('courses').where('isActive', '==', true).get();
    assignedCourseIds = coursesSnap.docs
      .filter((d) => {
        const course = d.data();
        return !course.isTest && typeof course.title === 'string' && course.title.includes('[AT]');
      })
      .map((d) => d.id);
    console.log(
      `[${new Date().toISOString()}] Courses for ${displayName} (${email}): ${coursesSnap.size} active, ${assignedCourseIds.length} matched "[AT]" and assigned`,
    );
  } catch {
    return res.status(500).json(
      makeStudentResponse({
        success: false,
        error: 'Failed to fetch active courses.',
        code: 'FIRESTORE_FAILED',
        email,
        displayName,
        role,
        planName,
        planId,
      }),
    );
  }

  // Steps 4–8 — Auth + Firestore writes (cleanup on failure)
  let uid;
  try {
    // Step 4 — Create Firebase Auth user
    const userRecord = await auth.createUser({ email, password, displayName });
    uid = userRecord.uid;

    // Step 5 — Write users/{uid}
    await db
      .collection('users')
      .doc(uid)
      .set({
        email,
        displayName,
        role,
        createdBy,
        assignedModules: [],
        assignedCourseIds: [],
        deviceRestriction: {
          enabled: true,
          registeredDeviceId: null,
          registeredAt: null,
        },
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

    // Step 6 — Write subscriptions
    const now = new Date();
    const endDate = computeSubscriptionEndDate(now, planData, requestedPlan);

    const subscriptionRef = await db.collection('subscriptions').add({
      userId: uid,
      planId,
      planName,
      startDate: Timestamp.fromDate(now),
      endDate: Timestamp.fromDate(endDate),
      status: 'active',
      price,
      notificationsSent: {
        studentPreExpiry: false,
        adminPreExpiry: false,
      },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    // Step 7 — Update users/{uid} with course IDs
    await db.collection('users').doc(uid).update({
      assignedCourseIds,
      updatedAt: FieldValue.serverTimestamp(),
    });

    // Step 8 — Set custom claims (non-fatal)
    try {
      await auth.setCustomUserClaims(uid, { role, assignedCourseIds });
    } catch (e) {
      console.warn('Custom claims failed (non-fatal):', e.message);
    }

    return res.status(200).json(
      makeStudentResponse({
        success: true,
        userId: uid,
        email,
        displayName,
        password,
        role,
        planName,
        planId,
        subscriptionId: subscriptionRef.id,
        assignedCourses: assignedCourseIds.length,
        endDate: endDate.toISOString(),
        createdBy,
        createdAt: now.toISOString(),
      }),
    );
  } catch (error) {
    if (uid) {
      try {
        await auth.deleteUser(uid);
      } catch (cleanupErr) {
        console.warn('Failed to delete orphaned auth user:', cleanupErr.message);
      }
    }
    if (process.env.NODE_ENV !== 'test') {
      console.error('Student creation failed:', error.code || 'UNKNOWN_ERROR');
    }

    if (error?.code === 'auth/email-already-exists') {
      const existing = await getExistingUserInfo(email);
      return res.status(400).json(
        makeStudentResponse({
          success: false,
          code: 'auth/email-already-exists',
          error: 'User already exists.',
          userId: existing.userId,
          email,
          displayName: existing.displayName || displayName,
          role,
          planName: planName || null,
          planId: planId || null,
          assignedCourses: assignedCourseIds ? assignedCourseIds.length : 0,
          createdBy: existing.createdBy,
          createdAt: existing.createdAt,
        }),
      );
    }

    return res.status(400).json(
      makeStudentResponse({
        success: false,
        code: error.code || 'AUTH_FAILED',
        error: 'Student creation failed.',
        email,
        displayName,
        role,
        planName: planName || null,
        planId: planId || null,
        assignedCourses: assignedCourseIds ? assignedCourseIds.length : 0,
      }),
    );
  }
});

app.use((error, _req, res, _next) => {
  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      code: 'INVALID_INPUT',
      error: 'Malformed JSON request body.',
    });
  }
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Request body is too large.',
    });
  }
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    error: 'An unexpected error occurred.',
  });
});

const PORT = process.env.PORT || 3001;
if (require.main === module) {
  app.listen(PORT, () => console.log(`Xfini Academy User API Server Running on http://localhost:${PORT}`));
}

app.getTomorrowDateStr = getTomorrowDateStr;
app.getDayBoundsInTimezone = getDayBoundsInTimezone;

module.exports = app;
