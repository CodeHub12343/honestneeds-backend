const crypto = require('crypto');
const { cloudinary } = require('./cloudinaryUpload');

/**
 * Official papers a business sends us. Unlike pictures, they have no public address:
 * staff open them with a link that stops working after ten minutes.
 */
const FOLDER = 'honestneed/business-papers';
const TYPE = 'authenticated';
const LINK_MINUTES = 10;

const folderOf = (userId) => `${FOLDER}/${userId}`;

/** Whether this is a paper that this member uploaded. */
const isOwnPaper = (userId, id) => typeof id === 'string' && id.startsWith(`${folderOf(userId)}/`) && /^[\w/-]{10,200}$/.test(id);

function savePaper(userId, file) {
  return new Promise((resolve, reject) => {
    const options = {
      folder: folderOf(userId),
      public_id: crypto.randomBytes(12).toString('hex'),
      resource_type: 'image', // Cloudinary keeps PDFs with images
      type: TYPE,
      overwrite: false,
      // Browsers can't show iPhone HEIC photos, so keep a JPG instead
      ...(/\.hei[cf]$/i.test(file.filename) && { format: 'jpg' }),
    };
    cloudinary.uploader.upload_stream(options, (error, saved) => (error ? reject(new Error(error.message)) : resolve({ public_id: saved.public_id, format: saved.format }))).end(file.data);
  });
}

const paperLink = (id, format) =>
  cloudinary.utils.private_download_url(id, format || 'jpg', {
    resource_type: 'image',
    type: TYPE,
    expires_at: Math.floor(Date.now() / 1000) + LINK_MINUTES * 60,
  });

const deletePaper = async (id) => {
  const { result } = await cloudinary.uploader.destroy(id, { resource_type: 'image', type: TYPE, invalidate: true });
  if (result !== 'ok' && result !== 'not found') throw new Error(`Cloudinary said ${result}`);
};

module.exports = { isOwnPaper, savePaper, paperLink, deletePaper };
