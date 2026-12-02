const express = require('express');
const http = require('http'); // 1. Added http
const { Server } = require('socket.io'); // 2. Added socket.io
const cors = require('cors');
const jwt = require('jwt-simple');
const bcrypt = require('bcrypt');
const pool = require('./db');
const {lockSchedule, availability, assertConfirmable} = require('./resourceScheduling');
const { resolveBookingSignatories } = require('./accountAccessRoutes');
const { syncOfficeRouteGroup } = require('./officeRouteGroups');
const { resolveChatDocument: resolveChatDocumentAccess, resolveChatRoom: resolveChatRoomAccess } = require('./chatAccess');
const { sendResetCodeEmail, sendTrackingAlertEmail, sendSystemEmail, sendBookingUpdateEmail } = require('./mailer');
const {completeExpiredBookings, cancelExpiredPendingBookings} = require('./bookingAutoCompletion');
const crypto = require('crypto');
const axios = require('axios');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
require('dotenv').config();
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET is required.');
const SESSION_LIFETIME_MINUTES = Math.max(30, Number(process.env.SESSION_LIFETIME_MINUTES) || 480);
const IDLE_TIMEOUT_MINUTES = Math.max(5, Number(process.env.IDLE_TIMEOUT_MINUTES) || 30);
const sessionExpiry = () => new Date(Date.now() + SESSION_LIFETIME_MINUTES * 60 * 1000);
const jwtExpiry = () => Math.floor(Date.now() / 1000) + SESSION_LIFETIME_MINUTES * 60;

// ==========================================
// 0. SERVER INITIALIZATION & SETUP
// ==========================================
const app = express();
// Render and similar hosts forward the original address through one proxy.
// This keeps public/auth limits from treating every visitor as the proxy itself.
app.set('trust proxy', 1);
const server = http.createServer(app); // 3. Wrap Express

const allowedOrigins = [
  'https://bsu-trace.app',
  'https://bsu-trace.vercel.app',
  /\.vercel\.app$/,
  'http://localhost:5173',
  'http://localhost:3000'
];

app.use(cors({
  origin: [
    'https://bsu-trace.app',
    'https://bsu-trace.vercel.app', // Make sure this matches your exact Vercel domain
    /\.vercel\.app$/,            
    'http://localhost:5173',     
    'http://localhost:3000'
  ],
  credentials: true,
  // Authorization headers require a CORS preflight. Let browsers reuse a
  // successful check briefly instead of sending a new OPTIONS request for
  // every authenticated API call.
  maxAge: 600
}));

app.use(express.json());

const requestKey = req => {
  const authorization = req.get('authorization');
  if (authorization?.startsWith('Bearer ')) {
    return `session:${crypto.createHash('sha256').update(authorization.slice(7)).digest('hex')}`;
  }
  return `ip:${ipKeyGenerator(req.ip)}`;
};

const rateLimitHandler = (req, res, _next, options) => {
  const resetAt = req.rateLimit?.resetTime instanceof Date
    ? req.rateLimit.resetTime.getTime()
    : Date.now() + (options.windowMs || 60 * 1000);
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  const configuredMessage = options.message;
  const baseMessage = typeof configuredMessage === 'object'
    ? configuredMessage.error
    : configuredMessage;
  const error = `${baseMessage || 'Too many requests.'} Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`;

  res.set('Retry-After', String(retryAfterSeconds));
  return res.status(options.statusCode || 429).json({ error, retryAfterSeconds });
};

// Normal signed-in screens make several parallel reads and receive real-time
// refresh events. Use a generous per-session ceiling while still containing
// runaway clients and unauthenticated request floods.
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, 
  limit: 1200,
  keyGenerator: requestKey,
  message: { error: 'This session is sending requests too quickly. Please wait a moment and try again.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false,
});

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  keyGenerator: requestKey,
  message: { error: 'Too many changes were submitted in a short time. Please wait before trying again.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false
});

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: requestKey,
  message: { error: 'Messages are being sent too quickly. Please wait a moment.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false
});

// Strict Auth Limiter: 10 requests per 15 minutes per IP
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, 
  limit: 10,
  keyGenerator: req => `auth:${ipKeyGenerator(req.ip)}`,
  skipSuccessfulRequests: true,
  message: { error: 'Too many authentication attempts, please try again later.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply global limiter to all standard API routes
app.use('/api', globalLimiter);
app.use('/api', (req, res, next) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? writeLimiter(req, res, next) : next());

const io = new Server(server, {
  cors: {
    origin: [
      'https://bsu-trace.app',
      'https://bsu-trace.vercel.app',
      /\.vercel\.app$/,
      'http://localhost:5173',
      'http://localhost:3000'
    ],
    credentials: true,
    methods: ['GET', 'POST']
  }
});

// The companion scanner can connect without an account. Privileged room
// subscriptions below are enabled only when this optional token is valid.
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next();
  try {
    const decoded = jwt.decode(token, JWT_SECRET);
    const result = await pool.query(`SELECT u_id,public_id,a_id,o_id,d_id,session_token,is_active,session_expires_at,last_activity_at
      FROM public."User" WHERE public_id=$1`, [decoded.sub]);
    const user = result.rows[0];
    const now = Date.now();
    const idleDeadline = user?.last_activity_at ? new Date(user.last_activity_at).getTime() + IDLE_TIMEOUT_MINUTES * 60 * 1000 : 0;
    if (user?.is_active && user.session_token === decoded.session_token && decoded.exp * 1000 > now &&
        new Date(user.session_expires_at).getTime() > now && idleDeadline > now) socket.user = user;
  } catch { /* Invalid optional tokens remain unauthenticated. */ }
  next();
});

// ==========================================
// 0.1 COMPANION SCANNER WEBSOCKET RELAYS
// ==========================================
app.set('io', io);

const broadcastIctConfiguration = req => {
  const socketServer = req.app.get('io');
  socketServer?.to('ict_admin_room').emit('admin-configuration-updated');
};

const broadcastAccountRegistry = req => {
  const socketServer = req.app.get('io');
  socketServer?.to('ict_admin_room').emit('account-registry-updated');
  socketServer?.to('ict_admin_room').emit('system-metrics-updated');
  socketServer?.to('resource_updates_room').emit('account-access-updated');
};

const broadcastResourceUpdate = req => {
  const socketServer = req.app.get('io');
  socketServer?.to('resource_updates_room').emit('resource-schedule-updated');
  socketServer?.to('gso_admin_room').emit('system-metrics-updated');
};

io.on('connection', (socket) => {
  console.log('A user connected:', socket.id);

  // Companion Scanner (existing)
  socket.on('join-companion-room', (roomId) => {
    socket.join(roomId);
    socket.to(roomId).emit('companion-device-joined');
  });
  socket.on('forward-scan', (data) => socket.to(data.roomId).emit('forward-scan', data));
  socket.on('scan-result', (data) => socket.to(data.roomId).emit('scan-result', data));

  // --- NEW: Dynamic App Subscriptions ---
  // 1. Office Staff Room (for pipeline, KPI, and office alerts)
  socket.on('join-office-room', (officeId) => {
    if (socket.user?.o_id && Number(officeId) === Number(socket.user.o_id)) {
      socket.join(`office_${socket.user.o_id}`);
    }
  });

  socket.on('join-submission-overview-rooms', async () => {
    if (!socket.user) return;
    try {
      for (const room of socket.rooms) {
        if (room.startsWith('overview_office_') || room.startsWith('overview_department_')) socket.leave(room);
      }
      const result = await pool.query(`
        SELECT scope_type,office_id,department_id
        FROM public.account_access_assignments aa
        WHERE u_id=$1 AND can_view_submissions IS TRUE AND is_active IS TRUE
          AND (starts_on IS NULL OR starts_on <= CURRENT_DATE)
          AND (ends_on IS NULL OR ends_on >= CURRENT_DATE)
      `, [socket.user.u_id]);
      result.rows.forEach(row => socket.join(row.scope_type === 'office'
        ? `overview_office_${row.office_id}`
        : `overview_department_${row.department_id}`));
    } catch (error) {
      console.error('Unable to join submission overview rooms:', error.message);
    }
  });

  // 2. User Room (for personal document updates and notifications)
  socket.on('join-user-room', (userId) => {
    if (socket.user?.public_id && String(userId) === String(socket.user.public_id)) {
      socket.join(`user_${socket.user.public_id}`);
    }
  });

  // Resource calendars, current equipment counts, and request status updates.
  socket.on('join-resource-room', () => {
    if (socket.user) socket.join('resource_updates_room');
  });

  // 3. Document Chat Room
  socket.on('join-chat-channel', async (roomId) => {
    if (!socket.user || !roomId) return;
    const room = await resolveChatRoom(roomId, socket.user).catch(() => null);
    if (room) socket.join(`chat_room_${room.public_id}`);
  });

  socket.on('leave-chat-channel', (roomId) => {
    if (roomId) {
      socket.leave(`chat_room_${roomId}`);
    }
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
  
  // 4. Global Admin Rooms
  socket.on('join-ict-admin-room', () => {
    if (Number(socket.user?.a_id) === 5) socket.join('ict_admin_room');
  });

  socket.on('join-gso-admin-room', () => {
    if (Number(socket.user?.a_id) === 4) socket.join('gso_admin_room');
  });
});

const failed2faAttemptsTracker = {};
const TWO_FA_WINDOW_MS = 10 * 60 * 1000;
const TWO_FA_MAX_ATTEMPTS = 5;
const TWO_FA_RESEND_MS = 60 * 1000;
const twoFaResendTracker = new Map();
const newTwoFaCode = () => Math.floor(100000 + Math.random() * 900000).toString();
const twoFaExpiry = () => new Date(Date.now() + TWO_FA_WINDOW_MS);
const generateSixDigitCode = () => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

// ==========================================
// 1. LOGIN ENDPOINT (Conditional with 2FA)
// ==========================================
app.post('/api/login', authLimiter, async (req, res) => {
  const { username, password } = req.body;

  try {
    const result = await pool.query(
      `SELECT u.u_id, u.public_id, u.password, u.a_id, u.two_fa_enabled, u.is_active, u.uni_email,
              a.account_type, d.department_name, u.full_name
       FROM public."User" u
       JOIN public.account a ON u.a_id = a.a_id
       LEFT JOIN public.department d ON u.d_id = d.d_id
       WHERE u.username = $1`,
      [username]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = result.rows[0];

    if (user.is_active === false) {
      return res.status(403).json({ error: 'Account disabled. Please contact the ICT Administrator.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // ----------------------------------------------------
    // NEW LOGIC: Generate & Email 2FA PIN
    // ----------------------------------------------------
    if (user.two_fa_enabled) {
      const generatedPin = Math.floor(100000 + Math.random() * 900000).toString();

      const expiresAt = twoFaExpiry();
      await pool.query(
        'UPDATE public."User" SET two_fa_code = $1, two_fa_code_expires = $2, two_fa_attempts = 0 WHERE u_id = $3',
        [generatedPin, expiresAt, user.u_id]
      );

      await sendSystemEmail(
        user.uni_email,
        'BSU-Trace Login Verification',
        `Your 2FA verification code is: ${generatedPin}. Do not share this with anyone.`
      );

      return res.status(200).json({
        u_id: user.public_id,
        a_id: user.a_id,
        two_fa_enabled: true
        ,two_fa_expires_at: expiresAt.toISOString(), resend_after_seconds: 60
      });
    }

    // ----------------------------------------------------
    // NORMAL LOGIC: If 2FA is OFF, generate token immediately
    // ----------------------------------------------------
    const sessionToken = crypto.randomBytes(32).toString('hex');
    await pool.query('UPDATE public."User" SET session_token=$1,session_expires_at=$2,last_activity_at=NOW() WHERE u_id=$3', [sessionToken, sessionExpiry(), user.u_id]);
    
    // Maintain the JWT payload structure required by your middleware
    const token = jwt.encode({ 
      sub: user.public_id,
      username: username, 
      a_id: user.a_id,
      session_token: sessionToken,
      exp: jwtExpiry()
    }, JWT_SECRET);

    return res.status(200).json({
      message: 'Login successful',
      token,
      role: user.a_id,
      roleName: user.account_type,
      fullName: user.full_name,
      userId: user.public_id,
      two_fa_enabled: false,
      session_token: sessionToken 
    });

  } catch (error) {
    console.error('Login Error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
});

// ==========================================
// 1.1 SESSION VERIFICATION MIDDLEWARE
// ==========================================
const requireAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    return res.status(401).json({ error: 'Unauthorized access. Please log in.' });
  }

  const token = authHeader.split(' ')[1]; // Expects format: "Bearer <token>"

  try {
    const decoded = jwt.decode(token, JWT_SECRET);

    // Tokens issued before the public-UUID migration contain only a numeric
    // u_id. They represent an outdated session, not a deleted account.
    if (typeof decoded.sub !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decoded.sub)) {
      return res.status(401).json({
        error: 'Your session was created before the security update. Please sign in again.',
        forceLogout: true
      });
    }
    
    // Check the database to see if the session token matches the current one
    const result = await pool.query('SELECT u_id,session_token,a_id,o_id,d_id,is_active,public_id,session_expires_at,last_activity_at FROM public."User" WHERE public_id = $1', [decoded.sub]);
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'User account no longer exists.', forceLogout: true });
    }

    const currentDbToken = result.rows[0].session_token;

    // THE KICK-OUT LOGIC: If the tokens don't match, they logged in somewhere else!
    if (currentDbToken !== decoded.session_token) {
      return res.status(401).json({ 
        error: 'Session expired. You logged in from another device.', 
        forceLogout: true 
      });
    }

    const now = Date.now();
    const lastActivity = result.rows[0].last_activity_at ? new Date(result.rows[0].last_activity_at).getTime() : 0;
    const idleDeadline = lastActivity + IDLE_TIMEOUT_MINUTES * 60 * 1000;
    const absoluteDeadline = result.rows[0].session_expires_at ? new Date(result.rows[0].session_expires_at).getTime() : 0;
    if (!decoded.exp || decoded.exp * 1000 <= now || absoluteDeadline <= now || idleDeadline <= now) {
      await pool.query('UPDATE public."User" SET session_token=NULL,session_expires_at=NULL,last_activity_at=NULL WHERE u_id=$1', [result.rows[0].u_id]);
      return res.status(401).json({ error: 'Your session expired due to inactivity or reaching its maximum lifetime.', forceLogout: true });
    }

    // If it matches, attach user info to req and proceed
    if (!result.rows[0].is_active) return res.status(403).json({error:'Account is inactive.'});
    req.user = {...decoded, ...result.rows[0]};
    if (now - lastActivity > 60 * 1000) {
      pool.query('UPDATE public."User" SET last_activity_at=NOW() WHERE u_id=$1 AND session_token=$2', [req.user.u_id, decoded.session_token]).catch(() => {});
    }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token.', forceLogout: true });
  }
};

app.post('/api/logout', requireAuth, async (req, res) => {
  try {
    await pool.query(`UPDATE public."User"
      SET session_token=NULL,session_expires_at=NULL,last_activity_at=NULL
      WHERE u_id=$1 AND session_token=$2`, [req.user.u_id, req.user.session_token]);
    res.json({ message: 'Signed out successfully.' });
  } catch (error) {
    console.error('Logout failed:', error);
    res.status(500).json({ error: 'Unable to end the session.' });
  }
});

const publicRegistrationReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  keyGenerator: req => `registration:${ipKeyGenerator(req.ip)}`,
  message: { error: 'Too many registration requests were received. Please wait before trying again.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false
});

const publicRegistrationWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: req => `registration-write:${ipKeyGenerator(req.ip)}`,
  message: { error: 'Too many account registrations were attempted. Please wait before trying again.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false
});

const registrationRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: requestKey,
  message: { error: 'Too many registration links were requested. Please wait before submitting another request.' },
  handler: rateLimitHandler,
  standardHeaders: true,
  legacyHeaders: false
});

app.post('/api/session/activity', requireAuth, (_req, res) => res.status(204).end());

// ==========================================
// 1.2 2FA VERIFICATION ENDPOINT
// ==========================================
app.post('/api/login/verify-2fa', authLimiter, async (req, res) => {
  const { userId, otpCode } = req.body;

  try {
    // 1. Fetch the user, their OTP, and the extra profile details needed for the frontend JWT
    const result = await pool.query(
      `SELECT u.u_id, u.public_id, u.username, u.a_id, u.two_fa_enabled, u.two_fa_code, u.two_fa_code_expires, u.two_fa_attempts, u.is_active, u.full_name, a.account_type
       FROM public."User" u
       JOIN public.account a ON u.a_id = a.a_id
       WHERE u.public_id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = result.rows[0];

    // 2. Compare the input code with the database code
    if (!user.is_active || !user.two_fa_enabled || !/^\d{6}$/.test(String(otpCode || '')) ||
        !user.two_fa_code || !user.two_fa_code_expires || new Date(user.two_fa_code_expires) < new Date())
      return res.status(401).json({ error: 'Invalid or expired verification code' });
    if (Number(user.two_fa_attempts || 0) >= TWO_FA_MAX_ATTEMPTS)
      return res.status(429).json({ error: 'Too many attempts. Request a new verification code.' });
    if (user.two_fa_code !== String(otpCode)) {
      await pool.query('UPDATE public."User" SET two_fa_attempts = COALESCE(two_fa_attempts,0) + 1 WHERE u_id = $1', [user.u_id]);
      return res.status(401).json({ error: 'Invalid or expired verification code' });
    }

    // 3. If successful, generate the session token
    const sessionToken = crypto.randomBytes(32).toString('hex');

    // 4. Update the token in the DB and clear the temporary OTP code for security
    await pool.query(
      'UPDATE public."User" SET session_token=$1,session_expires_at=$2,last_activity_at=NOW(),two_fa_code=NULL,two_fa_code_expires=NULL,two_fa_attempts=0 WHERE u_id=$3',
      [sessionToken, sessionExpiry(), user.u_id]
    );

    // 5. Generate the JWT with the full payload
    const token = jwt.encode({ 
      sub: user.public_id,
      username: user.username, 
      a_id: user.a_id,
      session_token: sessionToken,
      exp: jwtExpiry()
    }, JWT_SECRET);

    // 6. Log the user in with the exact same payload structure as the standard login
    return res.status(200).json({
      message: '2FA verification successful',
      token,
      role: user.a_id,
      roleName: user.account_type,
      fullName: user.full_name,
      userId: user.public_id,
      session_token: sessionToken 
    });

  } catch (error) {
    console.error('2FA Verification Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// 1.3 VERIFY & ENABLE 2FA ENDPOINT
// ==========================================
app.post('/api/profile/:id/verify-enable-2fa', requireAuth, async (req, res) => {
  const userId = req.user.u_id;
  const { otpCode } = req.body;

  try {
    // 1. Fetch the user's stored OTP
    const result = await pool.query(
      'SELECT two_fa_code,two_fa_code_expires,two_fa_attempts,is_active FROM public."User" WHERE u_id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    // 2. Check if the code matches
    const pending = result.rows[0];
    if (!pending.is_active || !/^\d{6}$/.test(String(otpCode || '')) || !pending.two_fa_code ||
        !pending.two_fa_code_expires || new Date(pending.two_fa_code_expires) < new Date() ||
        Number(pending.two_fa_attempts || 0) >= TWO_FA_MAX_ATTEMPTS || pending.two_fa_code !== String(otpCode)) {
      await pool.query('UPDATE public."User" SET two_fa_attempts = COALESCE(two_fa_attempts,0) + 1 WHERE u_id = $1', [userId]);
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    // 3. Code matches! Enable 2FA and clear the temporary OTP code
    await pool.query(
      'UPDATE public."User" SET two_fa_enabled = true, two_fa_code = NULL, two_fa_code_expires = NULL, two_fa_attempts = 0 WHERE u_id = $1',
      [userId]
    );

    res.status(200).json({ message: 'Two-Factor Authentication has been successfully enabled.' });

  } catch (error) {
    console.error('Enable 2FA Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// 1.3.1 VERIFY & DISABLE 2FA ENDPOINT
// ==========================================
app.post('/api/profile/:id/verify-disable-2fa', requireAuth, async (req, res) => {
  const userId = req.user.u_id;
  const { otpCode } = req.body;

  try {
    // 1. Fetch the user's stored OTP
    const result = await pool.query(
      'SELECT two_fa_code,two_fa_code_expires,two_fa_attempts,is_active FROM public."User" WHERE u_id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    // 2. Check if the code matches
    const pending = result.rows[0];
    if (!pending.is_active || !/^\d{6}$/.test(String(otpCode || '')) || !pending.two_fa_code ||
        !pending.two_fa_code_expires || new Date(pending.two_fa_code_expires) < new Date() ||
        Number(pending.two_fa_attempts || 0) >= TWO_FA_MAX_ATTEMPTS || pending.two_fa_code !== String(otpCode)) {
      await pool.query('UPDATE public."User" SET two_fa_attempts = COALESCE(two_fa_attempts,0) + 1 WHERE u_id = $1', [userId]);
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    // 3. Code matches! Disable 2FA and clear the temporary OTP code
    await pool.query(
      'UPDATE public."User" SET two_fa_enabled = false, two_fa_code = NULL, two_fa_code_expires = NULL, two_fa_attempts = 0 WHERE u_id = $1',
      [userId]
    );

    res.status(200).json({ message: 'Two-Factor Authentication has been successfully disabled.' });

  } catch (error) {
    console.error('Disable 2FA Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// 1.4 FORGOT PASSWORD: IDENTIFY USER
// ==========================================
app.post('/api/auth/forgot-password/identify', authLimiter, async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'Username is required.' });

  try {
    const result = await pool.query(
      'SELECT uni_email, full_name FROM public."User" WHERE username = $1',
      [username.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Username not found in the university database.' });
    }

    const { uni_email, full_name } = result.rows[0];

    const maskEmail = (email) => {
      const [localPart, domain] = email.split('@');
      if (localPart.length <= 2) return `${localPart[0]}***@${domain}`;
      return `${localPart[0]}${'*'.repeat(localPart.length - 2)}${localPart[localPart.length - 1]}@${domain}`;
    };

    res.json({ 
      maskedEmail: maskEmail(uni_email),
      username: username.trim()
    });
  } catch (err) {
    console.error("Identify user error:", err);
    res.status(500).json({ error: 'Database tracking configuration lookup error.' });
  }
});

// ==========================================
// 1.5 FORGOT PASSWORD: VERIFY EMAIL OTP
// ==========================================
app.post('/api/auth/forgot-password/verify-email', authLimiter, async (req, res) => {
  const { username, fullEmail } = req.body;
  if (!username || !fullEmail) return res.status(400).json({ error: 'All fields are required.' });

  try {
    const result = await pool.query(
      'SELECT uni_email, full_name FROM public."User" WHERE username = $1',
      [username.trim()]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'User link context missing.' });

    const user = result.rows[0];

    if (user.uni_email.toLowerCase().trim() !== fullEmail.toLowerCase().trim()) {
      return res.status(400).json({ error: 'The email address provided does not match our records.' });
    }

    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiryTime = new Date(Date.now() + 10 * 60 * 1000);

    await pool.query(
      `UPDATE public."User" 
       SET reset_token = $1, reset_token_expires = $2 
       WHERE username = $3`,
      [verificationCode, expiryTime, username.trim()]
    );

    const emailDelivery = await sendResetCodeEmail(user.uni_email, user.full_name, verificationCode);

    if (!emailDelivery.success) {
      return res.status(500).json({ error: 'Failed to send verification code email. Try again later.' });
    }

    res.json({ message: 'Verification code dispatched successfully!' });
  } catch (err) {
    console.error("Email verification dispatch loop failure:", err);
    res.status(500).json({ error: 'Internal pipeline verification structural error.' });
  }
});

// ==========================================
// 1.6 FORGOT PASSWORD: RESET PASSWORD
// ==========================================
app.post('/api/auth/forgot-password/reset', authLimiter, async (req, res) => {
  const { username, code, newPassword } = req.body;
  if (!username || !code || !newPassword) return res.status(400).json({ error: 'All fields are required.' });

  try {
    const result = await pool.query(
      'SELECT reset_token, reset_token_expires FROM public."User" WHERE username = $1',
      [username.trim()]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'User mapping context context missing.' });

    const user = result.rows[0];

    if (!user.reset_token || user.reset_token !== code.trim()) {
      return res.status(400).json({ error: 'Invalid verification token mismatch.' });
    }

    const now = new Date();
    if (new Date(user.reset_token_expires) < now) {
      return res.status(400).json({ error: 'Verification code has expired. Please request a new one.' });
    }

    const hashedNewPassword = await bcrypt.hash(newPassword, 10);

    await pool.query(
      `UPDATE public."User" 
       SET password = $1, reset_token = NULL, reset_token_expires = NULL 
       WHERE username = $2`,
      [hashedNewPassword, username.trim()]
    );

    res.json({ message: 'Your password has been successfully reset! You can now log in.' });
  } catch (err) {
    console.error("Finalization password allocation loop breakdown:", err);
    res.status(500).json({ error: 'Structural commitment change sequence transaction breakdown.' });
  }
});

// ==========================================
// 2. FETCH ALL ACCOUNTS ENDPOINT (ICT Admin)
// ==========================================
app.get('/api/accounts', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error:"Administrator access required."});
  try {
    const query = `
                  SELECT u.public_id AS u_id, u.username, u.full_name, u.uni_email, u.faculty_id, u.two_fa_enabled, u.a_id, u.d_id, u.o_id, u.is_active,
                        a.account_type as role_name,
                        d.department_name,
                        off.office_name,
                        CASE WHEN origin.origin_id IS NULL THEN 'ict' ELSE 'registration_link' END AS account_origin,
                        sponsor.full_name AS sponsored_by,
                        sponsor.public_id AS sponsor_id,
                        rl.public_id AS registration_link_id,
                        EXISTS (
                          SELECT 1 FROM public.account_access_assignments aa
                          WHERE aa.u_id=u.u_id AND aa.is_active IS TRUE
                            AND (aa.starts_on IS NULL OR aa.starts_on <= CURRENT_DATE)
                            AND (aa.ends_on IS NULL OR aa.ends_on >= CURRENT_DATE)
                            AND (aa.can_recommend IS TRUE OR aa.can_approve IS TRUE OR aa.can_request_registration IS TRUE)
                        ) AS is_assignatory
                  FROM public."User" u
                  JOIN public.account a ON u.a_id = a.a_id
                  LEFT JOIN public.department d ON u.d_id = d.d_id
                  LEFT JOIN public.offices off ON u.o_id = off.o_id
                  LEFT JOIN public.account_registration_origins origin ON origin.u_id=u.u_id
                  LEFT JOIN public.registration_links rl ON rl.link_id=origin.link_id
                  LEFT JOIN public."User" sponsor ON sponsor.u_id=rl.requested_by
                  ORDER BY u.u_id DESC;
                `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching institutional accounts database ledger:", err);
    res.status(500).json({ error: 'Failed to extract institutional accounts mapping directory loop.' });
  }
});

// ==========================================
// 2.1 CREATE NEW ACCOUNT ENDPOINT
// ==========================================
const findGsoOfficeId = async (db) => {
  const result = await db.query(`
    SELECT o_id
    FROM public.offices
    WHERE LOWER(BTRIM(office_name)) IN ('general services', 'general services office', 'gso')
       OR LOWER(office_name) LIKE '%general services%'
    ORDER BY CASE WHEN LOWER(BTRIM(office_name)) = 'general services' THEN 0
                  WHEN LOWER(BTRIM(office_name)) = 'general services office' THEN 1
                  ELSE 2 END, o_id
    LIMIT 1
  `);
  return result.rows[0] ? Number(result.rows[0].o_id) : null;
};

const normalizeUniversityEmail = value => String(value || '').trim().toLowerCase();
const isUniversityEmail = value => /^[a-z0-9._%+-]+@g\.batstate-u\.edu\.ph$/.test(value);
const isPositiveId = value => Number.isInteger(Number(value)) && Number(value) > 0;

app.get('/api/accounts/email-availability', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({ error: 'Administrator access required.' });
  const email = normalizeUniversityEmail(req.query.email);
  if (!isUniversityEmail(email)) return res.json({ available: false, message: 'Use an official email ending in @g.batstate-u.edu.ph.' });
  try {
    const result = await pool.query('SELECT 1 FROM public."User" WHERE LOWER(BTRIM(uni_email))=$1 LIMIT 1', [email]);
    res.json({ available: !result.rowCount, message: result.rowCount ? 'This email is already registered.' : 'This email is available.' });
  } catch (error) {
    console.error('Email availability check failed:', error);
    res.status(500).json({ error: 'Unable to check this email right now.' });
  }
});

app.post('/api/accounts', requireAuth, async (req, res) => {
  const { username, password, fullName, departmentId, officeId } = req.body;
  const email = normalizeUniversityEmail(req.body.email);
  const accountType = Number(req.body.accountType) === 3 ? 2 : Number(req.body.accountType);
  const isAssignatory = req.body.isAssignatory === true;
  const positionTitle = String(req.body.positionTitle || '').trim().slice(0, 120) || null;
  const authorityMode = ['office', 'department', 'multiple'].includes(req.body.authorityMode) ? req.body.authorityMode : 'office';
  const authorityOfficeIds = [...new Set((Array.isArray(req.body.authorityOfficeIds) ? req.body.authorityOfficeIds : []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
  const authorityDepartmentId = Number(req.body.authorityDepartmentId);
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error:"Administrator access required."});
  
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'Rejection: Password must be at least 6 characters long.' });
  }
  if (!String(username || '').trim() || !String(fullName || '').trim()) return res.status(400).json({ error: 'Enter the staff member’s full name and username.' });
  if (!isUniversityEmail(email)) {
    return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph.' });
  }
  if (![1, 2, 4, 5].includes(accountType)) return res.status(400).json({ error: 'Choose a valid account role.' });
  if (accountType === 1 && !isPositiveId(departmentId)) {
    return res.status(400).json({ error: 'Choose a department for Faculty Staff.' });
  }
  if (accountType === 2 && !isPositiveId(officeId)) {
    return res.status(400).json({ error: 'Choose an office for Office Staff.' });
  }
  if (isAssignatory && accountType !== 2) return res.status(400).json({ error: 'Assignatory responsibilities can only be added to an Office Staff account here.' });
  if (isAssignatory && authorityMode === 'department' && !isPositiveId(authorityDepartmentId)) return res.status(400).json({ error: 'Choose the department this assignatory oversees.' });
  if (isAssignatory && authorityMode === 'multiple' && authorityOfficeIds.length === 0) return res.status(400).json({ error: 'Choose at least one office this assignatory oversees.' });
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userCheck = await client.query(
      'SELECT username,uni_email FROM public."User" WHERE LOWER(username) = LOWER($1) OR LOWER(BTRIM(uni_email)) = $2',
      [String(username || '').trim(), email]
    );
    if (userCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Rejection: Username or email already registered.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    
    
    let assignedOfficeId = ([2, 3, 4].includes(accountType) && officeId) ? parseInt(officeId) : null;

    if (accountType === 4) {
      const gsoOfficeId = await findGsoOfficeId(client);
      if (!gsoOfficeId) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'The General Services office must be registered before creating its administrator account.' }); }
      const existingGso = await client.query('SELECT u_id FROM public."User" WHERE a_id = 4 LIMIT 1');
      if (existingGso.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'A GSO Admin account already exists. Manage that account instead of creating another one.' }); }
      assignedOfficeId = gsoOfficeId;
    } else if (assignedOfficeId) {
      const gsoOfficeId = await findGsoOfficeId(client);
      if (gsoOfficeId && assignedOfficeId === gsoOfficeId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'The General Services Office is reserved for the single GSO Admin account.' });
      }
    }

    const assignedDepartmentId = departmentId
      ? parseInt(departmentId)
      : isAssignatory && authorityMode === 'department' ? authorityDepartmentId : null;

    const created = await client.query(
      `INSERT INTO public."User" (a_id, d_id, username, password, full_name, uni_email, o_id) 
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING u_id,public_id`,
       [parseInt(accountType), assignedDepartmentId, String(username).trim(), hashedPassword, String(fullName).trim(), email, assignedOfficeId]
    );

    if (isAssignatory) {
      const assignments = authorityMode === 'department'
        ? [{ scopeType: 'office', targetId: assignedOfficeId }, { scopeType: 'department', targetId: authorityDepartmentId }]
        : authorityMode === 'multiple'
          ? [...new Set([assignedOfficeId, ...authorityOfficeIds])].map(targetId => ({ scopeType: 'office', targetId }))
          : [{ scopeType: 'office', targetId: assignedOfficeId }];
      for (const assignment of assignments) {
        await client.query(`
          INSERT INTO public.account_access_assignments
            (u_id,scope_type,office_id,department_id,can_view_submissions,can_recommend,can_approve,can_request_registration,position_title)
          VALUES ($1,$2,$3,$4,true,true,true,true,$5)
        `, [created.rows[0].u_id, assignment.scopeType,
          assignment.scopeType === 'office' ? assignment.targetId : null,
          assignment.scopeType === 'department' ? assignment.targetId : null,
          positionTitle]);
      }
    }
    await client.query(`
      INSERT INTO public.account_administration_audit (actor_user_id,target_user_id,action,details)
      VALUES ($1,$2,'account_created_by_ict',$3::jsonb)
    `, [req.user.u_id, created.rows[0].u_id, JSON.stringify({ accountType, isAssignatory, authorityMode })]);
    await client.query('COMMIT');

    broadcastIctConfiguration(req);
    broadcastAccountRegistry(req);
    res.status(201).json({ message: 'Success: Account architecture generated and synchronized successfully!', userId: created.rows[0].public_id });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error("Account registration script processing breakdown:", err);
    if (err.code === '23505') return res.status(409).json({ error: 'That username or university email is already in use.' });
    if (err.code === '23514') return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph.' });
    res.status(500).json({ error: 'The account could not be created. Please try again.' });
  } finally { client.release(); }
});

// ==========================================
// 2.2 UPDATE ACCOUNT ENDPOINT
// ==========================================
app.put('/api/accounts/:userId', requireAuth, async (req, res) => {
  const { userId } = req.params;
  const { username, fullName, departmentId, officeId, isActive } = req.body;
  const email = normalizeUniversityEmail(req.body.email);
  const accountType = Number(req.body.accountType) === 3 ? 2 : Number(req.body.accountType);
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error:"Administrator access required."});  
  if (!String(username || '').trim() || !String(fullName || '').trim()) return res.status(400).json({ error: 'Enter the staff member’s full name and username.' });
  if (![1, 2, 4, 5].includes(accountType)) return res.status(400).json({ error: 'Choose a valid account role.' });
  if (accountType === 1 && !isPositiveId(departmentId)) return res.status(400).json({ error: 'Choose a department for Faculty Staff.' });
  if (accountType === 2 && !isPositiveId(officeId)) return res.status(400).json({ error: 'Choose an office for Office Staff.' });
  try {
    const currentAccount = await pool.query('SELECT u_id,uni_email,username,full_name,a_id,d_id,o_id,is_active FROM public."User" WHERE public_id=$1', [userId]);
    if (!currentAccount.rowCount) return res.status(404).json({ error: 'Account not found.' });
    const savedEmail = currentAccount.rows[0].uni_email;
    const emailChanged = normalizeUniversityEmail(savedEmail) !== email;
    if (emailChanged && !isUniversityEmail(email)) {
      return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph when changing this address.' });
    }
    const emailToStore = emailChanged ? email : savedEmail;

    const duplicateCheck = await pool.query(
      `SELECT username,uni_email FROM public."User"
       WHERE (LOWER(username)=LOWER($1) OR LOWER(BTRIM(uni_email))=$2) AND public_id<>$3`,
      [String(username || '').trim(), email, userId]
    );

    if (duplicateCheck.rows.length > 0) {
      return res.status(409).json({ error: 'That username or university email is already in use.' });
    }

    let assignedOfficeId = ([2, 3, 4].includes(accountType) && officeId) ? parseInt(officeId) : null;

    if (accountType === 4) {
      const gsoOfficeId = await findGsoOfficeId(pool);
      if (!gsoOfficeId) return res.status(409).json({ error: 'The General Services office must be registered before assigning the GSO Admin role.' });
      const existingGso = await pool.query('SELECT u_id FROM public."User" WHERE a_id = 4 AND public_id <> $1 LIMIT 1', [userId]);
      if (existingGso.rowCount) return res.status(409).json({ error: 'A GSO Admin account already exists. Only one GSO Admin account is allowed.' });
      assignedOfficeId = gsoOfficeId;
    } else if (assignedOfficeId) {
      const gsoOfficeId = await findGsoOfficeId(pool);
      if (gsoOfficeId && assignedOfficeId === gsoOfficeId) {
        return res.status(400).json({ error: 'The General Services Office is reserved for the single GSO Admin account.' });
      }
    }

    const assignedDepartmentId = departmentId ? parseInt(departmentId) : null;

    const query = `
      UPDATE public."User"
      SET username = $1, full_name = $2, uni_email = $3, a_id = $4, d_id = $5, o_id = $6, is_active = $7
      WHERE public_id = $8
    `;
    
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(query, [
        String(username).trim(), String(fullName).trim(), emailToStore, parseInt(accountType), assignedDepartmentId, assignedOfficeId, isActive, userId
      ]);
      await client.query(`
        INSERT INTO public.account_administration_audit (actor_user_id,target_user_id,action,details)
        VALUES ($1,$2,'account_profile_overridden',$3::jsonb)
      `, [req.user.u_id, currentAccount.rows[0].u_id, JSON.stringify({
        before: currentAccount.rows[0],
        after: { username: String(username).trim(), fullName: String(fullName).trim(), accountType, departmentId: assignedDepartmentId, officeId: assignedOfficeId, isActive }
      })]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }

    broadcastIctConfiguration(req);
    broadcastAccountRegistry(req);
    req.app.get('io')?.to(`user_${userId}`).emit('account-access-updated');
    res.json({ message: 'Personnel access profile parameters re-indexed and synchronized cleanly!' });
  } catch (err) {
    console.error("Account update failure:", err);
    if (err.code === '23505') return res.status(409).json({ error: 'That username or university email is already in use.' });
    if (err.code === '23514') return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph.' });
    res.status(500).json({ error: 'The account could not be updated. Please try again.' });
  }
});

require('./accountAccessRoutes')(app, pool, requireAuth);

require('./registrationLinkRoutes')(app, pool, requireAuth, {
  request: registrationRequestLimiter,
  publicRead: publicRegistrationReadLimiter,
  publicWrite: publicRegistrationWriteLimiter
});

require('./profilePictureRoutes')(app, pool, requireAuth);

// ==========================================
// 2.3 FETCH USER PROFILE ENDPOINT
// ==========================================
app.get('/api/profile/:userId', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.public_id AS u_id, u.full_name, u.uni_email, u.faculty_id, u.two_fa_enabled, u.o_id,
              a.account_type, d.department_name, off.office_name
       FROM public."User" u
       JOIN public.account a ON u.a_id = a.a_id
       LEFT JOIN public.department d ON u.d_id = d.d_id
       LEFT JOIN public.offices off ON u.o_id = off.o_id
       WHERE u.u_id = $1`,
      [req.user.u_id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User profiles entry missing' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error("Profile lookup error:", err);
    res.status(500).json({ error: 'Failed to look up user metadata frame' });
  }
});

// ==========================================
// 2.4 UPDATE USER PROFILE ENDPOINT
// ==========================================
app.put('/api/profile/:userId', requireAuth, async (req, res) => {
  const fullName = String(req.body.fullName || '').trim();
  const email = normalizeUniversityEmail(req.body.email);
  
  try {
    if (!fullName || !email) {
      return res.status(400).json({ error: 'Full Name and University Email are required fields.' });
    }

    const current = await pool.query('SELECT uni_email FROM public."User" WHERE u_id=$1', [req.user.u_id]);
    if (!current.rows[0]) return res.status(404).json({error:'User not found.'});
    const savedEmail = current.rows[0].uni_email;
    const emailChanged = normalizeUniversityEmail(savedEmail) !== email;
    if (emailChanged && !isUniversityEmail(email)) {
      return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph.' });
    }
    if (emailChanged) {
      const duplicate = await pool.query(
        'SELECT 1 FROM public."User" WHERE LOWER(BTRIM(uni_email))=$1 AND u_id<>$2 LIMIT 1',
        [email, req.user.u_id]
      );
      if (duplicate.rowCount) return res.status(409).json({ error: 'That university email is already in use.' });
    }

    await pool.query(
      `UPDATE public."User" 
       SET full_name = $1, uni_email = $2
       WHERE u_id = $3`,
      [fullName, emailChanged ? email : savedEmail, req.user.u_id]
    );
    
    broadcastIctConfiguration(req);
    res.json({ message: 'Profile variables synchronized successfully!' });
  } catch (err) {
    console.error("Profile Synchronization Error:", err);
    if (err.code === '23505') return res.status(409).json({ error: 'That university email is already in use.' });
    if (err.code === '23514') return res.status(400).json({ error: 'Use an official university email ending in @g.batstate-u.edu.ph.' });
    res.status(500).json({ error: 'Failed to update your profile. Please try again.' });
  }
});

// ==========================================
// 2.5 UPDATE USER PASSWORD ENDPOINT
// ==========================================
app.put('/api/profile/:userId/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  try {
    const userRes = await pool.query('SELECT password FROM public."User" WHERE u_id = $1', [req.user.u_id]);
    const user = userRes.rows[0];

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(400).json({ error: 'Current password credentials record mismatch' });

    const newHashed = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE public."User" SET password = $1 WHERE u_id = $2', [newHashed, req.user.u_id]);
    res.json({ message: 'Credentials records changed cleanly' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to rewrite target security credentials record' });
  }
});

// ==========================================
// 2.6 REQUEST OTP FOR PROFILE SECURITY CHANGES
// ==========================================
app.post('/api/users/:id/request-profile-otp', requireAuth, async (req, res) => {
  const userId = req.user.u_id;

  try {
    const userRes = await pool.query('SELECT uni_email FROM public."User" WHERE u_id = $1', [userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    
    const email = userRes.rows[0].uni_email;
    const generatedPin = Math.floor(100000 + Math.random() * 900000).toString();
    
    await pool.query('UPDATE public."User" SET two_fa_code = $1, two_fa_code_expires = $2, two_fa_attempts = 0 WHERE u_id = $3', [generatedPin, twoFaExpiry(), userId]);
    
    await sendSystemEmail(
      email,
      'BSU-Trace Security Update',
      `Your verification code to authorize changes to your 2FA settings is: ${generatedPin}. Do not share this with anyone.`
    );
    
    res.status(200).json({ message: 'Verification code sent to email' });
  } catch (error) {
    console.error('Request Profile OTP Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// 3. FETCH ALL OFFICES ENDPOINT
// ==========================================
app.get('/api/offices', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT o_id AS id, office_name AS name, office_category AS category FROM public.offices ORDER BY office_name ASC'
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching offices directory:", err);
    res.status(500).json({ error: "Failed to pull campus offices directory." });
  }
});

app.get('/api/departments', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT d_id AS id, department_name AS name FROM public.department ORDER BY department_name ASC');
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching departments:', err);
    res.status(500).json({ error: 'Unable to load the department list.' });
  }
});

// ==========================================
// 3.1 CREATE DEPARTMENT ENDPOINT
// ==========================================
app.post('/api/departments', requireAuth, async (req, res) => {
  const { departmentName } = req.body;
  if (!departmentName || departmentName.trim() === "") {
    return res.status(400).json({ error: 'Rejection: Department names cannot be instantiated as empty text strings.' });
  }

  try {
    const checkDup = await pool.query('SELECT * FROM public.department WHERE LOWER(department_name) = $1', [departmentName.trim().toLowerCase()]);
    if (checkDup.rows.length > 0) {
      return res.status(400).json({ error: 'Rejection: This institutional department context is already indexed.' });
    }

    await pool.query('INSERT INTO public.department (department_name) VALUES ($1)', [departmentName.trim()]);
    broadcastIctConfiguration(req);
    res.status(201).json({ message: 'Department added.' });
  } catch (err) {
    console.error("Department registration exception:", err);
    res.status(500).json({ error: 'Failed execution query write department sequence context.' });
  }
});

// ==========================================
// 3.2 CREATE OFFICE ENDPOINT
// ==========================================
app.post('/api/offices', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error: 'ICT administrator access required.'});
  const { officeName } = req.body;
  const officeCategory = String(req.body.officeCategory ?? '').trim() || null;
  if (!officeName || officeName.trim() === "") {
    return res.status(400).json({ error: 'Rejection: Office destination tags cannot be instantiated as empty text strings.' });
  }
  if (officeCategory && officeCategory.length > 150) {
    return res.status(400).json({ error: 'Office category must be 150 characters or fewer.' });
  }

  try {
    const checkDup = await pool.query('SELECT * FROM public.offices WHERE LOWER(BTRIM(office_name)) = $1', [officeName.trim().toLowerCase()]);
    if (checkDup.rows.length > 0) {
      return res.status(400).json({ error: 'Rejection: A structural branch mapping this destination name is already registered.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await client.query('INSERT INTO public.offices (office_name, office_category) VALUES ($1, $2) RETURNING o_id', [officeName.trim(), officeCategory]);
      await syncOfficeRouteGroup(client, created.rows[0].o_id, officeCategory);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    broadcastIctConfiguration(req);
    res.status(201).json({ message: 'Office location added.' });
  } catch (err) {
    console.error("Office drop node registration exception:", err);
    res.status(500).json({ error: 'Failed execution query write offices sequence context.' });
  }
});

app.post('/api/login/resend-2fa', authLimiter, async (req, res) => {
  const userId = Number(req.body.userId);
  if (!Number.isInteger(userId) || userId < 1) return res.status(400).json({error:'A valid user is required.'});
  const last = twoFaResendTracker.get(userId) || 0;
  if (Date.now() - last < TWO_FA_RESEND_MS) return res.status(429).json({error:'Please wait before requesting another code.'});
  try {
    const result = await pool.query('SELECT u_id,uni_email,full_name,two_fa_enabled,is_active FROM public."User" WHERE public_id=$1',[userId]);
    const user = result.rows[0];
    if (!user || !user.is_active || !user.two_fa_enabled) return res.status(400).json({error:'A 2FA challenge is not available.'});
    const code = newTwoFaCode();
    const expiresAt = twoFaExpiry();
    await pool.query('UPDATE public."User" SET two_fa_code=$1,two_fa_code_expires=$2,two_fa_attempts=0 WHERE u_id=$3',[code,expiresAt,user.u_id]);
    await sendSystemEmail(user.uni_email,'BSU-Trace Login Verification',`Your new 2FA verification code is: ${code}. Do not share it.`);
    twoFaResendTracker.set(userId,Date.now());
    res.json({message:'A new verification code was sent.',two_fa_expires_at:expiresAt.toISOString(),resend_after_seconds:60});
  } catch (error) { console.error('Resend 2FA Error:',error); res.status(500).json({error:'Unable to resend verification code.'}); }
});

// ICT-only infrastructure maintenance. Foreign-key constraints deliberately
// protect departments/offices that are already used by accounts or routes.
app.put('/api/departments/:id', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error: 'ICT administrator access required.'});
  const name = String(req.body.departmentName || '').trim();
  if (!name) return res.status(400).json({error: 'Department name is required.'});
  try { const r = await pool.query('UPDATE public.department SET department_name=$1 WHERE d_id=$2 RETURNING d_id', [name, req.params.id]); if (!r.rowCount) return res.status(404).json({error:'Department not found.'}); broadcastIctConfiguration(req); res.json({message:'Department updated.'}); }
  catch (e) { res.status(e.code === '23505' ? 409 : 500).json({error: e.code === '23505' ? 'That department already exists.' : 'Unable to update department.'}); }
});
app.delete('/api/departments/:id', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error: 'ICT administrator access required.'});
  try { const r = await pool.query('DELETE FROM public.department WHERE d_id=$1 RETURNING d_id', [req.params.id]); if (!r.rowCount) return res.status(404).json({error:'Department not found.'}); broadcastIctConfiguration(req); res.json({message:'Department deleted.'}); }
  catch (e) { res.status(e.code === '23503' ? 409 : 500).json({error: e.code === '23503' ? 'This department is still assigned to an account.' : 'Unable to delete department.'}); }
});
app.put('/api/offices/:id', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error: 'ICT administrator access required.'});
  const name = String(req.body.officeName || '').trim();
  const category = String(req.body.officeCategory ?? '').trim() || null;
  if (!name) return res.status(400).json({error: 'Office name is required.'});
  if (category && category.length > 150) return res.status(400).json({error: 'Office category must be 150 characters or fewer.'});
  try {
    const duplicate = await pool.query('SELECT o_id FROM public.offices WHERE LOWER(BTRIM(office_name)) = $1 AND o_id <> $2', [name.toLowerCase(), req.params.id]);
    if (duplicate.rowCount) return res.status(409).json({error: 'That office already exists.'});
    const client = await pool.connect();
    let r;
    try {
      await client.query('BEGIN');
      const previous = await client.query('SELECT office_category FROM public.offices WHERE o_id=$1 FOR UPDATE', [req.params.id]);
      r = await client.query('UPDATE public.offices SET office_name=$1, office_category=$2 WHERE o_id=$3 RETURNING o_id', [name, category, req.params.id]);
      if (r.rowCount) await syncOfficeRouteGroup(client, r.rows[0].o_id, category, previous.rows[0]?.office_category);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    if (!r.rowCount) return res.status(404).json({error:'Office not found.'});
    broadcastIctConfiguration(req);
    res.json({message:'Office and category updated.'});
  }
  catch (e) { res.status(e.code === '23505' ? 409 : 500).json({error: e.code === '23505' ? 'That office already exists.' : 'Unable to update office.'}); }
});
app.delete('/api/offices/:id', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 5) return res.status(403).json({error: 'ICT administrator access required.'});
  try { const r = await pool.query('DELETE FROM public.offices WHERE o_id=$1 RETURNING o_id', [req.params.id]); if (!r.rowCount) return res.status(404).json({error:'Office not found.'}); broadcastIctConfiguration(req); res.json({message:'Office deleted.'}); }
  catch (e) { res.status(e.code === '23503' ? 409 : 500).json({error: e.code === '23503' ? 'This office is still referenced by an account, route, or document.' : 'Unable to delete office.'}); }
});

