/**
 * IStoragePort - Port for object storage operations.
 *
 * Abstraction over remote storage providers (DigitalOcean Spaces, S3, etc).
 */

export const STORAGE_PORT = Symbol('STORAGE_PORT');

export interface UploadInput {
  buffer: Buffer;
  key: string;
  mimeType: string;
  sizeBytes: number;
}

export interface UploadResult {
  key: string;
  url: string;
}

/** A server-side copy of a stored object to a new key (same bucket). */
export interface CopyInput {
  sourceKey: string;
  key: string;
}

export interface IStoragePort {
  /**
   * Upload a file to remote storage.
   * @throws StorageUploadFailedError if upload fails
   */
  upload(input: UploadInput): Promise<UploadResult>;

  /**
   * Copy a stored object to a new key inside the storage provider (no
   * download); the copy is public like an upload and keeps the content type.
   * @throws StorageCopyFailedError if the copy fails
   */
  copy(input: CopyInput): Promise<UploadResult>;

  /**
   * Delete a file from remote storage.
   * @throws Error if deletion fails (logged, not thrown to caller)
   */
  delete(key: string): Promise<void>;

  /**
   * Generate public URL for a storage key.
   */
  getPublicUrl(key: string): string;
}
