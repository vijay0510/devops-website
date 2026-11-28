const express = require('express');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const {
  LambdaClient,
  InvokeCommand
} = require('@aws-sdk/client-lambda');
const pool = require('./database');

const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION || 'ap-southeast-2'
});

const router = express.Router();

if (!process.env.SESSION_SECRET || !process.env.SUPER_ADMIN_SETUP_KEY) {
  throw new Error('SESSION_SECRET and SUPER_ADMIN_SETUP_KEY must be configured');
}

// PostgreSQL session storage
const sessionStore = new PgSession({
  pool,
  tableName: 'user_sessions',
  createTableIfMissing: true
});

const sessionMiddleware = session({
  store: sessionStore,
  name: 'cloudpanel.sid',
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000,
    path: '/'
  }
});

// Login and setup rate limits
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again later.' }
});

const setupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many setup attempts. Try again later.' }
});

// Authentication middleware: verify the account against PostgreSQL
// on every protected request so account changes take effect immediately.
async function requireAuth(req, res, next) {
  if (!req.session || !req.session.account) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const result = await pool.query(
      `SELECT a.id, a.user_id, a.name, a.email, a.role,
              a.is_active, a.must_change_password,
              (u.id IS NOT NULL) AS has_profile
       FROM auth_accounts a
       LEFT JOIN users u ON u.id = a.user_id
       WHERE a.id = $1`,
      [req.session.account.id]
    );

    const account = result.rows[0];

    if (
      !account ||
      !account.is_active ||
      !account.user_id ||
      !account.has_profile
    ) {
      return req.session.destroy(error => {
        if (error) {
          console.error('Session destruction error:', error.message);
        }

        res.clearCookie('cloudpanel.sid', {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          path: '/'
        });

        return res.status(401).json({
          error: 'Account is inactive or no longer exists. Please contact the Admin.'
        });
      });
    }

    // Refresh permissions and account details from the database.
    req.session.account = {
      id: account.id,
      userId: account.user_id,
      name: account.name,
      email: account.email,
      role: account.role,
      mustChangePassword: account.must_change_password
    };

    next();
  } catch (error) {
    console.error('Authentication verification error:', error.message);
    res.status(503).json({
      error: 'Unable to verify account. Please try again.'
    });
  }
}

// Role authorization middleware
function requirePasswordChange(req, res, next) {
  if (req.session?.account?.mustChangePassword) {
    return res.status(403).json({
      error: 'You must change your temporary password first',
      code: 'PASSWORD_CHANGE_REQUIRED'
    });
  }

  next();
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.session || !req.session.account) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!allowedRoles.includes(req.session.account.role)) {
      return res.status(403).json({ error: 'Permission denied' });
    }

    next();
  };
}

function safeSecretCompare(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') {
    return false;
  }

  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);

  return receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}

// Generate and validate session-bound CSRF tokens.
function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  const expected = req.session?.csrfToken;
  const received = req.get('X-CSRF-Token');

  if (
    typeof expected !== 'string' ||
    typeof received !== 'string'
  ) {
    return res.status(403).json({ error: 'CSRF token missing or invalid' });
  }

  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);

  if (
    expectedBuffer.length !== receivedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
  ) {
    return res.status(403).json({ error: 'CSRF token missing or invalid' });
  }

  next();
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(error => error ? reject(error) : resolve());
  });
}

// Issue a CSRF token tied to the current session.
router.get('/csrf-token', (req, res) => {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }

  req.session.save(error => {
    if (error) {
      console.error('CSRF session save error:', error.message);
      return res.status(500).json({ error: 'Unable to create security token' });
    }

    res.set('Cache-Control', 'no-store');
    res.json({ csrfToken: req.session.csrfToken });
  });
});

// Check whether initial Admin setup is still available
router.get('/setup-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM auth_accounts

      ) AS setup_completed
    `);

    res.json({
      setupRequired: !result.rows[0].setup_completed
    });
  } catch (error) {
    console.error('Setup status error:', error.message);
    res.status(500).json({ error: 'Unable to check setup status' });
  }
});

// One-time Admin registration
router.post('/register-admin', setupLimiter, async (req, res) => {
  const { name, email, password, setupKey } = req.body;

  if (!safeSecretCompare(setupKey, process.env.SUPER_ADMIN_SETUP_KEY)) {
    return res.status(403).json({ error: 'Invalid setup authorization' });
  }

  if (
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof password !== 'string' ||
    !name.trim() ||
    !email.trim() ||
    password.length < 12 ||
    password.length > 128
  ) {
    return res.status(400).json({
      error: 'Name, valid email and a password of 12–128 characters are required'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Serialize first-time setup attempts.
    await client.query('SELECT pg_advisory_xact_lock($1)', [73190421]);


     const existing = await client.query(`
  SELECT id FROM auth_accounts
  LIMIT 1