// ==========================================
// 4. FETCH PROCESS TYPES (WORKFLOWS) ENDPOINT
// ==========================================
require('./documentCategoryRoutes')(app, pool, requireAuth);
require('./officeWorkflowRoutes')(app, pool, requireAuth);
require('./documentCollaborationRoutes')(app, pool, requireAuth);

// ==========================================
// 5. FETCH USER DOCUMENTS ENDPOINT
// ==========================================
require('./officeDocumentReadRoutes')(app, pool, requireAuth);

// ==========================================
// 9. REAL-TIME POSTGRESQL NOTIFICATION LISTENER
// ==========================================
const initDatabaseListener = async () => {
  let client;
  let reconnectScheduled = false;
  const reconnect = (error) => {
    if (reconnectScheduled) return;
    reconnectScheduled = true;
    console.error('Document email listener disconnected. Reconnecting in 5 seconds:', error);
    if (client) client.release(true);
    setTimeout(initDatabaseListener, 5000);
  };
  try {
    client = await pool.connect();
    client.on('error', reconnect);
    client.on('end', () => reconnect(new Error('Database connection closed.')));
    await client.query('LISTEN document_status_email_channel');
    console.log('Successfully listening to database channel: document_status_email_channel');

    client.on('notification', async (msg) => {
      if (msg.channel === 'document_status_email_channel') {
        try {
          const payload = JSON.parse(msg.payload); // Contains { ini_id, s_id }
          const { ini_id, s_id } = payload;

          // STRICT FILTER: Only proceed if status is 4 (Action Required) or 5 (Completed)
          if (s_id !== 4 && s_id !== 5) {
            return; 
          }

          console.log(`🔔 Received strict DB trigger payload: Document ID ${ini_id}, Status ID ${s_id}`);

          const query = `
            SELECT 
              i.title, 
              u.uni_email, 
              u.full_name, 
              s.current_status
            FROM public.initial_document i
            JOIN public."User" u ON i.u_id = u.u_id
            JOIN public.processed_document pd ON i.ini_id = pd.ini_id
            JOIN public.status s ON pd.s_id = s.s_id
            WHERE i.ini_id = $1 AND pd.s_id = $2
            ORDER BY pd.pd_id DESC
            LIMIT 1;
          `;
          
          const result = await pool.query(query, [ini_id, s_id]);

          if (result.rows.length > 0) {
            const { title, uni_email, full_name, current_status } = result.rows[0];

            let bodyText = '';
            
            if (s_id === 4) { // Action Required / Halted
              bodyText = `Your document "${title}" requires your immediate attention. It has been marked as "Action Required" / Halted. Please check the administrative remarks frame to complete any necessary structural file revisions and re-submit.`;
            } else if (s_id === 5) { // Completed
              bodyText = `Great news! Your document "${title}" has finished its entire institutional verification sequence and is now officially finalized and marked as "Completed".`;
            }

            // Fire via your local nodemailer transporter utility
            await sendTrackingAlertEmail(uni_email, full_name, title, current_status, bodyText);
          } else {
            console.log(`⚠️ Database lookup returned 0 rows for Document ID ${ini_id} with Status ID ${s_id}. Verification skipped.`);
          }
        } catch (err) {
          console.error('Error processing database notification payload:', err);
        }
      }
    });

  } catch (error) {
    reconnect(error);
  }
};

