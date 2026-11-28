
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const app = express();
const pool = require('./database');
const db = require('./users');
const auth = require('./auth');
const {
  uploadImage,
  uploadProfileImage,
  getImageUrl,
  getThumbnailUrl,
  deleteImage
} = require('./s3');
const port = 5050;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());
// Trust Nginx reverse proxy for HTTPS
app.set('trust proxy', 1);

// PostgreSQL-backed authentication sessions
app.use(auth.sessionMiddleware);

// CSRF protection
app.use(auth.csrfProtection);

// Authentication routes
app.use('/auth', auth.router);
// Multer image validation
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: {
    fileSize: 7 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const allowedTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif'
    ];

    if (!allowedTypes.includes(file.mimetype)) {
      return callback(new Error('Only JPG, PNG, WebP and GIF images are allowed'));
    }

    callback(null, true);
  }
});

// Health check
app.get('/', (req, res) => {
  res.json({
    info: 'Node.js, Express, PostgreSQL and S3 API'
  });
});
// Require authentication for user and image APIs
app.use(auth.requireAuth);
app.use(auth.requirePasswordChange);

// Existing user routes
app.get('/users', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, email, profile_image_key FROM users ORDER BY id ASC'
    );

    const users = await Promise.all(
      result.rows.map(async user => ({
        ...user,

        // Original profile image
        profile_image_url: user.profile_image_key
          ? await getImageUrl(user.profile_image_key)
          : null,

        // Lambda-generated thumbnail
        profile_thumbnail_url: user.profile_image_key
          ? await getThumbnailUrl(user.profile_image_key)
          : null
      }))
    );

    res.json(users);

  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Update a user's name without changing their email.
app.patch('/users/:id/name', auth.requireRole('admin', 'normal_user'), async (req, res) => {
  const userId = Number.parseInt(req.params.id, 10);
  const name = req.body.name;

  if (!Number.isInteger(userId) || userId < 1) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }

  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return res.status(400).json({
      error: 'Name must contain between 1 and 100 characters'
    });
  }

  // Normal users can edit only their own name. Admins can edit anyone.
  if (
    req.session.account.role !== 'admin' &&
    Number(req.session.account.userId) !== userId
  ) {
    return res.status(403).json({
      error: 'You can update only your own name'
    });
  }

  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      'UPDATE users SET name = $1 WHERE id = $2 RETURNING id, name, email',
      [name.trim(), userId]
    );

    if (userResult.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'User not found' });
    }

    await client.query(
      `UPDATE auth_accounts
       SET name = $1, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = $2`,
      [name.trim(), userId]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    if (Number(req.session.account.userId) === userId) {
      req.session.account.name = name.trim();
    }

    return res.json({
      message: 'Name updated successfully',
      user: userResult.rows[0]
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Error updating user name:', error.message);
    return res.status(500).json({ error: 'Failed to update name' });
  } finally {
    client.release();
  }
});