`);

    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Admin setup has already been completed'
      });
    }

    const existingProfile = await client.query(
      `SELECT id FROM users
       WHERE LOWER(TRIM(email)) = $1
       LIMIT 1`,
      [normalizedEmail]
    );

    if (existingProfile.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'A user profile with this email already exists'
      });
    }

    const profileResult = await client.query(
      `INSERT INTO users (name, email)
       VALUES ($1, $2)
       RETURNING id`,
      [name.trim(), normalizedEmail]
    );

    const passwordHash = await bcrypt.hash(password, 12);

    await client.query(`
      INSERT INTO auth_accounts
        (user_id, name, email, password_hash, role, must_change_password)
      VALUES ($1, $2, $3, $4, 'admin', FALSE)
    `, [
      profileResult.rows[0].id,
      name.trim(),
      normalizedEmail,
      passwordHash
    ]);

    await client.query('COMMIT');

    res.status(201).json({
      message: 'Admin account created. You can now log in.'
    });
  } catch (error) {
    await client.query('ROLLBACK');

    if (error.code === '23505') {
      return res.status(409).json({ error: 'This email is already registered' });
    }

    console.error('Admin setup error:', error.message);
    res.status(500).json({ error: 'Unable to create Admin account' });
  } finally {
    client.release();
  }
});

// Login
router.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body;

  if (
    typeof email !== 'string' ||
    typeof password !== 'string' ||
    !email.trim() ||
    !password ||
    password.length > 128
  ) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const result = await pool.query(`
      SELECT a.id, a.user_id, a.name, a.email, a.password_hash,
             a.role, a.is_active, a.must_change_password
      FROM auth_accounts a
      INNER JOIN users u ON u.id = a.user_id
      WHERE LOWER(TRIM(a.email)) = $1
      LIMIT 1
    `, [email.trim().toLowerCase()]);

    const account = result.rows[0];

    if (
      !account ||
      !account.is_active ||
      !(await bcrypt.compare(password, account.password_hash))
    ) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Regenerate session ID after successful authentication.
    req.session.regenerate(async error => {
      if (error) {
        console.error('Session regeneration error:', error.message);
        return res.status(500).json({ error: 'Unable to create login session' });
      }

      req.session.account = {
        id: account.id,
        userId: account.user_id,
        name: account.name,
        email: account.email,
        role: account.role,
        mustChangePassword: account.must_change_password
      };

      // Create a fresh CSRF token for the regenerated session.
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');

      try {
        await saveSession(req);

        res.set('Cache-Control', 'no-store');
        res.json({
          message: 'Login successful',
          account: req.session.account,
          csrfToken: req.session.csrfToken
        });
      } catch (saveError) {
        console.error('Session save error:', saveError.message);
        res.status(500).json({ error: 'Unable to save login session' });
      }
    });
  } catch (error) {
    console.error('Login error:', error.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Current logged-in account
router.get('/me', requireAuth, (req, res) => {
  res.json({ account: req.session.account });
});

// Logout
router.post('/logout', requireAuth, (req, res) => {
  req.session.destroy(error => {
    if (error) {
      console.error('Logout error:', error.message);
      return res.status(500).json({ error: 'Unable to log out' });
    }

    res.clearCookie('cloudpanel.sid', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/'
    });

    res.json({ message: 'Logged out successfully' });
  });
});


// Change password, including mandatory first-login password changes.
router.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (
    typeof currentPassword !== 'string' ||
    typeof newPassword !== 'string' ||
    !currentPassword ||
    newPassword.length < 12 ||
    newPassword.length > 128
  ) {
    return res.status(400).json({
      error: 'Current password and a new password of 12–128 characters are required'
    });
  }

  if (currentPassword === newPassword) {
    return res.status(400).json({
      error: 'New password must be different from the current password'
    });
  }

  try {
    const result = await pool.query(
      `SELECT password_hash, is_active
       FROM auth_accounts WHERE id = $1`,
      [req.session.account.id]
    );

    const account = result.rows[0];

    if (
      !account ||
      !account.is_active ||
      !(await bcrypt.compare(currentPassword, account.password_hash))
    ) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await pool.query(
      `UPDATE auth_accounts
       SET password_hash = $1,
           must_change_password = FALSE,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [passwordHash, req.session.account.id]
    );

    req.session.account.mustChangePassword = false;
    await saveSession(req);

    res.set('Cache-Control', 'no-store');
    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Password change error:', error.message);
    res.status(500).json({ error: 'Unable to change password' });
  }
});

