const pool = require('./database');

const getUsers = async (request, response) => {
  try {
    const result = await pool.query(
      'SELECT * FROM users ORDER BY id ASC'
    );

    return response.status(200).json(result.rows);
  } catch (error) {
    console.error('Error fetching users:', error.message);
    return response.status(500).json({
      error: 'Failed to fetch users'
    });
  }
};

const createUser = async (request, response) => {
  try {
    const { name, email } = request.body;

    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      !name.trim() ||
      !email.trim()
    ) {
      return response.status(400).json({
        error: 'Name and email are required'
      });
    }

    const result = await pool.query(
      'INSERT INTO users (name, email) VALUES ($1, $2) RETURNING *',
      [name.trim(), email.trim()]
    );

    return response.status(201).json({
      message: 'User added successfully',
      user: result.rows[0]
    });
  } catch (error) {
    console.error('Error creating user:', error.message);
    return response.status(500).json({
      error: 'Failed to create user'
    });
  }
};

const getUserById = async (request, response) => {
  try {
    const id = Number.parseInt(request.params.id, 10);

    if (!Number.isInteger(id) || id < 1) {
      return response.status(400).json({
        error: 'Invalid user ID'
      });
    }

    const result = await pool.query(
      'SELECT * FROM users WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      return response.status(404).json({
        error: 'User not found'
      });
    }

    return response.status(200).json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching user:', error.message);
    return response.status(500).json({
      error: 'Failed to fetch user'
    });
  }
};

// Update the user profile and linked login account together.
const updateUser = async (request, response) => {
  const id = Number.parseInt(request.params.id, 10);
  const { name, email } = request.body;

  if (!Number.isInteger(id) || id < 1) {
    return response.status(400).json({
      error: 'Invalid user ID'
    });
  }

  if (
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    !name.trim() ||
    name.trim().length > 100 ||
    !email.trim() ||
    email.trim().length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  ) {
    return response.status(400).json({
      error: 'Provide a valid name and email'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedName = name.trim();
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      'SELECT id FROM users WHERE id = $1 FOR UPDATE',
      [id]
    );

    if (userResult.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return response.status(404).json({
        error: 'User not found'
      });
    }

    const linkedAccountResult = await client.query(
      'SELECT id FROM auth_accounts WHERE user_id = $1 FOR UPDATE',
      [id]
    );

    const linkedAccount = linkedAccountResult.rows[0];

    const duplicateUser = await client.query(
      `SELECT id FROM users
       WHERE LOWER(TRIM(email)) = $1 AND id <> $2
       LIMIT 1`,
      [normalizedEmail, id]
    );

    if (duplicateUser.rows.length > 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return response.status(409).json({
        error: 'Another user already has this email'
      });
    }

    const duplicateAccount = await client.query(
      `SELECT id FROM auth_accounts
       WHERE LOWER(TRIM(email)) = $1
         AND ($2::integer IS NULL OR id <> $2)
       LIMIT 1`,
      [normalizedEmail, linkedAccount ? linkedAccount.id : null]
    );

    if (duplicateAccount.rows.length > 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return response.status(409).json({
        error: 'Another login account already has this email'
      });
    }

    const result = await client.query(
      `UPDATE users
       SET name = $1, email = $2
       WHERE id = $3
       RETURNING *`,
      [normalizedName, normalizedEmail, id]
    );

    if (linkedAccount) {
      await client.query(
        `UPDATE auth_accounts
         SET name = $1,
             email = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [normalizedName, normalizedEmail, linkedAccount.id]
      );
    }

    await client.query('COMMIT');
    transactionStarted = false;

    return response.status(200).json({
      message: 'User updated successfully',
      user: result.rows[0]
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    if (error.code === '23505') {
      return response.status(409).json({
        error: 'This email is already registered'
      });
    }

    console.error('Error updating user:', error.message);
    return response.status(500).json({
      error: 'Failed to update user'
    });
  } finally {
    client.release();
  }
};

// Delete the linked login account and user profile together.
const deleteUser = async (request, response) => {
  const id = Number.parseInt(request.params.id, 10);

  if (!Number.isInteger(id) || id < 1) {
    return response.status(400).json({
      error: 'Invalid user ID'
    });
  }

  // Prevent an Admin from deleting their own profile.
  if (Number(request.session?.account?.userId) === id) {
    return response.status(403).json({
      error: 'You cannot delete your own user profile'
    });
  }

  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      'SELECT id FROM users WHERE id = $1 FOR UPDATE',
      [id]
    );

    if (userResult.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return response.status(404).json({
        error: 'User not found'
      });
    }

    // Delete login account first to prevent an orphaned login.
    await client.query(
      'DELETE FROM auth_accounts WHERE user_id = $1',
      [id]
    );

    // Related gallery records are deleted by the existing CASCADE FK.
    const result = await client.query(
      'DELETE FROM users WHERE id = $1 RETURNING id',
      [id]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    return response.status(200).json({
      message: 'User and linked login account deleted successfully',
      id: result.rows[0].id
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Error deleting user:', error.message);
    return response.status(500).json({
      error: 'Failed to delete user'
    });
  } finally {
    client.release();
  }
};

module.exports = {
  getUsers,
  createUser,
  getUserById,
  updateUser,
  deleteUser
};