// ==========================================
// 9.1 FETCH USER NOTIFICATIONS ENDPOINT
// ==========================================
app.get('/api/notifications/:userId/:roleId/:officeId', requireAuth, async (req, res) => {
  const userId = req.user.u_id;
  const roleId = Number(req.user.a_id);
  const officeId = req.user.o_id || 0;

  try {
    const jobs = [pool.query(`SELECT h.public_id AS id,i.public_id AS ini_id,i.title AS doc_title,
      h.action_type AS action_type,o.office_name,
      CASE WHEN h.legacy_manila_wall_time THEN h.action_timestamp-INTERVAL '8 hours' ELSE h.action_timestamp END AS time
      FROM public.office_action_history h JOIN public.initial_document i USING(ini_id)
      LEFT JOIN public.offices o ON h.o_id=o.o_id
      WHERE i.u_id=$1 OR EXISTS (SELECT 1 FROM public.document_collaborators dc WHERE dc.ini_id=i.ini_id AND dc.user_id=$1)
      ORDER BY h.history_id DESC LIMIT 30`,[userId])];
    jobs.push([2,3,4].includes(roleId) && officeId ? pool.query(`SELECT h.public_id AS id,i.public_id AS ini_id,i.title AS doc_title,
      h.action_type AS action_type,o.office_name,
      CASE WHEN h.legacy_manila_wall_time THEN h.action_timestamp-INTERVAL '8 hours' ELSE h.action_timestamp END AS time
      FROM public.office_action_history h JOIN public.initial_document i USING(ini_id)
      LEFT JOIN public."User" actor ON h.u_id=actor.u_id
      LEFT JOIN public.offices o ON actor.o_id=o.o_id
      WHERE h.o_id=$1 AND (i.submission_office_id=$1 OR EXISTS
        (SELECT 1 FROM public.processed_document pd WHERE pd.ini_id=i.ini_id AND pd.current_office_id=$1))
      ORDER BY h.history_id DESC LIMIT 30`,[officeId]) : Promise.resolve({rows:[]}));
    jobs.push(pool.query(`SELECT su.update_id,b.public_id AS booking_id,b.booking_type,b.purpose,
      su.new_status,su.notification_message,to_char(su.created_at,'YYYY-MM-DD"T"HH24:MI:SS') AS time
      FROM public.booking_status_updates su JOIN public.bookings b USING(booking_id)
      WHERE b.u_id=$1 ORDER BY su.update_id DESC LIMIT 30`,[userId]));
    jobs.push(roleId === 4 ? pool.query(`SELECT b.public_id AS booking_id,b.booking_type,b.purpose,
      to_char(b.created_at,'YYYY-MM-DD"T"HH24:MI:SS') AS time,u.full_name
      FROM public.bookings b JOIN public."User" u ON b.u_id=u.u_id
      ORDER BY b.booking_id DESC LIMIT 30`) : Promise.resolve({rows:[]}));
    const [personal, office, requestUpdates, incomingRequests] = await Promise.all(jobs);
    const documentNotice = (row, category) => {
      const action = row.action_type || 'Document updated';
      let title = action;
      let message = `"${row.doc_title}" was updated at ${row.office_name || 'an office'}.`;
      if (action.startsWith('Ad-Hoc Incoming:')) {
        const source = action.slice('Ad-Hoc Incoming:'.length).trim() || 'another office';
        if (category === 'personal') {
          title = 'Document sent for ad hoc verification';
          message = `"${row.doc_title}" was routed from ${source} to ${row.office_name || 'another office'} for ad hoc verification.`;
        } else {
          title = 'Document routed to your office';
          message = `"${row.doc_title}" was routed to your office by ${source} for ad hoc verification.`;
        }
      } else if (action.startsWith('Ad-Hoc Returned:')) {
        const source = action.slice('Ad-Hoc Returned:'.length).trim() || 'the verifying office';
        if (category === 'personal') {
          title = 'Ad hoc verification completed';
          message = `"${row.doc_title}" finished verification at ${source} and returned to ${row.office_name || 'the requesting office'} for processing.`;
        } else {
          title = 'Document returned to your office';
          message = `"${row.doc_title}" finished verification at ${source} and returned to your office for processing.`;
        }
      } else if (action.startsWith('Halted:')) {
        title = 'Processing halted';
        const source = action.slice('Halted:'.length).trim();
        if (category === 'personal') {
          message = `"${row.doc_title}" needs correction. Processing at ${row.office_name || 'the requesting office'} has been paused.`;
        } else {
          message = `"${row.doc_title}" needs correction. It was sent back by ${source.startsWith('Document ') ? 'another office' : source || 'another office'} and processing at your office has been halted.`;
        }
      } else if (action.startsWith('Sent Back for Revision:')) {
        title = 'Needs correction';
        message = `"${row.doc_title}" was returned for correction by ${row.office_name || 'an office'}.`;
      }
      return {id:`doc-${row.id}`,ini_id:row.ini_id,title,message,time:row.time,category,categories:[category]};
    };
    const alerts = personal.rows
      .filter(row => row.action_type !== 'Ad-Hoc Detour Routed')
      .map(row => documentNotice(row,'personal'));
    if (office) alerts.push(...office.rows.map(row => documentNotice(row,'work')));
    alerts.push(...requestUpdates.rows.map(row => ({
      id:`booking-update-${row.update_id}`,booking_id:row.booking_id,category:'personal',
      title:`${row.booking_type} request ${row.new_status?.toLowerCase() || 'updated'}`,
      message:row.notification_message || `Your ${row.booking_type?.toLowerCase()} request has been updated.`,time:row.time
    })));
    if (incomingRequests) alerts.push(...incomingRequests.rows.map(row => ({
      id:`booking-new-${row.booking_id}`,booking_id:row.booking_id,category:'requests',
      title:`New ${row.booking_type?.toLowerCase()} request`,
      message:`${row.full_name} submitted a request: ${row.purpose || 'No purpose provided'}.`,time:row.time
    })));
    const epoch = value => {
      const time = String(value || '');
      return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(time) ? time : `${time}+08:00`) || 0;
    };
    const unique = new Map();
    for (const alert of alerts) {
      const previous = unique.get(alert.id);
      if (previous) previous.categories = [...new Set([...(previous.categories || [previous.category]), ...(alert.categories || [alert.category])])];
      else unique.set(alert.id,alert);
    }
    const feed = [...unique.values()].sort((a,b) => epoch(b.time)-epoch(a.time));
    res.json(feed.slice(0,80));
  } catch (err) {
    console.error("Notification pull error:", err);
    res.status(500).json({error:'Unable to load notifications.'});
  }
});

