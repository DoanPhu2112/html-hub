// Pictures attached in the AI chat (design page): what the composer accepts before uploading.
// Must match the server's checks (src/server.js: AI_IMAGE_MAX_BYTES, AI_IMAGES_PER_MESSAGE, imageInfo).
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 4;

/** Why `file` cannot be attached when `count` images are already attached, or null when it can. */
export function attachmentProblem(file, count) {
  if (count >= MAX_ATTACHMENTS) return `Attach at most ${MAX_ATTACHMENTS} images per message.`;
  if (!IMAGE_TYPES.includes(file.type)) return "Attach a PNG, JPEG, WebP or GIF image.";
  if (file.size > IMAGE_MAX_BYTES) return "Images must be at most 5 MB.";
  return null;
}
