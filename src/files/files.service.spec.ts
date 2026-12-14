/**
 * FilesService Unit Tests
 *
 * Tests the FilesService orchestration with mocked ports.
 */
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FilesService } from './files.service';
import { IStoragePort } from './domain/storage.port';
import { IFileRepository } from './domain/file.repository';
import { FileObject } from './domain/file-object.entity';
import {
  FileNotFoundError,
  FileTooLargeError,
  StorageCopyFailedError,
  UnsupportedMediaTypeError,
} from './domain/errors';
import { FileUploadedEvent } from './domain/events/file-uploaded.event';

describe('FilesService', () => {
  let service: FilesService;
  let mockStoragePort: jest.Mocked<IStoragePort>;
  let mockFileRepository: jest.Mocked<IFileRepository>;
  let mockEventEmitter: jest.Mocked<EventEmitter2>;
  let mockConfigService: jest.Mocked<ConfigService>;

  beforeEach(() => {
    mockStoragePort = {
      upload: jest.fn(),
      copy: jest.fn(),
      delete: jest.fn(),
      getPublicUrl: jest.fn(),
    };

    mockFileRepository = {
      save: jest.fn(),
      findById: jest.fn(),
      findByIds: jest.fn(),
      delete: jest.fn(),
      findByOwner: jest.fn(),
    };

    mockEventEmitter = {
      emit: jest.fn(),
    } as any;

    mockConfigService = {
      get: jest.fn().mockReturnValue(10), // Default 10MB
    } as any;

    service = new FilesService(
      mockStoragePort,
      mockFileRepository,
      mockEventEmitter,
      mockConfigService,
    );
  });

  describe('uploadAndRegister', () => {
    it('should upload file to storage and save to repository', async () => {
      // Arrange
      const buffer = Buffer.from('test content');
      const input = {
        buffer,
        mimeType: 'image/jpeg',
        originalName: 'test.jpg',
        ownerType: 'Product',
        ownerId: 'prod-1',
        uploadedBy: 'user-1',
      };

      mockStoragePort.upload.mockResolvedValueOnce({
        key: 'Product/prod-1/uuid-abc.jpg',
        url: 'https://cdn.example.com/Product/prod-1/uuid-abc.jpg',
      });

      const savedFile = FileObject.create({
        id: 'file-123',
        storageKey: 'Product/prod-1/uuid-abc.jpg',
        url: 'https://cdn.example.com/Product/prod-1/uuid-abc.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: buffer.length,
        ownerType: 'Product',
        ownerId: 'prod-1',
        uploadedBy: 'user-1',
        createdAt: new Date(),
      });

      mockFileRepository.save.mockResolvedValueOnce(savedFile);

      // Act
      const result = await service.uploadAndRegister(input);

      // Assert
      expect(result.id).toBe('file-123');
      expect(mockStoragePort.upload).toHaveBeenCalledTimes(1);
      expect(mockFileRepository.save).toHaveBeenCalledTimes(1);
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        'file.uploaded',
        expect.any(FileUploadedEvent),
      );
    });

    it('should delete from storage if repository save fails', async () => {
      // Arrange
      const buffer = Buffer.from('test content');
      const input = {
        buffer,
        mimeType: 'image/jpeg',
        originalName: 'test.jpg',
      };

      mockStoragePort.upload.mockResolvedValueOnce({
        key: 'orphan/uuid-xyz.jpg',
        url: 'https://cdn.example.com/orphan/uuid-xyz.jpg',
      });

      mockFileRepository.save.mockRejectedValueOnce(new Error('DB Error'));

      // Act & Assert
      await expect(service.uploadAndRegister(input)).rejects.toThrow(
        'DB Error',
      );
      expect(mockStoragePort.delete).toHaveBeenCalledWith(
        'orphan/uuid-xyz.jpg',
      );
    });

    it('should reject file exceeding size limit', async () => {
      // Arrange - Create a buffer larger than 10MB
      const largeBuffer = Buffer.alloc(11 * 1024 * 1024); // 11MB
      const input = {
        buffer: largeBuffer,
        mimeType: 'image/jpeg',
        originalName: 'large.jpg',
      };

      // Act & Assert
      await expect(service.uploadAndRegister(input)).rejects.toThrow(
        FileTooLargeError,
      );
      expect(mockStoragePort.upload).not.toHaveBeenCalled();
    });

    it('should reject file with invalid MIME type', async () => {
      // Arrange
      const buffer = Buffer.from('test content');
      const input = {
        buffer,
        mimeType: 'application/pdf', // Not an allowed image type
        originalName: 'document.pdf',
      };

      // Act & Assert
      await expect(service.uploadAndRegister(input)).rejects.toThrow(
        UnsupportedMediaTypeError,
      );
      expect(mockStoragePort.upload).not.toHaveBeenCalled();
    });

    // --- Per-call MIME override (allowedMimeTypes) ---

    it('should accept non-image MIME when allowedMimeTypes includes it', async () => {
      // Arrange
      const buffer = Buffer.from('pdf content');
      const input = {
        buffer,
        mimeType: 'application/pdf',
        originalName: 'contract.pdf',
        allowedMimeTypes: ['application/pdf'],
      };

      mockStoragePort.upload.mockResolvedValueOnce({
        key: 'orphan/uuid-pdf.pdf',
        url: 'https://cdn.example.com/orphan/uuid-pdf.pdf',
      });

      const savedFile = FileObject.create({
        id: 'file-pdf-1',
        storageKey: 'orphan/uuid-pdf.pdf',
        url: 'https://cdn.example.com/orphan/uuid-pdf.pdf',
        mimeType: 'application/pdf',
        sizeBytes: buffer.length,
        createdAt: new Date(),
      });
      mockFileRepository.save.mockResolvedValueOnce(savedFile);

      // Act
      const result = await service.uploadAndRegister(input);

      // Assert
      expect(result.id).toBe('file-pdf-1');
      expect(mockStoragePort.upload).toHaveBeenCalledTimes(1);
    });

    it('should reject MIME not in the provided allowedMimeTypes', async () => {
      // Arrange
      const buffer = Buffer.from('exe content');
      const input = {
        buffer,
        mimeType: 'application/x-msdownload',
        originalName: 'virus.exe',
        allowedMimeTypes: ['application/pdf', 'image/jpeg'],
      };

      // Act & Assert
      await expect(service.uploadAndRegister(input)).rejects.toThrow(
        UnsupportedMediaTypeError,
      );
      expect(mockStoragePort.upload).not.toHaveBeenCalled();
    });

    it('should reject everything when allowedMimeTypes is empty', async () => {
      // Arrange
      const buffer = Buffer.from('test content');
      const input = {
        buffer,
        mimeType: 'image/jpeg',
        originalName: 'photo.jpg',
        allowedMimeTypes: [],
      };

      // Act & Assert
      await expect(service.uploadAndRegister(input)).rejects.toThrow(
        UnsupportedMediaTypeError,
      );
      expect(mockStoragePort.upload).not.toHaveBeenCalled();
    });

    it('should use default image allowlist when allowedMimeTypes is not provided (backward compat)', async () => {
      // Arrange — image/jpeg is in the default allowlist
      const buffer = Buffer.from('image content');
      const input = {
        buffer,
        mimeType: 'image/jpeg',
        originalName: 'photo.jpg',
        // No allowedMimeTypes → defaults to ALLOWED_IMAGE_MIME_TYPES
      };

      mockStoragePort.upload.mockResolvedValueOnce({
        key: 'orphan/uuid-img.jpg',
        url: 'https://cdn.example.com/orphan/uuid-img.jpg',
      });

      const savedFile = FileObject.create({
        id: 'file-img-1',
        storageKey: 'orphan/uuid-img.jpg',
        url: 'https://cdn.example.com/orphan/uuid-img.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: buffer.length,
        createdAt: new Date(),
      });
      mockFileRepository.save.mockResolvedValueOnce(savedFile);

      // Act
      const result = await service.uploadAndRegister(input);

      // Assert
      expect(result.id).toBe('file-img-1');
    });
  });

  describe('copyAndRegister (linked-products T3b — copy a stored file for another owner)', () => {
    const input = {
      sourceStorageKey: 'Product/src-1/old-uuid.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
      ownerType: 'Product',
      ownerId: 'copy-1',
      uploadedBy: 'user-ana',
    };

    it('copies the object to a NEW key of the new owner, saves a new File row (current tenant, via the repository) and emits file.uploaded like an upload', async () => {
      mockStoragePort.copy.mockImplementation(({ key }) =>
        Promise.resolve({ key, url: `https://cdn.example.com/${key}` }),
      );
      mockFileRepository.save.mockImplementation((file) =>
        Promise.resolve(file),
      );

      const saved = await service.copyAndRegister(input);

      const { sourceKey, key } = mockStoragePort.copy.mock.calls[0][0];
      expect(sourceKey).toBe('Product/src-1/old-uuid.png');
      expect(key).toMatch(/^Product\/copy-1\/[0-9a-f-]{36}\.png$/);
      expect(saved).toMatchObject({
        storageKey: key,
        url: `https://cdn.example.com/${key}`,
        mimeType: 'image/png',
        sizeBytes: 2048,
        ownerType: 'Product',
        ownerId: 'copy-1',
        uploadedBy: 'user-ana',
      });
      expect(saved.id).not.toBe('');
      expect(mockFileRepository.save.mock.calls).toHaveLength(1);
      expect(mockEventEmitter.emit.mock.calls).toEqual([
        ['file.uploaded', expect.any(FileUploadedEvent)],
      ]);
    });

    it('deletes the copied object when the File row cannot be saved', async () => {
      mockStoragePort.copy.mockResolvedValueOnce({
        key: 'Product/copy-1/x.png',
        url: 'https://cdn.example.com/Product/copy-1/x.png',
      });
      mockFileRepository.save.mockRejectedValueOnce(new Error('db down'));

      await expect(service.copyAndRegister(input)).rejects.toThrow('db down');
      expect(mockStoragePort.delete.mock.calls).toEqual([
        ['Product/copy-1/x.png'],
      ]);
    });

    it('propagates a storage copy failure without saving anything', async () => {
      mockStoragePort.copy.mockRejectedValueOnce(new StorageCopyFailedError());

      await expect(service.copyAndRegister(input)).rejects.toThrow(
        StorageCopyFailedError,
      );
      expect(mockFileRepository.save.mock.calls).toHaveLength(0);
    });
  });

  describe('findById', () => {
    it('should return FileObject when found', async () => {
      // Arrange
      const fileObject = FileObject.create({
        id: 'file-123',
        storageKey: 'Product/prod-1/uuid-abc.jpg',
        url: 'https://cdn.example.com/Product/prod-1/uuid-abc.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
        createdAt: new Date(),
      });

      mockFileRepository.findById.mockResolvedValueOnce(fileObject);

      // Act
      const result = await service.findById('file-123');

      // Assert
      expect(result.id).toBe('file-123');
    });

    it('should throw FileNotFoundError when not found', async () => {
      // Arrange
      mockFileRepository.findById.mockResolvedValueOnce(null);

      // Act & Assert
      await expect(service.findById('non-existent')).rejects.toThrow(
        FileNotFoundError,
      );
    });
  });

  describe('delete', () => {
    it('should delete from repository and storage', async () => {
      // Arrange
      const fileObject = FileObject.create({
        id: 'file-123',
        storageKey: 'Product/prod-1/uuid-abc.jpg',
        url: 'https://cdn.example.com/Product/prod-1/uuid-abc.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
        createdAt: new Date(),
      });

      mockFileRepository.findById.mockResolvedValueOnce(fileObject);
      mockFileRepository.delete.mockResolvedValueOnce();
      mockStoragePort.delete.mockResolvedValueOnce();

      // Act
      await service.delete('file-123');

      // Assert
      expect(mockFileRepository.delete).toHaveBeenCalledWith('file-123');
      expect(mockStoragePort.delete).toHaveBeenCalledWith(
        'Product/prod-1/uuid-abc.jpg',
      );
    });
  });
});
