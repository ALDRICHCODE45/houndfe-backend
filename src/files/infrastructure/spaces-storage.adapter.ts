/**
 * SpacesStorageAdapter - DigitalOcean Spaces storage implementation.
 *
 * Implements IStoragePort using AWS S3 SDK v3.
 */
import { Injectable, Logger } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import {
  CopyInput,
  IStoragePort,
  UploadInput,
  UploadResult,
} from '../domain/storage.port';
import {
  StorageCopyFailedError,
  StorageUploadFailedError,
} from '../domain/errors';

@Injectable()
export class SpacesStorageAdapter implements IStoragePort {
  private readonly logger = new Logger(SpacesStorageAdapter.name);

  constructor(
    private readonly s3Client: S3Client,
    private readonly bucket: string,
    private readonly publicBaseUrl: string,
  ) {}

  async upload(input: UploadInput): Promise<UploadResult> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.buffer,
        ContentType: input.mimeType,
        ContentLength: input.sizeBytes,
        ACL: 'public-read',
      });

      await this.s3Client.send(command);

      const url = this.getPublicUrl(input.key);

      return { key: input.key, url };
    } catch (error) {
      this.logger.error(
        `Failed to upload file to Spaces: ${error.message}`,
        error.stack,
      );
      throw new StorageUploadFailedError();
    }
  }

  /**
   * linked-products / T3b — server-side CopyObject inside the bucket (DO
   * Spaces and the dev MinIO both implement it; the client's addressing style
   * does not matter: `CopySource` is always `bucket/key`, each key segment
   * URL-encoded). The content type travels with the object
   * (`MetadataDirective: COPY`); the ACL does not, so it is set again.
   */
  async copy(input: CopyInput): Promise<UploadResult> {
    try {
      const encodedKey = input.sourceKey
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      await this.s3Client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          CopySource: `${this.bucket}/${encodedKey}`,
          MetadataDirective: 'COPY',
          ACL: 'public-read',
        }),
      );
      return { key: input.key, url: this.getPublicUrl(input.key) };
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Failed to copy file in Spaces: ${input.sourceKey} -> ${input.key}: ${err.message}`,
        err.stack,
      );
      throw new StorageCopyFailedError();
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      });

      await this.s3Client.send(command);
      this.logger.log(`Deleted file from Spaces: ${key}`);
    } catch (error) {
      // Log but don't throw - eventual consistency for orphaned files
      this.logger.warn(
        `Failed to delete file from Spaces: ${key}`,
        error.message,
      );
    }
  }

  getPublicUrl(key: string): string {
    return `${this.publicBaseUrl}/${key}`;
  }
}