// ==========================================
// 10. CHAT: FETCH DOCUMENT CHANNELS ENDPOINT
// ==========================================
const resolveChatDocument = async (publicId, user) => {
  return resolveChatDocumentAccess(pool, publicId, user);
};

const resolveChatRoom = async (publicId, user) => {
  return resolveChatRoomAccess(pool, publicId, user);
};

app.get('/api/chat/document-channels/:iniId', requireAuth, async (req, res) => {
  const { iniId } = req.params;
  try {
    const context = await resolveChatDocument(iniId, req.user);
    if (!context) return res.status(404).json({error:'Document conversation not found.'});
    const docStepsQuery = `
      SELECT pd_id, s_id, current_office_id, next_office_id, time_in, time_out, is_adhoc, adhoc_return_office_id 
      FROM public.processed_document 
      WHERE ini_id = $1 
      ORDER BY pd_id ASC;
    `;
    const stepsResult = await pool.query(docStepsQuery, [context.ini_id]);
    const steps = stepsResult.rows;

    if (steps.length === 0) {
      return res.json([]);
    }

    const officeChannels = {};
    const now = new Date();

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const officeId = step.current_office_id;
      
      if (!officeChannels[officeId]) {
        officeChannels[officeId] = { officeId, isLocked: true, statusMessage: 'Read-Only Archive' };
      }

      const isLastStep = (i === steps.length - 1);

      if (isLastStep) {
        if (step.time_out === null) {
          officeChannels[officeId].isLocked = false;
          officeChannels[officeId].statusMessage = 'Active Connection';
        } else {
          if (step.s_id === 4 || step.s_id === 5) {
            const checkoutTime = new Date(step.time_out);
            const hoursElapsed = (now - checkoutTime) / (1000 * 60 * 60);

            if (hoursElapsed <= 24) {
              officeChannels[officeId].isLocked = false;
              officeChannels[officeId].statusMessage = `Interactive Grace Period (${Math.ceil(24 - hoursElapsed)}h remaining)`;
            } else {
              officeChannels[officeId].isLocked = true;
              officeChannels[officeId].statusMessage = 'Closed (Grace Period Expired)';
            }
          } else {
            const lookAheadNextStep = steps.find(s => s.current_office_id === step.next_office_id && s.pd_id > step.pd_id);
            
            if (lookAheadNextStep && lookAheadNextStep.time_in !== null) {
              officeChannels[officeId].isLocked = true;
              officeChannels[officeId].statusMessage = 'Read-Only Archive (Received by next station)';
            } else if (step.next_office_id) {
              officeChannels[officeId].isLocked = false;
              officeChannels[officeId].statusMessage = 'Active Connection (In Transit)';
            }
          }
        }

        if (step.is_adhoc && step.time_out === null) {
          const primaryOfficeId = step.adhoc_return_office_id;
          if (officeChannels[primaryOfficeId]) {
            officeChannels[primaryOfficeId].isLocked = false;
            officeChannels[primaryOfficeId].statusMessage = 'Active Connection (Awaiting Detour Return)';
          }
        }
      }
    }

    const finalChannels = [];
    for (const oId of Object.keys(officeChannels)) {
      if (!context.can_view_all_channels && Number(oId) !== Number(req.user.o_id)) continue;
      const officeNameRes = await pool.query('SELECT office_name FROM public.offices WHERE o_id = $1', [parseInt(oId)]);
      
      // CHECK IF A CHAT ROOM ACTUALLY EXISTS AND HAS MESSAGES IN IT
      const checkRoom = await pool.query(
        `SELECT room_id FROM public.chat_rooms WHERE ini_id = $1 AND o_id = $2`,
        [context.ini_id, parseInt(oId)]
      );
      
      let hasChat = false;
      if (checkRoom.rows.length > 0) {
        const checkMessages = await pool.query(
          `SELECT COUNT(message_id)::int FROM public.chat_messages WHERE room_id = $1`,
          [checkRoom.rows[0].room_id]
        );
        hasChat = checkMessages.rows[0].count > 0;
      }

      finalChannels.push({
        officeId: parseInt(oId),
        officeName: officeNameRes.rows[0]?.office_name || `Office Station #${oId}`,
        isLocked: officeChannels[oId].isLocked,
        statusMessage: officeChannels[oId].statusMessage,
        hasChat: hasChat,
        canViewAllChannels: Boolean(context.can_view_all_channels),
        viewerRole: context.is_owner ? 'Submitter' : context.is_collaborator ? 'Collaborator' : 'Processing Office'
      });
    }

    res.json(finalChannels);
  } catch (err) {
    console.error("Error evaluating chat layout channel rules:", err);
    res.status(500).json({ error: 'Failed evaluating channel permission tables.' });
  }
});

// ==========================================
// 10.1 CHAT: GET OR CREATE ROOM ENDPOINT
// ==========================================
app.post('/api/chat/get-or-create-room', requireAuth, async (req, res) => {
  const { iniId, officeId } = req.body;
  try {
    const document = await resolveChatDocument(iniId, req.user);
    if (!document) return res.status(404).json({error:'Document conversation not found.'});
    const requestedOfficeId = Number(officeId);
    const mayChooseStation = Boolean(document.can_view_all_channels);
    if (!mayChooseStation && requestedOfficeId !== Number(req.user.o_id)) return res.status(403).json({error:'This office conversation is not available to your account.'});
    const station = await pool.query('SELECT 1 FROM public.processed_document WHERE ini_id=$1 AND current_office_id=$2 LIMIT 1',[document.ini_id,requestedOfficeId]);
    if (!station.rows.length) return res.status(404).json({error:'Office station not found in this document route.'});
    // Check if channel already exists to prevent duplicate tables instantiation
    let roomRes = await pool.query(
      'SELECT public_id FROM public.chat_rooms WHERE ini_id = $1 AND o_id = $2',
      [document.ini_id, requestedOfficeId]
    );

    if (roomRes.rows.length === 0) {
      roomRes = await pool.query(
        `INSERT INTO public.chat_rooms (ini_id, o_id, created_at) 
         VALUES ($1, $2, TIMEZONE('Asia/Manila', NOW())) RETURNING public_id`,
        [document.ini_id, requestedOfficeId]
      );
    }

    res.json({ roomId: roomRes.rows[0].public_id });
  } catch (err) {
    console.error("Error instantiating or resolving chat room nodes:", err);
    res.status(500).json({ error: 'Failed chat room assignment initialization query structural loops.' });
  }
});

// ==========================================
// 10.2 CHAT: FETCH ROOM MESSAGES ENDPOINT
// ==========================================
app.get('/api/chat/rooms/:roomId/messages', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  try {
    const room = await resolveChatRoom(roomId, req.user);
    if (!room) return res.status(404).json({error:'Conversation not found.'});
    const messagesQuery = `
      SELECT m.public_id AS message_id, cr.public_id AS room_id, u.public_id AS sender_id,
        m.message_text, m.sent_at, u.full_name as sender_name, sender_office.office_name AS sender_office_name,
        CASE WHEN m.sender_id=idoc.u_id THEN 'Submitter'
          WHEN EXISTS (SELECT 1 FROM public.document_collaborators dc WHERE dc.ini_id=cr.ini_id AND dc.user_id=m.sender_id) THEN 'Collaborator'
          WHEN u.o_id=cr.o_id THEN 'Processing Office'
          ELSE a.account_type END AS role_name
      FROM public.chat_messages m
      JOIN public.chat_rooms cr ON m.room_id=cr.room_id
      JOIN public.initial_document idoc ON idoc.ini_id=cr.ini_id
      JOIN public."User" u ON m.sender_id = u.u_id
      LEFT JOIN public.offices sender_office ON sender_office.o_id=u.o_id
      JOIN public.account a ON u.a_id = a.a_id
      WHERE m.room_id = $1
      ORDER BY m.sent_at ASC;
    `;
    const result = await pool.query(messagesQuery, [room.room_id]);
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching historical stream messages loop:", err);
    res.status(500).json({ error: 'Failed message log extraction routing block sequence.' });
  }
});

// ==========================================
// 10.3 CHAT: SEND MESSAGE ENDPOINT
// ==========================================
app.post('/api/chat/messages', requireAuth, chatLimiter, async (req, res) => {
  const { roomId, messageText } = req.body;
  const senderId = req.user.u_id;

  try {
    const text = String(messageText || '').trim();
    if (!text || text.length > 2000) return res.status(400).json({error:'Enter a message of up to 2,000 characters.'});
    const room = await resolveChatRoom(roomId, req.user);
    if (!room) return res.status(404).json({error:'Conversation not found.'});
    const result = await pool.query(
      `INSERT INTO public.chat_messages (room_id, sender_id, message_text, sent_at)
       VALUES ($1, $2, $3, TIMEZONE('Asia/Manila', NOW()))
       RETURNING public_id,message_text,sent_at`,
      [room.room_id, senderId, text]
    );
    
    const savedMessage = result.rows[0];

    // Query extra metadata required by the frontend feed
    const metaRes = await pool.query(
      `SELECT u.full_name as sender_name,sender_office.office_name AS sender_office_name,
        CASE WHEN u.u_id=idoc.u_id THEN 'Submitter'
          WHEN EXISTS (SELECT 1 FROM public.document_collaborators dc WHERE dc.ini_id=idoc.ini_id AND dc.user_id=u.u_id) THEN 'Collaborator'
          WHEN u.o_id=$3 THEN 'Processing Office'
          ELSE a.account_type END AS role_name
       FROM public."User" u
       LEFT JOIN public.offices sender_office ON sender_office.o_id=u.o_id
       JOIN public.account a ON u.a_id = a.a_id
       JOIN public.initial_document idoc ON idoc.ini_id=$2
       WHERE u.u_id = $1`,
      [senderId, room.ini_id, room.o_id]
    );

    const fullMessage = {
      message_id: savedMessage.public_id,
      room_id: room.public_id,
      sender_id: req.user.public_id,
      message_text: savedMessage.message_text,
      sent_at: savedMessage.sent_at,
      sender_name: metaRes.rows[0]?.sender_name || 'User',
      sender_office_name: metaRes.rows[0]?.sender_office_name || null,
      role_name: metaRes.rows[0]?.role_name || 'Staff'
    };

    // Broadcast instantly to anyone viewing this chat room
    io.to(`chat_room_${roomId}`).emit('new-chat-message', fullMessage);

    // Refresh unread state only for people who can participate in this document
    // instead of making every connected account query its chat directory.
    const participantUsers = await pool.query(`
      SELECT DISTINCT u.public_id
      FROM public."User" u
      JOIN public.initial_document idoc ON idoc.ini_id=$1
      WHERE u.u_id=idoc.u_id OR EXISTS (
        SELECT 1 FROM public.document_collaborators dc
        WHERE dc.ini_id=idoc.ini_id AND dc.user_id=u.u_id
      )
    `, [room.ini_id]);
    let chatAudience = io.to(`office_${room.o_id}`);
    participantUsers.rows.forEach(participant => { chatAudience = chatAudience.to(`user_${participant.public_id}`); });
    chatAudience.emit('chat-badge-updated');

    res.status(201).json(fullMessage);
  } catch (err) {
    console.error("Failed submitting secure message tracking block node:", err);
    res.status(500).json({ error: 'Structural breakdown committing message log row.' });
  }
});

// ==========================================
// 10.4 CHAT: FETCH ACTIVE DOCUMENTS DIRECTORY (OPTIMIZED)
// ==========================================
app.get('/api/chat/active-documents-directory', requireAuth, async (req, res) => {
  const userId = req.user.u_id;
  const roleId = req.user.a_id;

  try {
    let query = '';
    let params = [];

    if ([1,2,3,4].includes(Number(roleId))) {
      let officeId = null;
      if ([2,3,4].includes(Number(roleId))) {
      const userOfficeRes = await pool.query('SELECT o_id FROM public."User" WHERE u_id = $1', [userId]);
        officeId = userOfficeRes.rows[0]?.o_id || null;
      }

      query = `
        SELECT
          idoc.public_id AS ini_id, idoc.title, idoc.created_at, idoc.submission_office_id,
          (idoc.u_id = $1) AS "isPersonalSubmission",
          (idoc.u_id = $1) AS "isSubmitter",
          EXISTS (SELECT 1 FROM public.document_collaborators viewer_access
            WHERE viewer_access.ini_id=idoc.ini_id AND viewer_access.user_id=$1) AS "isCollaborator",
          ((idoc.u_id = $1) OR EXISTS (SELECT 1 FROM public.document_collaborators viewer_access
            WHERE viewer_access.ini_id=idoc.ini_id AND viewer_access.user_id=$1)) AS "canViewAllChannels",
          CASE WHEN idoc.u_id=$1 THEN 'Submitter'
            WHEN EXISTS (SELECT 1 FROM public.document_collaborators viewer_access
              WHERE viewer_access.ini_id=idoc.ini_id AND viewer_access.user_id=$1) THEN 'Collaborator'
            ELSE 'Processing Office' END AS "viewerRole",
          EXISTS (
            SELECT 1 FROM public.chat_rooms cr
            JOIN public.chat_messages cm ON cr.room_id = cm.room_id
            WHERE cr.ini_id = idoc.ini_id
          ) AS "hasAnyChat"
        FROM public.initial_document idoc
        JOIN LATERAL (
          SELECT pd.current_office_id,pd.s_id,pd.time_out FROM public.processed_document pd
          WHERE pd.ini_id=idoc.ini_id AND pd.is_returned_from_adhoc IS NOT TRUE
            AND ((pd.time_out IS NULL AND pd.s_id<>5) OR
              (pd.pd_id=(SELECT MAX(pd_id) FROM public.processed_document WHERE ini_id=idoc.ini_id)
                AND pd.time_out > NOW() - INTERVAL '24 hours' AND pd.s_id IN (4,5)))
          ORDER BY pd.pd_id DESC LIMIT 1
        ) active ON TRUE
        WHERE idoc.lifecycle_state <> 'cancelled' AND
          (idoc.u_id=$1 OR EXISTS (SELECT 1 FROM public.document_collaborators dc WHERE dc.ini_id=idoc.ini_id AND dc.user_id=$1)
          OR ($2::integer IS NOT NULL AND active.current_office_id=$2))
        ORDER BY idoc.ini_id DESC;
      `;
      params = [userId, officeId];
    } else {
      return res.json([]);
    }

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error("Error compiling active chat directory:", err);
    res.status(500).json({ error: 'Failed extraction of operational document parameters directory loops.' });
  }
});

