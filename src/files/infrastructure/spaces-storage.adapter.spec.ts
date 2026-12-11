/**
 * SpacesStorageAdapter Unit Tests
 *
 * Tests the DigitalOcean Spaces storage adapter using mocked S3Client.
 */
import { SpacesStorageAdapter } from './spaces-storage.adapter';
import {
  StorageCopyFailedError,
  StorageUploadFailedError,
} from '../domain/errors';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';

// Mock S3Client
jest.mock('@aws-sdk/client-s3', () => {
  const actualModule = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actualModule,
    S3Client: jest.fn().mockImplementation(() => ({
      send: jest.fn(),
    })),
  };
});

describe('SpacesStorageAdapter', () => {
  let adapter: SpacesStorageAdapter;
  let mockS3Client: jest.Mocked<S3Client>;

  beforeEach(() => {
    mockS3Client = new S3Client({}) as jest.Mocked<S3Client>;
    adapter = new SpacesStorageAdapter(
      mockS3Client,
      'test-bucket',
      'https://test-bucket.nyc3.cdn.digitaloceanspaces.com',
    );
  });

  describe('upload', () => {
    it('should upload file and return key and URL', async () => {
      // Arrange
      mockS3Client.send = jest.fn().mockResolvedValueOnce({});
      const input = {
        buffer: Buffer.from('test file content'),
        key: 'Product/prod-1/uuid-abc.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
      };

      // Act
      const result = await adapter.upload(input);

      // Assert
      expect(result.key).toBe('Product/prod-1/uuid-abc.jpg');
      expect(result.url).toBe(
        'https://test-bucket.nyc3.cdn.digitaloceanspaces.com/Product/prod-1/uuid-abc.jpg',
      );
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(PutObjectCommand),
      );
    });

    it('should throw StorageUploadFailedError when S3 upload fails', async () => {
      // Arrange
      mockS3Client.send = jest
        .fn()
        .mockRejectedValueOnce(new Error('Network error'));
      const input = {
        buffer: Buffer.from('test'),
        key: 'test.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 100,
      };

      // Act & Assert
      await expect(adapter.upload(input)).rejects.toThrow(
        StorageUploadFailedError,
      );
    });
  });

  describe('delete', () => {
    it('should delete file from storage', async () => {
      // Arrange
      mockS3Client.send = jest.fn().mockResolvedValueOnce({});

      // Act
      await adapter.delete('Product/prod-1/uuid-abc.jpg');

      // Assert
      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(DeleteObjectCommand),
      );
    });

    it('should not throw when deletion fails (logged instead)', async () => {
      // Arrange
      mockS3Client.send = jest
        .fn()
        .mockRejectedValueOnce(new Error('Not found'));

      // Act & Assert
      await expect(adapter.delete('non-existent.jpg')).resolves.toBeUndefined();
    });
  });

  describe('copy (linked-products T3b — server-side copy, no download)', () => {
    it('copies the object to a new key in the same bucket, public-read, and returns its key and URL', async () => {
      const send = jest
        .fn<Promise<unknown>, [CopyObjectCommand]>()
        .mockResolvedValueOnce({});
      mockS3Client.send = send as never;

      const result = await adapter.copy({
        sourceKey: 'Product/prod 1/ñandú.jpg',
        key: 'Product/prod-2/uuid-new.jpg',
      });

      expect(result).toEqual({
        key: 'Product/prod-2/uuid-new.jpg',
        url: 'https://test-bucket.nyc3.cdn.digitaloceanspaces.com/Product/prod-2/uuid-new.jpg',
      });
      expect(send).toHaveBeenCalledTimes(1);
      const command = send.mock.calls[0][0];
      expect(command).toBeInstanceOf(CopyObjectCommand);
      expect(command.input).toEqual({
        Bucket: 'test-bucket',
        Key: 'Product/prod-2/uuid-new.jpg',
        // bucket/key, each key segment URL-encoded (S3 and MinIO).
        CopySource: 'test-bucket/Product/prod%201/%C3%B1and%C3%BA.jpg',
        MetadataDirective: 'COPY',
        ACL: 'public-read',
      });
    });

    it('throws StorageCopyFailedError when the copy fails', async () => {
      mockS3Client.send = jest
        .fn()
        .mockRejectedValueOnce(new Error('NoSuchKey'));

      await expect(
        adapter.copy({ sourceKey: 'gone.jpg', key: 'new.jpg' }),
      ).rejects.toThrow(StorageCopyFailedError);
    });
  });

  describe('getPublicUrl', () => {
    it('should generate public URL from storage key', () => {
      // Act
      const url = adapter.getPublicUrl('Product/prod-1/uuid-abc.jpg');

      // Assert
      expect(url).toBe(
        'https://test-bucket.nyc3.cdn.digitaloceanspaces.com/Product/prod-1/uuid-abc.jpg',
      );
    });
  });
});