app.get('/users/:id', db.getUserById);
app.patch('/users/:id', auth.requireRole('admin'), db.updateUser);
// Update user profile photo
app.put('/users/:id/profile', auth.requireRole('admin', 'normal_user'), upload.single('profileImage'), async (req, res) => {
  let newProfileKey;

  try {
    const userId = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(userId) || userId < 1) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }

    // Normal users can update only their own profile photo.
    if (
      req.session.account.role !== 'admin' &&
      Number(req.session.account.userId) !== userId
    ) {
      return res.status(403).json({
        error: 'You can update only your own profile photo'
      });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Please select a profile photo' });
    }

    // Check whether user exists and get old profile photo key
    const userResult = await pool.query(
      'SELECT id, profile_image_key FROM users WHERE id = $1',
      [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const oldProfileKey = userResult.rows[0].profile_image_key;

    // Upload new photo to S3
    newProfileKey = await uploadProfileImage(req.file);

    // Generate URL before updating the database
    const newProfileUrl = await getImageUrl(newProfileKey);
    let thumbnailUrl = null;

try {
  thumbnailUrl = await getThumbnailUrl(newProfileKey);
} catch (error) {
  console.log('Thumbnail not ready yet:', error.message);
}

    // Update PostgreSQL with new S3 key
    await pool.query(
      'UPDATE users SET profile_image_key = $1 WHERE id = $2',
      [newProfileKey, userId]
    );

    // Delete old S3 photo only after database update succeeds
    if (oldProfileKey) {
      try {
        await deleteImage(oldProfileKey);
      } catch (deleteError) {
        console.error('Old profile photo deletion failed:', deleteError);
      }
    }

    res.json({
      message: 'Profile photo updated successfully',
      profile_image_key: newProfileKey,
      profile_image_url: newProfileUrl,
      profile_thumbnail_url: thumbnailUrl

    });

    // New upload is now saved; do not delete it.

  } catch (error) {
    // Clean up new upload if the update failed
    if (newProfileKey) {
      try {
        await deleteImage(newProfileKey);
      } catch (cleanupError) {
        console.error('New profile photo cleanup failed:', cleanupError);
      }
    }

    console.error('Profile update error:', error);

    res.status(500).json({
      error: 'Failed to update profile photo'
    });
  }
});
app.delete('/users/:id', auth.requireRole('admin'), db.deleteUser);
// Upload image and associate with user
app.post('/images', auth.requireRole('admin', 'normal_user'), upload.single('image'), async (req, res) => {
  let uploadedKey;

  try {
    // Use the verified logged-in account, never a browser-supplied user ID.
    const userId = req.session?.account?.userId;

    if (!Number.isInteger(userId) || userId < 1) {
      return res.status(403).json({
        error: 'Your login account is not linked to a user profile'
      });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Please select an image' });
    }

const imageName = req.body.imageName?.trim();

if (!imageName) {
  return res.status(400).json({
    error: 'Please enter an image name'
  });
}

if (imageName.length > 255) {
  return res.status(400).json({
    error: 'Image name must not exceed 255 characters'
  });
}
    const user = await pool.query(
      'SELECT id FROM users WHERE id = $1',
      [userId]
    );

    if (user.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    uploadedKey = await uploadImage(req.file, imageName);

    const result = await pool.query(
      `INSERT INTO images (user_id, image_url, s3_key, image_name)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [userId, uploadedKey, uploadedKey, imageName]
    );

    const imageUrl = await getImageUrl(uploadedKey);

    res.status(201).json({
      message: 'Image uploaded successfully',
      image: {
        ...result.rows[0],
        url: imageUrl
      }
    });

  } catch (error) {
    if (uploadedKey) {
      try {
        await deleteImage(uploadedKey);
      } catch (deleteError) {
        console.error('S3 cleanup failed:', deleteError.message);
      }
    }

    console.error('Image upload error:', error);

    res.status(500).json({
      error: 'Failed to upload image'
    });
  }
});



// Replace an existing gallery image
app.put(
  '/images/:id',
  auth.requireRole('admin', 'normal_user'),
  upload.single('image'),
  async (req, res) => {
    let uploadedKey;
    let databaseUpdated = false;

    try {
      const imageId = Number.parseInt(req.params.id, 10);
      const account = req.session.account;
      const userId = Number(account.userId);

      if (!Number.isInteger(imageId) || imageId < 1) {
        return res.status(400).json({ error: 'Invalid image ID' });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'Please select an image' });
      }

      const existing = await pool.query(
        'SELECT id, user_id, s3_key FROM images WHERE id = $1',
        [imageId]
      );

      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Image not found' });
      }

      const oldImage = existing.rows[0];

      if (
        account.role !== 'admin' &&
        Number(oldImage.user_id) !== userId
      ) {
        return res.status(403).json({
          error: 'You can replace only your own images'
        });
      }

      uploadedKey = await uploadImage(req.file);
      const imageUrl = await getImageUrl(uploadedKey);

      const updated = await pool.query(
        `UPDATE images
         SET s3_key = $1, image_url = $1
         WHERE id = $2
         RETURNING *`,
        [uploadedKey, imageId]
      );

      databaseUpdated = true;

      try {
        await deleteImage(oldImage.s3_key);
      } catch (deleteError) {
        console.error('Old gallery image deletion failed:', deleteError.message);
      }

      return res.json({
        message: 'Gallery image replaced successfully',
        image: {
          ...updated.rows[0],
          url: imageUrl
        }
      });

    } catch (error) {
      if (uploadedKey && !databaseUpdated) {
        try {
          await deleteImage(uploadedKey);
        } catch (cleanupError) {
          console.error('S3 cleanup failed:', cleanupError.message);
        }
      }

      console.error('Gallery image replacement error:', error);

      return res.status(500).json({
        error: 'Failed to replace gallery image'
      });
    }
  }
);

// Retrieve gallery images and user profile photos
app.get('/images', async (req, res) => {
  try {
    // Get normal gallery images
    const galleryResult = await pool.query(`
      SELECT
        images.id,
        images.user_id,
        images.s3_key,
        images.image_name,
        images.created_at,
        users.name AS username,
        users.email
      FROM images
      INNER JOIN users ON users.id = images.user_id
      ORDER BY images.created_at DESC
    `);

    const galleryImages = await Promise.all(
      galleryResult.rows.map(async image => ({
        ...image,
        name: image.s3_key.split('/').pop(),
        url: await getImageUrl(image.s3_key),
        thumbnail_url: await getThumbnailUrl(image.s3_key),
        type: 'gallery'
      }))
    );

    // Return only gallery images. Profile photos belong in User Management.
    res.json({
      count: galleryImages.length,
      images: galleryImages
    });

  } catch (error) {
    console.error('Image retrieval error:', error);

    res.status(500).json({
      error: 'Failed to retrieve images'
    });
  }
});
// Multer and upload errors
// Delete image from S3 and PostgreSQL
app.delete('/images/:id', auth.requireRole('admin'), async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid image ID' });
    }

    const result = await pool.query(
      'SELECT s3_key FROM images WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Image not found' });
    }

    const key = result.rows[0].s3_key;

    await deleteImage(key);

    await pool.query(
      'DELETE FROM images WHERE id = $1',
      [id]
    );

    return res.json({ message: 'Image deleted successfully' });

  } catch (error) {
    console.error('Image deletion error:', error);
    return res.status(500).json({
      error: 'Failed to delete image'
    });
  }
});
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      error: 'Image must be smaller than 5 MB'
    });
  }

  if (error.message.startsWith('Only JPG')) {
    return res.status(400).json({ error: error.message });
  }

  next(error);
});

app.listen(port, () => {
  console.log(`App running on port ${port}`);
});