// ==========================================
// 11. INVENTORY: FETCH ALL ITEMS ENDPOINT
// ==========================================
app.get('/api/resources/inventory', async (req, res) => {
  try {
    const query = `
      SELECT 
        ad.asd_id, 
        ad.asset_name, 
        ad.quantity as capacity,
        (ad.quantity - COALESCE(
          (SELECT SUM(qty_borrowed) FROM public.equipment_ledgers el 
           WHERE el.asd_id = ad.asd_id AND el.status = 'Borrowed'), 0
        )) as current_stock
      FROM public.asset_details ad 
      WHERE ad.ast_id = 3
      ORDER BY ad.asd_id ASC
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to grab inventory quantities" });
  }
});

// ==========================================
// 11.1 INVENTORY: PROCESS LENDING ENDPOINT
// ==========================================
app.post('/api/resources/inventory/lend', requireAuth, async (req, res) => {
  const { asd_id, requestorName, department, purpose, quantityNeeded, duration } = req.body;
  try {
    const quantity = Number(quantityNeeded);
    const hours = Number(duration);
    if (!Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(hours) || hours <= 0 ||
        !String(requestorName || '').trim() || !String(department || '').trim() || !String(purpose || '').trim()) {
      return res.status(400).json({ error: 'Enter a requestor, department, purpose, positive duration, and whole-number quantity.' });
    }
    // Basic validation to prevent borrowing more than exists
    const stockCheck = await pool.query(`
      SELECT (quantity - COALESCE((SELECT SUM(qty_borrowed) FROM public.equipment_ledgers WHERE asd_id = $1 AND status = 'Borrowed'), 0)) as current_stock 
      FROM public.asset_details WHERE asd_id = $1
    `, [asd_id]);
    
    if (!stockCheck.rows.length) return res.status(404).json({ error: 'Inventory item not found.' });
    if (Number(stockCheck.rows[0].current_stock) < quantity) {
      return res.status(400).json({ error: "Not enough current stock available for this request." });
    }

    await pool.query(`
      INSERT INTO public.equipment_ledgers (asd_id, requestor_name, department, purpose, qty_borrowed, expected_return, status, processed_by)
      VALUES ($1, $2, $3, $4, $5, TIMEZONE('Asia/Manila', NOW()) + interval '1 hour' * $6, 'Borrowed', $7)
    `, [asd_id, requestorName.trim(), department.trim(), purpose.trim(), quantity, hours, req.user.u_id]);
    broadcastResourceUpdate(req);
    res.json({ message: "Equipment successfully logged as borrowed." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to process lending transaction." });
  }
});

// ==========================================
// 11.2 INVENTORY: PROCESS RETURN ENDPOINT
// ==========================================
app.post('/api/resources/inventory/return', requireAuth, async (req, res) => {
  const { asd_id, logId, requestorName, quantityReturned, isDamaged, damageNotes } = req.body;
  try {
    const quantity = Number(quantityReturned);
    if (!Number.isInteger(quantity) || quantity < 1 || !String(requestorName || '').trim()) {
      return res.status(400).json({ error: 'Enter the requestor and a whole-number return quantity.' });
    }
    const activeLog = await pool.query(`
      SELECT log_id, qty_borrowed FROM public.equipment_ledgers
      WHERE asd_id = $1 AND LOWER(requestor_name) = LOWER($2) AND status = 'Borrowed'
        AND ($3::text IS NULL OR public_id::text = $3::text)
      ORDER BY borrowed_at ASC LIMIT 1
    `, [asd_id, requestorName, logId || null]);

    if (activeLog.rows.length === 0) {
      return res.status(404).json({ error: "No active borrowing record found for this requestor and item." });
    }
    if (quantity !== Number(activeLog.rows[0].qty_borrowed)) {
      return res.status(400).json({ error: `This borrowing record has ${activeLog.rows[0].qty_borrowed} units. Return that full quantity to close it.` });
    }

    // Determine values to inject based on the boolean flag
    const condition = isDamaged ? 'Damaged' : 'Good';
    const notes = isDamaged ? damageNotes : null;

    await pool.query(`
      UPDATE public.equipment_ledgers 
      SET status = 'Returned', returned_at = TIMEZONE('Asia/Manila', NOW()), processed_by = $1,
          condition_on_return = $3, damage_notes = $4
      WHERE log_id = $2
    `, [req.user.u_id, activeLog.rows[0].log_id, condition, notes]);
    broadcastResourceUpdate(req);
    res.json({ message: "Equipment return successfully logged. Stock replenished." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to process return transaction." });
  }
});

// ==========================================
// 11.3 ASSETS: FETCH ALL MASTER ASSETS ENDPOINT
// ==========================================
app.get('/api/resources/assets', async (req, res) => {
  try {
    const query = `
      SELECT ad.asd_id, ad.asset_name, ad.quantity, ad.is_active, at.asset_type, at.ast_id,
      (
        SELECT CASE
          WHEN NOT ad.is_active THEN 'Unavailable'
          WHEN EXISTS (
            SELECT 1 FROM public.asset_blackouts ab 
            WHERE ab.asd_id = ad.asd_id AND TIMEZONE('Asia/Manila', NOW()) BETWEEN ab.start_time AND ab.end_time
          ) THEN 'Maintenance'
          WHEN EXISTS (
            SELECT 1 FROM public.bookings b
            JOIN public.gm_requirements gm ON b.booking_id = gm.booking_id
            WHERE gm.asd_id = ad.asd_id AND b.status IN ('Confirmed','Approved','Ongoing','Delayed','Rescheduled','Resource Reassigned')
            AND b.reservation_date = (TIMEZONE('Asia/Manila', NOW()))::date
            AND (TIMEZONE('Asia/Manila', NOW()))::time BETWEEN gm.start_time AND gm.end_time
          ) THEN 'Occupied'
          WHEN EXISTS (
            SELECT 1 FROM public.bookings b
            JOIN public.vehicle_requirements vr ON b.booking_id = vr.booking_id
            WHERE vr.asd_id = ad.asd_id AND b.status IN ('Confirmed','Approved','Ongoing','Delayed','Rescheduled','Resource Reassigned')
            AND b.reservation_date = (TIMEZONE('Asia/Manila', NOW()))::date
            AND (TIMEZONE('Asia/Manila', NOW()))::time BETWEEN vr.pick_up_time AND vr.drop_off_time
          ) THEN 'Occupied'
          ELSE 'Available'
        END
      ) as current_status
      FROM public.asset_details ad
      JOIN public.asset_type at ON ad.ast_id = at.ast_id
      ORDER BY ad.asd_id ASC
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching master assets:", err);
    res.status(500).json({ error: "Failed to load institutional assets" });
  }
});

// ==========================================
// 11.4 ASSETS: FETCH SPECIFIC ASSET SCHEDULE ENDPOINT
// ==========================================
app.get('/api/resources/assets/:id/schedule', async (req, res) => {
  const { id } = req.params;
  try {
    const query = `
      SELECT b.reservation_date, b.purpose, b.status, u.full_name as requestor,
             COALESCE(gm.start_time, vr.pick_up_time) as start_time,
             COALESCE(gm.end_time, vr.drop_off_time) as end_time
      FROM public.bookings b
      JOIN public."User" u ON b.u_id = u.u_id
      LEFT JOIN public.gm_requirements gm ON b.booking_id = gm.booking_id AND gm.asd_id = $1
      LEFT JOIN public.vehicle_requirements vr ON b.booking_id = vr.booking_id AND vr.asd_id = $1
      WHERE (gm.asd_id = $1 OR vr.asd_id = $1) 
      AND b.status IN ('Confirmed','Approved','Ongoing','Delayed','Rescheduled','Resource Reassigned')
      AND b.reservation_date >= (TIMEZONE('Asia/Manila', NOW()))::date
      ORDER BY b.reservation_date ASC, start_time ASC
    `;
    const result = await pool.query(query, [id]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch schedule." });
  }
});

// ==========================================
// 11.5 ASSETS: EDIT ASSET ENDPOINT
// ==========================================
app.put('/api/resources/assets/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { assetName, quantity } = req.body;
  try {
    await pool.query(
      `UPDATE public.asset_details SET asset_name = $1, quantity = $2 WHERE asd_id = $3`,
      [assetName.trim(), parseInt(quantity), id]
    );
    res.json({ message: 'Asset updated successfully' });
  } catch (err) {
    res.status(500).json({ error: "Failed to update asset" });
  }
});

// ==========================================
// 11.6 ASSETS: DELETE ASSET ENDPOINT
// ==========================================
app.delete('/api/resources/assets/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query(`DELETE FROM public.asset_details WHERE asd_id = $1`, [id]);
    res.json({ message: 'Asset deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: "Cannot delete asset. It may be tied to existing historical records." });
  }
});

// ==========================================
// 11.7 ASSETS: ADD NEW MASTER ASSET ENDPOINT
// ==========================================
app.post('/api/resources/assets', requireAuth, async (req, res) => {
  const { assetName, assetTypeId, quantity } = req.body;
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO access required.'});
  if (typeof assetName !== 'string' || !assetName.trim() || ![1,2,3].includes(Number(assetTypeId)) || !Number.isInteger(Number(quantity)) || Number(quantity)<1) {
    return res.status(400).json({error:'Enter a name, a facility/equipment type, and a positive whole-number quantity. Register vehicles separately.'});
  }
  try {
    // Note: assetTypeId maps to ast_id (1: Room, 2: Gym, 3: Furniture/Equipment, 4: Vehicle)
    await pool.query(
      `INSERT INTO public.asset_details (ast_id, asset_name, quantity) VALUES ($1, $2, $3)`,
      [parseInt(assetTypeId), assetName.trim(), parseInt(quantity) || 1]
    );
    broadcastResourceUpdate(req);
    res.status(201).json({ message: 'Institutional Asset successfully registered!' });
  } catch (err) {
    console.error("Error adding asset:", err);
    res.status(500).json({ error: "Failed to register new asset to the database" });
  }
});

// ==========================================
// 11.8 ASSETS: FETCH ALL BLACKOUTS ENDPOINT
// ==========================================
app.get('/api/resources/blackouts', async (req, res) => {
  try {
    // JOIN added so the frontend gets the asset_name directly
    const query = `
      SELECT ab.*, ad.asset_name, d.full_name AS driver_name
      FROM public.asset_blackouts ab
      LEFT JOIN public.asset_details ad ON ab.asd_id = ad.asd_id
      LEFT JOIN public.resource_drivers d ON ab.driver_id = d.driver_id
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch blackout records." });
  }
});

// ==========================================
// 11.9 ASSETS: CREATE NEW BLACKOUT ENDPOINT
// ==========================================
app.post('/api/resources/blackouts', requireAuth, async (req, res) => {
  res.status(410).json({error:'Use the schedule block form so approved and pending requests are checked before a block is saved.'});
});

// ==========================================
// 12. BOOKINGS: FETCH CALENDAR EVENTS ENDPOINT
// ==========================================
require('./resourceSchedulingRoutes')(app, pool, requireAuth);
app.get('/api/decision-support/offices', requireAuth, async (req, res) => {
  try {
    const raw = String(req.query.ids || '').split(',').filter(Boolean);
    if (!raw.length || raw.length > 50 || raw.some(id => !/^[1-9]\d*$/.test(id) || Number(id) > 2147483647)) {
      return res.status(400).json({error: 'Provide up to 50 valid office IDs.'});
    }
    const {getOfficeSignals} = require('./decisionSupport');
    res.json(await getOfficeSignals(pool, [...new Set(raw.map(Number))]));
  } catch (error) {
    console.error('Office decision support failed:', error);
    res.status(500).json({error: 'Unable to load office processing signals.'});
  }
});
require('./resourceAdminRoutes')(app, pool, requireAuth);

app.get('/api/resources/my-requests', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.public_id AS booking_id, b.booking_type, to_char(b.reservation_date,'YYYY-MM-DD') AS reservation_date,
             b.purpose, CASE WHEN b.status = 'Reserved' THEN 'Pending' WHEN b.status = 'Confirmed' THEN 'Approved' ELSE b.status END AS status,
             b.department, b.created_at, b.updated_at, u.full_name AS requestor,
             COALESCE(gm.start_time, vr.pick_up_time)::text AS start_time,
             COALESCE(gm.end_time, vr.drop_off_time)::text AS end_time,
             COALESCE((SELECT string_agg(a.asset_name, ', ' ORDER BY a.asset_name) FROM public.booking_facilities bf JOIN public.asset_details a USING(asd_id) WHERE bf.booking_id=b.booking_id),ad.asset_name) AS asset_name, vr.destination, vr.passenger_count, vr.official_passengers,
             vr.vehicle_to_be_used, vr.designated_driver, vr.plate_number, vr.license_number,
             vr.prepared_by_name, vr.prepared_by_position,
             vr.recommending_approval_name, vr.recommending_approval_position,
             st.service_type AS trip_type, gm.expected_attendees, gm.request_details,
             latest_update.reason AS latest_update_reason,
             latest_update.notification_message AS latest_notification,
             latest_update.created_at AS latest_update_at
      FROM public.bookings b
      JOIN public."User" u ON b.u_id = u.u_id
      LEFT JOIN public.gm_requirements gm ON b.booking_id = gm.booking_id
      LEFT JOIN public.vehicle_requirements vr ON b.booking_id = vr.booking_id
      LEFT JOIN public.service_type st ON vr.sv_id = st.sv_id
      LEFT JOIN public.asset_details ad ON (gm.asd_id = ad.asd_id OR vr.asd_id = ad.asd_id)
      LEFT JOIN LATERAL (
        SELECT reason,notification_message,created_at FROM public.booking_status_updates
        WHERE booking_id=b.booking_id ORDER BY created_at DESC LIMIT 1
      ) latest_update ON true
      WHERE b.u_id = $1
      ORDER BY b.created_at DESC, b.booking_id DESC
    `, [req.user.u_id]);
    res.json(result.rows);
  } catch (err) {
    console.error('Error loading personal facility requests:', err);
    res.status(500).json({ error: 'Failed to load submitted facility requests.' });
  }
});

