

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand
} = require('@aws-sdk/client-s3');

const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { randomUUID } = require('crypto');

const s3 = new S3Client({
  region: 'ap-southeast-2'
});

const BUCKET_NAME = 'vijaydevops05';

// Upload gallery image using the custom name entered by the user.
// If no name is supplied (image replacement), use a unique filename.
async function uploadImage(file, imageName = null) {
  if (imageName !== null && (!imageName || !imageName.trim())) {
    throw new Error('Image name is required');
  }

  return uploadToS3(file, 'images', imageName);
}

// Upload user profile photo with a unique filename.
async function uploadProfileImage(file) {
  return uploadToS3(file, 'profiles');
}

// Common S3 upload function.
async function uploadToS3(file, folder, customName = null) {
  const extension = file.originalname.split('.').pop().toLowerCase();

  const safeName = customName
    ? customName.trim()
        .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
    : randomUUID();

  if (!safeName) {
    throw new Error('Invalid image name');
  }

  const key = `${folder}/${safeName}.${extension}`;

  // Do not overwrite an existing gallery image with the same name.
  if (folder === 'images' && customName) {
    try {
      await s3.send(new HeadObjectCommand({
        Bucket: BUCKET_NAME,
        Key: key
      }));
      throw new Error('An image with this name already exists. Please choose another name.');
    } catch (error) {
      if (error.message.includes('An image with this name already exists')) {
        throw error;
      }

      const statusCode = error.$metadata?.httpStatusCode;
      if (statusCode !== 404 && error.name !== 'NotFound' && error.name !== 'NoSuchKey') {
        throw error;
      }
    }
  }

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    Body: file.buffer,
    ContentType: file.mimetype
  }));

  return key;
}

// Generate temporary URL
async function getImageUrl(key) {
  const command = new GetObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key
  });

  return getSignedUrl(s3, command, {
    expiresIn: 3600
  });
}
// Generate URL only when thumbnail exists
async function getThumbnailUrl(profileKey) {
  if (!profileKey) return null;

  const filename = profileKey.split('/').pop();
  const nameWithoutExtension = filename.substring(
    0,
    filename.lastIndexOf('.')
  );

  const thumbnailKey = `thumbnails/${nameWithoutExtension}.jpg`;

  try {
    await s3.send(new HeadObjectCommand({
      Bucket: BUCKET_NAME,
      Key: thumbnailKey
    }));

    return await getImageUrl(thumbnailKey);

  } catch (error) {
    if (
      error.name === 'NotFound' ||
      error.name === 'NoSuchKey' ||
      error.$metadata?.httpStatusCode === 404 ||
      error.$metadata?.httpStatusCode === 403
    ) {
      return null;
    }

    throw error;
  }
}
// Delete S3 object
async function deleteImage(key) {
  await s3.send(new DeleteObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key
  }));
}

module.exports = {
  uploadImage,
  uploadProfileImage,
  getImageUrl,
  getThumbnailUrl,
  deleteImage
};