// List accounts. Password hashes are never returned.
router.get(
  '/admin/accounts',
  requireAuth,
  requireRole('admin'),
  requirePasswordChange,
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT id, name, email, role, is_active,
               must_change_password, created_at, updated_at
        FROM auth_accounts
        ORDER BY created_at DESC
      `);

      res.set('Cache-Control', 'no-store');
      res.json({ accounts: result.rows });
    } catch (error) {
      console.error('Account list error:', error.message);
      res.status(500).json({ error: 'Unable to retrieve accounts' });
    }
  }
);

// Create Admin or Normal User accounts with one-time temporary passwords.
router.post(
  '/admin/accounts',
  requireAuth,
  requireRole('admin'),
  requirePasswordChange,
  async (req, res) => {
    const { name, email, role } = req.body;

    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      !name.trim() ||
      name.trim().length > 100 ||
      email.trim().length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      !['admin', 'normal_user'].includes(role)
    ) {
      return res.status(400).json({
        error: 'Provide a valid name, email and role (admin or normal_user)'
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedName = name.trim();
    const temporaryPassword = crypto.randomBytes(18).toString('base64url');
    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query('BEGIN');
      transactionStarted = true;

      const existing = await client.query(
        `SELECT email FROM users
         WHERE LOWER(TRIM(email)) = $1
         UNION ALL
         SELECT email FROM auth_accounts
         WHERE LOWER(TRIM(email)) = $1
         LIMIT 1`,
        [normalizedEmail]
      );

      if (existing.rows.length > 0) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'A user or login account with this email already exists'
        });
      }

      const profileResult = await client.query(
        `INSERT INTO users (name, email)
         VALUES ($1, $2)
         RETURNING id, name, email`,
        [normalizedName, normalizedEmail]
      );

      const profile = profileResult.rows[0];
      const passwordHash = await bcrypt.hash(temporaryPassword, 12);

      const accountResult = await client.query(`
        INSERT INTO auth_accounts
          (user_id, name, email, password_hash, role, must_change_password)
        VALUES ($1, $2, $3, $4, $5, TRUE)
        RETURNING id, user_id, name, email, role, is_active,
                  must_change_password, created_at
      `, [
        profile.id,
        normalizedName,
        normalizedEmail,
        passwordHash,
        role
      ]);

      await client.query('COMMIT');
      transactionStarted = false;

      // Submit the existing registration notification after the database
      // transaction succeeds. Notification failure does not undo creation.
      try {
        await lambdaClient.send(
          new InvokeCommand({
            FunctionName: 'DevOpsEmailNotification',
            InvocationType: 'Event',
            Payload: Buffer.from(JSON.stringify({
              eventType: 'USER_REGISTERED',
              user: {
                id: profile.id,
                name: profile.name,
                email: profile.email
              }
            }))
          })
        );

        console.log('Registration notification submitted to Lambda');
      } catch (notificationError) {
        console.error(
          'Registration notification failed:',
          notificationError.message
        );
      }

      res.set('Cache-Control', 'no-store');
      res.status(201).json({
        message: 'Account created. Share the temporary password securely.',
        account: accountResult.rows[0],
        temporaryPassword
      });
    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
      }

      if (error.code === '23505') {
        return res.status(409).json({
          error: 'A user or login account with this email already exists'
        });
      }

      console.error('Account creation error:', error.message);
      res.status(500).json({ error: 'Unable to create account' });
    } finally {
      client.release();
    }
  }
);

// Change an Admin/User role or activate/deactivate an account.
// Admin accounts can be managed by other Admins.
router.patch(
  '/admin/accounts/:id',
  requireAuth,
  requireRole('admin'),
  requirePasswordChange,
  async (req, res) => {
    const accountId = req.params.id;
    const { role, isActive } = req.body;

    if (!/^[1-9]\d*$/.test(accountId)) {
      return res.status(400).json({ error: 'Invalid account ID' });
    }

    if (
      (role !== undefined && !['admin', 'normal_user'].includes(role)) ||
      (isActive !== undefined && typeof isActive !== 'boolean') ||
      (role === undefined && isActive === undefined)
    ) {
      return res.status(400).json({
        error: 'Provide a valid role and/or boolean isActive value'
      });
    }

    if (accountId === String(req.session.account.id)) {
      return res.status(403).json({
        error: 'You cannot modify your own Admin account here'
      });
    }

    try {
      const result = await pool.query(`
        UPDATE auth_accounts
        SET role = COALESCE($2, role),
            is_active = COALESCE($3, is_active),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING id, name, email, role, is_active,
                  must_change_password, updated_at
      `, [accountId, role ?? null, isActive ?? null]);

      if (result.rows.length === 0) {
        const exists = await pool.query(
          'SELECT id FROM auth_accounts WHERE id = $1',
          [accountId]
        );

        if (exists.rows.length === 0) {
          return res.status(404).json({ error: 'Account not found' });
        }

        return res.status(403).json({
          error: 'Account could not be modified'
        });
      }

      res.json({
        message: 'Account updated successfully',
        account: result.rows[0]
      });
    } catch (error) {
      console.error('Account update error:', error.message);
      res.status(500).json({ error: 'Unable to update account' });
    }
  }
);

module.exports = {
  router,
  sessionMiddleware,
  csrfProtection,
  requireAuth,
  requireRole,
  requirePasswordChange
};
