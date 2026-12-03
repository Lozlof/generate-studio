// Files are uploaded in chunks before a job is submitted, so no single request
// comes near the 100 MB request body cap of a Cloudflare Free plan proxy.
export const uploadChunkBytes = 8 * 1024 ** 2;
// The largest single file any workspace accepts (a Trim source). Each workspace checks its own limit when a job claims an upload.
export const maxUploadBytes = 2_000_000_000;
export const uploadExpiry = 24 * 60 * 60_000;

/** A finished upload, referenced from a job submission by its upload ID and original file name. */
export type UploadRef = { upload: string; name: string };
export type UploadStatus = { size: number; received: number };