app.get('/api/resources/bookings', requireAuth, async (req, res) => {
  try {
    const query = `
      SELECT b.public_id AS booking_id, b.booking_type, to_char(b.reservation_date,'YYYY-MM-DD') AS reservation_date, b.purpose,
             CASE WHEN b.status = 'Reserved' THEN 'Pending' WHEN b.status = 'Confirmed' THEN 'Approved' ELSE b.status END AS status, u.full_name,
             gm.start_time as gm_start, gm.end_time as gm_end,
             vr.pick_up_time as vr_start, vr.drop_off_time as vr_end, vr.destination,
             COALESCE((SELECT string_agg(a.asset_name, ', ' ORDER BY a.asset_name) FROM public.booking_facilities bf JOIN public.asset_details a USING(asd_id) WHERE bf.booking_id=b.booking_id),ad.asset_name) AS asset_name
      FROM public.bookings b
      JOIN public."User" u ON b.u_id = u.u_id
      LEFT JOIN public.gm_requirements gm ON b.booking_id = gm.booking_id
      LEFT JOIN public.vehicle_requirements vr ON b.booking_id = vr.booking_id
      LEFT JOIN public.asset_details ad ON (gm.asd_id = ad.asd_id OR vr.asd_id = ad.asd_id)
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error("Error pulling calendar events:", err);
    res.status(500).json({ error: "Failed to load calendar reservation entries" });
  }
});

// ==========================================
// 12.1 BOOKINGS: CREATE RESERVATION ENDPOINT
// ==========================================
app.post('/api/resources/book', requireAuth, async (req, res) => {
  const { 
    bookingType, assetName, assetNames, reservationDate, purpose, department,
    startTime, endTime, expectedAttendees, intendedDates, facilityDetails,
    destination, officialPassengers, serviceTypeId, pickUpTime, dropOffTime,
    recommendingApprovalOfficeId, recommendingApprovalUserId,
    approvedByOfficeId, approvedByUserId
  } = req.body;

  let assignedSignatories;
  try {
    assignedSignatories = await resolveBookingSignatories(pool, req.user.u_id, {
      recommendingApprovalOfficeId, recommendingApprovalUserId,
      approvedByOfficeId, approvedByUserId
    });
  } catch (error) {
    console.error('Booking signatory lookup failed:', error);
    return res.status(500).json({ error: 'The assigned approvers could not be loaded.' });
  }
  if (!assignedSignatories?.requestedBy) return res.status(404).json({ error: 'Your account profile could not be loaded.' });

  const passengerNames = Array.isArray(officialPassengers)
    ? officialPassengers.map(name => typeof name === 'string' ? name.trim() : '') : [];
  if (bookingType === 'Vehicle') {
    if (!assignedSignatories.recommendingApproval) {
      return res.status(400).json({ error: 'Choose an available recommending signatory and office.' });
    }
    const requiredText = [department, purpose, destination];
    if (!requiredText.every(value => typeof value === 'string' && value.trim()) ||
        passengerNames.length === 0 || passengerNames.some(name => !name)) {
      return res.status(400).json({ error: 'Complete the travel details and official passenger names.' });
    }
    if (!['1', '2', '3'].includes(String(serviceTypeId))) {
      return res.status(400).json({ error: 'Choose a valid service type.' });
    }
    const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value);
    if (!validTime(pickUpTime) || !validTime(dropOffTime) || pickUpTime >= dropOffTime) {
      return res.status(400).json({ error: 'Provide valid travel times, with arrival after departure when both are required.' });
    }
  }

  const isFacility = bookingType === 'Room' || bookingType === 'Gymnasium';
  const selectedFacilities = isFacility ? (bookingType === 'Room' && assetNames !== undefined ? assetNames : [assetName]) : [];
  if (isFacility && (!Array.isArray(selectedFacilities) || !selectedFacilities.length || selectedFacilities.length > 50 ||
      selectedFacilities.some(name => typeof name !== 'string' || !name.trim()) || new Set(selectedFacilities).size !== selectedFacilities.length)) {
    return res.status(400).json({error:'Choose one or more distinct available rooms.'});
  }
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  const dates = isFacility ? intendedDates : [reservationDate];
  let details = null;
  if (isFacility) {
    if (!assignedSignatories.recommendingApproval || !assignedSignatories.approvedBy) {
      return res.status(400).json({ error: 'Choose an available recommending signatory and final signatory.' });
    }
    if (!Array.isArray(dates) || dates.length === 0 || !dates.every(validDate) || new Set(dates).size !== dates.length) {
      return res.status(400).json({error: 'Provide unique, valid intended dates of use.'});
    }
    const validTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (!validTime(startTime) || !validTime(endTime) || startTime >= endTime ||
        !Number.isInteger(Number(expectedAttendees)) || Number(expectedAttendees) < 1 || Number(expectedAttendees) > 99999) {
      return res.status(400).json({error: 'Provide valid start/end times and an expected attendance from 1 to 99,999.'});
    }
    if (!facilityDetails || typeof facilityDetails !== 'object' || Array.isArray(facilityDetails) ||
        typeof department !== 'string' || !department.trim()) {
      return res.status(400).json({error: 'Complete the facility request details and requesting office.'});
    }
    details = {};
    const groups = {
      purposes: ['Seminar/Training', 'Meeting', 'Special Class/Class Activity', 'Acquaintance', 'Presentation', 'Others'],
      participants: ['Faculty', 'Student', 'External Partners', 'Staff', 'Parents', 'Others'],
      miscellaneous: ['Basic Sound System', 'Operator', 'Maintenance Personnel', 'Others']
    };
    for (const [key, options] of Object.entries(groups)) {
      const selected = facilityDetails[key] ?? [];
      if (!Array.isArray(selected) || (key !== 'miscellaneous' && !selected.length) || selected.some(value => !options.includes(value))) {
        return res.status(400).json({error: `Choose valid ${key}.`});
      }
      details[key] = [...new Set(selected)];
      if (selected.includes('Others')) {
        const other = facilityDetails[`${key}Other`];
        if (typeof other !== 'string' || !other.trim()) return res.status(400).json({error: `Specify other ${key}.`});
        details[`${key}Other`] = other.trim();
      }
    }
    for (const key of ['personInChargeName', 'personInChargePosition']) {
      if (typeof facilityDetails[key] !== 'string' || !facilityDetails[key].trim()) {
        return res.status(400).json({error: 'Complete the person-in-charge name and position.'});
      }
      details[key] = facilityDetails[key].trim();
    }
    details.requestedByName = assignedSignatories.requestedBy.name;
    details.requestedByPosition = assignedSignatories.requestedBy.position;
    details.requestedByUserId = assignedSignatories.requestedBy.userId;
    details.reviewedByName = assignedSignatories.recommendingApproval.name;
    details.reviewedByPosition = assignedSignatories.recommendingApproval.position;
    details.reviewedByUserId = assignedSignatories.recommendingApproval.userId;
    details.approvedByName = assignedSignatories.approvedBy.name;
    details.approvedByPosition = assignedSignatories.approvedBy.position;
    details.approvedByUserId = assignedSignatories.approvedBy.userId;
    if (facilityDetails.remarks != null && typeof facilityDetails.remarks !== 'string') {
      return res.status(400).json({error: 'Remarks must be text.'});
    }
    details.remarks = (facilityDetails.remarks || '').trim();
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockSchedule(client);

    const assetRes = isFacility
      ? await client.query('SELECT asd_id,asset_name FROM public.asset_details WHERE ast_id=$1 AND is_active=true AND asset_name=ANY($2::text[]) ORDER BY asd_id',[bookingType==='Room'?1:2,selectedFacilities])
      : await client.query('SELECT asd_id FROM public.asset_details WHERE ast_id=4 ORDER BY asd_id LIMIT 1');
    if (isFacility && assetRes.rows.length !== selectedFacilities.length) throw Object.assign(new Error('One or more selected facilities are unavailable.'),{status:409});
    if (assetRes.rows.length === 0) throw new Error("Target university asset resource not registered.");
    const asdId = assetRes.rows[0].asd_id;

    for (const requestedDate of dates) {
    const startPassed = await client.query(`SELECT ($1::date + $2::time) <= timezone('Asia/Manila',now()) AS passed`,
      [requestedDate,isFacility ? startTime : pickUpTime]);
    if (startPassed.rows[0].passed) throw Object.assign(new Error('The requested start time has passed. Choose a future time.'),{status:409});
    const free = await availability(client, {date:requestedDate, start:isFacility ? startTime : pickUpTime, end:isFacility ? endTime : dropOffTime, type:bookingType, assetName, assetNames:isFacility ? selectedFacilities : undefined});
    if (!free.available) throw Object.assign(new Error(free.reason), {status:409});

    // Insert the booking
    const bookingRes = await client.query(
      `INSERT INTO public.bookings (u_id, booking_type, department, reservation_date, purpose, status)
       VALUES ($1, $2, $3, $4, $5, 'Pending') RETURNING booking_id`,
      [req.user.u_id, bookingType, department, requestedDate, isFacility ? details.purposes.map(value => value === 'Others' ? details.purposesOther : value).join(', ') : purpose]
    );
    const bookingId = bookingRes.rows[0].booking_id;

    if (bookingType === 'Room' || bookingType === 'Gymnasium') {
      await client.query(
        `INSERT INTO public.gm_requirements (asd_id, booking_id, start_time, end_time, expected_attendees, request_details)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [asdId, bookingId, startTime, endTime, expectedAttendees, JSON.stringify({...details,rooms:selectedFacilities})]
      );
      await client.query('INSERT INTO public.booking_facilities(booking_id,asd_id) SELECT $1,unnest($2::integer[])',[bookingId,assetRes.rows.map(asset=>asset.asd_id)]);
    } else if (bookingType === 'Vehicle') {
      const finalizedPickUp = pickUpTime && pickUpTime.trim() !== "" ? pickUpTime : "00:00:00";
      const finalizedDropOff = dropOffTime && dropOffTime.trim() !== "" ? dropOffTime : "00:00:00";

      await client.query(
        `INSERT INTO public.vehicle_requirements (asd_id, sv_id, booking_id, destination, passenger_count, pick_up_time, drop_off_time,
          official_passengers, prepared_by_name, prepared_by_position, recommending_approval_name, recommending_approval_position,
          prepared_by_user_id,recommending_approval_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [asdId, parseInt(serviceTypeId) || 3, bookingId, destination, passengerNames.length, finalizedPickUp, finalizedDropOff,
          passengerNames, assignedSignatories.requestedBy.name, assignedSignatories.requestedBy.position,
          assignedSignatories.recommendingApproval.name, assignedSignatories.recommendingApproval.position,
          assignedSignatories.requestedBy.userId, assignedSignatories.recommendingApproval.userId]
      );
    }

    }

    await client.query('COMMIT');
    broadcastResourceUpdate(req);
    res.status(201).json({ message: "Request submitted. Confirmation requires the necessary documents to be submitted in person at the GSO office and review by the responsible officers." });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(err.status || 500).json({ error: err.message || "Failed transactional database commitment sequence." });
  } finally {
    client.release();
  }
});

// ==========================================
// 13. PROCUREMENT: FETCH ALL RESERVATIONS ENDPOINT
// ==========================================
app.get('/api/procurement/reservations', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  try {
    const query = `
      SELECT b.public_id AS booking_id, b.booking_type, to_char(b.reservation_date,'YYYY-MM-DD') AS reservation_date, b.purpose,
             CASE WHEN b.status = 'Reserved' THEN 'Pending' WHEN b.status = 'Confirmed' THEN 'Approved' ELSE b.status END AS status,
             b.department,
             b.created_at, 
             CASE 
                WHEN b.status IN ('Confirmed','Approved') THEN b.updated_at
                ELSE NULL 
             END as updated_at,
             u.full_name as requestor,
             u.uni_email as requestor_email,
             COALESCE(gm.start_time, vr.pick_up_time)::text as start_time,
             COALESCE(gm.end_time, vr.drop_off_time)::text as end_time,
             COALESCE((SELECT string_agg(a.asset_name, ', ' ORDER BY a.asset_name) FROM public.booking_facilities bf JOIN public.asset_details a USING(asd_id) WHERE bf.booking_id=b.booking_id),ad.asset_name) AS asset_name,
             -- Vehicle specific details
             vr.destination,
             vr.passenger_count,
             vr.official_passengers,
              vr.vehicle_to_be_used,
              vr.designated_driver,
              vr.plate_number,
              vr.license_number,
              vr.assigned_vehicle_id,
              vr.assigned_driver_id,
             vr.prepared_by_name,
             vr.prepared_by_position,
             vr.recommending_approval_name,
             vr.recommending_approval_position,
             st.service_type as trip_type,
             -- Facility / Room specific details
             gm.expected_attendees,
             gm.request_details
      FROM public.bookings b
      JOIN public."User" u ON b.u_id = u.u_id
      LEFT JOIN public.gm_requirements gm ON b.booking_id = gm.booking_id
      LEFT JOIN public.vehicle_requirements vr ON b.booking_id = vr.booking_id
      LEFT JOIN public.service_type st ON vr.sv_id = st.sv_id
      LEFT JOIN public.asset_details ad ON (gm.asd_id = ad.asd_id OR vr.asd_id = ad.asd_id)
      ORDER BY b.reservation_date DESC
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch procurement reservations." });
  }
});

// ==========================================
// 13.1 PROCUREMENT: FETCH LOGISTICS HISTORY ENDPOINT
// ==========================================
app.get('/api/procurement/logistics', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  try {
    const query = `
      SELECT 
        el.public_id AS log_id,
        el.asd_id,
        ad.asset_name, 
        el.requestor_name, 
        el.qty_borrowed, 
        el.borrowed_at, 
        el.returned_at,
        el.status,
        el.condition_on_return,
        el.damage_notes
      FROM public.equipment_ledgers el
      JOIN public.asset_details ad ON el.asd_id = ad.asd_id
      ORDER BY el.borrowed_at DESC
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch logistics history." });
  }
});

// ==========================================
// 13.2 PROCUREMENT: GET & SYNC BOOKING CHECKLIST ENDPOINT
// ==========================================
app.get('/api/procurement/checklists/:bookingId/:type', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  const { bookingId } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const booking = await client.query(`SELECT b.booking_id,b.booking_type,gm.asd_id AS room_asset_id
      FROM public.bookings b LEFT JOIN public.gm_requirements gm USING(booking_id)
      WHERE b.public_id=$1`, [bookingId]);
    if (!booking.rows.length) throw Object.assign(new Error('Request not found.'), {status:404});
    const internalBookingId = booking.rows[0].booking_id;
    
    // 1. Check if this booking already has checklist items
    const existingChecklist = await client.query('SELECT public_id AS check_id,item_name,is_checked FROM public.booking_checklists WHERE booking_id = $1', [internalBookingId]);
    
    if (existingChecklist.rows.length === 0) {
      // 2. If empty, generate them from the global template
      const roomAssetId = booking.rows[0].booking_type === 'Room' ? booking.rows[0].room_asset_id : null;
      const templates = await client.query(`SELECT DISTINCT t.item_name FROM public.checklist_templates t
        WHERE t.booking_type=$1 AND (t.asd_id IS NOT DISTINCT FROM $2::integer
          OR ($1='Room' AND EXISTS(SELECT 1 FROM public.booking_facilities bf WHERE bf.booking_id=$3 AND bf.asd_id=t.asd_id)))
        ORDER BY t.item_name`, [booking.rows[0].booking_type, roomAssetId, internalBookingId]);
      if (templates.rows.length > 0) {
        for (let t of templates.rows) {
          await client.query(
            'INSERT INTO public.booking_checklists (booking_id, item_name, is_checked) VALUES ($1, $2, false)',
            [internalBookingId, t.item_name]
          );
        }
      }
    }
    
    // 3. Return the checklist state
    const currentChecklist = await client.query('SELECT public_id AS check_id,item_name,is_checked FROM public.booking_checklists WHERE booking_id = $1 ORDER BY check_id ASC', [internalBookingId]);
    await client.query('COMMIT');
    res.json(currentChecklist.rows);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(err.status || 500).json({ error: err.status ? err.message : "Failed to fetch checklist." });
  } finally {
    client.release();
  }
});

// ==========================================
// 13.3 PROCUREMENT: UPDATE CHECKLIST STATUS ENDPOINT
// ==========================================
app.put('/api/procurement/checklists/:checkId', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  const { checkId } = req.params;
  const { isChecked, bookingId } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockSchedule(client);
    if (typeof isChecked !== 'boolean') throw new Error('Invalid checklist value.');
    const booking = await client.query(`SELECT b.booking_id,b.booking_type,b.purpose,b.status,
      b.reservation_date + COALESCE(gm.start_time,vr.pick_up_time) <= timezone('Asia/Manila',now()) AS start_passed
      FROM public.bookings b LEFT JOIN public.gm_requirements gm USING(booking_id)
      LEFT JOIN public.vehicle_requirements vr USING(booking_id)
      WHERE b.public_id=$1 FOR UPDATE OF b`, [bookingId]);
    if (!booking.rows.length) throw new Error('Request not found.');
    if (['Cancelled','Completed'].includes(booking.rows[0].status)) throw new Error('This request is already closed. Submit a new request if needed.');
    if (booking.rows[0].start_passed && ['Reserved','Pending'].includes(booking.rows[0].status)) throw new Error('The requested start time has passed. Submit a new request.');
    const internalBookingId = booking.rows[0].booking_id;
    
    // Update specific item
    const updated = await client.query('UPDATE public.booking_checklists SET is_checked = $1 WHERE public_id = $2 AND booking_id = $3 RETURNING check_id', [isChecked, checkId, internalBookingId]);
    if (!updated.rows.length) throw new Error('Checklist item does not belong to this request.');
    
    // Check if ALL items for this booking are now ticked off
    const allItems = await client.query('SELECT is_checked FROM public.booking_checklists WHERE booking_id = $1', [internalBookingId]);
    const allChecked = allItems.rows.every(item => item.is_checked === true);
    
    // Auto-update booking status if requirements are met
// Auto-update booking status if requirements are met
  if (allChecked && allItems.rows.length > 0) {
    await assertConfirmable(client, internalBookingId);
    await client.query("UPDATE public.bookings SET status = 'Approved', updated_at = timezone('Asia/Manila', now()) WHERE booking_id = $1", [internalBookingId]);
    if (!['Approved','Confirmed'].includes(booking.rows[0].status)) await client.query(`INSERT INTO public.booking_status_updates
      (booking_id,previous_status,new_status,notification_message,updated_by)
      VALUES ($1,$2,'Approved',$3,$4)`,[internalBookingId,booking.rows[0].status,
      `Your ${booking.rows[0].booking_type.toLowerCase()} request "${booking.rows[0].purpose}" has been approved. Open the request for details.`,req.user.u_id]);
  } else {
    await client.query("UPDATE public.bookings SET status = 'Pending' WHERE booking_id = $1", [internalBookingId]);
    if (['Approved','Confirmed'].includes(booking.rows[0].status)) await client.query(`INSERT INTO public.booking_status_updates
      (booking_id,previous_status,new_status,notification_message,updated_by)
      VALUES ($1,$2,'Pending',$3,$4)`,[internalBookingId,booking.rows[0].status,
      `Your ${booking.rows[0].booking_type.toLowerCase()} request "${booking.rows[0].purpose}" needs another review. Open the request for details.`,req.user.u_id]);
  }

    await client.query('COMMIT');
    broadcastResourceUpdate(req);
    res.json({ message: "Checklist updated", allChecked });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(err.status || 400).json({ error: err.message || "Failed to update checklist status." });
  } finally {
    client.release();
  }
});

// ==========================================
// 13.4 PROCUREMENT: GET MASTER TEMPLATES ENDPOINT
// ==========================================
app.get('/api/procurement/templates/:type', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  const client = await pool.connect();
  try {
    const { type } = req.params;
    const assetId = type === 'Room' ? Number(req.query.assetId) : null;
    if (!['Room','Vehicle','Gymnasium'].includes(type) || (type === 'Room' && (!Number.isInteger(assetId) || assetId < 1))) return res.status(400).json({error:'Choose a valid resource and room.'});
    await client.query('BEGIN');
    if (type === 'Room') {
      const room = await client.query('SELECT 1 FROM public.asset_details WHERE asd_id=$1 AND ast_id=1',[assetId]);
      if (!room.rows.length) throw Object.assign(new Error('Room not found.'),{status:404});
    }
    const result = await client.query(`SELECT template_id,item_name,booking_type,asd_id FROM public.checklist_templates
      WHERE booking_type=$1 AND asd_id IS NOT DISTINCT FROM $2::integer ORDER BY template_id`,[type,assetId]);
    await client.query('COMMIT');
    res.json(result.rows);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(err.status || 500).json({ error: err.message || 'Failed to fetch master checklist templates.' });
  } finally {
    client.release();
  }
});

// ==========================================
// 13.5 PROCUREMENT: POST NEW MASTER TEMPLATE ITEM ENDPOINT
// ==========================================
app.post('/api/procurement/templates', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  try {
    const { bookingType, itemName, assetId } = req.body;
    if (!['Room','Vehicle','Gymnasium'].includes(bookingType) || typeof itemName !== 'string' || !itemName.trim()) return res.status(400).json({error:'Enter a valid resource and requirement.'});
    const roomId = bookingType === 'Room' ? Number(assetId) : null;
    if (bookingType === 'Room') {
      if (!Number.isInteger(roomId) || roomId < 1) return res.status(400).json({error:'Choose a room.'});
      const room = await pool.query('SELECT 1 FROM public.asset_details WHERE asd_id=$1 AND ast_id=1',[roomId]);
      if (!room.rows.length) return res.status(404).json({error:'Room not found.'});
    }
    await pool.query(
      'INSERT INTO public.checklist_templates (booking_type, item_name, asd_id) VALUES ($1, $2, $3)',
      [bookingType, itemName.trim(), roomId]
    );
    res.status(201).json({ message: "Template item successfully added." });
  } catch (err) {
    res.status(500).json({ error: "Failed to add template item." });
  }
});

// ==========================================
// 13.6 PROCUREMENT: DELETE MASTER TEMPLATE ITEM ENDPOINT
// ==========================================
app.delete('/api/procurement/templates/:id', requireAuth, async (req, res) => {
  if (Number(req.user.a_id) !== 4) return res.status(403).json({error:'GSO administrator access required.'});
  try {
    const { id } = req.params;
    await pool.query(
      'DELETE FROM public.checklist_templates WHERE template_id = $1', 
      [id]
    );
    res.json({ message: "Template item permanently removed." });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete template item." });
  }
});

// ==========================================
// 14. ADMIN: FETCH INFRASTRUCTURE SUMMARY ENDPOINT
// ==========================================
app.get('/api/admin/infrastructure-summary', async (req, res) => {
  try {
    const deptRes = await pool.query('SELECT d_id AS id, department_name AS name FROM public.department ORDER BY department_name ASC');
    const roleStatsRes = await pool.query(`
      SELECT a.account_type, COUNT(u.u_id)::int as total_staff 
      FROM public.account a 
      LEFT JOIN public."User" u ON a.a_id = u.a_id 
      GROUP BY a.account_type, a.a_id 
      ORDER BY a.a_id ASC
    `);
    const officeCapacityRes = await pool.query(`
      SELECT off.o_id, off.office_name, off.office_category,
        COUNT(u.u_id)::int AS staff_count,
        COALESCE(
          json_agg(
            json_build_object('user_id', u.public_id, 'full_name', u.full_name, 'username', u.username)
            ORDER BY lower(u.full_name)
          ) FILTER (WHERE u.u_id IS NOT NULL),
          '[]'::json
        ) AS staff
      FROM public.offices off 
      LEFT JOIN public."User" u ON off.o_id = u.o_id 
      GROUP BY off.o_id, off.office_name, off.office_category
      ORDER BY off.office_name ASC
    `);

    res.json({
      departments: deptRes.rows,
      roleStatistics: roleStatsRes.rows,
      officeCapacity: officeCapacityRes.rows
    });
  } catch (err) {
    console.error("Summary analytical loading fault:", err);
    res.status(500).json({ error: 'Failed compilation aggregate system status metrics loops.' });
  }
});

// ==========================================
// 14.1 ADMIN: FETCH DASHBOARD METRICS ENDPOINT
// ==========================================
app.get('/api/admin/dashboard-metrics', async (req, res) => {
  try {
    const activeTracksRes = await pool.query(
      'SELECT COUNT(DISTINCT ini_id)::int as total FROM public.processed_document WHERE time_out IS NULL AND is_returned_from_adhoc IS NOT TRUE'
    );

    const systemUsersRes = await pool.query(
      'SELECT COUNT(u_id)::int as total FROM public."User"'
    );

    const workflowsCountRes = await pool.query(
      'SELECT COUNT(p_id)::int as total FROM public.process_type'
    );

    const liveFeedQuery = `
      SELECT 
        h.history_id,
        h.action_type,
        CASE WHEN h.legacy_manila_wall_time THEN h.action_timestamp - INTERVAL '8 hours' ELSE h.action_timestamp END AS action_timestamp,
        u.full_name as operator_name,
        off.office_name,
        idoc.title as document_title
      FROM public.office_action_history h
      JOIN public."User" u ON h.u_id = u.u_id
      JOIN public.initial_document idoc ON h.ini_id = idoc.ini_id
      LEFT JOIN public.offices off ON h.o_id = off.o_id
      ORDER BY h.history_id DESC
      LIMIT 15;
    `;
    const liveFeedRes = await pool.query(liveFeedQuery);

    const bottlenecksQuery = `
      SELECT 
        idoc.title as document_title,
        off.office_name,
        pdoc.time_in,
        EXTRACT(EPOCH FROM (TIMEZONE('Asia/Manila', NOW()) - pdoc.time_in))/3600 as hours_stalled
      FROM public.processed_document pdoc
      JOIN public.initial_document idoc ON pdoc.ini_id = idoc.ini_id
      JOIN public.offices off ON pdoc.current_office_id = off.o_id
      WHERE pdoc.time_in IS NOT NULL 
        AND pdoc.time_out IS NULL
        AND pdoc.is_returned_from_adhoc IS NOT TRUE
        AND pdoc.time_in < TIMEZONE('Asia/Manila', NOW()) - INTERVAL '48 hours'
      ORDER BY pdoc.time_in ASC;
    `;
    const bottlenecksRes = await pool.query(bottlenecksQuery);

    res.json({
      counters: {
        activeTracks: activeTracksRes.rows[0].total,
        systemUsers: systemUsersRes.rows[0].total,
        workflowBlueprints: workflowsCountRes.rows[0].total
      },
      liveAuditTrail: liveFeedRes.rows,
      stalledBottlenecks: bottlenecksRes.rows
    });

  } catch (err) {
    console.error("Dashboard operations metrics collection exception:", err);
    res.status(500).json({ error: 'Failed aggregate calculation sequences for dashboard indicators.' });
  }
});

// ==========================================
// 15. ANALYTICS: PEAK DEMAND MICROSERVICE PROXY
// ==========================================
const PYTHON_MICROSERVICE_URL = process.env.PYTHON_MICROSERVICE_URL || 'http://localhost:8000';
app.get('/api/analytics/peak-demand', requireAuth, async (req, res) => {
    try {
        const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/peak-demand`, {params: {facility: typeof req.query.facility === 'string' ? req.query.facility : undefined}});
        res.json(response.data);
    } catch (error) {
        console.error('Error fetching peak demand analytics:', error.message);
        res.status(500).json({ message: 'Analytics service unavailable' });
    }
});

// ==========================================
// 15.1 ANALYTICS: BOTTLENECKS MICROSERVICE PROXY
// ==========================================
app.get('/api/analytics/bottlenecks', async (req, res) => {
    try {
        const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/bottlenecks`, { params: req.query });
        res.json(response.data);
    } catch (error) {
        console.error('Error fetching bottleneck analytics:', error.message);
        res.status(500).json({ message: 'Analytics service unavailable' });
    }
});

// ==========================================
// 15.2 ANALYTICS: EDC MICROSERVICE PROXY
// ==========================================
app.get('/api/analytics/edc', requireAuth, async (req, res) => {
    try {
        const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/edc`, {params: req.query.route ? {route: req.query.route} : undefined});
        res.json(response.data);
    } catch (error) {
        console.error('Error fetching EDC analytics:', error.message);
        res.status(500).json({ message: 'Analytics service unavailable' });
    }
});

// ==========================================
// 15.3 ANALYTICS: ROUTE PERFORMANCE MICROSERVICE PROXY
// ==========================================
app.get('/api/analytics/route-performance', requireAuth, async (req, res) => {
  try {
      const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/route-performance`, { params: req.query });
      res.json(response.data);
  } catch (error) {
      console.error('Error fetching route performance analytics:', error.message);
      res.status(500).json({ message: 'Analytics service unavailable' });
  }
});

// ==========================================
// 15.4 ANALYTICS: SYSTEM HEALTH MICROSERVICE PROXY
// ==========================================
app.get('/api/analytics/system-health', requireAuth, async (req, res) => {
  try {
      const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/system-health`);
      res.json(response.data);
  } catch (error) {
      console.error('Error fetching system health analytics:', error.message);
      res.status(500).json({ message: 'Analytics service unavailable' });
  }
});

// ==========================================
// 15.5 ANALYTICS: ADMINISTRATIVE INSIGHTS MICROSERVICE PROXY
// ==========================================
app.get('/api/analytics/administrative-insights', requireAuth, async (req, res) => {
  try {
      const response = await axios.get(`${PYTHON_MICROSERVICE_URL}/api/analytics/administrative-insights`, { params: req.query });
      res.json(response.data);
  } catch (error) {
      console.error('Error fetching administrative insights:', error.message);
      res.status(500).json({ message: 'Analytics service unavailable' });
  }
});

// ==========================================
// 16. SERVER EXECUTION & ENTRY POINT
// ==========================================
const PORT = process.env.PORT || 5000;

// Change app.listen to server.listen so WebSockets run on the same port
server.listen(PORT, () => {
  console.log(`Server & WebSocket running on port ${PORT}`);
  void initDatabaseListener();
  let completionRunning = false;
  const completeBookings = async () => {
    if (completionRunning) return;
    completionRunning = true;
    try {
      const broadcastBookingChange = () => {
        io.to('resource_updates_room').emit('resource-schedule-updated');
        io.to('gso_admin_room').emit('system-metrics-updated');
      };
      await cancelExpiredPendingBookings(pool, sendBookingUpdateEmail, broadcastBookingChange);
      await completeExpiredBookings(pool, sendBookingUpdateEmail, broadcastBookingChange);
    } catch (error) {
      console.error('Automatic booking completion failed:', error);
    } finally {
      completionRunning = false;
    }
  };
  void completeBookings();
  setInterval(completeBookings, 60 * 1000);
});
